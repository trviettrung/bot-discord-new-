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
        return {
            name: cached.displayName || cached.user?.globalName || cached.user?.username || entry.displayName || entry.userId,
            left: false
        };
    }

    if (guild.members?.fetch) {
        const fetched = await guild.members.fetch(entry.userId).catch(() => null);
        if (fetched) {
            return {
                name: fetched.displayName || fetched.user?.globalName || fetched.user?.username || entry.displayName || entry.userId,
                left: false
            };
        }
    }

    return {
        name: String(entry.displayName || "").trim() || `User ${entry.userId}`,
        left: true
    };
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName("top")
        .setDescription("Xem bảng xếp hạng Voice và Nối Từ")
        .addSubcommand(sub =>
            sub
                .setName("voice")
                .setDescription("Xem Top 10 thành viên tham gia Voice nhiều nhất trong server này")
        )
        .addSubcommand(sub =>
            sub
                .setName("noitu")
                .setDescription("Xem Top 10 người chơi Nối Từ điểm cao nhất")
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
            const callerId = interaction.user?.id || null;
            const callerDisplayName = String(
                interaction.member?.displayName ||
                interaction.user?.globalName ||
                interaction.user?.username ||
                ""
            ).trim();

            if (sub === "voice") {
                const { topList, callerEntry } = await userStatsService.getVoiceLeaderboard(guild.id, 10, callerId);

                if (topList.length === 0) {
                    const emptyEmbed = new EmbedBuilder()
                        .setTitle("🏆 TOP VOICE SERVER")
                        .setColor(0x5865F2)
                        .setDescription("Chưa có dữ liệu thời gian tham gia Voice trong server này.")
                        .setFooter({ text: guild.name })
                        .setTimestamp();

                    return interaction.editReply({ embeds: [emptyEmbed] });
                }

                const resolvedNames = await Promise.all(
                    topList.map(entry => resolveMemberDisplayName(guild, entry))
                );

                const totalSecondsTop10 = topList.reduce((sum, item) => sum + item.voiceSeconds, 0);
                const lines = topList.map((entry, idx) => {
                    const rankText = formatRank(entry.rank);
                    const member = resolvedNames[idx];
                    const nameText = member.left ? `**${member.name}** *(đã rời server)*` : `**${member.name}**`;
                    const gap = entry.rank === 3 ? "\n" : "";
                    return `${rankText} ${nameText} — ${formatDurationVi(entry.voiceSeconds)}${gap}`;
                });

                lines.push("----");
                if (callerEntry) {
                    const callerName = callerDisplayName || callerEntry.displayName || callerEntry.userId;
                    lines.push(`Bạn: **#${callerEntry.rank}** — **${callerName}** — ${formatDurationVi(callerEntry.voiceSeconds)}`);
                } else {
                    lines.push("Bạn: **Chưa có hạng**");
                }

                const embed = new EmbedBuilder()
                    .setTitle("🏆 TOP VOICE SERVER")
                    .setColor(0x5865F2)
                    .setDescription(lines.join("\n"))
                    .addFields({
                        name: "Tổng thời gian Top 10",
                        value: formatDurationVi(totalSecondsTop10),
                        inline: true
                    })
                    .setFooter({ text: guild.name })
                    .setTimestamp();

                return interaction.editReply({ embeds: [embed] });
            }

            if (sub === "noitu") {
                const { topList, callerEntry } = await userStatsService.getNoiTuLeaderboard(10, callerId);

                if (topList.length === 0) {
                    const emptyEmbed = new EmbedBuilder()
                        .setTitle("🏆 TOP NỐI TỪ")
                        .setColor(0x00AE86)
                        .setDescription("Chưa có dữ liệu điểm Nối Từ.")
                        .setTimestamp();

                    return interaction.editReply({ embeds: [emptyEmbed] });
                }

                const resolvedNames = await Promise.all(
                    topList.map(entry => resolveMemberDisplayName(guild, entry))
                );

                const lines = topList.map((entry, idx) => {
                    const rankText = formatRank(entry.rank);
                    const gap = entry.rank === 3 ? "\n" : "";
                    return `${rankText} **${resolvedNames[idx].name}** — ${formatNumberVi(entry.noituPoints)} điểm | ${formatNumberVi(entry.noituWins)} trận thắng${gap}`;
                });

                lines.push("----");
                if (callerEntry) {
                    const callerName = callerDisplayName || callerEntry.displayName || callerEntry.userId;
                    lines.push(`Bạn: **#${callerEntry.rank}** — **${callerName}** — ${formatNumberVi(callerEntry.noituPoints)} điểm | ${formatNumberVi(callerEntry.noituWins)} trận thắng`);
                } else {
                    lines.push("Bạn: **Chưa có hạng**");
                }

                const embed = new EmbedBuilder()
                    .setTitle("🏆 TOP NỐI TỪ")
                    .setColor(0x00AE86)
                    .setDescription(lines.join("\n"))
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
