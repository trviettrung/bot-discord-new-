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
        .setName("removeword")
        .setDescription("Admin: xóa từ khỏi tập hợp lệ và (mặc định) đưa vào blacklist")
        .addStringOption(opt =>
            opt
                .setName("word")
                .setDescription("Cụm từ tiếng Việt đúng 2 tiếng cần xóa")
                .setRequired(true)
        )
        .addBooleanOption(opt =>
            opt
                .setName("blacklist")
                .setDescription("Có đưa vào blacklist.json để chặn API/AI duyệt lại không? (mặc định: true)")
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
        const addToBlacklist = interaction.options.getBoolean("blacklist") ?? true;
        const normalized = normalizeVi(rawWord);

        const result = await dictionaryStore.removeWord(normalized, {
            addToBlacklist,
            source: "admin"
        });

        if (!result.ok) {
            return interaction.editReply(
                `❌ Từ **"${rawWord}"** không hợp lệ! Phải gồm đúng 2 tiếng và chỉ chứa chữ cái tiếng Việt.`
            );
        }

        if (result.blacklisted) {
            googleSheets
                .upsertWordToSheet({
                    word: result.word,
                    addedBy: interaction.user.id,
                    status: "rejected",
                    overwriteExisting: true
                })
                .catch(err => console.error("⚠️ Không thể cập nhật từ rejected lên Google Sheet:", err.message));

            return interaction.editReply(
                `🗑️ Đã xóa **"${result.word}"** khỏi tập hợp lệ và thêm vào \`blacklist.json\` (\`source: admin\`, hot-reload ngay).`
            );
        }

        if (result.existedInBase) {
            return interaction.editReply(
                `ℹ️ Từ **"${result.word}"** nằm trong từ điển gốc \`wordPairs.json\` (chỉ đọc). Hãy bật \`blacklist: true\` nếu muốn chặn từ này.`
            );
        }

        if (result.removedFromCustom) {
            return interaction.editReply(
                `🗑️ Đã xóa hẳn **"${result.word}"** khỏi \`customWords.json\` (không đưa vào blacklist).`
            );
        }

        return interaction.editReply(
            `ℹ️ Từ **"${result.word}"** không có trong \`customWords.json\` hoặc \`blacklist.json\`.`
        );
    }
};
