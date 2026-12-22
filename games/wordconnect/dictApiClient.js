"use strict";

const DEFAULT_DICT_API_BASE_URL = "https://dict.minhqnd.com/api/v1/lookup";
const DEFAULT_DICT_API_TIMEOUT_MS = 3000;

function parseBooleanEnv(value, defaultValue = true) {
    if (value === undefined || value === null || value === "") return defaultValue;
    const normalized = String(value).trim().toLowerCase();
    if (["false", "0", "no", "off"].includes(normalized)) return false;
    if (["true", "1", "yes", "on"].includes(normalized)) return true;
    return defaultValue;
}

function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}

function hasVietnameseDefinition(payload) {
    if (!payload || typeof payload !== "object") return false;

    if (payload.error || payload.found === false || payload.exists === false || payload.ok === false) {
        return false;
    }

    const arrayHasDefinition = list => {
        if (!Array.isArray(list) || list.length === 0) return false;
        return list.some(item => {
            if (isNonEmptyString(item)) return true;
            if (!item || typeof item !== "object") return false;

            if (isNonEmptyString(item.lang) && item.lang.toLowerCase() !== "vi") {
                return false;
            }

            if (isNonEmptyString(item.lang_code) && item.lang_code.toLowerCase() !== "vi") {
                return false;
            }

            if (
                isNonEmptyString(item.definition) ||
                isNonEmptyString(item.meaning) ||
                isNonEmptyString(item.gloss) ||
                isNonEmptyString(item.explanation) ||
                isNonEmptyString(item.def) ||
                isNonEmptyString(item.text)
            ) {
                return true;
            }

            if (Array.isArray(item.definitions) && arrayHasDefinition(item.definitions)) return true;
            if (Array.isArray(item.meanings) && arrayHasDefinition(item.meanings)) return true;
            if (Array.isArray(item.senses) && arrayHasDefinition(item.senses)) return true;

            return false;
        });
    };

    if (Array.isArray(payload)) {
        return arrayHasDefinition(payload);
    }

    if (isNonEmptyString(payload.lang) && payload.lang.toLowerCase() !== "vi") {
        return false;
    }

    const directLists = [
        payload.meanings,
        payload.definitions,
        payload.entries,
        payload.senses,
        payload.results
    ];
    for (const list of directLists) {
        if (arrayHasDefinition(list)) return true;
    }

    if (
        isNonEmptyString(payload.definition) ||
        isNonEmptyString(payload.meaning) ||
        isNonEmptyString(payload.explanation)
    ) {
        return true;
    }

    // Dạng bọc trong `data` (ví dụ: { data: { meanings: [...] } } hoặc { data: [...] })
    if (payload.data && payload.data !== payload) {
        return hasVietnameseDefinition(payload.data);
    }

    return false;
}

class DictApiClient {
    constructor(options = {}) {
        this.enabled = options.enabled !== undefined
            ? Boolean(options.enabled)
            : parseBooleanEnv(process.env.ENABLE_DICT_API, true);

        this.baseUrl = (options.baseUrl || process.env.DICT_API_BASE_URL || DEFAULT_DICT_API_BASE_URL)
            .replace(/\/+$/, "");

        const envTimeout = Number.parseInt(process.env.DICT_API_TIMEOUT_MS || "", 10);
        this.timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
            ? options.timeoutMs
            : (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_DICT_API_TIMEOUT_MS);

        this.fetchImpl = options.fetchImpl || globalThis.fetch;
    }

    async lookupWord(word) {
        if (!this.enabled) {
            return { status: "DISABLED", reason: "dict_api_disabled" };
        }

        if (typeof this.fetchImpl !== "function") {
            return { status: "ERROR", reason: "fetch_unavailable" };
        }

        const encoded = encodeURIComponent(word);
        const separator = this.baseUrl.includes("?") ? "&" : "?";
        const url = `${this.baseUrl}${separator}word=${encoded}&lang=vi`;

        try {
            const response = await this.fetchImpl(url, {
                method: "GET",
                headers: {
                    Accept: "application/json"
                },
                signal: AbortSignal.timeout(this.timeoutMs)
            });

            if (response.status === 404) {
                return { status: "MISS", reason: "http_404", httpStatus: 404 };
            }

            if (!response.ok) {
                return { status: "ERROR", reason: `http_${response.status}`, httpStatus: response.status };
            }

            let data = null;
            try {
                data = await response.json();
            } catch {
                return { status: "ERROR", reason: "invalid_json", httpStatus: response.status };
            }

            if (hasVietnameseDefinition(data)) {
                return { status: "VALID", source: "api", httpStatus: response.status };
            }

            return { status: "MISS", reason: "no_vi_definition", httpStatus: response.status };
        } catch (err) {
            const isTimeout = err && (err.name === "TimeoutError" || err.name === "AbortError");
            return {
                status: "ERROR",
                reason: isTimeout ? "timeout" : `network_error:${err?.code || err?.name || "unknown"}`
            };
        }
    }
    async ping() {
        if (!this.enabled) {
            return { ok: false, status: "DISABLED", reason: "ENABLE_DICT_API=false" };
        }
        const startedAt = Date.now();
        const res = await this.lookupWord("học sinh");
        const latencyMs = Math.max(0, Date.now() - startedAt);
        if (res.status === "VALID" || res.status === "MISS") {
            return { ok: true, status: res.status, httpStatus: res.httpStatus, latencyMs };
        }
        return { ok: false, status: res.status, reason: res.reason, latencyMs };
    }
}

module.exports = {
    DictApiClient,
    hasVietnameseDefinition,
    DEFAULT_DICT_API_BASE_URL,
    DEFAULT_DICT_API_TIMEOUT_MS,
    parseBooleanEnv
};
