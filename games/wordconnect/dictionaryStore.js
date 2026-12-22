"use strict";

const fs = require("fs");
const path = require("path");
const {
    normalizeVi,
    toMatchKey,
    splitSyllables,
    isValidVietnameseTwoWord,
    getLastSyllable
} = require("./vnNormalize");

const DEFAULT_DATA_DIR = path.join(__dirname, "..", "..", "data");

/**
 * Ghi file JSON an toàn (atomic write) bằng cách ghi file tạm cùng thư mục rồi rename.
 * Có retry ngắn trên Windows nếu gặp EPERM/EBUSY thoáng qua.
 */
async function atomicWriteJson(filePath, data) {
    const dir = path.dirname(filePath);
    await fs.promises.mkdir(dir, { recursive: true });

    const tmpPath = path.join(
        dir,
        `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
    );
    const content = JSON.stringify(data, null, 2) + "\n";

    try {
        await fs.promises.writeFile(tmpPath, content, "utf8");

        const maxRetries = 5;
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                await fs.promises.rename(tmpPath, filePath);
                return;
            } catch (err) {
                const retryable = err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES");
                if (!retryable || attempt === maxRetries) {
                    throw err;
                }
                await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
            }
        }
    } catch (err) {
        await fs.promises.unlink(tmpPath).catch(() => {});
        throw err;
    }
}

/**
 * Parse linh hoạt các định dạng JSON từ điển:
 *  - Adjacency map: { "học": ["sinh", "tập"] }
 *  - Array chuỗi: ["học sinh", "sinh viên"]
 *  - Array object: [{ word: "học sinh", source: "ai", createdAt: "..." }]
 */
function parseEntries(rawData, defaultSource) {
    const entries = [];
    if (!rawData) return entries;

    if (Array.isArray(rawData)) {
        for (const item of rawData) {
            if (typeof item === "string") {
                const word = normalizeVi(item);
                if (isValidVietnameseTwoWord(word)) {
                    entries.push({ word, source: defaultSource, createdAt: null });
                }
            } else if (item && typeof item === "object" && typeof item.word === "string") {
                const word = normalizeVi(item.word);
                if (isValidVietnameseTwoWord(word)) {
                    entries.push({
                        word,
                        source: typeof item.source === "string" && item.source ? item.source : defaultSource,
                        createdAt: item.createdAt || item.created_at || null
                    });
                }
            }
        }
        return entries;
    }

    if (typeof rawData === "object") {
        for (const [first, seconds] of Object.entries(rawData)) {
            if (Array.isArray(seconds)) {
                for (const second of seconds) {
                    const word = normalizeVi(`${first} ${second}`);
                    if (isValidVietnameseTwoWord(word)) {
                        entries.push({ word, source: defaultSource, createdAt: null });
                    }
                }
            } else if (seconds && typeof seconds === "object") {
                const word = normalizeVi(first);
                if (isValidVietnameseTwoWord(word)) {
                    entries.push({
                        word,
                        source: typeof seconds.source === "string" && seconds.source ? seconds.source : defaultSource,
                        createdAt: seconds.createdAt || seconds.created_at || null
                    });
                }
            }
        }
    }

    return entries;
}

function readJsonSafe(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return null;
    try {
        return JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (err) {
        console.error(`[dictionaryStore] Không đọc được ${filePath}:`, err.message || err);
        return null;
    }
}

function readTextLinesSafe(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return [];
    try {
        return fs
            .readFileSync(filePath, "utf8")
            .split(/\r?\n/)
            .map(line => normalizeVi(line))
            .filter(isValidVietnameseTwoWord);
    } catch (err) {
        console.error(`[dictionaryStore] Không đọc được ${filePath}:`, err.message || err);
        return [];
    }
}

class DictionaryStore {
    constructor(options = {}) {
        const dataDir = options.dataDir || DEFAULT_DATA_DIR;

        this.wordPairsFile = path.resolve(
            options.wordPairsFile ||
            process.env.WORDCONNECT_PAIRS_FILE ||
            path.join(dataDir, "wordPairs.json")
        );

        this.legacyGraphFile = path.resolve(
            options.legacyGraphFile ||
            process.env.WORDCONNECT_GRAPH_FILE ||
            path.join(dataDir, "wordconnect-pairs.json")
        );

        this.customWordsFile = path.resolve(
            options.customWordsFile ||
            process.env.WORDCONNECT_CUSTOM_WORDS_FILE ||
            path.join(dataDir, "customWords.json")
        );

        this.blacklistFile = path.resolve(
            options.blacklistFile ||
            process.env.WORDCONNECT_BLACKLIST_FILE ||
            path.join(dataDir, "blacklist.json")
        );

        this.legacyManualWordsFile = path.resolve(
            options.legacyManualWordsFile ||
            process.env.WORDCONNECT_MANUAL_WORDS_FILE ||
            path.join(dataDir, "manual-words.txt")
        );

        this.startWordsFile = path.resolve(
            options.startWordsFile ||
            process.env.WORDCONNECT_START_WORDS_FILE ||
            path.join(dataDir, "wordconnect-start-words.json")
        );

        this.baseWordsSet = new Set();        // key -> từ gốc từ wordPairs.json
        this.customWordsMap = new Map();      // key -> { word, source, createdAt }
        this.blacklistMap = new Map();        // key -> { word, source, createdAt }
        this.validGraph = new Map();          // firstSyllableKey -> Map<secondSyllableKey, displayWord>
        this.displayByKey = new Map();        // matchKey -> displayWord
        this.dictionaryWords = [];
        this.startWords = [];

        this._writeChains = new Map();
        this._loadAll();
    }

    _enqueueWrite(filePath, writer) {
        const prev = this._writeChains.get(filePath) || Promise.resolve();
        const next = prev
            .catch(() => {})
            .then(writer);
        this._writeChains.set(filePath, next);
        return next;
    }

    _addToGraph(word) {
        const normalized = normalizeVi(word);
        if (!isValidVietnameseTwoWord(normalized)) return false;

        const key = toMatchKey(normalized);
        const [firstKey, secondKey] = key.split(" ");

        if (!this.displayByKey.has(key)) {
            this.displayByKey.set(key, normalized);
        }

        if (!this.validGraph.has(firstKey)) {
            this.validGraph.set(firstKey, new Map());
        }

        const bucket = this.validGraph.get(firstKey);
        const existed = bucket.has(secondKey);
        if (!existed) {
            bucket.set(secondKey, this.displayByKey.get(key));
            this.dictionaryWords.push(this.displayByKey.get(key));
        }
        return !existed;
    }

    _removeFromGraph(matchKey) {
        const parts = matchKey.split(" ");
        if (parts.length !== 2) return false;
        const [firstKey, secondKey] = parts;
        const bucket = this.validGraph.get(firstKey);
        if (!bucket || !bucket.has(secondKey)) return false;

        const removedDisplay = bucket.get(secondKey);
        bucket.delete(secondKey);
        if (bucket.size === 0) {
            this.validGraph.delete(firstKey);
        }

        const idx = this.dictionaryWords.indexOf(removedDisplay);
        if (idx !== -1) {
            this.dictionaryWords.splice(idx, 1);
        }
        this.displayByKey.delete(matchKey);
        return true;
    }

    _loadAll() {
        this.baseWordsSet.clear();
        this.customWordsMap.clear();
        this.blacklistMap.clear();
        this.validGraph.clear();
        this.displayByKey.clear();
        this.dictionaryWords = [];

        // 1. Nạp từ điển gốc (chỉ đọc). Ưu tiên wordPairs.json, fallback về wordconnect-pairs.json nếu chưa tách.
        const basePath = fs.existsSync(this.wordPairsFile)
            ? this.wordPairsFile
            : (fs.existsSync(this.legacyGraphFile) ? this.legacyGraphFile : null);

        if (basePath) {
            const rawBase = readJsonSafe(basePath);
            for (const entry of parseEntries(rawBase, "dict")) {
                const key = toMatchKey(entry.word);
                if (!this.baseWordsSet.has(key)) {
                    this.baseWordsSet.add(key);
                    this._addToGraph(entry.word);
                }
            }
        }

        // 2. Nạp danh sách blacklist (INVALID đã xác nhận)
        const rawBlacklist = readJsonSafe(this.blacklistFile);
        for (const entry of parseEntries(rawBlacklist, "ai")) {
            const key = toMatchKey(entry.word);
            this.blacklistMap.set(key, {
                word: entry.word,
                source: entry.source,
                createdAt: entry.createdAt || new Date().toISOString()
            });
            // Blacklist có độ ưu tiên cao hơn từ điển gốc khi admin đã /removeword.
            this._removeFromGraph(key);
        }

        // 3. Nạp customWords.json (từ hợp lệ động từ api/ai/admin)
        const rawCustom = readJsonSafe(this.customWordsFile);
        for (const entry of parseEntries(rawCustom, "custom")) {
            const key = toMatchKey(entry.word);
            if (this.blacklistMap.has(key)) continue;
            this.customWordsMap.set(key, {
                word: entry.word,
                source: entry.source,
                createdAt: entry.createdAt || new Date().toISOString()
            });
            this._addToGraph(entry.word);
        }

        // 4. Tương thích ngược: nạp thêm từ manual-words.txt nếu chưa có trong customWords/blacklist
        for (const word of readTextLinesSafe(this.legacyManualWordsFile)) {
            const key = toMatchKey(word);
            if (this.blacklistMap.has(key) || this.baseWordsSet.has(key) || this.customWordsMap.has(key)) {
                continue;
            }
            this.customWordsMap.set(key, {
                word,
                source: "admin",
                createdAt: null
            });
            this._addToGraph(word);
        }

        // 5. Nạp startWords (chỉ giữ từ đang hợp lệ)
        const rawStart = readJsonSafe(this.startWordsFile);
        if (Array.isArray(rawStart)) {
            this.startWords = rawStart
                .map(normalizeVi)
                .filter(w => this.isValid(w));
        } else {
            this.startWords = [];
        }
    }

    reload() {
        this._loadAll();
    }

    _persistCustomWords() {
        const snapshot = Array.from(this.customWordsMap.values())
            .sort((a, b) => a.word.localeCompare(b.word, "vi"));
        return this._enqueueWrite(this.customWordsFile, () =>
            atomicWriteJson(this.customWordsFile, snapshot)
        );
    }

    _persistBlacklist() {
        const snapshot = Array.from(this.blacklistMap.values())
            .sort((a, b) => a.word.localeCompare(b.word, "vi"));
        return this._enqueueWrite(this.blacklistFile, () =>
            atomicWriteJson(this.blacklistFile, snapshot)
        );
    }

    /**
     * Tra cứu O(1) trong RAM.
     * Trả về:
     *  - { status: "VALID", source: "dict" | "cache_valid", origin: string, word: string }
     *  - { status: "INVALID", source: "cache_invalid", origin: string, word: string }
     *  - { status: "MISS", source: null, origin: null, word: string }
     */
    lookup(text) {
        const word = normalizeVi(text);
        if (!word) {
            return { status: "MISS", source: null, origin: null, word: "" };
        }
        const key = toMatchKey(word);

        const blacklisted = this.blacklistMap.get(key);
        if (blacklisted) {
            return {
                status: "INVALID",
                source: "cache_invalid",
                origin: blacklisted.source,
                word: blacklisted.word
            };
        }

        const custom = this.customWordsMap.get(key);
        if (custom) {
            return {
                status: "VALID",
                source: "cache_valid",
                origin: custom.source,
                word: custom.word
            };
        }

        if (this.baseWordsSet.has(key)) {
            return {
                status: "VALID",
                source: "dict",
                origin: "dict",
                word: this.displayByKey.get(key) || word
            };
        }

        return { status: "MISS", source: null, origin: null, word };
    }

    isValid(text) {
        return this.lookup(text).status === "VALID";
    }

    isBlacklisted(text) {
        return this.lookup(text).status === "INVALID";
    }

    /**
     * Thêm từ hợp lệ vào RAM + lưu atomic vào customWords.json.
     * Nếu từ đang nằm trong blacklist thì tự gỡ khỏi blacklist.
     */
    async addValidWord(text, source = "admin") {
        const word = normalizeVi(text);
        if (!isValidVietnameseTwoWord(word)) {
            return { ok: false, reason: "invalid_format", word };
        }

        const key = toMatchKey(word);
        const removedFromBlacklist = this.blacklistMap.delete(key);
        const alreadyInBase = this.baseWordsSet.has(key);
        const alreadyInCustom = this.customWordsMap.has(key);

        if (alreadyInBase && !removedFromBlacklist) {
            return { ok: true, existed: true, removedFromBlacklist: false, word, source: "dict" };
        }

        if (alreadyInCustom && !removedFromBlacklist && source !== "admin") {
            return {
                ok: true,
                existed: true,
                removedFromBlacklist: false,
                word: this.customWordsMap.get(key).word,
                source: this.customWordsMap.get(key).source
            };
        }

        if (!alreadyInBase) {
            this.customWordsMap.set(key, {
                word,
                source,
                createdAt: new Date().toISOString()
            });
        }

        this._addToGraph(word);

        const writes = [];
        if (removedFromBlacklist) writes.push(this._persistBlacklist());
        if (!alreadyInBase) writes.push(this._persistCustomWords());
        await Promise.all(writes);

        return {
            ok: true,
            existed: alreadyInBase || alreadyInCustom,
            removedFromBlacklist,
            word,
            source: alreadyInBase ? "dict" : source
        };
    }

    /**
     * Thêm từ INVALID vào RAM + lưu atomic vào blacklist.json.
     */
    async addInvalidWord(text, source = "ai") {
        const word = normalizeVi(text);
        if (!isValidVietnameseTwoWord(word)) {
            return { ok: false, reason: "invalid_format", word };
        }

        const key = toMatchKey(word);
        const alreadyBlacklisted = this.blacklistMap.has(key);
        const removedFromCustom = this.customWordsMap.delete(key);

        this.blacklistMap.set(key, {
            word,
            source,
            createdAt: new Date().toISOString()
        });
        this._removeFromGraph(key);

        const writes = [this._persistBlacklist()];
        if (removedFromCustom) writes.push(this._persistCustomWords());
        await Promise.all(writes);

        return {
            ok: true,
            existed: alreadyBlacklisted,
            removedFromCustom,
            word,
            source
        };
    }

    /**
     * Xóa từ khỏi tập hợp lệ (admin).
     * addToBlacklist = true (mặc định): thêm vào blacklist.json để chặn API/AI duyệt lại.
     * addToBlacklist = false: chỉ xóa khỏi customWords.json (và gỡ khỏi blacklist nếu có).
     */
    async removeWord(text, options = {}) {
        const addToBlacklist = options.addToBlacklist !== false;
        const source = options.source || "admin";
        const word = normalizeVi(text);

        if (!isValidVietnameseTwoWord(word)) {
            return { ok: false, reason: "invalid_format", word };
        }

        const key = toMatchKey(word);
        const existedInBase = this.baseWordsSet.has(key);
        const existedInCustom = this.customWordsMap.delete(key);
        const existedInBlacklist = this.blacklistMap.has(key);

        const writes = [];
        if (addToBlacklist) {
            this.blacklistMap.set(key, {
                word,
                source,
                createdAt: new Date().toISOString()
            });
            this._removeFromGraph(key);
            writes.push(this._persistBlacklist());
        } else {
            if (existedInBlacklist) {
                this.blacklistMap.delete(key);
                writes.push(this._persistBlacklist());
            }
            if (!existedInBase) {
                this._removeFromGraph(key);
            } else {
                this._addToGraph(word);
            }
        }

        if (existedInCustom) {
            writes.push(this._persistCustomWords());
        }

        await Promise.all(writes);

        return {
            ok: true,
            word,
            blacklisted: addToBlacklist,
            existedInBase,
            removedFromCustom: existedInCustom
        };
    }

    getNextWords(text) {
        const lastKey = toMatchKey(getLastSyllable(text));
        if (!lastKey) return [];
        const bucket = this.validGraph.get(lastKey);
        if (!bucket) return [];
        return Array.from(bucket.values());
    }

    getNextWordCount(text) {
        const lastKey = toMatchKey(getLastSyllable(text));
        if (!lastKey) return 0;
        const bucket = this.validGraph.get(lastKey);
        return bucket ? bucket.size : 0;
    }

    isDeadWord(text) {
        return this.getNextWordCount(text) === 0;
    }

    getRandomWord() {
        const pool = this.startWords.length > 0
            ? this.startWords
            : this.dictionaryWords.filter(word => this.getNextWordCount(word) >= 20);

        if (pool.length === 0) return null;
        return pool[Math.floor(Math.random() * pool.length)];
    }

    getStats() {
        return {
            baseWords: this.baseWordsSet.size,
            customWords: this.customWordsMap.size,
            blacklistedWords: this.blacklistMap.size,
            activeWords: this.dictionaryWords.length
        };
    }

    async flushWrites() {
        await Promise.all(this._writeChains.values());
    }
}

module.exports = {
    DictionaryStore,
    atomicWriteJson,
    parseEntries
};
