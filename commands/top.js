"use strict";

const { SlashCommandBuilder, EmbedBuilder } = require("discord.js");
const userStatsService = require("../services/userStatsService");

function formatRank(rank) {
    if (rank === 1) return "🥇";
    if (rank === 2) return "🥈";
    if (rank === 3) return "🥉";
    return `${rank}.`;
}

function formatNumberVi(value) {
    return (Number(value) || 0).toLocaleString("vi-VN");
}

function formatDurationVi(totalSeconds) {
    const safe = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const hours = Math.floor(safe / 3600);
    const minutes = Math.floor((safe % 3600) / 60);
    const seconds = safe % 60;

    if (hours > 0) {
        return `${formatNumberVi(hours)} giờ ${minutes} phút`;
    }
    if (minutes > 0) {
        return `${minutes} phút`;
    }
    return `${seconds} giây`;
}

async function resolveMemberDisplayName(guild, entry) {
    const cached = guild.members?.cache?.get(entry.userId);
    if (cached) {
        return cached.displayName || cached.user?.globalName || cached.user?.username || entry.displayName || entry.userId;
    }

    if (guild.members?.fetch) {
        const fetched = await guild.members.fetch(entry.userId).catch(() => null);
        if (fetched) {
            return fetched.displayName || fetched.user?.globalName || fetched.user?.username || entry.displayName || entry.userId;
        }
    }

    return String(entry.displayName || "").trim() || `User ${entry.userId}`;
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName("top")
        .setDescription("Xem bảng xếp hạng liên server (tất cả server)")
        .addSubcommand(sub =>
            sub
                .setName("voice")
                .setDescription("Xem Top 10 thành viên tham gia Voice nhiều nhất (tất cả server)")
        )
        .addSubcommand(sub =>
            sub
                .setName("noitu")
                .setDescription("Xem Top 10 người chơi Nối Từ điểm cao nhất (tất cả server)")
        ),

    formatDurationVi,
    formatRank,
    formatNumberVi,

    async execute(interaction) {
        await interaction.deferReply();

        if (!interaction.guild) {
            return interaction.editReply({
                content: "❌ Lệnh này chỉ dùng được bên trong Server Discord."
            });
        }

        const sub = interaction.options.getSubcommand();
        const guild = interaction.guild;

        try {
            if (sub === "voice") {
                const topList = await userStatsService.getTopVoice(10);

                if (topList.length === 0) {
                    const emptyEmbed = new EmbedBuilder()
                        .setTitle("🏆 TOP VOICE")
                        .setColor(0x5865F2)
                        .setDescription("Chưa có dữ liệu thời gian tham gia Voice.")
                        .setFooter({ text: "Tất cả server • Dữ liệu từ Google Sheets" })
                        .setTimestamp();

                    return interaction.editReply({ embeds: [emptyEmbed] });
                }

                const resolvedNames = await Promise.all(
                    topList.map(entry => resolveMemberDisplayName(guild, entry))
                );

                const totalSecondsTop10 = topList.reduce((sum, item) => sum + item.voiceSeconds, 0);
                const lines = topList.map((entry, idx) => {
                    const rankText = formatRank(entry.rank);
                    const gap = entry.rank === 3 ? "\n" : "";
                    return `${rankText} **${resolvedNames[idx]}** — ${formatDurationVi(entry.voiceSeconds)}${gap}`;
                });

                const embed = new EmbedBuilder()
                    .setTitle("🏆 TOP VOICE")
                    .setColor(0x5865F2)
                    .setDescription(lines.join("\n"))
                    .addFields({
                        name: "Tổng thời gian Top 10",
                        value: formatDurationVi(totalSecondsTop10),
                        inline: true
                    })
                    .setFooter({ text: "Tất cả server • Dữ liệu từ Google Sheets" })
                    .setTimestamp();

                return interaction.editReply({ embeds: [embed] });
            }

            if (sub === "noitu") {
                const topList = await userStatsService.getTopNoiTu(10);

                if (topList.length === 0) {
                    const emptyEmbed = new EmbedBuilder()
                        .setTitle("🏆 TOP NỐI TỪ")
                        .setColor(0x00AE86)
                        .setDescription("Chưa có dữ liệu điểm Nối Từ.")
                        .setFooter({ text: "Tất cả server • Dữ liệu từ Google Sheets" })
                        .setTimestamp();

                    return interaction.editReply({ embeds: [emptyEmbed] });
                }

                const resolvedNames = await Promise.all(
                    topList.map(entry => resolveMemberDisplayName(guild, entry))
                );

                const lines = topList.map((entry, idx) => {
                    const rankText = formatRank(entry.rank);
                    const gap = entry.rank === 3 ? "\n" : "";
                    return `${rankText} **${resolvedNames[idx]}** — ${formatNumberVi(entry.noituPoints)} điểm | ${formatNumberVi(entry.noituWins)} trận thắng${gap}`;
                });

                const embed = new EmbedBuilder()
                    .setTitle("🏆 TOP NỐI TỪ")
                    .setColor(0x00AE86)
                    .setDescription(lines.join("\n"))
                    .setFooter({ text: "Tất cả server • Dữ liệu từ Google Sheets" })
                    .setTimestamp();

                return interaction.editReply({ embeds: [embed] });
            }

            return interaction.editReply({
                content: "❌ Subcommand không hợp lệ."
            });
        } catch (err) {
            console.error(`Lỗi khi xử lý /top ${sub}:`, err.message || err);
            return interaction.editReply({
                content: "⚠️ Không thể lấy bảng xếp hạng từ Google Sheets lúc này. Vui lòng thử lại sau."
            });
        }
    }
};
