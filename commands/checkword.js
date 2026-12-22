"use strict";

const { SlashCommandBuilder, PermissionFlagsBits } = require("discord.js");
const { validateWord } = require("../games/wordconnect/wordGraph");

const BOT_OWNER_ID = process.env.BOT_OWNER_ID || "772059345990189066";

function hasAdminPermission(interaction) {
    if (interaction.user.id === BOT_OWNER_ID) return true;
    const permissions = interaction.memberPermissions;
    if (!permissions) return false;
    return (
        permissions.has(PermissionFlagsBits.Administrator) ||
        permissions.has(PermissionFlagsBits.ManageGuild)
    );
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName("checkword")
        .setDescription("Admin: kiểm tra xem một từ đang được duyệt ở tầng nào")
        .addStringOption(opt =>
            opt
                .setName("word")
                .setDescription("Cụm từ cần kiểm tra")
                .setRequired(true)
        )
        .addBooleanOption(opt =>
            opt
                .setName("dryrun")
                .setDescription("Không lưu kết quả API/AI vào cache (mặc định: true)")
                .setRequired(false)
        ),

    async execute(interaction) {
        if (!interaction.guild) {
            return interaction.reply({
                content: "❌ Lệnh này chỉ dùng được trong server.",
                ephemeral: true
            });
        }

        if (!hasAdminPermission(interaction)) {
            return interaction.reply({
                content: "❌ Bạn cần quyền **Quản lý máy chủ** hoặc là **Chủ bot** để dùng lệnh này.",
                ephemeral: true
            });
        }

        await interaction.deferReply({ ephemeral: true });

        const rawWord = interaction.options.getString("word", true);
        const dryRun = interaction.options.getBoolean("dryrun") ?? true;

        const result = await validateWord(rawWord, {
            skipHardRules: true,
            dryRun
        });

        const icon = result.status === "VALID"
            ? "✅"
            : (result.status === "INVALID" ? "❌" : "⚠️");

        const lines = [
            `${icon} **Kết quả kiểm tra từ:** \`${result.word || rawWord}\``,
            `• **Trạng thái:** \`${result.status}\``,
            `• **Tầng quyết định:** \`${result.tier}\``,
            `• **Nguồn:** \`${result.origin || result.source}\``,
            `• **Lý do:** \`${result.reason || "-"}\``,
            `• **Độ trễ:** \`${result.latencyMs}ms\``,
            `• **Chế độ:** \`${dryRun ? "dry-run (không ghi cache)" : "live (có ghi cache)"}\``
        ];

        return interaction.editReply(lines.join("\n"));
    }
};
