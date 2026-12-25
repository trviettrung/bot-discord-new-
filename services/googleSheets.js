require("dotenv").config();
const path = require("path");
const fs = require("fs");
const { JWT } = require("google-auth-library");
const { GoogleSpreadsheet } = require("google-spreadsheet");
const { normalizeVi, toMatchKey } = require("../games/wordconnect/vnNormalize");

let docInstance = null;
let initPromise = null;
let wordWriteChain = Promise.resolve();
let dbWriteChain = Promise.resolve();

const DEFAULT_FLUSH_DELAY_MS = 1500;
const DEFAULT_MAX_RETRIES = 3;
const pendingUserDeltas = new Map();
const pendingVoiceSessions = [];
const pendingWordGameHistory = [];
const recordedWinGameIds = new Set();
const loadedSheetWinKeys = new Set();
let flushTimer = null;
let activeFlushPromise = null;
let winHistoryLoaded = false;

function toSafeInt(value) {
    const parsed = Number.parseInt(String(value ?? "").trim(), 10);
    return Number.isFinite(parsed) ? parsed : 0;
}

const GLOBAL_GUILD_ID = "GLOBAL";

function makeUserKey(guildId, userId) {
    return `${String(guildId || GLOBAL_GUILD_ID).trim()}:${String(userId || "").trim()}`;
}

function isRetryableSheetError(err) {
    const status = err?.response?.status || err?.status || err?.code;
    if (status === 429 || (typeof status === "number" && status >= 500 && status < 600)) {
        return true;
    }
    const msg = String(err?.message || "").toLowerCase();
    return (
        msg.includes("quota") ||
        msg.includes("rate limit") ||
        msg.includes("timeout") ||
        msg.includes("etimedout") ||
        msg.includes("econnreset") ||
        msg.includes("socket hang up") ||
        msg.includes("temporarily unavailable") ||
        msg.includes("503") ||
        msg.includes("429")
    );
}

async function withRetry(fn, label = "Google Sheets operation", maxRetries = DEFAULT_MAX_RETRIES) {
    let lastError = null;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            return await fn();
        } catch (err) {
            lastError = err;
            if (attempt >= maxRetries || !isRetryableSheetError(err)) {
                break;
            }
            const delayMs = Math.min(1000 * Math.pow(2, attempt - 1), 8000);
            console.warn(`⚠️ ${label} lỗi (lần ${attempt}/${maxRetries}): ${err.message}. Thử lại sau ${delayMs}ms...`);
            await new Promise(resolve => setTimeout(resolve, delayMs));
        }
    }
    throw lastError;
}

function enqueueDbWrite(task) {
    const next = dbWriteChain
        .catch(() => {})
        .then(task);
    dbWriteChain = next;
    return next;
}

function getHeaderName(sheet, preferred, fallback) {
    const headers = Array.isArray(sheet.headerValues) ? sheet.headerValues : [];
    if (headers.includes(preferred)) return preferred;
    if (fallback && headers.includes(fallback)) return fallback;
    return preferred;
}

async function getDoc() {
    if (docInstance) return docInstance;
    if (initPromise) return initPromise;

    initPromise = (async () => {
        const spreadsheetId = process.env.SPREADSHEET_ID;
        if (!spreadsheetId) {
            throw new Error("Chưa cấu hình SPREADSHEET_ID trong file .env");
        }

        const credsPath = path.resolve(
            __dirname,
            "..",
            process.env.GOOGLE_CREDENTIALS_FILE || "google-credentials.json"
        );

        if (!fs.existsSync(credsPath)) {
            throw new Error(`Không tìm thấy file credentials tại: ${credsPath}`);
        }

        const creds = JSON.parse(fs.readFileSync(credsPath, "utf8"));

        const serviceAccountAuth = new JWT({
            email: creds.client_email,
            key: creds.private_key,
            scopes: ["https://www.googleapis.com/auth/spreadsheets"],
        });

        const doc = new GoogleSpreadsheet(spreadsheetId, serviceAccountAuth);
        await doc.loadInfo();
        docInstance = doc;
        console.log(`✅ Đã kết nối Google Sheet thành công: "${doc.title}"`);
        return doc;
    })();

    try {
        return await initPromise;
    } finally {
        initPromise = null;
    }
}

async function getSheet(sheetTitle) {
    const doc = await getDoc();
    const sheet = doc.sheetsByTitle[sheetTitle];
    if (!sheet) {
        throw new Error(`Không tìm thấy tab "${sheetTitle}" trong Google Sheet.`);
    }
    return sheet;
}

/*
=====================================================
1. WORDS
=====================================================
*/

async function getAllWordEntries() {
    try {
        const sheet = await getSheet("Words");
        const rows = await sheet.getRows();
        return rows
            .map(row => ({
                id: row.get("id"),
                word: normalizeVi(row.get("word") || ""),
                addedBy: String(row.get("added_by") || "").trim(),
                status: String(row.get("status") || "active").trim().toLowerCase(),
                createdAt: row.get("created_at")
            }))
            .filter(item => Boolean(item.word));
    } catch (err) {
        console.error("Lỗi khi đọc Words từ Google Sheet:", err);
        return [];
    }
}

async function getAllWords() {
    const entries = await getAllWordEntries();
    return entries.filter(item => item.status !== "inactive" && item.status !== "rejected");
}

function enqueueWordSheetWrite(task) {
    const next = wordWriteChain
        .catch(() => {})
        .then(task);
    wordWriteChain = next;
    return next;
}

async function upsertWordToSheet({ word, addedBy, status = "active", overwriteExisting = false }) {
    const normalized = normalizeVi(word || "");
    const targetStatus = String(status || "active").trim().toLowerCase();

    // Không bao giờ lưu từ rejected vào Google Sheets (chặn ngay trước khi gọi API)
    if (targetStatus === "rejected") {
        return {
            ok: false,
            skipped: true,
            reason: "rejected_not_saved",
            status: targetStatus,
            word: normalized
        };
    }

    return enqueueWordSheetWrite(async () => {
        const sheet = await getSheet("Words");
        const rows = await sheet.getRows();

        const targetKey = toMatchKey(normalized);

        const existingRow = rows.find(
            r => toMatchKey(r.get("word") || "") === targetKey
        );

        if (existingRow) {
            const currentStatus = String(existingRow.get("status") || "active").trim().toLowerCase();
            if (!overwriteExisting || currentStatus === targetStatus) {
                return { ok: false, existed: true, status: currentStatus, word: normalized };
            }

            existingRow.set("status", targetStatus);
            if (addedBy) {
                existingRow.set("added_by", String(addedBy));
            }
            await existingRow.save();
            return {
                ok: true,
                updated: true,
                id: existingRow.get("id"),
                word: normalized,
                addedBy,
                status: targetStatus,
                createdAt: existingRow.get("created_at")
            };
        }

        // Tính ID lớn nhất hiện tại
        let maxId = 0;
        for (const row of rows) {
            const idVal = Number.parseInt(row.get("id"), 10);
            if (Number.isFinite(idVal) && idVal > maxId) {
                maxId = idVal;
            }
        }
        const nextId = maxId + 1;
        const createdAt = new Date().toISOString();

        const newRow = await sheet.addRow({
            id: nextId,
            word: normalized,
            added_by: String(addedBy || ""),
            status: targetStatus,
            created_at: createdAt
        });

        return {
            ok: true,
            updated: false,
            id: nextId,
            word: normalized,
            addedBy,
            status: targetStatus,
            createdAt: newRow.get("created_at") || createdAt
        };
    });
}

async function addWordToSheet({ word, addedBy }) {
    return upsertWordToSheet({
        word,
        addedBy,
        status: "active",
        overwriteExisting: false
    });
}

/*
=====================================================
2. QR
=====================================================
*/

async function getQRList({ guildId, userId = null }) {
    try {
        const sheet = await getSheet("QR");
        const rows = await sheet.getRows();

        return rows
            .filter(row => {
                const gId = String(row.get("guild_id") || "").trim();
                if (guildId && gId !== String(guildId)) return false;

                if (userId) {
                    const uId = String(row.get("user_id") || "").trim();
                    if (uId !== String(userId)) return false;
                }
                return true;
            })
            .map(row => ({
                id: row.get("id"),
                guildId: row.get("guild_id"),
                userId: row.get("user_id"),
                name: row.get("name"),
                messageId: row.get("message_id"),
                imageUrl: row.get("image_url"),
                createdAt: row.get("created_at")
            }));
    } catch (err) {
        console.error("Lỗi khi đọc QR từ Google Sheet:", err);
        return [];
    }
}

async function addQRToSheet({ guildId, userId, name, messageId, imageUrl }) {
    const sheet = await getSheet("QR");
    const rows = await sheet.getRows();

    let maxId = 0;
    for (const row of rows) {
        const idVal = Number.parseInt(row.get("id"), 10);
        if (Number.isFinite(idVal) && idVal > maxId) {
            maxId = idVal;
        }
    }
    const nextId = maxId + 1;

    await sheet.addRow({
        id: nextId,
        guild_id: String(guildId),
        user_id: String(userId),
        name: String(name),
        message_id: String(messageId),
        image_url: String(imageUrl),
        created_at: new Date().toISOString()
    });

    return {
        ok: true,
        id: nextId,
        guildId,
        userId,
        name,
        messageId,
        imageUrl
    };
}

async function deleteQRFromSheet({ guildId, userId = null, qrId = null }) {
    const sheet = await getSheet("QR");
    const rows = await sheet.getRows();

    if (qrId) {
        const row = rows.find(r => {
            const matchesGuild = String(r.get("guild_id")) === String(guildId);
            const matchesId = String(r.get("id")) === String(qrId);
            const matchesUser = userId ? String(r.get("user_id")) === String(userId) : true;
            return matchesGuild && matchesId && matchesUser;
        });

        if (!row) {
            return { ok: false, notFound: true };
        }

        const deletedData = {
            id: row.get("id"),
            guildId: row.get("guild_id"),
            userId: row.get("user_id"),
            name: row.get("name"),
            messageId: row.get("message_id"),
            imageUrl: row.get("image_url")
        };

        await row.delete();
        return { ok: true, deletedQR: deletedData };
    }

    const userRows = rows.filter(r => 
        String(r.get("guild_id")) === String(guildId) && String(r.get("user_id")) === String(userId)
    );

    if (userRows.length === 0) {
        return { ok: false, notFound: true };
    }

    if (userRows.length > 1) {
        return {
            ok: false,
            multiple: true,
            qrs: userRows.map(r => ({
                id: r.get("id"),
                name: r.get("name"),
                messageId: r.get("message_id"),
                imageUrl: r.get("image_url")
            }))
        };
    }

    const singleRow = userRows[0];
    const deletedData = {
        id: singleRow.get("id"),
        guildId: singleRow.get("guild_id"),
        userId: singleRow.get("user_id"),
        name: singleRow.get("name"),
        messageId: singleRow.get("message_id"),
        imageUrl: singleRow.get("image_url")
    };

    await singleRow.delete();
    return { ok: true, deletedQR: deletedData };
}

/*
=====================================================
3. BIRTHDAYS
=====================================================
*/

async function getBirthdays({ guildId, userId = null }) {
    try {
        const sheet = await getSheet("Birthdays");
        const rows = await sheet.getRows();

        return rows
            .filter(row => {
                const gId = String(row.get("guild_id") || "").trim();
                if (guildId && gId !== String(guildId)) return false;

                if (userId) {
                    const uId = String(row.get("user_id") || "").trim();
                    if (uId !== String(userId)) return false;
                }
                return true;
            })
            .map(row => ({
                guildId: row.get("guild_id"),
                userId: row.get("user_id"),
                birthday: row.get("birthday"),
                enabled: row.get("enabled"),
                createdAt: row.get("created_at")
            }));
    } catch (err) {
        console.error("Lỗi khi đọc Birthdays từ Google Sheet:", err);
        return [];
    }
}

async function saveBirthdayToSheet({ guildId, userId, birthday }) {
    const sheet = await getSheet("Birthdays");
    const rows = await sheet.getRows();

    const existingRow = rows.find(
        r => String(r.get("guild_id")) === String(guildId) && String(r.get("user_id")) === String(userId)
    );

    if (existingRow) {
        existingRow.set("birthday", String(birthday));
        existingRow.set("enabled", "true");
        await existingRow.save();
        return { ok: true, updated: true };
    }

    await sheet.addRow({
        guild_id: String(guildId),
        user_id: String(userId),
        birthday: String(birthday),
        enabled: "true",
        created_at: new Date().toISOString()
    });

    return { ok: true, updated: false };
}

async function deleteBirthdayFromSheet({ guildId, userId }) {
    const sheet = await getSheet("Birthdays");
    const rows = await sheet.getRows();

    const row = rows.find(
        r => String(r.get("guild_id")) === String(guildId) && String(r.get("user_id")) === String(userId)
    );

    if (!row) {
        return { ok: false, notFound: true };
    }

    const birthdayVal = row.get("birthday");
    await row.delete();
    return { ok: true, deleted: true, birthday: birthdayVal };
}

/*
=====================================================
4. SERVERS
=====================================================
*/

async function upsertServer({ guildId, guildName, ownerId, joinedAt, enabled = true }) {
    try {
        const sheet = await getSheet("Servers");
        const rows = await sheet.getRows();

        const existingRow = rows.find(r => String(r.get("guild_id")) === String(guildId));
        if (existingRow) {
            existingRow.set("guild_name", guildName);
            existingRow.set("owner_id", String(ownerId));
            existingRow.set("enabled", String(enabled));
            await existingRow.save();
            return;
        }

        await sheet.addRow({
            guild_id: String(guildId),
            guild_name: guildName,
            owner_id: String(ownerId),
            joined_at: joinedAt ? new Date(joinedAt).toISOString() : new Date().toISOString(),
            enabled: String(enabled)
        });
    } catch (err) {
        console.error(`Lỗi cập nhật Server ${guildId} lên Google Sheet:`, err.message);
    }
}

/*
=====================================================
5. USERS, WORDGAME HISTORY & VOICE SESSIONS (Queue + Batch + Retry)
=====================================================
*/

function readUserRow(row, nameHeader = "display_name") {
    const guildId = String(row.get("guild_id") || GLOBAL_GUILD_ID).trim() || GLOBAL_GUILD_ID;
    const userId = String(row.get("user_id") || "").trim();
    const displayName = String(
        row.get(nameHeader) || row.get("display_name") || row.get("username") || ""
    ).trim();

    return {
        guildId,
        userId,
        displayName,
        noituPoints: toSafeInt(row.get("noitu_points")),
        noituWins: toSafeInt(row.get("noitu_wins")),
        voiceSeconds: toSafeInt(row.get("voice_seconds"))
    };
}

function mergeDeltaIntoPending(delta) {
    const guildId = String(delta.guildId || GLOBAL_GUILD_ID).trim() || GLOBAL_GUILD_ID;
    const userId = String(delta.userId || "").trim();
    if (!userId) return null;

    const key = makeUserKey(guildId, userId);
    const existing = pendingUserDeltas.get(key) || {
        guildId,
        userId,
        displayName: "",
        pointsDelta: 0,
        winsDelta: 0,
        voiceSecondsDelta: 0
    };

    const incomingName = String(delta.displayName || "").trim();
    if (incomingName) {
        existing.displayName = incomingName;
    }

    existing.pointsDelta += toSafeInt(delta.pointsDelta);
    existing.winsDelta += toSafeInt(delta.winsDelta);
    existing.voiceSecondsDelta += Math.max(0, toSafeInt(delta.voiceSecondsDelta));

    pendingUserDeltas.set(key, existing);
    return existing;
}

function scheduleBatchFlush(delayMs = DEFAULT_FLUSH_DELAY_MS) {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
        flushTimer = null;
        flushAllPendingUpdates().catch(err => {
            console.error("⚠️ Lỗi batch flush lên Google Sheet:", err.message || err);
        });
    }, delayMs);
    if (typeof flushTimer.unref === "function") {
        flushTimer.unref();
    }
}

function queueUserDelta({ guildId, userId, displayName = "", pointsDelta = 0, winsDelta = 0, voiceSecondsDelta = 0 }) {
    const uId = String(userId || "").trim();
    if (!uId) return false;

    const safePoints = toSafeInt(pointsDelta);
    const safeWins = toSafeInt(winsDelta);
    const safeVoice = Math.max(0, toSafeInt(voiceSecondsDelta));
    let queued = false;

    // Điểm & số trận thắng Nối Từ luôn lưu chung ở dòng guild_id = "GLOBAL"
    if (safePoints !== 0 || safeWins !== 0) {
        if (mergeDeltaIntoPending({
            guildId: GLOBAL_GUILD_ID,
            userId: uId,
            displayName,
            pointsDelta: safePoints,
            winsDelta: safeWins,
            voiceSecondsDelta: 0
        })) {
            queued = true;
        }
    }

    // Thời gian Voice luôn lưu riêng theo từng guild_id cụ thể
    if (safeVoice > 0) {
        const gId = String(guildId || "").trim();
        if (gId && gId !== GLOBAL_GUILD_ID) {
            if (mergeDeltaIntoPending({
                guildId: gId,
                userId: uId,
                displayName,
                pointsDelta: 0,
                winsDelta: 0,
                voiceSecondsDelta: safeVoice
            })) {
                queued = true;
            }
        }
    }

    if (queued) {
        scheduleBatchFlush();
    }
    return queued;
}

function queueVoiceSession({ userId, guildId, channelId, joinTime, leaveTime, durationSeconds }) {
    const safeDuration = Math.max(0, toSafeInt(durationSeconds));
    if (!guildId || !userId || !channelId || safeDuration <= 0) return false;

    pendingVoiceSessions.push({
        userId: String(userId).trim(),
        guildId: String(guildId).trim(),
        channelId: String(channelId).trim(),
        joinTime: String(joinTime || ""),
        leaveTime: String(leaveTime || ""),
        durationSeconds: safeDuration
    });
    scheduleBatchFlush();
    return true;
}

function queueWordGameHistory({ guildId, userId, gameId, points, result, timestamp }) {
    const gId = String(guildId || "").trim();
    const uId = String(userId || "").trim();
    const matchId = String(gameId || "").trim();
    const resLabel = String(result || "").trim().toLowerCase();
    if (!gId || !uId) return false;

    if (resLabel === "win" && matchId) {
        const winKey = `${gId}:${matchId}`;
        if (recordedWinGameIds.has(winKey)) {
            return false;
        }
        recordedWinGameIds.add(winKey);
    }

    pendingWordGameHistory.push({
        guildId: gId,
        userId: uId,
        gameId: matchId,
        points: toSafeInt(points),
        result: resLabel || "update",
        timestamp: String(timestamp || new Date().toISOString())
    });
    scheduleBatchFlush();
    return true;
}

async function flushPendingUsersInternal() {
    if (pendingUserDeltas.size === 0) return { flushed: 0 };

    const batch = Array.from(pendingUserDeltas.values());
    pendingUserDeltas.clear();

    try {
        await withRetry(async () => {
            const sheet = await getSheet("Users");
            await sheet.loadHeaderRow();
            const nameHeader = getHeaderName(sheet, "display_name", "username");
            const rows = await sheet.getRows();

            const rowMap = new Map();
            for (const row of rows) {
                const uId = String(row.get("user_id") || "").trim();
                const gId = String(row.get("guild_id") || GLOBAL_GUILD_ID).trim() || GLOBAL_GUILD_ID;
                if (!uId) continue;
                const key = makeUserKey(gId, uId);
                if (!rowMap.has(key)) {
                    rowMap.set(key, row);
                }
            }

            const newRows = [];
            for (const delta of batch) {
                const targetGuildId = String(delta.guildId || GLOBAL_GUILD_ID).trim() || GLOBAL_GUILD_ID;
                const key = makeUserKey(targetGuildId, delta.userId);
                const existingRow = rowMap.get(key);

                if (existingRow) {
                    const current = readUserRow(existingRow, nameHeader);
                    const nextPoints = current.noituPoints + delta.pointsDelta;
                    const nextWins = Math.max(0, current.noituWins + delta.winsDelta);
                    const nextVoice = Math.max(0, current.voiceSeconds + delta.voiceSecondsDelta);
                    const nextName = delta.displayName || current.displayName || delta.userId;

                    existingRow.set(nameHeader, nextName);
                    existingRow.set("noitu_points", nextPoints);
                    existingRow.set("noitu_wins", nextWins);
                    existingRow.set("voice_seconds", nextVoice);

                    await existingRow.save();
                } else {
                    const rowData = {
                        guild_id: targetGuildId,
                        user_id: delta.userId,
                        [nameHeader]: delta.displayName || delta.userId,
                        voice_seconds: Math.max(0, delta.voiceSecondsDelta),
                        noitu_points: delta.pointsDelta,
                        noitu_wins: Math.max(0, delta.winsDelta)
                    };
                    newRows.push(rowData);
                }
            }

            if (newRows.length > 0) {
                await sheet.addRows(newRows);
            }
        }, "Flush tab Users");

        return { flushed: batch.length };
    } catch (err) {
        // Giữ lại dữ liệu chưa ghi được để không mất điểm hoặc thời gian voice
        for (const delta of batch) {
            mergeDeltaIntoPending(delta);
        }
        console.error("⚠️ Lỗi ghi batch vào tab Users (đã giữ lại trong queue):", err.message || err);
        return { flushed: 0, error: err };
    }
}

async function flushPendingVoiceSessionsInternal() {
    if (pendingVoiceSessions.length === 0) return { flushed: 0 };

    const batch = pendingVoiceSessions.splice(0, pendingVoiceSessions.length);

    try {
        await withRetry(async () => {
            const sheet = await getSheet("VoiceTime");
            const rowsToAdd = batch.map(item => ({
                user_id: item.userId,
                guild_id: item.guildId,
                channel_id: item.channelId,
                join_time: item.joinTime,
                leave_time: item.leaveTime,
                duration: item.durationSeconds
            }));
            await sheet.addRows(rowsToAdd);
        }, "Flush tab VoiceTime");

        return { flushed: batch.length };
    } catch (err) {
        pendingVoiceSessions.unshift(...batch);
        console.error("⚠️ Lỗi ghi batch vào tab VoiceTime (đã giữ lại trong queue):", err.message || err);
        return { flushed: 0, error: err };
    }
}

async function flushPendingWordGameHistoryInternal() {
    if (pendingWordGameHistory.length === 0) return { flushed: 0 };

    const batch = pendingWordGameHistory.splice(0, pendingWordGameHistory.length);

    try {
        await withRetry(async () => {
            const sheet = await getSheet("WordGame");

            if (!winHistoryLoaded) {
                const existingRows = await sheet.getRows();
                for (const row of existingRows) {
                    const gId = String(row.get("guild_id") || "").trim();
                    const gameId = String(row.get("game_id") || "").trim();
                    const result = String(row.get("result") || "").trim().toLowerCase();
                    if (gId && gameId && result === "win") {
                        const key = `${gId}:${gameId}`;
                        loadedSheetWinKeys.add(key);
                        recordedWinGameIds.add(key);
                    }
                }
                winHistoryLoaded = true;
            }

            const seenInBatch = new Set();
            const rowsToAdd = [];
            for (const item of batch) {
                if (item.result === "win" && item.gameId) {
                    const winKey = `${item.guildId}:${item.gameId}`;
                    if (seenInBatch.has(winKey) || loadedSheetWinKeys.has(winKey)) {
                        continue;
                    }
                    seenInBatch.add(winKey);
                }

                rowsToAdd.push({
                    guild_id: item.guildId,
                    user_id: item.userId,
                    game_id: item.gameId,
                    points: item.points,
                    result: item.result,
                    timestamp: item.timestamp
                });
            }

            if (rowsToAdd.length > 0) {
                await sheet.addRows(rowsToAdd);
                for (const k of seenInBatch) {
                    loadedSheetWinKeys.add(k);
                }
            }
        }, "Flush tab WordGame");

        return { flushed: batch.length };
    } catch (err) {
        pendingWordGameHistory.unshift(...batch);
        console.error("⚠️ Lỗi ghi batch vào tab WordGame (đã giữ lại trong queue):", err.message || err);
        return { flushed: 0, error: err };
    }
}

async function flushAllPendingUpdates() {
    if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
    }

    if (activeFlushPromise) {
        return activeFlushPromise;
    }

    activeFlushPromise = enqueueDbWrite(async () => {
        const users = await flushPendingUsersInternal();
        const voice = await flushPendingVoiceSessionsInternal();
        const history = await flushPendingWordGameHistoryInternal();
        return { users, voice, history };
    });

    try {
        return await activeFlushPromise;
    } finally {
        activeFlushPromise = null;
        if (
            pendingUserDeltas.size > 0 ||
            pendingVoiceSessions.length > 0 ||
            pendingWordGameHistory.length > 0
        ) {
            scheduleBatchFlush(5000);
        }
    }
}

async function getAllUsersFromSheet() {
    return withRetry(async () => {
        const sheet = await getSheet("Users");
        await sheet.loadHeaderRow();
        const nameHeader = getHeaderName(sheet, "display_name", "username");
        const rows = await sheet.getRows();

        // Giữ nguyên tách biệt theo (guild_id, user_id): GLOBAL cho Nối Từ, guild_id riêng cho Voice
        const merged = new Map();
        for (const row of rows) {
            const user = readUserRow(row, nameHeader);
            if (!user.userId) continue;

            const key = makeUserKey(user.guildId, user.userId);
            if (!merged.has(key)) {
                merged.set(key, { ...user });
            } else {
                const prev = merged.get(key);
                prev.noituPoints += user.noituPoints;
                prev.noituWins += user.noituWins;
                prev.voiceSeconds += user.voiceSeconds;
                if (user.displayName) prev.displayName = user.displayName;
            }
        }

        return Array.from(merged.values());
    }, "Đọc tab Users");
}

/**
 * Lấy điểm & số trận thắng Nối Từ gộp chung trên TẤT CẢ server theo user_id.
 */
async function getGlobalNoiTuUsers({ flushFirst = true } = {}) {
    if (flushFirst) {
        await flushAllPendingUpdates();
    }

    const allUsers = await getAllUsersFromSheet();
    const map = new Map();

    for (const user of allUsers) {
        if (!user.userId) continue;
        const current = map.get(user.userId) || {
            guildId: GLOBAL_GUILD_ID,
            userId: user.userId,
            displayName: "",
            noituPoints: 0,
            noituWins: 0,
            voiceSeconds: 0
        };
        if (user.displayName && (user.guildId === GLOBAL_GUILD_ID || !current.displayName)) {
            current.displayName = user.displayName;
        }
        current.noituPoints += user.noituPoints;
        current.noituWins += user.noituWins;
        map.set(user.userId, current);
    }

    // Gộp thêm delta Nối Từ chưa flush kịp (nếu có)
    for (const delta of pendingUserDeltas.values()) {
        if (delta.pointsDelta === 0 && delta.winsDelta === 0) continue;
        const current = map.get(delta.userId) || {
            guildId: GLOBAL_GUILD_ID,
            userId: delta.userId,
            displayName: delta.displayName || "",
            noituPoints: 0,
            noituWins: 0,
            voiceSeconds: 0
        };
        if (delta.displayName) current.displayName = delta.displayName;
        current.noituPoints += delta.pointsDelta;
        current.noituWins = Math.max(0, current.noituWins + delta.winsDelta);
        map.set(delta.userId, current);
    }

    return Array.from(map.values());
}

/**
 * Lấy dữ liệu người dùng (đặc biệt voice_seconds) RIÊNG theo từng guild_id.
 */
async function getUsersByGuild(guildId, { flushFirst = true } = {}) {
    if (flushFirst) {
        await flushAllPendingUpdates();
    }

    const targetGuildId = String(guildId || "").trim();
    if (!targetGuildId || targetGuildId === GLOBAL_GUILD_ID) return [];

    const allUsers = await getAllUsersFromSheet();
    const map = new Map();

    for (const user of allUsers) {
        if (user.guildId !== targetGuildId) continue;
        map.set(user.userId, { ...user });
    }

    // Gộp thêm delta Voice của server này chưa flush kịp (nếu có)
    for (const delta of pendingUserDeltas.values()) {
        if (delta.guildId !== targetGuildId) continue;
        const current = map.get(delta.userId) || {
            guildId: targetGuildId,
            userId: delta.userId,
            displayName: delta.displayName || "",
            noituPoints: 0,
            noituWins: 0,
            voiceSeconds: 0
        };
        if (delta.displayName) current.displayName = delta.displayName;
        current.noituPoints += delta.pointsDelta;
        current.noituWins = Math.max(0, current.noituWins + delta.winsDelta);
        current.voiceSeconds = Math.max(0, current.voiceSeconds + delta.voiceSecondsDelta);
        map.set(delta.userId, current);
    }

    return Array.from(map.values());
}

async function getAllUsersGlobal(options = {}) {
    return getGlobalNoiTuUsers(options);
}

async function updateWordGameStatus({ guildId, channelId, enabled, timeout = 60, difficulty = "normal", startedAt = null }) {
    try {
        const sheet = await getSheet("WordGame");
        const rows = await sheet.getRows();

        const existingRow = rows.find(r => String(r.get("guild_id")) === String(guildId));
        if (existingRow) {
            existingRow.set("channel_id", String(channelId));
            existingRow.set("enabled", String(enabled));
            existingRow.set("timeout", String(timeout));
            existingRow.set("difficulty", String(difficulty));
            if (startedAt) existingRow.set("started_at", new Date(startedAt).toISOString());
            await existingRow.save();
            return;
        }

        await sheet.addRow({
            guild_id: String(guildId),
            channel_id: String(channelId),
            enabled: String(enabled),
            timeout: String(timeout),
            difficulty: String(difficulty),
            started_at: startedAt ? new Date(startedAt).toISOString() : new Date().toISOString()
        });
    } catch (err) {
        console.error(`Lỗi cập nhật WordGame ${guildId} lên Google Sheet:`, err.message);
    }
}

function getPendingUserDeltas() {
    return Array.from(pendingUserDeltas.values()).map(d => ({ ...d }));
}

module.exports = {
    getDoc,
    getAllWordEntries,
    getAllWords,
    addWordToSheet,
    upsertWordToSheet,
    getQRList,
    addQRToSheet,
    deleteQRFromSheet,
    getBirthdays,
    saveBirthdayToSheet,
    deleteBirthdayFromSheet,
    upsertServer,
    updateWordGameStatus,
    GLOBAL_GUILD_ID,
    getAllUsersFromSheet,
    getGlobalNoiTuUsers,
    getAllUsersGlobal,
    getUsersByGuild,
    getPendingUserDeltas,
    queueUserDelta,
    queueVoiceSession,
    queueWordGameHistory,
    flushAllPendingUpdates
};
