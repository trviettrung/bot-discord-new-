"use strict";

/**
 * Script nạp & chuẩn hóa từ điển 2 tiếng tiếng Việt cho bot Nối Từ.
 *
 * Hỗ trợ các nguồn:
 *   1. Bộ từ điển mở `undertheseanlp/dictionary` (file .jsonl / .json / .txt)
 *   2. File SQLite `dictionary.db` từ Releases của `minhqnd/dictionary` (dùng node:sqlite tích hợp sẵn)
 *   3. Dữ liệu hiện có trong repo (`--from-legacy` từ data/wordconnect-pairs.json & data/manual-words.txt)
 *
 * Ví dụ chạy:
 *   node scripts/build-dictionary.js --from-legacy
 *   node scripts/build-dictionary.js --input path/to/words.txt --out data/wordPairs.json
 *   node scripts/build-dictionary.js --sqlite path/to/dictionary.db --out data/wordPairs.json
 *   node scripts/build-dictionary.js --input words.jsonl --out data/wordPairs.json --format array
 */

const fs = require("fs");
const path = require("path");
const { normalizeVi, toMatchKey, isValidVietnameseTwoWord } = require("../games/wordconnect/vnNormalize");
const { atomicWriteJson, parseEntries } = require("../games/wordconnect/dictionaryStore");

const ROOT_DIR = path.join(__dirname, "..");
const DATA_DIR = path.join(ROOT_DIR, "data");

function parseArgs(argv) {
    const args = {
        inputs: [],
        sqliteFiles: [],
        fromLegacy: false,
        out: path.join(DATA_DIR, "wordPairs.json"),
        customOut: path.join(DATA_DIR, "customWords.json"),
        blacklistOut: path.join(DATA_DIR, "blacklist.json"),
        format: "map", // "map" (adjacency map, tối ưu dung lượng & gợi ý) hoặc "array"
        mergeExisting: false
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--input" && argv[i + 1]) {
            args.inputs.push(path.resolve(argv[++i]));
        } else if (arg === "--sqlite" && argv[i + 1]) {
            args.sqliteFiles.push(path.resolve(argv[++i]));
        } else if (arg === "--out" && argv[i + 1]) {
            args.out = path.resolve(argv[++i]);
        } else if (arg === "--format" && argv[i + 1]) {
            args.format = argv[++i].toLowerCase() === "array" ? "array" : "map";
        } else if (arg === "--from-legacy") {
            args.fromLegacy = true;
        } else if (arg === "--merge") {
            args.mergeExisting = true;
        } else if (arg === "--help" || arg === "-h") {
            args.help = true;
        }
    }

    return args;
}

function collectFromTextFile(filePath) {
    const raw = fs.readFileSync(filePath, "utf8");
    const ext = path.extname(filePath).toLowerCase();
    const collected = [];

    if (ext === ".json") {
        const parsed = JSON.parse(raw);
        for (const entry of parseEntries(parsed, "dict")) {
            collected.push(entry.word);
        }
        return collected;
    }

    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;

        if (ext === ".jsonl" || ext === ".ndjson" || trimmed.startsWith("{")) {
            try {
                const obj = JSON.parse(trimmed);
                const candidate = obj.text || obj.word || obj.headword || obj.entry || "";
                if (typeof candidate === "string") {
                    collected.push(candidate.replace(/_/g, " "));
                }
                continue;
            } catch {
                // Fall through to plain-text parsing
            }
        }

        // Hỗ trợ cả định dạng tab/CSV cột đầu hoặc phân tách bằng dấu gạch dưới
        const firstCol = trimmed.split("\t")[0].replace(/_/g, " ");
        collected.push(firstCol);
    }

    return collected;
}

function collectFromSqlite(dbPath) {
    let DatabaseSync;
    try {
        ({ DatabaseSync } = require("node:sqlite"));
    } catch {
        throw new Error(
            "Không tìm thấy module `node:sqlite`. Hãy chạy script bằng Node.js >= 22.13 hoặc >= 24."
        );
    }

    const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    const collected = [];

    try {
        const tables = db
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
            .all()
            .map(row => row.name);

        const candidateTables = tables.filter(name =>
            /^(words|entries|dictionary|dict|vocab|lexicon)$/i.test(name)
        );
        const searchTables = candidateTables.length > 0 ? candidateTables : tables;

        const candidateCols = ["word", "headword", "text", "term", "entry", "title", "value"];

        let foundSource = false;
        for (const table of searchTables) {
            const safeTable = table.replace(/"/g, '""');
            const cols = db
                .prepare(`PRAGMA table_info("${safeTable}")`)
                .all()
                .map(c => c.name);

            const col = candidateCols.find(c => cols.some(actual => actual.toLowerCase() === c));
            if (!col) continue;

            const actualCol = cols.find(actual => actual.toLowerCase() === col);
            const safeCol = actualCol.replace(/"/g, '""');
            const rows = db.prepare(`SELECT "${safeCol}" AS w FROM "${safeTable}"`).all();

            console.log(`[build-dict] Đọc ${rows.length} dòng từ SQLite ${table}.${actualCol}`);
            for (const row of rows) {
                if (typeof row.w === "string") {
                    collected.push(row.w.replace(/_/g, " "));
                }
            }
            foundSource = true;
            break;
        }

        if (!foundSource) {
            throw new Error(
                `Không tự nhận diện được bảng/cột từ vựng trong ${dbPath}. Các bảng hiện có: ${tables.join(", ")}`
            );
        }
    } finally {
        db.close();
    }

    return collected;
}

function buildAdjacencyMap(words) {
    const map = new Map();
    for (const word of words) {
        const parts = word.split(" ");
        if (parts.length !== 2) continue;
        const [first, second] = parts;
        if (!map.has(first)) map.set(first, new Set());
        map.get(first).add(second);
    }

    const sortedObj = {};
    const keys = Array.from(map.keys()).sort((a, b) => a.localeCompare(b, "vi"));
    for (const key of keys) {
        sortedObj[key] = Array.from(map.get(key)).sort((a, b) => a.localeCompare(b, "vi"));
    }
    return sortedObj;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));

    if (args.help || (!args.fromLegacy && args.inputs.length === 0 && args.sqliteFiles.length === 0)) {
        console.log([
            "Cách dùng:",
            "  node scripts/build-dictionary.js --from-legacy",
            "  node scripts/build-dictionary.js --input <file.txt|json|jsonl> [--out data/wordPairs.json]",
            "  node scripts/build-dictionary.js --sqlite <dictionary.db> [--out data/wordPairs.json]",
            "Tùy chọn:",
            "  --format map|array   Định dạng xuất (mặc định: map)",
            "  --merge              Gộp thêm vào file --out hiện có nếu tồn tại",
            "  --from-legacy        Chuẩn hóa từ data/wordconnect-pairs.json và chuyển manual-words.txt -> customWords.json"
        ].join("\n"));
        return;
    }

    const rawCandidates = [];

    if (args.mergeExisting && fs.existsSync(args.out)) {
        console.log(`[build-dict] Gộp với file hiện có: ${args.out}`);
        rawCandidates.push(...collectFromTextFile(args.out));
    }

    if (args.fromLegacy) {
        const legacyPairs = path.join(DATA_DIR, "wordconnect-pairs.json");
        if (fs.existsSync(legacyPairs)) {
            console.log(`[build-dict] Nạp dữ liệu gốc từ ${legacyPairs}`);
            rawCandidates.push(...collectFromTextFile(legacyPairs));
        }
    }

    for (const inputFile of args.inputs) {
        if (!fs.existsSync(inputFile)) {
            throw new Error(`Không tìm thấy file đầu vào: ${inputFile}`);
        }
        console.log(`[build-dict] Nạp file ${inputFile}`);
        rawCandidates.push(...collectFromTextFile(inputFile));
    }

    for (const dbFile of args.sqliteFiles) {
        if (!fs.existsSync(dbFile)) {
            throw new Error(`Không tìm thấy file SQLite: ${dbFile}`);
        }
        console.log(`[build-dict] Nạp SQLite ${dbFile}`);
        rawCandidates.push(...collectFromSqlite(dbFile));
    }

    const seenKeys = new Set();
    const validWords = [];
    let rejectedCount = 0;

    for (const candidate of rawCandidates) {
        const normalized = normalizeVi(candidate);
        if (!isValidVietnameseTwoWord(normalized)) {
            rejectedCount++;
            continue;
        }
        const key = toMatchKey(normalized);
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        validWords.push(normalized);
    }

    validWords.sort((a, b) => a.localeCompare(b, "vi"));

    const outputPayload = args.format === "array"
        ? validWords
        : buildAdjacencyMap(validWords);

    await atomicWriteJson(args.out, outputPayload);
    console.log(
        `[build-dict] ✅ Đã xuất ${validWords.length} từ hợp lệ (loại bỏ ${rejectedCount} dòng không hợp lệ) -> ${args.out}`
    );

    if (args.fromLegacy) {
        const legacyManual = path.join(DATA_DIR, "manual-words.txt");
        if (!fs.existsSync(args.customOut)) {
            const customEntries = [];
            const customSeen = new Set();
            if (fs.existsSync(legacyManual)) {
                for (const line of collectFromTextFile(legacyManual)) {
                    const normalized = normalizeVi(line);
                    if (!isValidVietnameseTwoWord(normalized)) continue;
                    const key = toMatchKey(normalized);
                    if (seenKeys.has(key) || customSeen.has(key)) continue;
                    customSeen.add(key);
                    customEntries.push({
                        word: normalized,
                        source: "admin",
                        createdAt: new Date().toISOString()
                    });
                }
            }
            customEntries.sort((a, b) => a.word.localeCompare(b.word, "vi"));
            await atomicWriteJson(args.customOut, customEntries);
            console.log(`[build-dict] ✅ Đã khởi tạo ${customEntries.length} từ trong ${args.customOut}`);
        }

        if (!fs.existsSync(args.blacklistOut)) {
            await atomicWriteJson(args.blacklistOut, []);
            console.log(`[build-dict] ✅ Đã khởi tạo file rỗng ${args.blacklistOut}`);
        }
    }
}

if (require.main === module) {
    main().catch(err => {
        console.error("[build-dict] ❌ Lỗi:", err.message || err);
        process.exit(1);
    });
}

module.exports = {
    collectFromTextFile,
    collectFromSqlite,
    buildAdjacencyMap
};
