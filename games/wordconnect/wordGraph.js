"use strict";

const {
    normalizeVi,
    toMatchKey,
    isValidVietnameseTwoWord,
    splitSyllables,
    getLastSyllable,
    hasValidConnect
} = require("./vnNormalize");
const { DictionaryStore } = require("./dictionaryStore");
const { DictApiClient } = require("./dictApiClient");
const { AiFallbackClient } = require("./aiClient");
const { WordValidator } = require("./validator");
const googleSheets = require("../../services/googleSheets");

const dictionaryStore = new DictionaryStore();
const dictApiClient = new DictApiClient();
const aiClient = new AiFallbackClient();
function handleAiDecisionToSheet({ word, status, provider }) {
    // Tuyệt đối không lưu các từ bị từ chối (rejected / INVALID) lên Google Sheets
    if (status !== "VALID") {
        return Promise.resolve({ skipped: true, reason: "rejected_not_saved" });
    }

    const addedBy = `ai:${provider || "unknown"}`;

    return googleSheets
        .upsertWordToSheet({
            word,
            addedBy,
            status: "active",
            overwriteExisting: false
        })
        .then(res => {
            if (res?.ok) {
                console.log(
                    `☁️ Đã lưu từ AI lên Google Sheet: "${word}" (active, ${addedBy})`
                );
            }
        })
        .catch(err => {
            console.error(`⚠️ Không thể ghi từ AI "${word}" lên Google Sheet:`, err.message || err);
        });
}

const validator = new WordValidator({
    store: dictionaryStore,
    dictApiClient,
    aiClient,
    onAiDecision: handleAiDecisionToSheet
});

function normalizeWord(text) {
    return normalizeVi(text);
}

function isTwoWord(text) {
    return splitSyllables(text).length === 2;
}

function isValidManualWord(text) {
    return isValidVietnameseTwoWord(text);
}

function isKnownWord(text) {
    return dictionaryStore.isValid(text);
}

function getRandomWord() {
    return dictionaryStore.getRandomWord();
}

function getNextWords(text) {
    return dictionaryStore.getNextWords(text);
}

function getNextWordCount(text) {
    return dictionaryStore.getNextWordCount(text);
}

function isDeadWord(text) {
    return dictionaryStore.isDeadWord(text);
}

function getLastWord(text) {
    return getLastSyllable(text);
}

function checkConnect(currentWord, input) {
    return hasValidConnect(currentWord, input);
}

async function validateWord(rawInput, context) {
    return validator.validateWord(rawInput, context);
}

async function syncWordsFromGoogleSheet() {
    try {
        console.log("⏳ Đang đồng bộ từ điển từ Google Sheet (tab Words)...");
        const wordsList = await googleSheets.getAllWordEntries();

        if (Array.isArray(wordsList)) {
            let addedValidCount = 0;
            let addedBlacklistCount = 0;

            for (const item of wordsList) {
                const word = normalizeVi(item?.word);
                if (!isValidVietnameseTwoWord(word)) continue;

                const sheetStatus = String(item?.status || "active").trim().toLowerCase();
                if (sheetStatus === "inactive") continue;

                const addedBy = String(item?.addedBy || "").trim();
                const inferredSource = addedBy.startsWith("ai:")
                    ? "ai"
                    : (addedBy.startsWith("api:") ? "api" : "admin");

                const current = dictionaryStore.lookup(word);

                if (sheetStatus === "rejected") {
                    if (current.status !== "INVALID") {
                        const res = await dictionaryStore.addInvalidWord(word, inferredSource);
                        if (res.ok && !res.existed) addedBlacklistCount++;
                    }
                    continue;
                }

                // status === "active"
                if (current.status === "MISS") {
                    const res = await dictionaryStore.addValidWord(word, inferredSource);
                    if (res.ok && !res.existed) addedValidCount++;
                }
            }

            console.log(
                `✅ Đồng bộ thành công: ${wordsList.length} dòng trên Google Sheet (+${addedValidCount} từ hợp lệ, +${addedBlacklistCount} từ blacklist vào RAM).`
            );
        }
    } catch (err) {
        console.error("⚠️ Lỗi đồng bộ từ Google Sheet:", err.message || err);
    }
}

async function saveKnownWord(text, addedBy = "") {
    const word = normalizeVi(text);

    if (!isValidVietnameseTwoWord(word)) {
        return {
            ok: false,
            reason: "invalid",
            word
        };
    }

    const result = await dictionaryStore.addValidWord(word, "admin");
    if (!result.ok) {
        return {
            ok: false,
            reason: "invalid",
            word
        };
    }

    if (!result.existed || result.removedFromBlacklist) {
        try {
            await googleSheets.upsertWordToSheet({
                word: result.word,
                addedBy,
                status: "active",
                overwriteExisting: true
            });
        } catch (err) {
            console.error("⚠️ Không thể ghi từ lên Google Sheet:", err.message);
        }
    }

    return {
        ok: true,
        existed: result.existed && !result.removedFromBlacklist,
        removedFromBlacklist: Boolean(result.removedFromBlacklist),
        word: result.word
    };
}

module.exports = {
    normalizeWord,
    normalizeVi,
    toMatchKey,
    isKnownWord,
    isDeadWord,
    isTwoWord,
    isValidManualWord,
    getRandomWord,
    getNextWords,
    getNextWordCount,
    saveKnownWord,
    getLastWord,
    checkConnect,
    syncWordsFromGoogleSheet,
    validateWord,
    dictionaryStore,
    dictApiClient,
    aiClient,
    validator
};
