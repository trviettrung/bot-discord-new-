"use strict";

const {
    normalizeVi,
    toMatchKey,
    isValidVietnameseTwoWord,
    hasValidConnect
} = require("./vnNormalize");
const { parseBooleanEnv } = require("./dictApiClient");

/**
 * Bộ kiểm duyệt từ nối 3 tầng độc lập:
 *   Tiền kiểm (hard_rule) -> Tầng 1 (RAM) -> Tầng 2 (Dict API) -> Tầng 3 (AI fallback)
 */
class WordValidator {
    constructor(options = {}) {
        this.store = options.store;
        this.dictApiClient = options.dictApiClient;
        this.aiClient = options.aiClient;
        this.logger = options.logger || console;
        this.onAiDecision = typeof options.onAiDecision === "function" ? options.onAiDecision : null;

        this.enforceConsecutiveTurn = options.enforceConsecutiveTurn !== undefined
            ? Boolean(options.enforceConsecutiveTurn)
            : parseBooleanEnv(process.env.ENFORCE_CONSECUTIVE_TURN, true);
    }

    _logResult(result) {
        const safeWord = String(result.word || "").replace(/[\r\n\t]+/g, " ");
        this.logger.log(
            `[wordconnect] word="${safeWord}" tier=${result.tier} status=${result.status} reason=${result.reason || "-"} latency=${result.latencyMs}ms`
        );
    }

    _buildResult(startedAt, payload) {
        const result = {
            ...payload,
            latencyMs: Math.max(0, Date.now() - startedAt)
        };
        this._logResult(result);
        return result;
    }

    /**
     * @param {string} rawInput - Từ/cụm từ người chơi gửi
     * @param {object} context
     * @param {string|null} [context.currentWord] - Từ hiện tại của ván (nếu đang giữa ván)
     * @param {string[]} [context.usedWords] - Lịch sử các từ đã dùng trong ván hiện tại
     * @param {string|null} [context.lastPlayer] - ID người chơi gửi lượt hợp lệ gần nhất
     * @param {string|null} [context.authorId] - ID người gửi hiện tại
     * @param {boolean} [context.enforceConsecutiveTurn] - Ghi đè cấu hình chặn 2 lượt liên tiếp
     * @param {boolean} [context.skipHardRules] - Dùng cho /checkword kiểm tra nghĩa thuần túy
     * @param {boolean} [context.dryRun] - Nếu true, không ghi kết quả API/AI vào cache/blacklist
     */
    async validateWord(rawInput, context = {}) {
        const startedAt = Date.now();
        const word = normalizeVi(rawInput);
        const matchKey = toMatchKey(word);

        const enforceConsecutive = context.enforceConsecutiveTurn !== undefined
            ? Boolean(context.enforceConsecutiveTurn)
            : this.enforceConsecutiveTurn;

        /*
        ================================
        TIỀN KIỂM: LUẬT CỨNG (hard_rule)
        ================================
        */
        if (!word || !isValidVietnameseTwoWord(word)) {
            return this._buildResult(startedAt, {
                status: "INVALID",
                tier: "hard_rule",
                source: "hard_rule",
                reason: "invalid_format",
                word
            });
        }

        if (!context.skipHardRules) {
            if (
                enforceConsecutive &&
                context.lastPlayer &&
                context.authorId &&
                context.lastPlayer === context.authorId
            ) {
                return this._buildResult(startedAt, {
                    status: "INVALID",
                    tier: "hard_rule",
                    source: "hard_rule",
                    reason: "consecutive_turn",
                    word
                });
            }

            if (context.currentWord && !hasValidConnect(context.currentWord, word)) {
                return this._buildResult(startedAt, {
                    status: "INVALID",
                    tier: "hard_rule",
                    source: "hard_rule",
                    reason: "wrong_connect",
                    word
                });
            }

            if (Array.isArray(context.usedWords) && context.usedWords.length > 0) {
                const usedSet = new Set(context.usedWords.map(toMatchKey));
                if (usedSet.has(matchKey)) {
                    return this._buildResult(startedAt, {
                        status: "INVALID",
                        tier: "hard_rule",
                        source: "hard_rule",
                        reason: "repeat_word",
                        word
                    });
                }
            }
        }

        /*
        ================================
        TẦNG 1: TRA TỪ ĐIỂN RAM (O(1))
        ================================
        */
        const ramResult = this.store.lookup(word);
        if (ramResult.status === "VALID") {
            return this._buildResult(startedAt, {
                status: "VALID",
                tier: "ram",
                source: ramResult.source,
                origin: ramResult.origin,
                reason: ramResult.source,
                word: ramResult.word
            });
        }

        if (ramResult.status === "INVALID") {
            return this._buildResult(startedAt, {
                status: "INVALID",
                tier: "ram",
                source: "cache_invalid",
                origin: ramResult.origin,
                reason: "blacklisted",
                word: ramResult.word
            });
        }

        /*
        ================================
        TẦNG 2: TRA API TỪ ĐIỂN ONLINE
        ================================
        */
        if (this.dictApiClient) {
            const apiResult = await this.dictApiClient.lookupWord(word);
            if (apiResult.status === "VALID") {
                if (!context.dryRun) {
                    await this.store.addValidWord(word, "api");
                }
                return this._buildResult(startedAt, {
                    status: "VALID",
                    tier: "dict_api",
                    source: "api",
                    reason: "api_verified",
                    word
                });
            }
            // 404 / không có định nghĩa / timeout / lỗi mạng -> KHÔNG ghi blacklist, chuyển Tầng 3
        }

        /*
        ================================
        TẦNG 3: AI KIỂM DUYỆT "MỀM" + CACHE
        ================================
        */
        if (this.aiClient) {
            const aiResult = await this.aiClient.judgeWord(word);
            if (aiResult.status === "VALID") {
                if (!context.dryRun) {
                    await this.store.addValidWord(word, "ai");
                    if (this.onAiDecision) {
                        Promise.resolve(
                            this.onAiDecision({
                                word,
                                status: "VALID",
                                provider: aiResult.provider,
                                model: aiResult.model
                            })
                        ).catch(err => {
                            this.logger.error(`[validator] onAiDecision error:`, err?.message || err);
                        });
                    }
                }
                return this._buildResult(startedAt, {
                    status: "VALID",
                    tier: `ai:${aiResult.provider}`,
                    source: "ai",
                    provider: aiResult.provider,
                    reason: "ai_valid",
                    word
                });
            }

            if (aiResult.status === "INVALID") {
                if (!context.dryRun) {
                    await this.store.addInvalidWord(word, "ai");
                    if (this.onAiDecision) {
                        Promise.resolve(
                            this.onAiDecision({
                                word,
                                status: "INVALID",
                                provider: aiResult.provider,
                                model: aiResult.model
                            })
                        ).catch(err => {
                            this.logger.error(`[validator] onAiDecision error:`, err?.message || err);
                        });
                    }
                }
                return this._buildResult(startedAt, {
                    status: "INVALID",
                    tier: `ai:${aiResult.provider}`,
                    source: "ai",
                    provider: aiResult.provider,
                    reason: "ai_invalid",
                    word
                });
            }

            // Mọi provider AI đều lỗi / 429 / timeout / output rác -> UNKNOWN, KHÔNG ghi cache/blacklist!
            return this._buildResult(startedAt, {
                status: "UNKNOWN",
                tier: "ai:none",
                source: "unknown",
                reason: "all_providers_failed",
                errors: aiResult.errors || [],
                word
            });
        }

        return this._buildResult(startedAt, {
            status: "UNKNOWN",
            tier: "ai:none",
            source: "unknown",
            reason: "no_ai_client",
            word
        });
    }
}

module.exports = {
    WordValidator
};
