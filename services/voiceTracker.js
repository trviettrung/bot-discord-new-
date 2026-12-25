"use strict";

const fs = require("fs");
const path = require("path");
const userStatsService = require("./userStatsService");

const rootDir = path.join(__dirname, "..");
const defaultSessionsFile = path.join(rootDir, "data", "voice-sessions.json");
const CHECKPOINT_INTERVAL_MS = 5 * 60 * 1000;

function makeSessionKey(guildId, userId) {
    return `${String(guildId).trim()}:${String(userId).trim()}`;
}

function isAfkChannel(guild, channelId) {
    return Boolean(guild?.afkChannelId && channelId && String(guild.afkChannelId) === String(channelId));
}

function getMemberDisplayName(voiceState) {
    return String(
        voiceState?.member?.displayName ||
        voiceState?.member?.user?.globalName ||
        voiceState?.member?.user?.username ||
        ""
    ).trim();
}

function createVoiceTracker(options = {}) {
    const sessionsFile = options.sessionsFile || defaultSessionsFile;
    const statsService = options.statsService || userStatsService;
    const logger = options.logger || console;

    const activeSessions = new Map(); // `${guildId}:${userId}` -> session
    let checkpointTimer = null;
    let saveChain = Promise.resolve();
    let hasLoaded = false;

    function loadSessionsFromDisk() {
        try {
            if (!fs.existsSync(sessionsFile)) {
                return new Map();
            }
            const raw = JSON.parse(fs.readFileSync(sessionsFile, "utf8"));
            const entries = raw?.sessions && typeof raw.sessions === "object" ? raw.sessions : raw;
            const loaded = new Map();

            if (entries && typeof entries === "object") {
                for (const [key, value] of Object.entries(entries)) {
                    if (!value || typeof value !== "object") continue;
                    const guildId = String(value.guild_id || "").trim();
                    const userId = String(value.user_id || "").trim();
                    const channelId = String(value.channel_id || "").trim();
                    const joinTimestamp = Number(value.join_timestamp);
                    const lastCheckpointAt = Number(value.last_checkpoint_at || value.join_timestamp);

                    if (!guildId || !userId || !channelId || !Number.isFinite(joinTimestamp) || joinTimestamp <= 0) {
                        logger.warn(`⚠️ Bỏ qua session Voice không hợp lệ trong file lưu: ${key}`);
                        continue;
                    }

                    loaded.set(makeSessionKey(guildId, userId), {
                        guild_id: guildId,
                        user_id: userId,
                        channel_id: channelId,
                        join_timestamp: joinTimestamp,
                        last_checkpoint_at: Number.isFinite(lastCheckpointAt) && lastCheckpointAt >= joinTimestamp
                            ? lastCheckpointAt
                            : joinTimestamp,
                        display_name: String(value.display_name || "").trim()
                    });
                }
            }

            return loaded;
        } catch (err) {
            logger.error("⚠️ Không đọc được file data/voice-sessions.json:", err.message || err);
            return new Map();
        }
    }

    function persistSessionsToDisk() {
        const snapshot = Object.fromEntries(activeSessions.entries());
        const payload = JSON.stringify(
            {
                updatedAt: new Date().toISOString(),
                sessions: snapshot
            },
            null,
            2
        );

        saveChain = saveChain
            .catch(() => {})
            .then(async () => {
                await fs.promises.mkdir(path.dirname(sessionsFile), { recursive: true });
                const tmpFile = `${sessionsFile}.tmp`;
                await fs.promises.writeFile(tmpFile, payload, "utf8");
                await fs.promises.rename(tmpFile, sessionsFile);
            })
            .catch(err => {
                logger.error("⚠️ Lỗi ghi file data/voice-sessions.json:", err.message || err);
            });

        return saveChain;
    }

    function persistSessionsSync() {
        try {
            fs.mkdirSync(path.dirname(sessionsFile), { recursive: true });
            const tmpFile = `${sessionsFile}.tmp`;
            const payload = JSON.stringify(
                {
                    updatedAt: new Date().toISOString(),
                    sessions: Object.fromEntries(activeSessions.entries())
                },
                null,
                2
            );
            fs.writeFileSync(tmpFile, payload, "utf8");
            fs.renameSync(tmpFile, sessionsFile);
        } catch (err) {
            logger.error("⚠️ Lỗi ghi đồng bộ file data/voice-sessions.json:", err.message || err);
        }
    }

    function ensureLoaded() {
        if (hasLoaded) return;
        const loaded = loadSessionsFromDisk();
        activeSessions.clear();
        for (const [k, v] of loaded.entries()) {
            activeSessions.set(k, v);
        }
        hasLoaded = true;
    }

    function finalizeSession(key, endTimestamp, displayNameOverride = "") {
        const session = activeSessions.get(key);
        if (!session) return 0;

        activeSessions.delete(key);

        const safeEnd = Math.max(Number(endTimestamp) || Date.now(), session.join_timestamp);
        const durationSeconds = Math.floor((safeEnd - session.join_timestamp) / 1000);
        const displayName = displayNameOverride || session.display_name || "";

        if (durationSeconds > 0) {
            statsService.addVoiceSeconds(
                session.guild_id,
                session.user_id,
                durationSeconds,
                displayName,
                {
                    channelId: session.channel_id,
                    joinTime: new Date(session.join_timestamp).toISOString(),
                    leaveTime: new Date(safeEnd).toISOString()
                }
            );
        }

        return durationSeconds;
    }

    function handleVoiceStateUpdate(oldState, newState, now = Date.now()) {
        const guild = newState?.guild || oldState?.guild;
        if (!guild) return { action: "ignored", reason: "no_guild" };

        const member = newState?.member || oldState?.member;
        if (member?.user?.bot) {
            return { action: "ignored", reason: "bot" };
        }

        const userId = String(newState?.id || oldState?.id || member?.id || "").trim();
        if (!userId) return { action: "ignored", reason: "no_user" };

        ensureLoaded();

        const guildId = String(guild.id).trim();
        const key = makeSessionKey(guildId, userId);
        const oldChannelId = oldState?.channelId ? String(oldState.channelId) : null;
        const newChannelId = newState?.channelId ? String(newState.channelId) : null;
        const displayName = getMemberDisplayName(newState) || getMemberDisplayName(oldState);

        const wasTracked = Boolean(oldChannelId) && !isAfkChannel(guild, oldChannelId);
        const isNowTracked = Boolean(newChannelId) && !isAfkChannel(guild, newChannelId);

        // 1. Tham gia Voice hợp lệ (hoặc chuyển từ AFK ra kênh thường)
        if (!wasTracked && isNowTracked) {
            if (!activeSessions.has(key)) {
                activeSessions.set(key, {
                    guild_id: guildId,
                    user_id: userId,
                    channel_id: newChannelId,
                    join_timestamp: now,
                    last_checkpoint_at: now,
                    display_name: displayName
                });
                persistSessionsToDisk();
                return { action: "join", guildId, userId, channelId: newChannelId };
            }

            // Tránh reset nếu sự kiện join bị lặp
            const existing = activeSessions.get(key);
            existing.channel_id = newChannelId;
            if (displayName) existing.display_name = displayName;
            existing.last_checkpoint_at = now;
            persistSessionsToDisk();
            return { action: "update", guildId, userId, channelId: newChannelId };
        }

        // 2. Rời Voice (hoặc chuyển vào AFK channel)
        if (wasTracked && !isNowTracked) {
            const durationSeconds = finalizeSession(key, now, displayName);
            persistSessionsToDisk();
            return { action: "leave", guildId, userId, durationSeconds };
        }

        // 3. Chuyển từ Voice Channel thường sang Voice Channel thường khác
        if (wasTracked && isNowTracked && oldChannelId !== newChannelId) {
            const existing = activeSessions.get(key);
            if (existing) {
                existing.channel_id = newChannelId;
                if (displayName) existing.display_name = displayName;
                existing.last_checkpoint_at = now;
            } else {
                activeSessions.set(key, {
                    guild_id: guildId,
                    user_id: userId,
                    channel_id: newChannelId,
                    join_timestamp: now,
                    last_checkpoint_at: now,
                    display_name: displayName
                });
            }
            persistSessionsToDisk();
            return { action: "move", guildId, userId, channelId: newChannelId };
        }

        return { action: "ignored", reason: "no_channel_change" };
    }

    function checkpointActiveSessions(now = Date.now(), { sync = false } = {}) {
        if (activeSessions.size === 0) return;
        for (const session of activeSessions.values()) {
            if (now > session.last_checkpoint_at) {
                session.last_checkpoint_at = now;
            }
        }
        if (sync) {
            persistSessionsSync();
        } else {
            persistSessionsToDisk();
        }
    }

    function startCheckpointLoop() {
        if (checkpointTimer) return;
        checkpointTimer = setInterval(() => {
            checkpointActiveSessions(Date.now());
        }, CHECKPOINT_INTERVAL_MS);
        if (typeof checkpointTimer.unref === "function") {
            checkpointTimer.unref();
        }
    }

    function stopCheckpointLoop() {
        if (checkpointTimer) {
            clearInterval(checkpointTimer);
            checkpointTimer = null;
        }
    }

    function recoverVoiceSessions(client, now = Date.now()) {
        // Nếu có sự kiện voice xảy ra trước khi recover chạy, giữ lại state mới nhất trong RAM
        const savedSessions = hasLoaded
            ? new Map(activeSessions)
            : loadSessionsFromDisk();
        activeSessions.clear();
        hasLoaded = true;

        let recoveredCount = 0;
        let flushedCount = 0;
        let droppedCount = 0;
        let startedCount = 0;

        // Thu thập trạng thái Voice thực tế trên Discord (bỏ qua bot & AFK)
        const liveUsers = new Map(); // key -> { guildId, userId, channelId, displayName }
        for (const guild of client.guilds.cache.values()) {
            const voiceStates = guild.voiceStates?.cache;
            if (!voiceStates) continue;

            for (const vs of voiceStates.values()) {
                if (!vs?.channelId) continue;
                if (vs.member?.user?.bot) continue;
                if (isAfkChannel(guild, vs.channelId)) continue;

                const guildId = String(guild.id).trim();
                const userId = String(vs.id || vs.member?.id || "").trim();
                if (!userId) continue;

                liveUsers.set(makeSessionKey(guildId, userId), {
                    guildId,
                    userId,
                    channelId: String(vs.channelId),
                    displayName: getMemberDisplayName(vs)
                });
            }
        }

        // Đối chiếu session đã lưu với thực tế
        for (const [key, saved] of savedSessions.entries()) {
            const live = liveUsers.get(key);

            if (live) {
                // Người dùng vẫn đang ở Voice -> giữ nguyên join_timestamp, không cộng trùng, không mất dữ liệu
                activeSessions.set(key, {
                    guild_id: live.guildId,
                    user_id: live.userId,
                    channel_id: live.channelId,
                    join_timestamp: saved.join_timestamp,
                    last_checkpoint_at: now,
                    display_name: live.displayName || saved.display_name
                });
                liveUsers.delete(key);
                recoveredCount++;
                continue;
            }

            // Người dùng không còn trong Voice (hoặc đang ở AFK / guild không còn)
            // Chỉ cộng phần thời gian đã được checkpoint xác nhận trước khi bot tắt
            const verifiedEnd = Math.max(saved.last_checkpoint_at || saved.join_timestamp, saved.join_timestamp);
            const verifiedSeconds = Math.floor((verifiedEnd - saved.join_timestamp) / 1000);

            if (verifiedSeconds > 0) {
                statsService.addVoiceSeconds(
                    saved.guild_id,
                    saved.user_id,
                    verifiedSeconds,
                    saved.display_name,
                    {
                        channelId: saved.channel_id,
                        joinTime: new Date(saved.join_timestamp).toISOString(),
                        leaveTime: new Date(verifiedEnd).toISOString()
                    }
                );
                flushedCount++;
                logger.log(
                    `🔄 Đã khôi phục ${verifiedSeconds}s Voice (đến mốc checkpoint cuối) cho user ${saved.user_id} ở guild ${saved.guild_id}.`
                );
            } else {
                droppedCount++;
                logger.log(
                    `ℹ️ Bỏ qua session Voice cũ chưa xác minh được của user ${saved.user_id} ở guild ${saved.guild_id} (người dùng đã rời voice khi bot tắt).`
                );
            }
        }

        // Người dùng đang trong Voice khi bot khởi động nhưng chưa có session lưu trước đó
        for (const [key, live] of liveUsers.entries()) {
            activeSessions.set(key, {
                guild_id: live.guildId,
                user_id: live.userId,
                channel_id: live.channelId,
                join_timestamp: now,
                last_checkpoint_at: now,
                display_name: live.displayName
            });
            startedCount++;
        }

        persistSessionsToDisk();
        startCheckpointLoop();

        logger.log(
            `🎙️ Voice Tracker sẵn sàng: khôi phục ${recoveredCount}, cộng checkpoint ${flushedCount}, bỏ qua ${droppedCount}, theo dõi mới ${startedCount} phiên.`
        );

        return {
            recoveredCount,
            flushedCount,
            droppedCount,
            startedCount,
            activeCount: activeSessions.size
        };
    }

    function getActiveSessions() {
        return Array.from(activeSessions.values()).map(s => ({ ...s }));
    }

    return {
        handleVoiceStateUpdate,
        recoverVoiceSessions,
        checkpointActiveSessions,
        stopCheckpointLoop,
        getActiveSessions,
        flushDisk: () => saveChain
    };
}

const defaultTracker = createVoiceTracker();

module.exports = {
    createVoiceTracker,
    handleVoiceStateUpdate: defaultTracker.handleVoiceStateUpdate,
    recoverVoiceSessions: defaultTracker.recoverVoiceSessions,
    checkpointActiveSessions: defaultTracker.checkpointActiveSessions,
    stopCheckpointLoop: defaultTracker.stopCheckpointLoop,
    getActiveSessions: defaultTracker.getActiveSessions,
    isAfkChannel
};
