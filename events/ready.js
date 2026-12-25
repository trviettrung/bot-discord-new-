const {
    Events
} = require("discord.js");

const botStatus =
    require("../config/status");

const {
    syncWordsFromGoogleSheet,
    dictionaryStore,
    dictApiClient,
    aiClient
} = require("../games/wordconnect/wordGraph");

const { startWebServer } = require("../services/webServer");
const userStatsService = require("../services/userStatsService");
const voiceTracker = require("../services/voiceTracker");
const googleSheets = require("../services/googleSheets");

let shutdownHookRegistered = false;

function registerGracefulShutdown() {
    if (shutdownHookRegistered) return;
    shutdownHookRegistered = true;

    const handleShutdown = async (signal) => {
        console.log(`\n⏳ Nhận tín hiệu ${signal} — đang lưu checkpoint Voice & flush Google Sheets...`);
        try {
            voiceTracker.checkpointActiveSessions(Date.now(), { sync: true });
            voiceTracker.stopCheckpointLoop();
            await googleSheets.flushAllPendingUpdates();
        } catch (err) {
            console.error("⚠️ Lỗi khi lưu dữ liệu trước khi tắt:", err.message || err);
        } finally {
            process.exit(0);
        }
    };

    process.once("SIGINT", () => handleShutdown("SIGINT"));
    process.once("SIGTERM", () => handleShutdown("SIGTERM"));
}

// Tự động set lại presence sau mỗi 30 phút
// vì Discord định kỳ xóa trắng status sau khi reconnect
const PRESENCE_REFRESH_MS = 30 * 60 * 1000;

function applyPresence(client) {
    try {
        client.user.setPresence(botStatus);
    } catch (err) {
        console.error("Lỗi set presence:", err);
    }
}

module.exports = {

    name: Events.ClientReady,

    once: true,

    async execute(client) {

        applyPresence(client);

        console.log(
            `Bot ready: ${client.user.tag}`
        );

        const stats = dictionaryStore.getStats();
        console.log(
            `📚 Từ điển RAM sẵn sàng: ${stats.activeWords} từ hoạt động (gốc: ${stats.baseWords}, custom: ${stats.customWords}, blacklist: ${stats.blacklistedWords})`
        );

        // Kiểm tra kết nối API từ điển (Tầng 2) & AI fallback (Tầng 3) không chặn luồng chính
        (async () => {
            const [dictStatus, aiStatuses] = await Promise.all([
                dictApiClient.ping(),
                aiClient.checkConnections()
            ]);

            if (dictStatus.status === "DISABLED") {
                console.log("⚪ Tầng 2 Dict API: Đang tắt (ENABLE_DICT_API=false)");
            } else if (dictStatus.ok) {
                console.log(`✅ Tầng 2 Dict API kết nối OK (${dictStatus.latencyMs}ms)`);
            } else {
                console.warn(`⚠️ Tầng 2 Dict API lỗi (${dictStatus.reason}, ${dictStatus.latencyMs}ms) — sẽ tự fallback sang AI`);
            }

            for (const ai of aiStatuses) {
                if (ai.ok) {
                    console.log(`✅ Tầng 3 AI [${ai.name}] kết nối OK — model: ${ai.model} (${ai.latencyMs}ms)`);
                } else if (ai.reason === "missing_config") {
                    console.log(`⚪ Tầng 3 AI [${ai.name}]: Chưa cấu hình API key (bỏ qua)`);
                } else {
                    console.warn(`⚠️ Tầng 3 AI [${ai.name}] lỗi — model: ${ai.model} (${ai.reason}, ${ai.latencyMs}ms)`);
                }
            }
        })().catch(err => {
            console.error("Lỗi kiểm tra kết nối API:", err.message || err);
        });

        // Đồng bộ từ điển từ Google Sheet
        syncWordsFromGoogleSheet().catch(err => {
            console.error("Lỗi đồng bộ Google Sheet:", err);
        });

        // Đồng bộ danh sách Servers lên Google Sheet
        for (const guild of client.guilds.cache.values()) {
            googleSheets.upsertServer({
                guildId: guild.id,
                guildName: guild.name,
                ownerId: guild.ownerId,
                joinedAt: guild.joinedTimestamp,
                enabled: true
            }).catch(err => console.error(`Lỗi cập nhật Server ${guild.name} lên Sheet:`, err.message));
        }

        // Đồng bộ người chơi từ Google Sheet tab Users, chuyển đổi dữ liệu cũ (nếu có) và khôi phục Voice sessions
        (async () => {
            await userStatsService.syncUsersFromGoogleSheet();
            await userStatsService.migrateLegacyPlayerScores();
            voiceTracker.recoverVoiceSessions(client);
        })().catch(err => {
            console.error("⚠️ Lỗi khởi tạo hệ thống Users/Voice Tracker:", err.message || err);
        });

        registerGracefulShutdown();

        // Khởi động web dashboard
        startWebServer(client);

        // Set lại presence định kỳ mỗi 30 phút
        setInterval(() => applyPresence(client), PRESENCE_REFRESH_MS);

        // Set lại presence mỗi khi bot reconnect sau mất mạng thoáng qua
        client.on(Events.ShardResume, () => {
            console.log("Shard resumed — refreshing presence...");
            applyPresence(client);
        });
    }
};
