"use strict";

const fs = require("fs");
const path = require("path");
const googleSheets = require("./googleSheets");

const rootDir = path.join(__dirname, "..");
const legacyPlayersDir = path.join(rootDir, "data", "wordconnect-players");
const migrationMarkerFile = path.join(rootDir, "data", "wordconnect-players-migrated.json");

const HINT_TOP_LIMIT = 100;
const configuredHintCooldownSeconds = Number.parseInt(
    process.env.WORDCONNECT_HINT_COOLDOWN_SECONDS || "60",
    10
);
const HINT_COOLDOWN_SECONDS =
    Number.isFinite(configuredHintCooldownSeconds) && configuredHintCooldownSeconds > 0
        ? configuredHintCooldownSeconds
        : 60;

// Nối Từ (noitu_points, noitu_wins): dùng chung TOÀN BỘ server (guild_id = "GLOBAL")
// Voice (voice_seconds): tách RIÊNG theo từng server (guild_id)
const GLOBAL_GUILD_ID = googleSheets.GLOBAL_GUILD_ID || "GLOBAL";
const noituCache = new Map(); // userId -> { userId, displayName, noituPoints, noituWins }
const voiceCache = new Map(); // guildId -> Map<userId, { guildId, userId, displayName, voiceSeconds }>
const hintCooldowns = new Map(); // userId -> { hintsUsed, lastHintAt }
const awardedWinGames = new Set(); // `${guildId}:${gameId}`

let syncPromise = null;
let hasSynced = false;

function getUserId(user) {
    return String(typeof user === "string" ? user : user?.id || "").trim();
}

function getDisplayName(user) {
    if (!user || typeof user === "string") return "";
    return String(user.displayName || user.globalName || user.username || "").trim();
}

function ensureUserRecord(_guildId, user) {
    const uId = getUserId(user);

    if (!noituCache.has(uId)) {
        noituCache.set(uId, {
            guildId: GLOBAL_GUILD_ID,
            userId: uId,
            displayName: getDisplayName(user),
            noituPoints: 0,
            noituWins: 0
        });
    } else {
        const displayName = getDisplayName(user);
        if (displayName) {
            noituCache.get(uId).displayName = displayName;
        }
    }

    return noituCache.get(uId);
}

function ensureVoiceRecord(guildId, userId, displayName = "") {
    const gId = String(guildId || "").trim();
    const uId = String(userId || "").trim();
    if (!voiceCache.has(gId)) {
        voiceCache.set(gId, new Map());
    }
    const guildMap = voiceCache.get(gId);
    if (!guildMap.has(uId)) {
        guildMap.set(uId, {
            guildId: gId,
            userId: uId,
            displayName: String(displayName || "").trim(),
            voiceSeconds: 0
        });
    } else if (displayName) {
        guildMap.get(uId).displayName = String(displayName).trim();
    }
    return guildMap.get(uId);
}

function replaceNoiTuCache(users) {
    noituCache.clear();
    for (const user of users) {
        const uId = String(user?.userId || "").trim();
        if (!uId) continue;
        noituCache.set(uId, {
            guildId: GLOBAL_GUILD_ID,
            userId: uId,
            displayName: String(user.displayName || "").trim(),
            noituPoints: Number(user.noituPoints) || 0,
            noituWins: Number(user.noituWins) || 0
        });
    }
}

function replaceVoiceGuildCache(guildId, users) {
    const gId = String(guildId || "").trim();
    const guildMap = new Map();
    for (const user of users) {
        const uId = String(user?.userId || "").trim();
        if (!uId) continue;
        guildMap.set(uId, {
            guildId: gId,
            userId: uId,
            displayName: String(user.displayName || "").trim(),
            voiceSeconds: Number(user.voiceSeconds) || 0
        });
    }
    voiceCache.set(gId, guildMap);
}

function replaceAllCaches(users) {
    noituCache.clear();
    voiceCache.clear();

    for (const user of users) {
        const uId = String(user?.userId || "").trim();
        const gId = String(user?.guildId || GLOBAL_GUILD_ID).trim() || GLOBAL_GUILD_ID;
        if (!uId) continue;

        // Nối Từ: cộng gộp theo user_id (toàn bộ server)
        const nRec = ensureUserRecord(GLOBAL_GUILD_ID, {
            id: uId,
            displayName: gId === GLOBAL_GUILD_ID || !noituCache.get(uId)?.displayName ? user.displayName : ""
        });
        nRec.noituPoints += Number(user.noituPoints) || 0;
        nRec.noituWins += Number(user.noituWins) || 0;

        // Voice: tách riêng theo từng guild_id (bỏ qua dòng GLOBAL)
        if (gId !== GLOBAL_GUILD_ID) {
            const vRec = ensureVoiceRecord(gId, uId, user.displayName);
            vRec.voiceSeconds += Number(user.voiceSeconds) || 0;
        }
    }
}

function getWordPoints(nextWordCount) {
    return Math.max(12 - nextWordCount, 2);
}

function generateGameId(guildId) {
    const rand = Math.random().toString(36).slice(2, 8);
    return `${String(guildId).trim()}-${Date.now()}-${rand}`;
}

async function syncUsersFromGoogleSheet({ force = false } = {}) {
    if (syncPromise && !force) return syncPromise;

    syncPromise = (async () => {
        try {
            console.log("⏳ Đang đồng bộ dữ liệu người chơi từ Google Sheet (tab Users)...");
            const users = await googleSheets.getAllUsersFromSheet();
            replaceAllCaches(users);
            // Gộp lại các delta đang chờ flush (nếu có) để không mất điểm/giây voice trong RAM
            const pendingList = typeof googleSheets.getPendingUserDeltas === "function"
                ? googleSheets.getPendingUserDeltas()
                : [];
            for (const delta of pendingList) {
                const pointsDelta = Number(delta.pointsDelta) || 0;
                const winsDelta = Number(delta.winsDelta) || 0;
                const voiceDelta = Math.max(0, Number(delta.voiceSecondsDelta) || 0);

                if (pointsDelta !== 0 || winsDelta !== 0) {
                    const entry = ensureUserRecord(GLOBAL_GUILD_ID, {
                        id: delta.userId,
                        displayName: delta.displayName
                    });
                    entry.noituPoints += pointsDelta;
                    entry.noituWins = Math.max(0, entry.noituWins + winsDelta);
                }

                if (voiceDelta > 0 && delta.guildId && delta.guildId !== GLOBAL_GUILD_ID) {
                    const vEntry = ensureVoiceRecord(delta.guildId, delta.userId, delta.displayName);
                    vEntry.voiceSeconds += voiceDelta;
                }
            }
            hasSynced = true;
            console.log(`✅ Đồng bộ thành công ${users.length} người chơi từ tab Users.`);
            return users;
        } catch (err) {
            console.error("⚠️ Lỗi đồng bộ tab Users từ Google Sheet:", err.message || err);
            return [];
        } finally {
            syncPromise = null;
        }
    })();

    return syncPromise;
}

async function ensureSynced() {
    if (hasSynced) return;
    await syncUsersFromGoogleSheet();
}

function readMigrationMarker() {
    try {
        if (!fs.existsSync(migrationMarkerFile)) return new Set();
        const raw = JSON.parse(fs.readFileSync(migrationMarkerFile, "utf8"));
        const list = Array.isArray(raw?.migratedKeys) ? raw.migratedKeys : [];
        return new Set(list.map(String));
    } catch {
        return new Set();
    }
}

async function writeMigrationMarker(keysSet) {
    await fs.promises.mkdir(path.dirname(migrationMarkerFile), { recursive: true });
    const tmpFile = `${migrationMarkerFile}.tmp`;
    const payload = {
        updatedAt: new Date().toISOString(),
        migratedKeys: Array.from(keysSet).sort()
    };
    await fs.promises.writeFile(tmpFile, JSON.stringify(payload, null, 2), "utf8");
    await fs.promises.rename(tmpFile, migrationMarkerFile);
}

/**
 * Chuyển đổi an toàn dữ liệu điểm cũ từ data/wordconnect-players/*.json sang tab Users.
 * - Không xóa dữ liệu cũ.
 * - Không cộng trùng khi chạy lại nhiều lần.
 * - Chỉ ghi marker sau khi Google Sheets xác nhận ghi thành công.
 */
async function migrateLegacyPlayerScores() {
    if (!fs.existsSync(legacyPlayersDir)) {
        return { migrated: 0, skipped: 0 };
    }

    const files = fs
        .readdirSync(legacyPlayersDir)
        .filter(file => file.endsWith(".json"));

    if (files.length === 0) {
        return { migrated: 0, skipped: 0 };
    }

    let existingUsers;
    try {
        existingUsers = await googleSheets.getAllUsersFromSheet();
    } catch (err) {
        console.warn("⚠️ Chưa thể đọc tab Users để chuyển đổi dữ liệu điểm cũ:", err.message || err);
        return { migrated: 0, skipped: 0, error: err };
    }

    const existingMap = new Map();
    for (const u of existingUsers) {
        existingMap.set(u.userId, u);
    }

    const migratedKeys = readMigrationMarker();
    const newlyMigratedKeys = [];
    let skipped = 0;

    for (const file of files) {
        const guildId = path.basename(file, ".json").trim();
        if (!guildId) continue;

        let parsed;
        try {
            parsed = JSON.parse(fs.readFileSync(path.join(legacyPlayersDir, file), "utf8"));
        } catch (err) {
            console.warn(`⚠️ Không đọc được file điểm cũ ${file}:`, err.message || err);
            continue;
        }

        const players = parsed?.players;
        if (!players || typeof players !== "object") continue;

        for (const [userIdRaw, record] of Object.entries(players)) {
            const userId = String(userIdRaw || "").trim();
            if (!userId || !record || typeof record !== "object") continue;

            const legacyPoints = Number.parseInt(String(record.score ?? 0), 10) || 0;
            const legacyWins = Math.max(0, Number.parseInt(String(record.deadWins ?? 0), 10) || 0);
            const displayName = String(record.displayName || "").trim();
            const key = `${guildId}:${userId}`;

            if (legacyPoints === 0 && legacyWins === 0) {
                migratedKeys.add(key);
                skipped++;
                continue;
            }

            if (migratedKeys.has(key)) {
                skipped++;
                continue;
            }

            const existing = existingMap.get(userId);
            // Nếu chưa từng có marker và user đã có điểm/thắng trên Sheet thì bỏ qua để tránh cộng trùng
            if (existing && (existing.noituPoints !== 0 || existing.noituWins !== 0) && migratedKeys.size === 0) {
                migratedKeys.add(key);
                skipped++;
                continue;
            }

            const entry = ensureUserRecord("GLOBAL", { id: userId, displayName });
            entry.noituPoints += legacyPoints;
            entry.noituWins += legacyWins;
            if (displayName) entry.displayName = displayName;

            googleSheets.queueUserDelta({
                guildId: "GLOBAL",
                userId,
                displayName,
                pointsDelta: legacyPoints,
                winsDelta: legacyWins,
                voiceSecondsDelta: 0
            });

            newlyMigratedKeys.push(key);
        }
    }

    if (newlyMigratedKeys.length === 0) {
        if (migratedKeys.size > 0) {
            await writeMigrationMarker(migratedKeys).catch(() => {});
        }
        return { migrated: 0, skipped };
    }

    const flushResult = await googleSheets.flushAllPendingUpdates();
    if (flushResult?.users?.error) {
        console.warn("⚠️ Chưa đánh dấu migration vì ghi tab Users gặp lỗi. Sẽ thử lại ở lần khởi động sau.");
        return { migrated: 0, skipped, error: flushResult.users.error };
    }

    for (const key of newlyMigratedKeys) {
        migratedKeys.add(key);
    }
    await writeMigrationMarker(migratedKeys);
    await syncUsersFromGoogleSheet({ force: true });

    console.log(`✅ Đã chuyển đổi an toàn ${newlyMigratedKeys.length} người chơi từ JSON cũ sang Google Sheet tab Users (bỏ qua ${skipped} bản ghi đã tồn tại/0 điểm).`);
    return { migrated: newlyMigratedKeys.length, skipped };
}

async function addScore(guildId, user, amount, reason, options = {}) {
    await ensureSynced();

    const gId = String(guildId || "").trim();
    const uId = getUserId(user);
    const displayName = getDisplayName(user);
    const deltaPoints = Number.parseInt(String(amount ?? 0), 10) || 0;
    const gameId = String(options.gameId || "").trim();

    const entry = ensureUserRecord(gId, user);
    let deltaWins = 0;

    if (reason === "dead_win") {
        if (gameId) {
            const winKey = `${gId}:${gameId}`;
            if (awardedWinGames.has(winKey)) {
                console.warn(`⚠️ Bỏ qua cộng thắng trùng lặp cho trận ${winKey}`);
                return {
                    score: entry.noituPoints,
                    wins: entry.noituWins,
                    delta: 0,
                    duplicateWin: true,
                    player: entry
                };
            }
            awardedWinGames.add(winKey);
        }
        deltaWins = 1;
    }

    entry.noituPoints += deltaPoints;
    entry.noituWins += deltaWins;

    googleSheets.queueUserDelta({
        guildId: gId,
        userId: uId,
        displayName,
        pointsDelta: deltaPoints,
        winsDelta: deltaWins,
        voiceSecondsDelta: 0
    });

    if (reason === "dead_win") {
        googleSheets.queueWordGameHistory({
            guildId: gId,
            userId: uId,
            gameId: gameId || generateGameId(gId),
            points: deltaPoints,
            result: "win",
            timestamp: new Date().toISOString()
        });
    }

    return {
        score: entry.noituPoints,
        wins: entry.noituWins,
        delta: deltaPoints,
        player: {
            ...entry,
            score: entry.noituPoints,
            deadWins: entry.noituWins
        }
    };
}

function addVoiceSeconds(guildId, userId, durationSeconds, displayName = "", sessionInfo = null) {
    const gId = String(guildId || "").trim();
    const uId = String(userId || "").trim();
    const seconds = Math.max(0, Math.floor(Number(durationSeconds) || 0));
    if (!gId || gId === GLOBAL_GUILD_ID || !uId || seconds <= 0) return false;

    const entry = ensureVoiceRecord(gId, uId, displayName);
    entry.voiceSeconds += seconds;

    googleSheets.queueUserDelta({
        guildId: gId,
        userId: uId,
        displayName,
        pointsDelta: 0,
        winsDelta: 0,
        voiceSecondsDelta: seconds
    });

    if (sessionInfo && sessionInfo.channelId) {
        googleSheets.queueVoiceSession({
            userId: uId,
            guildId: gId,
            channelId: sessionInfo.channelId,
            joinTime: sessionInfo.joinTime,
            leaveTime: sessionInfo.leaveTime,
            durationSeconds: seconds
        });
    }

    return true;
}

async function getNoiTuLeaderboard(limit = 10, callerUserId = null) {
    const safeLimit = typeof limit === "number" ? limit : 10;
    const readFn = typeof googleSheets.getGlobalNoiTuUsers === "function"
        ? () => googleSheets.getGlobalNoiTuUsers({ flushFirst: true })
        : () => googleSheets.getAllUsersGlobal({ flushFirst: true });

    const users = await readFn();
    replaceNoiTuCache(users);

    const ranked = users
        .filter(u => u.noituPoints > 0)
        .sort((a, b) => {
            if (b.noituPoints !== a.noituPoints) return b.noituPoints - a.noituPoints;
            return b.noituWins - a.noituWins;
        })
        .map((u, index) => ({
            rank: index + 1,
            userId: u.userId,
            guildId: GLOBAL_GUILD_ID,
            displayName: u.displayName,
            noituPoints: u.noituPoints,
            noituWins: u.noituWins,
            score: u.noituPoints,
            deadWins: u.noituWins
        }));

    const callerId = callerUserId ? String(callerUserId).trim() : null;
    const callerEntry = callerId ? ranked.find(u => u.userId === callerId) || null : null;

    return {
        topList: ranked.slice(0, safeLimit),
        callerEntry
    };
}

async function getTopNoiTu(limit = 10) {
    const { topList } = await getNoiTuLeaderboard(limit);
    return topList;
}

async function getVoiceLeaderboard(guildId, limit = 10, callerUserId = null) {
    const gId = String(guildId || "").trim();
    const safeLimit = typeof limit === "number" ? limit : 10;
    const users = await googleSheets.getUsersByGuild(gId, { flushFirst: true });
    replaceVoiceGuildCache(gId, users);

    const ranked = users
        .filter(u => u.voiceSeconds > 0)
        .sort((a, b) => b.voiceSeconds - a.voiceSeconds)
        .map((u, index) => ({
            rank: index + 1,
            userId: u.userId,
            guildId: gId,
            displayName: u.displayName,
            voiceSeconds: u.voiceSeconds
        }));

    const callerId = callerUserId ? String(callerUserId).trim() : null;
    const callerEntry = callerId ? ranked.find(u => u.userId === callerId) || null : null;

    return {
        topList: ranked.slice(0, safeLimit),
        callerEntry
    };
}

async function getTopVoice(guildId, limit = 10) {
    const { topList } = await getVoiceLeaderboard(guildId, limit);
    return topList;
}

function getCachedLeaderboard(_guildId, limit = HINT_TOP_LIMIT) {
    return Array.from(noituCache.values())
        .filter(u => u.noituPoints > 0)
        .sort((a, b) => b.noituPoints - a.noituPoints)
        .slice(0, limit)
        .map((u, index) => ({
            rank: index + 1,
            userId: u.userId,
            displayName: u.displayName,
            score: u.noituPoints,
            deadWins: u.noituWins
        }));
}

function getHintStatus(guildId, user) {
    const uId = getUserId(user);
    const ranked = getCachedLeaderboard(guildId, HINT_TOP_LIMIT).find(p => p.userId === uId);
    if (ranked) {
        return {
            canUse: true,
            topPlayer: true,
            remainingSeconds: 0
        };
    }

    const key = `${String(guildId).trim()}:${uId}`;
    const state = hintCooldowns.get(key) || { hintsUsed: 0, lastHintAt: 0 };
    const elapsedSeconds = Math.floor((Date.now() - state.lastHintAt) / 1000);
    const remainingSeconds = Math.max(HINT_COOLDOWN_SECONDS - elapsedSeconds, 0);

    return {
        canUse: remainingSeconds <= 0,
        topPlayer: false,
        remainingSeconds
    };
}

function recordHint(guildId, user) {
    const uId = getUserId(user);
    const key = `${String(guildId).trim()}:${uId}`;
    const state = hintCooldowns.get(key) || { hintsUsed: 0, lastHintAt: 0 };
    state.hintsUsed += 1;
    state.lastHintAt = Date.now();
    hintCooldowns.set(key, state);
    return state;
}

module.exports = {
    HINT_COOLDOWN_SECONDS,
    HINT_TOP_LIMIT,
    getWordPoints,
    generateGameId,
    syncUsersFromGoogleSheet,
    migrateLegacyPlayerScores,
    addScore,
    addVoiceSeconds,
    getNoiTuLeaderboard,
    getVoiceLeaderboard,
    getTopNoiTu,
    getTopVoice,
    getCachedLeaderboard,
    getHintStatus,
    recordHint
};
