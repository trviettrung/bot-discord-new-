"use strict";

/**
 * playerStore.js — Lớp tương thích chuyển tiếp toàn bộ về Google Sheets (services/userStatsService.js).
 * Không còn lưu hoặc quản lý điểm cục bộ bằng JSON.
 */

const userStatsService = require("../../services/userStatsService");

module.exports = {
    HINT_COOLDOWN_SECONDS: userStatsService.HINT_COOLDOWN_SECONDS,
    HINT_TOP_LIMIT: userStatsService.HINT_TOP_LIMIT,
    getWordPoints: userStatsService.getWordPoints,
    generateGameId: userStatsService.generateGameId,
    addScore: userStatsService.addScore,
    getLeaderboard: userStatsService.getTopNoiTu,
    getHintStatus: userStatsService.getHintStatus,
    recordHint: userStatsService.recordHint
};
