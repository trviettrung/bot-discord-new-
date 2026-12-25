"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const googleSheets = require("../services/googleSheets");
const userStatsService = require("../services/userStatsService");
const { createVoiceTracker } = require("../services/voiceTracker");
const topCommand = require("../commands/top");

describe("1. Rejected words guard on Google Sheets", () => {
    it("upsertWordToSheet tuyệt đối không lưu từ có status='rejected'", async () => {
        const res = await googleSheets.upsertWordToSheet({
            word: "từ giả",
            addedBy: "ai:gemini",
            status: "rejected",
            overwriteExisting: true
        });
        assert.equal(res.ok, false);
        assert.equal(res.skipped, true);
        assert.equal(res.reason, "rejected_not_saved");
    });
});

describe("2. Scoring rules, duplicate win guard & guild isolation", () => {
    it("giữ nguyên công thức tính điểm getWordPoints", () => {
        assert.equal(userStatsService.getWordPoints(0), 12);
        assert.equal(userStatsService.getWordPoints(1), 11);
        assert.equal(userStatsService.getWordPoints(5), 7);
        assert.equal(userStatsService.getWordPoints(10), 2);
        assert.equal(userStatsService.getWordPoints(50), 2);
    });

    it("tính gộp thành tích xuyên suốt tất cả server và chống cộng trùng noitu_wins cho cùng gameId", async () => {
        const origGetAll = googleSheets.getAllUsersFromSheet;
        const origQueueDelta = googleSheets.queueUserDelta;
        const origQueueHistory = googleSheets.queueWordGameHistory;
        const origGetPending = googleSheets.getPendingUserDeltas;

        const recordedDeltas = [];
        const recordedHistory = [];

        googleSheets.getAllUsersFromSheet = async () => [];
        googleSheets.getPendingUserDeltas = () => [];
        googleSheets.queueUserDelta = delta => {
            recordedDeltas.push(delta);
            return true;
        };
        googleSheets.queueWordGameHistory = item => {
            recordedHistory.push(item);
            return true;
        };

        try {
            await userStatsService.syncUsersFromGoogleSheet({ force: true });

            const user = { id: "u-test-1", displayName: "Trung" };
            const r1 = await userStatsService.addScore("guild-A", user, 10, "correct_word", { gameId: "game-1" });
            assert.equal(r1.score, 10);
            assert.equal(r1.wins, 0);

            const r2 = await userStatsService.addScore("guild-A", user, 20, "dead_win", { gameId: "game-1" });
            assert.equal(r2.score, 30);
            assert.equal(r2.wins, 1);

            // Gọi lặp dead_win cùng gameId tại guild-A -> KHÔNG cộng trùng
            const rDup = await userStatsService.addScore("guild-A", user, 20, "dead_win", { gameId: "game-1" });
            assert.equal(rDup.duplicateWin, true);
            assert.equal(rDup.score, 30);
            assert.equal(rDup.wins, 1);

            // Sang guild-B chơi tiếp -> GIỮ NGUYÊN 30 điểm và cộng dồn thành 37 điểm!
            const rGuildB = await userStatsService.addScore("guild-B", user, 7, "correct_word", { gameId: "game-B1" });
            assert.equal(rGuildB.score, 37);
            assert.equal(rGuildB.wins, 1);

            // Thắng thêm 1 ván tại guild-B -> cộng dồn thành 57 điểm, 2 trận thắng!
            const rWin2 = await userStatsService.addScore("guild-B", user, 20, "dead_win", { gameId: "game-B1" });
            assert.equal(rWin2.score, 57);
            assert.equal(rWin2.wins, 2);

            assert.equal(recordedHistory.length, 2);
            assert.equal(recordedHistory[0].guildId, "guild-A");
            assert.equal(recordedHistory[1].guildId, "guild-B");
            assert.equal(recordedDeltas.length, 4);
        } finally {
            googleSheets.getAllUsersFromSheet = origGetAll;
            googleSheets.queueUserDelta = origQueueDelta;
            googleSheets.queueWordGameHistory = origQueueHistory;
            googleSheets.getPendingUserDeltas = origGetPending;
        }
    });
});

describe("3. Voice Tracker (join, move, leave, AFK, bot ignore & restart recovery)", () => {
    function makeTempFile(name) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "noitu-voice-test-"));
        return { dir, file: path.join(dir, name) };
    }

    function cleanupDir(dir) {
        fs.rmSync(dir, { recursive: true, force: true });
    }

    function makeMockStats() {
        const calls = [];
        return {
            calls,
            addVoiceSeconds(guildId, userId, durationSeconds, displayName, sessionInfo) {
                calls.push({ guildId, userId, durationSeconds, displayName, sessionInfo });
                return true;
            }
        };
    }

    function makeState({ guildId = "g1", afkChannelId = "afk-ch", userId = "u1", bot = false, displayName = "Trung", channelId = null }) {
        return {
            id: userId,
            channelId,
            guild: { id: guildId, afkChannelId },
            member: {
                id: userId,
                displayName,
                user: { id: userId, bot, username: displayName }
            }
        };
    }

    it("bỏ qua bot và AFK channel, không tính trùng khi chuyển kênh", async () => {
        const { dir, file } = makeTempFile("voice-sessions.json");
        const stats = makeMockStats();
        const tracker = createVoiceTracker({ sessionsFile: file, statsService: stats, logger: { log() {}, warn() {}, error() {} } });

        try {
            // Bot join -> bỏ qua
            const botRes = tracker.handleVoiceStateUpdate(
                makeState({ userId: "bot1", bot: true, channelId: null }),
                makeState({ userId: "bot1", bot: true, channelId: "vc-1" }),
                1_000
            );
            assert.equal(botRes.action, "ignored");

            // User join AFK -> bỏ qua
            const afkRes = tracker.handleVoiceStateUpdate(
                makeState({ channelId: null }),
                makeState({ channelId: "afk-ch" }),
                2_000
            );
            assert.equal(afkRes.action, "ignored");

            // User join vc-1 lúc t=10_000
            assert.equal(
                tracker.handleVoiceStateUpdate(
                    makeState({ channelId: null }),
                    makeState({ channelId: "vc-1" }),
                    10_000
                ).action,
                "join"
            );

            // Chuyển vc-1 -> vc-2 lúc t=40_000 (không ghi leave, không reset join_timestamp)
            assert.equal(
                tracker.handleVoiceStateUpdate(
                    makeState({ channelId: "vc-1" }),
                    makeState({ channelId: "vc-2" }),
                    40_000
                ).action,
                "move"
            );
            assert.equal(stats.calls.length, 0);

            // Toggle mute (vc-2 -> vc-2) -> giữ nguyên session
            assert.equal(
                tracker.handleVoiceStateUpdate(
                    makeState({ channelId: "vc-2" }),
                    makeState({ channelId: "vc-2" }),
                    50_000
                ).action,
                "ignored"
            );

            // Di chuyển vào AFK lúc t=70_000 -> cộng đúng 60 giây (t=10s -> t=70s)
            const leaveRes = tracker.handleVoiceStateUpdate(
                makeState({ channelId: "vc-2" }),
                makeState({ channelId: "afk-ch" }),
                70_000
            );
            assert.equal(leaveRes.action, "leave");
            assert.equal(leaveRes.durationSeconds, 60);
            assert.equal(stats.calls.length, 1);
            assert.equal(stats.calls[0].durationSeconds, 60);

            await tracker.flushDisk();
        } finally {
            tracker.stopCheckpointLoop();
            cleanupDir(dir);
        }
    });

    it("khôi phục session sau restart: giữ join_timestamp nếu còn ở voice, chỉ cộng checkpoint nếu đã rời", async () => {
        const { dir, file } = makeTempFile("voice-sessions.json");
        const saved = {
            sessions: {
                "g1:u-still-in": {
                    guild_id: "g1",
                    user_id: "u-still-in",
                    channel_id: "vc-1",
                    join_timestamp: 100_000,
                    last_checkpoint_at: 160_000,
                    display_name: "An"
                },
                "g1:u-left-cp": {
                    guild_id: "g1",
                    user_id: "u-left-cp",
                    channel_id: "vc-1",
                    join_timestamp: 100_000,
                    last_checkpoint_at: 145_000,
                    display_name: "Nam"
                },
                "g1:u-left-nocp": {
                    guild_id: "g1",
                    user_id: "u-left-nocp",
                    channel_id: "vc-1",
                    join_timestamp: 100_000,
                    last_checkpoint_at: 100_000,
                    display_name: "Huy"
                }
            }
        };
        fs.writeFileSync(file, JSON.stringify(saved), "utf8");

        const stats = makeMockStats();
        const tracker = createVoiceTracker({ sessionsFile: file, statsService: stats, logger: { log() {}, warn() {}, error() {} } });

        const mockClient = {
            guilds: {
                cache: new Map([
                    ["g1", {
                        id: "g1",
                        afkChannelId: "afk-ch",
                        voiceStates: {
                            cache: new Map([
                                ["u-still-in", makeState({ userId: "u-still-in", displayName: "An", channelId: "vc-2" })],
                                ["u-new", makeState({ userId: "u-new", displayName: "Minh", channelId: "vc-1" })],
                                ["u-bot", makeState({ userId: "u-bot", bot: true, displayName: "Bot", channelId: "vc-1" })],
                                ["u-afk", makeState({ userId: "u-afk", displayName: "Sleep", channelId: "afk-ch" })]
                            ])
                        }
                    }]
                ])
            }
        };

        try {
            const report = tracker.recoverVoiceSessions(mockClient, 200_000);
            assert.equal(report.recoveredCount, 1);
            assert.equal(report.flushedCount, 1);
            assert.equal(report.droppedCount, 1);
            assert.equal(report.startedCount, 1);

            // u-left-cp chỉ được cộng 45s (100_000 -> 145_000), KHÔNG cộng thời gian bot offline
            assert.equal(stats.calls.length, 1);
            assert.equal(stats.calls[0].userId, "u-left-cp");
            assert.equal(stats.calls[0].durationSeconds, 45);

            // u-still-in rời lúc 220_000 -> tổng 120s từ 100_000 (không mất thời gian trước restart, không cộng trùng)
            const leaveStillIn = tracker.handleVoiceStateUpdate(
                makeState({ userId: "u-still-in", displayName: "An", channelId: "vc-2" }),
                makeState({ userId: "u-still-in", displayName: "An", channelId: null }),
                220_000
            );
            assert.equal(leaveStillIn.durationSeconds, 120);

            await tracker.flushDisk();
        } finally {
            tracker.stopCheckpointLoop();
            cleanupDir(dir);
        }
    });
});

describe("4. Slash command /top voice & /top noitu", () => {
    function makeMockInteraction(subcommand, guild) {
        let replyPayload = null;
        return {
            guild,
            options: {
                getSubcommand: () => subcommand
            },
            async deferReply() {},
            async editReply(payload) {
                replyPayload = payload;
                return payload;
            },
            getReply: () => replyPayload
        };
    }

    it("hiển thị đúng /top voice, /top noitu liên server, fallback tên và dữ liệu rỗng", async () => {
        const origGetGlobal = googleSheets.getAllUsersGlobal;

        const guild = {
            id: "g-1",
            name: "Server Test",
            members: {
                cache: new Map([
                    ["u1", { displayName: "Trung" }]
                ]),
                fetch: async () => null
            }
        };

        try {
            // Dữ liệu thực giả lập từ Users sheet (GLOBAL)
            googleSheets.getAllUsersGlobal = async () => [
                { guildId: "GLOBAL", userId: "u1", displayName: "Trung cũ", noituPoints: 15000, noituWins: 125, voiceSeconds: 120 * 3600 + 30 * 60 },
                { guildId: "GLOBAL", userId: "u2", displayName: "Nam", noituPoints: 12500, noituWins: 100, voiceSeconds: 85 * 3600 + 20 * 60 },
                { guildId: "GLOBAL", userId: "u3", displayName: "An", noituPoints: 0, noituWins: 0, voiceSeconds: 60 * 3600 + 10 * 60 }
            ];

            const voiceIx = makeMockInteraction("voice", guild);
            await topCommand.execute(voiceIx);
            const voiceEmbed = voiceIx.getReply().embeds[0].toJSON();
            assert.equal(voiceEmbed.title, "🏆 TOP VOICE");
            assert.match(voiceEmbed.description, /🥇 \*\*Trung\*\* — 120 giờ 30 phút/);
            assert.match(voiceEmbed.description, /🥈 \*\*Nam\*\* — 85 giờ 20 phút/);
            assert.match(voiceEmbed.description, /🥉 \*\*An\*\* — 60 giờ 10 phút/);
            assert.equal(voiceEmbed.fields[0].value, "266 giờ 0 phút");

            const noituIx = makeMockInteraction("noitu", guild);
            await topCommand.execute(noituIx);
            const noituEmbed = noituIx.getReply().embeds[0].toJSON();
            assert.equal(noituEmbed.title, "🏆 TOP NỐI TỪ");
            assert.match(noituEmbed.description, /🥇 \*\*Trung\*\* — 15\.000 điểm \| 125 trận thắng/);
            assert.match(noituEmbed.description, /🥈 \*\*Nam\*\* — 12\.500 điểm \| 100 trận thắng/);
            assert.doesNotMatch(noituEmbed.description, /An/);

            // Dữ liệu rỗng
            googleSheets.getAllUsersGlobal = async () => [];
            const emptyIx = makeMockInteraction("noitu", guild);
            await topCommand.execute(emptyIx);
            assert.match(emptyIx.getReply().embeds[0].toJSON().description, /Chưa có dữ liệu/);

            // Lỗi Google Sheets API -> xử lý an toàn, không crash
            googleSheets.getAllUsersGlobal = async () => {
                throw new Error("HTTP 503 Service Unavailable");
            };
            const errIx = makeMockInteraction("voice", guild);
            await topCommand.execute(errIx);
            assert.match(errIx.getReply().content, /Không thể lấy bảng xếp hạng/);
        } finally {
            googleSheets.getAllUsersGlobal = origGetGlobal;
        }
    });
});
