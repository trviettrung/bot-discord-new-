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
        const googleSheets = require("../services/googleSheets");
        for (const guild of client.guilds.cache.values()) {
            googleSheets.upsertServer({
                guildId: guild.id,
                guildName: guild.name,
                ownerId: guild.ownerId,
                joinedAt: guild.joinedTimestamp,
                enabled: true
            }).catch(err => console.error(`Lỗi cập nhật Server ${guild.name} lên Sheet:`, err.message));
        }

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
