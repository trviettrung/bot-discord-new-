"use strict";

const DEFAULT_AI_TIMEOUT_MS = 6000;

const DEFAULT_SYSTEM_PROMPT = [
    "Bạn là trọng tài trò chơi nối từ tiếng Việt (mỗi lượt đúng 2 tiếng). Chỉ trả về đúng 1 nhãn duy nhất: `VALID` hoặc `INVALID`, không giải thích thêm.",
    "- `VALID`: từ ghép, từ láy, danh từ riêng/thuật ngữ phổ biến hoặc cụm từ cố định có nghĩa tự nhiên trong tiếng Việt (ví dụ: \"ngừa thai\", \"học sinh\").",
    "- `INVALID`: cụm bịa đặt, vô nghĩa, sai chính tả hoặc ghép tự do hai tiếng rời rạc không thành một đơn vị có nghĩa."
].join("\n");

const STRICTNESS_NOTES = {
    strict: "Áp dụng tiêu chí chặt chẽ: chỉ chấp nhận từ/cụm từ chuẩn xác, phổ biến trong tiếng Việt.",
    balanced: "",
    lenient: "Áp dụng tiêu chí thoáng hơn: chấp nhận thêm từ khẩu ngữ, từ lóng phổ biến hoặc cụm từ quen thuộc tự nhiên trong giao tiếp."
};

function buildSystemPrompt(env = process.env) {
    const base = (env.AI_SYSTEM_PROMPT || "").trim() || DEFAULT_SYSTEM_PROMPT;
    const strictness = (env.AI_STRICTNESS || "balanced").trim().toLowerCase();
    const note = STRICTNESS_NOTES[strictness] || "";
    return note ? `${base}\n${note}` : base;
}

function buildDefaultProviders(env = process.env) {
    const byName = {
        gemini: {
            name: "gemini",
            apiKey: (env.GEMINI_API_KEY || "").trim(),
            baseUrl: (env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta/openai/").trim(),
            model: (env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim()
        },
        groq: {
            name: "groq",
            apiKey: (env.GROQ_API_KEY || "").trim(),
            baseUrl: (env.GROQ_BASE_URL || "https://api.groq.com/openai/v1").trim(),
            model: (env.GROQ_MODEL || "qwen/qwen3.8-27b").trim()
        }
    };

    const orderRaw = (env.AI_PROVIDERS_ORDER || "gemini,groq")
        .split(",")
        .map(s => s.trim().toLowerCase())
        .filter(Boolean);

    const ordered = [];
    const seen = new Set();
    for (const name of orderRaw) {
        if (byName[name] && !seen.has(name)) {
            seen.add(name);
            ordered.push(byName[name]);
        }
    }

    for (const [name, cfg] of Object.entries(byName)) {
        if (!seen.has(name)) {
            ordered.push(cfg);
        }
    }

    return ordered;
}

/**
 * Parse kết quả AI chặt chẽ:
 * - Strip khoảng trắng + uppercase
 * - Kiểm tra INVALID trước VALID để tránh substring nhầm
 * - Chỉ chấp nhận khớp chính xác nhãn `INVALID` hoặc `VALID`
 */
function parseAiVerdict(rawText) {
    if (typeof rawText !== "string") return null;
    const cleaned = rawText.trim().toUpperCase();

    if (cleaned === "INVALID") return "INVALID";
    if (cleaned === "VALID") return "VALID";

    return null;
}

function normalizeChatCompletionsUrl(baseUrl) {
    const trimmed = String(baseUrl || "").replace(/\/+$/, "");
    if (trimmed.endsWith("/chat/completions")) return trimmed;
    return `${trimmed}/chat/completions`;
}

class AiFallbackClient {
    constructor(options = {}) {
        const env = options.env || process.env;
        this.providers = Array.isArray(options.providers)
            ? options.providers
            : buildDefaultProviders(env);

        this.systemPrompt = options.systemPrompt || buildSystemPrompt(env);

        const envTimeout = Number.parseInt(env.AI_TIMEOUT_MS || "", 10);
        this.timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
            ? options.timeoutMs
            : (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_AI_TIMEOUT_MS);

        this.fetchImpl = options.fetchImpl || globalThis.fetch;
        this.logger = options.logger || console;
    }

    /**
     * Gọi một provider OpenAI-compatible.
     * BẮT BUỘC:
     *  - KHÔNG truyền các tham số đã deprecated (`temperature`, `top_p`, `top_k`)
     *  - KHÔNG prefill lượt `assistant`/`model` ở cuối request
     */
    async _callProvider(provider, word) {
        const url = normalizeChatCompletionsUrl(provider.baseUrl);
        const body = {
            model: provider.model,
            messages: [
                { role: "system", content: this.systemPrompt },
                { role: "user", content: `Cụm từ cần kiểm tra: "${word}"` }
            ]
        };

        const headers = {
            "Content-Type": "application/json",
            Authorization: `Bearer ${provider.apiKey}`
        };

        const response = await this.fetchImpl(url, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(this.timeoutMs)
        });

        if (!response.ok) {
            throw Object.assign(new Error(`HTTP ${response.status}`), {
                code: `http_${response.status}`,
                httpStatus: response.status
            });
        }

        let payload = null;
        try {
            payload = await response.json();
        } catch {
            throw Object.assign(new Error("Invalid JSON response"), { code: "invalid_json" });
        }

        const content = payload?.choices?.[0]?.message?.content;
        const text = typeof content === "string"
            ? content
            : Array.isArray(content)
                ? content.map(part => (typeof part === "string" ? part : part?.text || "")).join("")
                : "";

        const verdict = parseAiVerdict(text);
        if (!verdict) {
            throw Object.assign(new Error(`Unparseable AI output`), {
                code: "invalid_output",
                rawLength: text.length
            });
        }

        return verdict;
    }

    async judgeWord(word) {
        if (typeof this.fetchImpl !== "function") {
            return {
                status: "UNKNOWN",
                provider: null,
                errors: [{ provider: "runtime", code: "fetch_unavailable" }]
            };
        }

        const errors = [];

        for (const provider of this.providers) {
            if (!provider || !provider.apiKey || !provider.baseUrl || !provider.model) {
                errors.push({
                    provider: provider?.name || "unknown",
                    code: "missing_config"
                });
                continue;
            }

            try {
                const verdict = await this._callProvider(provider, word);
                return {
                    status: verdict,
                    provider: provider.name,
                    model: provider.model,
                    errors
                };
            } catch (err) {
                const isTimeout = err && (err.name === "TimeoutError" || err.name === "AbortError");
                const code = isTimeout
                    ? "timeout"
                    : (err?.code || `network_error:${err?.name || "unknown"}`);

                errors.push({
                    provider: provider.name,
                    code
                });

                this.logger.warn(
                    `[aiClient] provider=${provider.name} model=${provider.model} failed code=${code}`
                );
            }
        }

        return {
            status: "UNKNOWN",
            provider: null,
            errors
        };
    }
    /**
     * Kiểm tra kết nối API nhẹ (không tốn token sinh văn bản) bằng endpoint GET /models.
     * Tuyệt đối không log API key.
     */
    async checkConnections() {
        if (typeof this.fetchImpl !== "function") {
            return this.providers.map(p => ({
                name: p?.name || "unknown",
                model: p?.model || "",
                ok: false,
                reason: "fetch_unavailable",
                latencyMs: 0
            }));
        }

        const results = await Promise.all(
            this.providers.map(async provider => {
                if (!provider || !provider.apiKey || !provider.baseUrl || !provider.model) {
                    return {
                        name: provider?.name || "unknown",
                        model: provider?.model || "",
                        ok: false,
                        reason: "missing_config",
                        latencyMs: 0
                    };
                }

                const startedAt = Date.now();
                const modelsUrl = `${String(provider.baseUrl).replace(/\/+$/, "")}/models`;

                try {
                    const response = await this.fetchImpl(modelsUrl, {
                        method: "GET",
                        headers: {
                            Authorization: `Bearer ${provider.apiKey}`
                        },
                        signal: AbortSignal.timeout(this.timeoutMs)
                    });

                    const latencyMs = Math.max(0, Date.now() - startedAt);

                    if (!response.ok) {
                        return {
                            name: provider.name,
                            model: provider.model,
                            ok: false,
                            httpStatus: response.status,
                            reason: `http_${response.status}`,
                            latencyMs
                        };
                    }

                    let modelFound = true;
                    try {
                        const data = await response.json();
                        if (Array.isArray(data?.data) && data.data.length > 0) {
                            modelFound = data.data.some(
                                m => m?.id === provider.model || m?.id === `models/${provider.model}`
                            );
                        }
                    } catch {
                        // Vẫn xem là kết nối OK nếu endpoint trả 200
                    }

                    return {
                        name: provider.name,
                        model: provider.model,
                        ok: modelFound,
                        httpStatus: response.status,
                        reason: modelFound ? "ok" : "model_not_found",
                        latencyMs
                    };
                } catch (err) {
                    const isTimeout = err && (err.name === "TimeoutError" || err.name === "AbortError");
                    return {
                        name: provider.name,
                        model: provider.model,
                        ok: false,
                        reason: isTimeout ? "timeout" : `network_error:${err?.code || err?.name || "unknown"}`,
                        latencyMs: Math.max(0, Date.now() - startedAt)
                    };
                }
            })
        );

        return results;
    }
}

module.exports = {
    AiFallbackClient,
    DEFAULT_SYSTEM_PROMPT,
    DEFAULT_AI_TIMEOUT_MS,
    buildSystemPrompt,
    buildDefaultProviders,
    parseAiVerdict,
    normalizeChatCompletionsUrl
};
