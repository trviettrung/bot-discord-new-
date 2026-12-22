"use strict";

const { SlashCommandBuilder, PermissionFlagsBits } = require("discord.js");
const { dictionaryStore, normalizeVi } = require("../games/wordconnect/wordGraph");
const googleSheets = require("../services/googleSheets");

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
        .setName("addword")
        .setDescription("Admin: thêm từ 2 tiếng vào tập hợp lệ (hot-reload, gỡ khỏi blacklist nếu có)")
        .addStringOption(opt =>
            opt
                .setName("word")
                .setDescription("Cụm từ tiếng Việt đúng 2 tiếng (vd: ngừa thai)")
                .setRequired(true)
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
        const normalized = normalizeVi(rawWord);
        const result = await dictionaryStore.addValidWord(normalized, "admin");

        if (!result.ok) {
            return interaction.editReply(
                `❌ Từ **"${rawWord}"** không hợp lệ! Phải gồm đúng 2 tiếng và chỉ chứa chữ cái tiếng Việt.`
            );
        }

        // Đồng bộ lên Google Sheet nếu là từ mới hoặc vừa gỡ khỏi blacklist
        if (!result.existed || result.removedFromBlacklist) {
            googleSheets
                .upsertWordToSheet({
                    word: result.word,
                    addedBy: interaction.user.id,
                    status: "active",
                    overwriteExisting: true
                })
                .catch(err => console.error("⚠️ Không thể ghi từ lên Google Sheet:", err.message));
        }

        if (result.removedFromBlacklist) {
            return interaction.editReply(
                `✅ Đã gỡ **"${result.word}"** khỏi blacklist và thêm vào tập hợp lệ (\`source: ${result.source}\`).`
            );
        }

        if (result.existed) {
            return interaction.editReply(
                `ℹ️ Từ **"${result.word}"** đã có sẵn trong từ điển (\`source: ${result.source}\`).`
            );
        }

        return interaction.editReply(
            `✅ Đã thêm **"${result.word}"** vào \`customWords.json\` và nạp ngay vào RAM (\`source: admin\`).`
        );
    }
};
