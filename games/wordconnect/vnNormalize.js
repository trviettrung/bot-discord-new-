"use strict";

const VN_LETTERS =
    "a-zàáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ";

const VN_SYLLABLE_RE = new RegExp(`^[${VN_LETTERS}]+$`);
const VN_TWO_WORD_RE = new RegExp(`^[${VN_LETTERS}]+ [${VN_LETTERS}]+$`);

/**
 * Chuẩn hóa vị trí dấu thanh cho âm tiết mở (-oa, -oe, -uy) từ kiểu cũ sang kiểu mới,
 * giữ nguyên quy tắc đặc biệt của phụ âm đầu `gi-` và `qu-`.
 *
 * Ví dụ:
 *   hoá -> hóa, hoà -> hòa, hoả -> hỏa, hoã -> hõa, hoạ -> họa
 *   hoè -> hòe, hoé -> óe, ...
 *   thuỷ -> thủy, tuỳ -> tùy, ...
 *   quý -> quý (giữ nguyên), qúy -> quý (sửa lại đúng)
 *   gì, giá, giữa -> giữ nguyên
 */
const OLD_TO_NEW_OA = {
    "à": "òa",
    "á": "óa",
    "ả": "ỏa",
    "ã": "õa",
    "ạ": "ọa"
};

const OLD_TO_NEW_OE = {
    "è": "òe",
    "é": "óe",
    "ẻ": "ỏe",
    "ẽ": "õe",
    "ẹ": "ọe"
};

const OLD_TO_NEW_UY = {
    "ỳ": "ùy",
    "ý": "úy",
    "ỷ": "ủy",
    "ỹ": "ũy",
    "ỵ": "ụy"
};

const MISPLACED_QUY = {
    "ù": "quỳ",
    "ú": "quý",
    "ủ": "quỷ",
    "ũ": "quỹ",
    "ụ": "quỵ"
};

const I_TO_Y_TONED = {
    "i": "y",
    "ì": "ỳ",
    "í": "ý",
    "ỉ": "ỷ",
    "ĩ": "ỹ",
    "ị": "ỵ"
};

const Y_TO_I_TONED = {
    "y": "i",
    "ỳ": "ì",
    "ý": "í",
    "ỷ": "ỉ",
    "ỹ": "ĩ",
    "ỵ": "ị"
};

function normalizeSyllableTone(syllable) {
    if (!syllable) return "";

    // Bảo vệ phụ âm đầu `gi-`: chỉ sửa các âm tiết mở oa/oe/uy nên `gi-` tự động an toàn.
    // Bảo vệ phụ âm đầu `qu-`: nếu người dùng lỡ đặt dấu lên `u` trong `quý/quỳ/...`, chuyển lại về `y`.
    if (/^q[ùúủũụ]y$/.test(syllable)) {
        return MISPLACED_QUY[syllable[1]] || syllable;
    }

    // `qu-` kết thúc bằng -uy có dấu trên y (`quý`, `quỳ`, ...) -> giữ nguyên tuyệt đối.
    if (/^qu[ỳýỷỹỵ]$/.test(syllable)) {
        return syllable;
    }

    // Chuyển `oà/oá/oả/oã/oạ` (cuối âm tiết mở) -> `òa/óa/ỏa/õa/ọa`
    const oaMatch = syllable.match(/^(.*)o([àáảãạ])$/);
    if (oaMatch) {
        return `${oaMatch[1]}${OLD_TO_NEW_OA[oaMatch[2]]}`;
    }

    // Chuyển `oè/oé/oẻ/oẽ/oẹ` (cuối âm tiết mở) -> `òe/óe/ỏe/õe/ọe`
    const oeMatch = syllable.match(/^(.*)o([èéẻẽẹ])$/);
    if (oeMatch) {
        return `${oeMatch[1]}${OLD_TO_NEW_OE[oeMatch[2]]}`;
    }

    // Chuyển `uỳ/uý/uỷ/uỹ/uỵ` (cuối âm tiết mở, không phải `qu-`) -> `ùy/úy/ủy/ũy/ụy`
    const uyMatch = syllable.match(/^(.*)u([ỳýỷỹỵ])$/);
    if (uyMatch && !uyMatch[1].endsWith("q")) {
        return `${uyMatch[1]}${OLD_TO_NEW_UY[uyMatch[2]]}`;
    }

    // Thống nhất biến thể `kì/kí/kỉ/kĩ/kị` -> `kỳ/ký/kỷ/kỹ/kỵ`
    if (/^k[ìíỉĩị]$/.test(syllable)) {
        return `k${I_TO_Y_TONED[syllable[1]]}`;
    }

    return syllable;
}

/**
 * Chuẩn hóa chuỗi tiếng Việt:
 * 1. Đưa về Unicode NFC
 * 2. Chuyển chữ thường
 * 3. Cắt khoảng trắng đầu/cuối và gộp nhiều khoảng trắng liên tiếp thành 1
 * 4. Chuẩn hóa kiểu đặt dấu cũ/mới và biến thể `kì` -> `kỳ`
 *
 * Lưu ý: KHÔNG tự xóa số hay dấu câu để tiền kiểm luật cứng phát hiện được input lỗi.
 */
function normalizeVi(text) {
    if (text === null || text === undefined) return "";

    const basic = String(text)
        .normalize("NFC")
        .toLowerCase()
        .trim()
        .replace(/\s+/g, " ");

    if (!basic) return "";

    return basic
        .split(" ")
        .map(normalizeSyllableTone)
        .join(" ");
}

/**
 * Tạo khóa so sánh chuẩn hóa dùng cho tra cứu Set / Graph và đối chiếu tiếng nối.
 * Ngoài `normalizeVi`, gộp thêm các cặp biến thể chính tả i/y thông dụng (kì/kỳ, lí/lý, mĩ/mỹ, sĩ/sỹ, tỉ/tỷ, mì/mỳ, ti/ty).
 */
function toMatchKey(text) {
    const normalized = normalizeVi(text);
    if (!normalized) return "";

    return normalized
        .split(" ")
        .map(syllable => {
            if (/^[klmst][yỳýỷỹỵ]$/.test(syllable)) {
                return `${syllable[0]}${Y_TO_I_TONED[syllable[1]]}`;
            }
            return syllable;
        })
        .join(" ");
}

function splitSyllables(text) {
    const normalized = normalizeVi(text);
    return normalized ? normalized.split(" ") : [];
}

function isVietnameseSyllable(syllable) {
    return VN_SYLLABLE_RE.test(syllable);
}

/**
 * Kiểm tra chuỗi (sau normalizeVi) có đúng 2 tiếng tiếng Việt chỉ chứa chữ cái hay không.
 */
function isValidVietnameseTwoWord(text) {
    const normalized = normalizeVi(text);
    return VN_TWO_WORD_RE.test(normalized);
}

function getFirstSyllable(text) {
    const parts = splitSyllables(text);
    return parts.length > 0 ? parts[0] : "";
}

function getLastSyllable(text) {
    const parts = splitSyllables(text);
    return parts.length > 0 ? parts[parts.length - 1] : "";
}

function hasValidConnect(currentWord, nextWord) {
    if (!currentWord) return true;
    if (!isValidVietnameseTwoWord(nextWord)) return false;
    return toMatchKey(getFirstSyllable(nextWord)) === toMatchKey(getLastSyllable(currentWord));
}

module.exports = {
    VN_LETTERS,
    VN_SYLLABLE_RE,
    VN_TWO_WORD_RE,
    normalizeSyllableTone,
    normalizeVi,
    toMatchKey,
    splitSyllables,
    isVietnameseSyllable,
    isValidVietnameseTwoWord,
    getFirstSyllable,
    getLastSyllable,
    hasValidConnect
};
