"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
    normalizeVi,
    toMatchKey,
    isValidVietnameseTwoWord,
    hasValidConnect
} = require("../games/wordconnect/vnNormalize");
const { DictionaryStore } = require("../games/wordconnect/dictionaryStore");
const { DictApiClient, hasVietnameseDefinition } = require("../games/wordconnect/dictApiClient");
const { AiFallbackClient, parseAiVerdict } = require("../games/wordconnect/aiClient");
const { WordValidator } = require("../games/wordconnect/validator");
const { ChannelLock, CooldownTracker } = require("../games/wordconnect/channelLock");
const { collectFromTextFile, collectFromSqlite } = require("../scripts/build-dictionary");

const SILENT_LOGGER = {
    log() {},
    warn() {},
    error() {}
};

function createTempStore(seed = {}) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "noitu-test-"));
    const wordPairsFile = path.join(tmpDir, "wordPairs.json");
    const customWordsFile = path.join(tmpDir, "customWords.json");
    const blacklistFile = path.join(tmpDir, "blacklist.json");
    const startWordsFile = path.join(tmpDir, "startWords.json");

    fs.writeFileSync(wordPairsFile, JSON.stringify(seed.wordPairs || {}, null, 2), "utf8");
    if (seed.customWords !== undefined) {
        fs.writeFileSync(customWordsFile, JSON.stringify(seed.customWords, null, 2), "utf8");
    }
    if (seed.blacklist !== undefined) {
        fs.writeFileSync(blacklistFile, JSON.stringify(seed.blacklist, null, 2), "utf8");
    }
    if (seed.startWords !== undefined) {
        fs.writeFileSync(startWordsFile, JSON.stringify(seed.startWords, null, 2), "utf8");
    }

    const store = new DictionaryStore({
        dataDir: tmpDir,
        wordPairsFile,
        customWordsFile,
        blacklistFile,
        startWordsFile,
        legacyGraphFile: path.join(tmpDir, "nonexistent-legacy.json"),
        legacyManualWordsFile: path.join(tmpDir, "nonexistent-manual.txt")
    });

    const cleanup = () => fs.rmSync(tmpDir, { recursive: true, force: true });
    return { store, tmpDir, wordPairsFile, customWordsFile, blacklistFile, cleanup };
}

function makeJsonResponse(status, body) {
    return {
        status,
        ok: status >= 200 && status < 300,
        async json() {
            return body;
        }
    };
}

describe("vnNormalize", () => {
    it("chuẩn hóa NFC, chữ thường, khoảng trắng và dấu cũ/mới", () => {
        assert.equal(normalizeVi("  VĂN   HOÁ  "), "văn hóa");
        assert.equal(normalizeVi("Ho\u0061\u0301   Ho\u0323c"), "hóa học");
        assert.equal(normalizeVi("thuỷ điện"), "thủy điện");
        assert.equal(normalizeVi("oà oè uỷ"), "òa òe ủy");
        assert.equal(normalizeVi("bắc kì"), "bắc kỳ");
        assert.equal(normalizeVi("kí tên"), "ký tên");
    });

    it("bảo vệ phụ âm đặc biệt gi- và qu-", () => {
        assert.equal(normalizeVi("quý giá"), "quý giá");
        assert.equal(normalizeVi("quỳ xuống"), "quỳ xuống");
        assert.equal(normalizeVi("qúy hiếm"), "quý hiếm");
        assert.equal(normalizeVi("gì đó"), "gì đó");
        assert.equal(normalizeVi("giữa trời"), "giữa trời");
        assert.equal(normalizeVi("gió mùa"), "gió mùa");
        assert.equal(normalizeVi("hoạt động"), "hoạt động");
    });

    it("khớp nối dấu cũ/mới (văn hóa -> hoá học) và biến thể i/y (bắc kì -> kỳ thị, lí -> lý)", () => {
        assert.equal(hasValidConnect("văn hóa", "hoá học"), true);
        assert.equal(hasValidConnect("bắc kì", "kỳ thị"), true);
        assert.equal(hasValidConnect("vô lý", "lí tưởng"), true);
        assert.equal(toMatchKey("mĩ nhân"), toMatchKey("mỹ nhân"));
        assert.equal(hasValidConnect("học sinh", "bàn học"), false);
    });

    it("chỉ chấp nhận đúng 2 tiếng chữ cái tiếng Việt", () => {
        assert.equal(isValidVietnameseTwoWord("học sinh"), true);
        assert.equal(isValidVietnameseTwoWord("ngừa thai"), true);
        assert.equal(isValidVietnameseTwoWord("một"), false);
        assert.equal(isValidVietnameseTwoWord("ba tiếng luôn"), false);
        assert.equal(isValidVietnameseTwoWord("học1 sinh"), false);
        assert.equal(isValidVietnameseTwoWord("học, sinh"), false);
        assert.equal(isValidVietnameseTwoWord("giã t]"), false);
    });
});

describe("parseAiVerdict & hasVietnameseDefinition", () => {
    it("parse AI nghiêm ngặt, ưu tiên INVALID và từ chối output rác", () => {
        assert.equal(parseAiVerdict("VALID"), "VALID");
        assert.equal(parseAiVerdict("  valid \n"), "VALID");
        assert.equal(parseAiVerdict("INVALID"), "INVALID");
        assert.equal(parseAiVerdict("  invalid "), "INVALID");
        assert.equal(parseAiVerdict("NOT VALID"), null);
        assert.equal(parseAiVerdict("VALID vì từ này có nghĩa"), null);
        assert.equal(parseAiVerdict("INVALID."), null);
        assert.equal(parseAiVerdict(""), null);
    });

    it("parse API từ điển an toàn khi đổi cấu trúc JSON", () => {
        assert.equal(hasVietnameseDefinition({ meanings: [{ definition: "người đi học" }] }), true);
        assert.equal(hasVietnameseDefinition({ data: { definitions: ["một loại cây"] } }), true);
        assert.equal(hasVietnameseDefinition({ entries: [] }), false);
        assert.equal(hasVietnameseDefinition({ found: false, meanings: [{ definition: "x" }] }), false);
        assert.equal(hasVietnameseDefinition({ error: "not found" }), false);
        assert.equal(hasVietnameseDefinition(null), false);
    });
});

describe("WordValidator 3-tier pipeline", () => {
    it("sai luật cứng (sai số tiếng, ký tự lỗi, lặp từ, sai tiếng nối, 2 lượt liên tiếp) -> INVALID ngay, 0 gọi API/AI", async () => {
        const ctx = createTempStore({ wordPairs: { "học": ["sinh"], "sinh": ["viên"], "hoá": ["học"] } });
        let dictCalls = 0;
        let aiCalls = 0;

        const validator = new WordValidator({
            store: ctx.store,
            dictApiClient: { async lookupWord() { dictCalls++; return { status: "MISS" }; } },
            aiClient: { async judgeWord() { aiCalls++; return { status: "VALID", provider: "gemini" }; } },
            logger: SILENT_LOGGER
        });

        try {
            // Sai số tiếng
            let res = await validator.validateWord("học");
            assert.equal(res.status, "INVALID");
            assert.equal(res.tier, "hard_rule");
            assert.equal(res.reason, "invalid_format");

            res = await validator.validateWord("học sinh giỏi");
            assert.equal(res.status, "INVALID");
            assert.equal(res.tier, "hard_rule");
            assert.equal(res.reason, "invalid_format");

            // Số / dấu câu
            res = await validator.validateWord("học1 sinh");
            assert.equal(res.status, "INVALID");
            assert.equal(res.tier, "hard_rule");

            // Lặp từ (so sánh sau chuẩn hóa dấu cũ/mới)
            res = await validator.validateWord("hoá học", {
                currentWord: "văn hóa",
                usedWords: ["văn hóa", "hóa học"]
            });
            assert.equal(res.status, "INVALID");
            assert.equal(res.tier, "hard_rule");
            assert.equal(res.reason, "repeat_word");

            // Sai tiếng nối
            res = await validator.validateWord("học sinh", {
                currentWord: "văn hóa",
                usedWords: ["văn hóa"]
            });
            assert.equal(res.status, "INVALID");
            assert.equal(res.tier, "hard_rule");
            assert.equal(res.reason, "wrong_connect");

            // 2 lượt liên tiếp
            res = await validator.validateWord("sinh viên", {
                currentWord: "học sinh",
                usedWords: ["học sinh"],
                lastPlayer: "u1",
                authorId: "u1",
                enforceConsecutiveTurn: true
            });
            assert.equal(res.status, "INVALID");
            assert.equal(res.tier, "hard_rule");
            assert.equal(res.reason, "consecutive_turn");

            assert.equal(dictCalls, 0);
            assert.equal(aiCalls, 0);
        } finally {
            ctx.cleanup();
        }
    });

    it("từ có sẵn trong RAM (wordPairs / customWords / blacklist) không gọi API/AI", async () => {
        const ctx = createTempStore({
            wordPairs: { "văn": ["hóa"], "hóa": ["học"] },
            customWords: [{ word: "học lực", source: "api" }],
            blacklist: [{ word: "học xàm", source: "ai" }]
        });
        let dictCalls = 0;
        let aiCalls = 0;

        const validator = new WordValidator({
            store: ctx.store,
            dictApiClient: { async lookupWord() { dictCalls++; return { status: "MISS" }; } },
            aiClient: { async judgeWord() { aiCalls++; return { status: "VALID", provider: "gemini" }; } },
            logger: SILENT_LOGGER
        });

        try {
            // Dấu cũ "hoá học" vẫn khớp từ điển gốc "hóa học" trong RAM
            const r1 = await validator.validateWord("hoá học", { currentWord: "văn hóa" });
            assert.equal(r1.status, "VALID");
            assert.equal(r1.tier, "ram");
            assert.equal(r1.source, "dict");

            const r2 = await validator.validateWord("học lực", { currentWord: "hóa học" });
            assert.equal(r2.status, "VALID");
            assert.equal(r2.tier, "ram");
            assert.equal(r2.source, "cache_valid");

            const r3 = await validator.validateWord("học xàm", { currentWord: "hóa học" });
            assert.equal(r3.status, "INVALID");
            assert.equal(r3.tier, "ram");
            assert.equal(r3.source, "cache_invalid");

            assert.equal(dictCalls, 0);
            assert.equal(aiCalls, 0);
        } finally {
            ctx.cleanup();
        }
    });

    it("Tầng 2 API trả VALID -> cache customWords.json (source: api), không gọi AI", async () => {
        const ctx = createTempStore({ wordPairs: { "phòng": ["ngừa"] } });
        let aiCalls = 0;

        const dictApiClient = new DictApiClient({
            enabled: true,
            fetchImpl: async url => {
                assert.match(url, /lang=vi/);
                return makeJsonResponse(200, { meanings: [{ definition: "tránh mang thai" }] });
            }
        });

        const validator = new WordValidator({
            store: ctx.store,
            dictApiClient,
            aiClient: { async judgeWord() { aiCalls++; return { status: "INVALID", provider: "gemini" }; } },
            logger: SILENT_LOGGER
        });

        try {
            const res = await validator.validateWord("ngừa thai", { currentWord: "phòng ngừa" });
            assert.equal(res.status, "VALID");
            assert.equal(res.tier, "dict_api");
            assert.equal(res.source, "api");
            assert.equal(aiCalls, 0);

            const saved = JSON.parse(fs.readFileSync(ctx.customWordsFile, "utf8"));
            assert.equal(saved.length, 1);
            assert.equal(saved[0].word, "ngừa thai");
            assert.equal(saved[0].source, "api");
        } finally {
            ctx.cleanup();
        }
    });

    it("từ cụt 'ngừa thai': API 404 (không blacklist) -> AI duyệt VALID -> cache RAM & customWords.json", async () => {
        const ctx = createTempStore({ wordPairs: { "phòng": ["ngừa"] } });

        const dictApiClient = new DictApiClient({
            enabled: true,
            fetchImpl: async () => makeJsonResponse(404, { error: "not found" })
        });

        const aiClient = new AiFallbackClient({
            providers: [
                { name: "gemini", apiKey: "fake-key", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/", model: "gemini-3.5-flash-lite" }
            ],
            fetchImpl: async () => makeJsonResponse(200, {
                choices: [{ message: { content: "VALID" } }]
            }),
            logger: SILENT_LOGGER
        });

        const validator = new WordValidator({
            store: ctx.store,
            dictApiClient,
            aiClient,
            logger: SILENT_LOGGER
        });

        try {
            const res = await validator.validateWord("ngừa thai", { currentWord: "phòng ngừa" });
            assert.equal(res.status, "VALID");
            assert.equal(res.tier, "ai:gemini");
            assert.equal(res.source, "ai");

            // Không bị ghi vào blacklist
            assert.equal(ctx.store.isBlacklisted("ngừa thai"), false);
            assert.equal(ctx.store.isValid("ngừa thai"), true);
        } finally {
            ctx.cleanup();
        }
    });

    it("Gemini gặp HTTP 429 tự fallback sang Groq và KHÔNG gửi tham số deprecated hay assistant prefill", async () => {
        const calls = [];
        const aiClient = new AiFallbackClient({
            providers: [
                { name: "gemini", apiKey: "g-key", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/", model: "gemini-3.5-flash-lite" },
                { name: "groq", apiKey: "q-key", baseUrl: "https://api.groq.com/openai/v1", model: "qwen/qwen3.8-27b" }
            ],
            fetchImpl: async (url, init) => {
                const body = JSON.parse(init.body);
                calls.push({ url, body });

                // Đảm bảo không có tham số deprecated hoặc prefill assistant/model
                assert.equal("temperature" in body, false);
                assert.equal("top_p" in body, false);
                assert.equal("top_k" in body, false);
                const lastRole = body.messages[body.messages.length - 1].role;
                assert.notEqual(lastRole, "assistant");
                assert.notEqual(lastRole, "model");

                if (url.includes("generativelanguage.googleapis.com")) {
                    return makeJsonResponse(429, { error: "quota exceeded" });
                }
                if (url.includes("api.groq.com")) {
                    return makeJsonResponse(200, {
                        choices: [{ message: { content: "VALID" } }]
                    });
                }
                throw new Error(`Không mong đợi request tới URL: ${url}`);
            },
            logger: SILENT_LOGGER
        });

        const res = await aiClient.judgeWord("ngừa thai");
        assert.equal(res.status, "VALID");
        assert.equal(res.provider, "groq");
        assert.equal(calls.length, 2);
    });

    it("tất cả provider AI lỗi / output rác -> trả UNKNOWN và KHÔNG ghi blacklist hay customWords", async () => {
        const ctx = createTempStore({ wordPairs: { "phòng": ["ngừa"] } });

        const dictApiClient = new DictApiClient({
            enabled: true,
            fetchImpl: async () => makeJsonResponse(500, { error: "server down" })
        });

        const aiClient = new AiFallbackClient({
            providers: [
                { name: "gemini", apiKey: "g-key", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/", model: "gemini-3.5-flash-lite" },
                { name: "groq", apiKey: "q-key", baseUrl: "https://api.groq.com/openai/v1", model: "qwen/qwen3.8-27b" }
            ],
            fetchImpl: async url => {
                if (url.includes("googleapis")) return makeJsonResponse(429, {});
                if (url.includes("groq")) return makeJsonResponse(200, { choices: [{ message: { content: "Maybe VALID?" } }] });
                throw new Error("network down");
            },
            logger: SILENT_LOGGER
        });

        const validator = new WordValidator({
            store: ctx.store,
            dictApiClient,
            aiClient,
            logger: SILENT_LOGGER
        });

        try {
            const res = await validator.validateWord("ngừa thai", { currentWord: "phòng ngừa" });
            assert.equal(res.status, "UNKNOWN");
            assert.equal(res.tier, "ai:none");
            assert.equal(fs.existsSync(ctx.blacklistFile), false);
            assert.equal(fs.existsSync(ctx.customWordsFile), false);
            assert.equal(ctx.store.lookup("ngừa thai").status, "MISS");
        } finally {
            ctx.cleanup();
        }
    });

    it("gọi callback onAiDecision khi AI duyệt VALID/INVALID (bỏ qua khi dryRun hoặc UNKNOWN)", async () => {
        const ctx = createTempStore({ wordPairs: { "phòng": ["ngừa"] } });
        const synced = [];

        const validator = new WordValidator({
            store: ctx.store,
            dictApiClient: { async lookupWord() { return { status: "MISS" }; } },
            aiClient: {
                async judgeWord(word) {
                    if (word === "ngừa thai") return { status: "VALID", provider: "gemini", model: "gemini-3.5-flash-lite" };
                    if (word === "ngừa xyz") return { status: "INVALID", provider: "groq", model: "qwen/qwen3.8-27b" };
                    return { status: "UNKNOWN", provider: null, errors: [] };
                }
            },
            onAiDecision: async info => {
                synced.push(info);
            },
            logger: SILENT_LOGGER
        });

        try {
            // dryRun: true -> không gọi callback
            await validator.validateWord("ngừa thai", { skipHardRules: true, dryRun: true });
            assert.equal(synced.length, 0);

            // UNKNOWN -> không gọi callback
            await validator.validateWord("ngừa abc", { skipHardRules: true });
            assert.equal(synced.length, 0);

            // AI VALID -> gọi callback với status: VALID
            await validator.validateWord("ngừa thai", { currentWord: "phòng ngừa" });
            // AI INVALID -> gọi callback với status: INVALID
            await validator.validateWord("ngừa xyz", { currentWord: "phòng ngừa" });

            await new Promise(resolve => setImmediate(resolve));
            assert.equal(synced.length, 2);
            assert.deepEqual(
                { word: synced[0].word, status: synced[0].status, provider: synced[0].provider },
                { word: "ngừa thai", status: "VALID", provider: "gemini" }
            );
            assert.deepEqual(
                { word: synced[1].word, status: synced[1].status, provider: synced[1].provider },
                { word: "ngừa xyz", status: "INVALID", provider: "groq" }
            );
        } finally {
            ctx.cleanup();
        }
    });
});

describe("DictionaryStore admin hot-reload, atomic writes & ChannelLock", () => {
    it("admin addValidWord gỡ khỏi blacklist & removeWord cập nhật blacklist hot-reload", async () => {
        const ctx = createTempStore({
            wordPairs: { "học": ["sinh"] },
            blacklist: [{ word: "ngừa thai", source: "ai" }]
        });

        try {
            assert.equal(ctx.store.isBlacklisted("ngừa thai"), true);
            const added = await ctx.store.addValidWord("ngừa thai", "admin");
            assert.equal(added.ok, true);
            assert.equal(added.removedFromBlacklist, true);
            assert.equal(ctx.store.isValid("ngừa thai"), true);
            assert.equal(ctx.store.isBlacklisted("ngừa thai"), false);

            const removed = await ctx.store.removeWord("ngừa thai", { addToBlacklist: true });
            assert.equal(removed.ok, true);
            assert.equal(removed.blacklisted, true);
            assert.equal(ctx.store.isBlacklisted("ngừa thai"), true);
            assert.equal(ctx.store.isValid("ngừa thai"), false);
        } finally {
            ctx.cleanup();
        }
    });

    it("ghi JSON atomic an toàn khi nhiều lệnh ghi đồng thời", async () => {
        const ctx = createTempStore({ wordPairs: {} });
        const words = ["học sinh", "sinh viên", "viên gạch", "gạch men", "men bia", "bia hơi", "hơi thở", "thở dài"];

        try {
            await Promise.all(words.map(w => ctx.store.addValidWord(w, "api")));
            await ctx.store.flushWrites();

            const saved = JSON.parse(fs.readFileSync(ctx.customWordsFile, "utf8"));
            assert.equal(saved.length, words.length);
            for (const w of words) {
                assert.equal(ctx.store.isValid(w), true);
            }
        } finally {
            ctx.cleanup();
        }
    });

    it("ChannelLock tuần tự hóa các tác vụ cùng kênh và CooldownTracker chặn spam", async () => {
        const lock = new ChannelLock();
        const order = [];

        await Promise.all([
            lock.run("ch1", async () => {
                order.push("start-1");
                await new Promise(r => setTimeout(r, 25));
                order.push("end-1");
            }),
            lock.run("ch1", async () => {
                order.push("start-2");
                order.push("end-2");
            })
        ]);

        assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2"]);

        const tracker = new CooldownTracker(500);
        assert.equal(tracker.checkAndMark("ch1:u1", 1000).allowed, true);
        assert.equal(tracker.checkAndMark("ch1:u1", 1200).allowed, false);
        assert.equal(tracker.checkAndMark("ch1:u1", 1500).allowed, true);
    });
});

describe("scripts/build-dictionary.js", () => {
    it("nạp được file JSONL kiểu undertheseanlp và file SQLite kiểu minhqnd/dictionary", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "noitu-build-"));
        try {
            const jsonlFile = path.join(tmpDir, "underthesea.jsonl");
            fs.writeFileSync(
                jsonlFile,
                [
                    JSON.stringify({ text: "học sinh" }),
                    JSON.stringify({ text: "hoá học" }),
                    JSON.stringify({ text: "ba tiếng luôn" }),
                    JSON.stringify({ text: "từ_có_gạch" }),
                    JSON.stringify({ text: "số 123" })
                ].join("\n"),
                "utf8"
            );

            const fromJsonl = collectFromTextFile(jsonlFile);
            assert.equal(fromJsonl.length, 5);

            const { DatabaseSync } = require("node:sqlite");
            const dbPath = path.join(tmpDir, "dictionary.db");
            const db = new DatabaseSync(dbPath);
            db.exec("CREATE TABLE words (id INTEGER PRIMARY KEY, word TEXT);");
            const insert = db.prepare("INSERT INTO words (word) VALUES (?)");
            insert.run("văn hóa");
            insert.run("ngừa thai");
            db.close();

            const fromSqlite = collectFromSqlite(dbPath);
            assert.deepEqual(fromSqlite, ["văn hóa", "ngừa thai"]);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
