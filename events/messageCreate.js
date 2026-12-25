"use strict";

const fs = require("fs");
const path = require("path");
const { PermissionFlagsBits } = require("discord.js");

const {
    validateWord,
    isDeadWord,
    getRandomWord,
    getNextWords,
    getNextWordCount,
    toMatchKey
} = require("../games/wordconnect/wordGraph");

const { parseBooleanEnv } = require("../games/wordconnect/dictApiClient");
const { ChannelLock, CooldownTracker } = require("../games/wordconnect/channelLock");

const {
    getGame,
    saveGame,
    deleteGame
} = require("../games/wordconnect/gameManager");

const { increment } = require("../services/stats");

const {
    getWordPoints,
    generateGameId,
    addScore
} = require("../games/wordconnect/playerStore");

const {
    handleVoiceMessageCommand
} = require("../games/voiceconnect/voiceManager");

const OWNER_ID = process.env.BOT_OWNER_ID || "772059345990189066";
const STRICT_CHANNEL_MODE = parseBooleanEnv(process.env.STRICT_CHANNEL_MODE, false);
const ENFORCE_CONSECUTIVE_TURN = parseBooleanEnv(process.env.ENFORCE_CONSECUTIVE_TURN, true);

const configuredRepeatWindow = Number.parseInt(process.env.WORDCONNECT_REPEAT_WINDOW || "0", 10);
// 0 = kiểm tra lặp trong toàn bộ lịch sử ván hiện tại (tối đa 5000 từ để giới hạn RAM)
const REPEAT_WINDOW = Number.isFinite(configuredRepeatWindow) && configuredRepeatWindow >= 0
    ? configuredRepeatWindow
    : 0;
const MAX_HISTORY_SIZE = 5000;

const configuredCooldownMs = Number.parseInt(process.env.WORDCONNECT_PLAYER_COOLDOWN_MS || "500", 10);
const PLAYER_COOLDOWN_MS = Number.isFinite(configuredCooldownMs) && configuredCooldownMs >= 0
    ? configuredCooldownMs
    : 500;

const channelLock = new ChannelLock();
const cooldownTracker = new CooldownTracker(PLAYER_COOLDOWN_MS);

function react(message, emoji) {
    return message
        .react(emoji)
        .catch(console.error);
}

const rejectedWordsFile = path.join(
    __dirname,
    "..",
    "data",
    "rejected-player-words.txt"
);

function logRejectedWord(message, word, reason) {
    fs.mkdirSync(path.dirname(rejectedWordsFile), { recursive: true });

    const line = [
        new Date().toISOString(),
        message.guild.id,
        message.channel.id,
        message.author.id,
        reason,
        word
    ].join("\t");

    fs.appendFile(
        rejectedWordsFile,
        `${line}\n`,
        "utf8",
        error => {
            if (error) console.error(error);
        }
    );
}

async function rejectWord(message, word, reason, penalty = 0, scoreReason = null, gameId = "") {
    logRejectedWord(message, word, reason);

    if (penalty !== 0) {
        await addScore(
            message.guild.id,
            message.author,
            penalty,
            scoreReason || reason,
            { gameId }
        );
    }

    return react(message, "❌");
}

function getActiveHistory(usedWords) {
    const list = Array.isArray(usedWords) ? usedWords : [];
    if (REPEAT_WINDOW > 0) {
        return list.slice(-REPEAT_WINDOW);
    }
    return list;
}

module.exports = {
    name: "messageCreate",

    async execute(message) {
        if (message.author.bot) return;
        if (!message.guild) return;

        // Đếm tin nhắn nhận được
        increment("messagesReceived");

        const rawContent = message.content.trim();
        if (!rawContent) return;

        /*
        ========================
        VOICE COMMANDS (?join, ?out, etc.)
        ========================
        */
        if (rawContent.startsWith("?") || rawContent.startsWith("#")) {
            const handled = await handleVoiceMessageCommand(message);
            if (handled) return;
        }

        /*
        ========================
        COMMAND: !qrTrung
        ========================
        */
        const contentTrimmed = rawContent.toLowerCase();
        if (contentTrimmed === "!qrtrung") {
            const qrImagePath = path.join(__dirname, "..", "assets", "qr_trung.jpg");
            if (fs.existsSync(qrImagePath)) {
                return message.reply({
                    files: [qrImagePath]
                }).catch(console.error);
            }
        }

        /*
        ========================
        OWNER SECRET / QUICK COMMANDS (!hint, !end, ?hint, ?end)
        ========================
        */
        const isOwner = message.author.id === OWNER_ID;

        if (isOwner && (contentTrimmed === "!hint" || contentTrimmed === "?hint")) {
            message.delete().catch(() => {});

            const game = getGame(message.guild.id);
            if (!game) {
                return message.author.send("Chưa có ván nối từ nào đang chạy trong server.").catch(() => {});
            }

            const recentKeys = new Set(getActiveHistory(game.usedWords).map(toMatchKey));
            const nextWords = getNextWords(game.currentWord).filter(word => !recentKeys.has(toMatchKey(word)));
            const safeWords = nextWords.filter(word => !isDeadWord(word));
            const pool = safeWords.length > 0 ? safeWords : nextWords;
            const hintWord = pool.length > 0 ? pool[Math.floor(Math.random() * pool.length)] : null;

            if (!hintWord) {
                return message.author.send(`Không tìm được gợi ý hợp lệ cho từ **${game.currentWord}**.`).catch(() => {});
            }

            return message.author.send(`💡 [Gợi ý bí mật] Từ hiện tại: **${game.currentWord}** ➔ Gợi ý: **${hintWord}**`).catch(async () => {
                const tempMsg = await message.channel.send(`💡 Gợi ý cho ${message.author}: **${hintWord}**`);
                setTimeout(() => tempMsg.delete().catch(() => {}), 6000);
            });
        }

        if (contentTrimmed === "!end" || contentTrimmed === "?end") {
            const canManage = message.member?.permissions?.has(PermissionFlagsBits?.ManageGuild || 32n);
            if (isOwner || canManage) {
                const hadGame = getGame(message.guild.id);
                if (hadGame) {
                    deleteGame(message.guild.id);
                    return message.reply("Đã kết thúc ván nối từ hiện tại.");
                } else {
                    return message.reply("Hiện không có ván nối từ nào đang chạy.");
                }
            }
        }

        // Bỏ qua các tin nhắn bắt đầu bằng tiền tố lệnh
        if (/^[?!#/]/.test(rawContent)) return;

        /*
        ========================
        CHECK ACTIVE GAME
        ========================
        */
        const initialGame = getGame(message.guild.id);
        if (!initialGame) return;
        if (initialGame.channelId && message.channel.id !== initialGame.channelId) return;

        // Ở chế độ thường (mặc định), bỏ qua tin nhắn chat không gồm đúng 2 tiếng để tránh spam ❌.
        // Lưu ý: các lượt 2 token có số/dấu câu (vd: "học1 sinh", "giã t]") VẪN được chuyển vào validator để thả ❌.
        const rawTokens = rawContent.split(/\s+/).filter(Boolean);
        if (!STRICT_CHANNEL_MODE && rawTokens.length !== 2) {
            return;
        }

        // Chống spam quá nhanh theo kênh + người chơi
        const cooldownKey = `${message.channel.id}:${message.author.id}`;
        const cooldown = cooldownTracker.checkAndMark(cooldownKey);
        if (!cooldown.allowed) {
            return react(message, "⏳");
        }

        /*
        ========================
        LOCK THEO KÊNH & KIỂM TRA 3 TẦNG
        ========================
        */
        return channelLock.run(message.channel.id, async () => {
            const game = getGame(message.guild.id);
            if (!game) return;
            if (game.channelId && message.channel.id !== game.channelId) return;

            if (!game.gameId) {
                game.gameId = generateGameId(message.guild.id);
            }
            const currentGameId = game.gameId;

            const result = await validateWord(rawContent, {
                currentWord: game.currentWord,
                usedWords: getActiveHistory(game.usedWords),
                lastPlayer: game.lastPlayer,
                authorId: message.author.id,
                enforceConsecutiveTurn: ENFORCE_CONSECUTIVE_TURN
            });

            /*
            ------------------------
            UNKNOWN: Cả từ điển & AI đều lỗi -> KHÔNG phạt, KHÔNG ghi blacklist, KHÔNG đổi lượt
            ------------------------
            */
            if (result.status === "UNKNOWN") {
                await react(message, "⚠️");
                return message.reply({
                    content: "⚠️ Hệ thống từ điển/AI đang tạm gián đoạn hoặc quá tải. Vui lòng thử lại sau nhé! (Lượt chơi và điểm số được giữ nguyên.)",
                    allowedMentions: { repliedUser: false }
                }).catch(console.error);
            }

            /*
            ------------------------
            INVALID: Luật cứng / blacklist / AI từ chối
            ------------------------
            */
            if (result.status === "INVALID") {
                if (result.reason === "consecutive_turn") {
                    return rejectWord(message, result.word || rawContent, "consecutive_turn", -2, "consecutive_turn", currentGameId);
                }

                if (result.reason === "repeat_word") {
                    const score = await addScore(
                        message.guild.id,
                        message.author,
                        -1,
                        "repeat_word",
                        { gameId: currentGameId }
                    );
                    logRejectedWord(message, result.word, "repeat_word");
                    await react(message, "❌");
                    return message.channel.send(
                        `Từ **${result.word}** đã được dùng trong ván này. (-1 điểm, còn ${score.score} điểm)`
                    ).catch(console.error);
                }

                if (result.reason === "blacklisted" || result.reason === "ai_invalid") {
                    return rejectWord(message, result.word, result.reason, -2, "unknown_word", currentGameId);
                }

                // invalid_format / wrong_connect
                return rejectWord(message, result.word || rawContent, result.reason, 0, null, currentGameId);
            }

            /*
            ------------------------
            VALID
            ------------------------
            */
            const acceptedWord = result.word;
            const nextWordCount = getNextWordCount(acceptedWord);
            const wordPoints = getWordPoints(nextWordCount);

            const score = await addScore(
                message.guild.id,
                message.author,
                wordPoints,
                "correct_word",
                { gameId: currentGameId }
            );

            game.turnCount =
                (
                    Number.isInteger(game.turnCount)
                        ? game.turnCount
                        : Math.max((game.usedWords?.length || 1) - 1, 0)
                ) + 1;

            game.currentWord = acceptedWord;
            if (!Array.isArray(game.usedWords)) {
                game.usedWords = [];
            }
            game.usedWords.push(acceptedWord);

            const maxKeep = REPEAT_WINDOW > 0 ? REPEAT_WINDOW : MAX_HISTORY_SIZE;
            if (game.usedWords.length > maxKeep) {
                game.usedWords.splice(0, game.usedWords.length - maxKeep);
            }

            game.lastPlayer = message.author.id;

            await react(message, "✅");

            if (isDeadWord(acceptedWord)) {
                let totalScore = score.score;
                let bonusText = "";

                if (game.turnCount >= 3 && !game.roundWinnerAwarded) {
                    game.roundWinnerAwarded = true;
                    const bonus = await addScore(
                        message.guild.id,
                        message.author,
                        20,
                        "dead_win",
                        { gameId: currentGameId }
                    );
                    totalScore = bonus.score;
                    if (!bonus.duplicateWin) {
                        bonusText = " +20 điểm chốt hạ";
                    }
                }

                const nextWord = getRandomWord();
                if (!nextWord) {
                    saveGame(message.guild.id);
                    return message.channel.send(
                        `🏆 ${message.author} đã thắng với từ **${acceptedWord}**. (+${wordPoints} điểm${bonusText}, tổng ${totalScore} điểm)\nKhông thể bắt đầu vòng mới vì không có từ random.`
                    );
                }

                game.currentWord = nextWord;
                game.usedWords = [nextWord];
                game.lastPlayer = null;
                game.turnCount = 0;
                game.gameId = generateGameId(message.guild.id);
                game.roundWinnerAwarded = false;

                saveGame(message.guild.id);

                return message.channel.send(
                    `🏆 ${message.author} đã thắng với từ **${acceptedWord}**! (+${wordPoints} điểm${bonusText}, tổng ${totalScore} điểm)\nVòng mới bắt đầu với từ: **${nextWord}**`
                );
            }

            saveGame(message.guild.id);
            return null;
        });
    }
};
