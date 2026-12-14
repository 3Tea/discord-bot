"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const discord_js_1 = require("discord.js");
const confession_model_1 = __importDefault(require("../models/confession.model"));
const confession_service_1 = require("../services/confession/confession.service");
const currency_service_1 = __importDefault(require("../services/economy/currency.service"));
const button_1 = require("../util/config/button");
const locale_1 = require("../util/i18n/locale");
const t_1 = require("../util/i18n/t");
const logger_mixed_1 = require("../util/log/logger.mixed");
exports.default = {
    id: button_1.BUTTON_ID.CONFESSION_REPLY,
    async execute(interaction) {
        const locale = await (0, locale_1.resolveLocale)(interaction).catch(() => "en");
        if (!interaction.inGuild() || !interaction.guildId) {
            await interaction.reply({ flags: discord_js_1.MessageFlags.Ephemeral, content: (0, t_1.t)(locale, "confession.guild_only") });
            return;
        }
        const mongoId = interaction.customId.split(":")[1];
        if (!(0, confession_service_1.isObjectIdString)(mongoId)) {
            await interaction.reply({ flags: discord_js_1.MessageFlags.Ephemeral, content: (0, t_1.t)(locale, "confession.button.invalid") });
            return;
        }
        const modal = (0, confession_service_1.buildConfessionReplyModal)(mongoId, {
            title: (0, t_1.t)(locale, "confession.reply_modal_title"),
            inputLabel: (0, t_1.t)(locale, "confession.reply_modal_label"),
        });
        await interaction.showModal(modal);
        const submitted = await interaction
            .awaitModalSubmit({
            filter: (i) => i.customId === `${button_1.BUTTON_ID.CONFESSION_REPLY_MODAL}:${mongoId}` &&
                i.user.id === interaction.user.id,
            time: 300_000,
        })
            .catch(() => null);
        if (!submitted)
            return;
        try {
            await submitted.deferReply({ flags: discord_js_1.MessageFlags.Ephemeral });
            const content = submitted.fields.getTextInputValue("reply_content");
            const message = await processReply(interaction, mongoId, content, locale);
            await submitted.editReply({ content: message });
        }
        catch (error) {
            logger_mixed_1.logger.error(`[confessionReply] ${interaction.user.id}: ${error instanceof Error ? error.message : "Unknown error"}`);
            // Answer on the modal submission (not the original button) so the user's
            // ephemeral "thinking…" state always resolves.
            const payload = { content: (0, t_1.t)(locale, "common.error") };
            if (submitted.deferred || submitted.replied) {
                await submitted.editReply(payload).catch(() => { });
            }
            else {
                await submitted.reply({ ...payload, flags: discord_js_1.MessageFlags.Ephemeral }).catch(() => { });
            }
        }
    },
};
/** Run the reply flow and return the localized message to show the replier. */
async function processReply(interaction, mongoId, content, locale) {
    const guildId = interaction.guildId;
    const doc = await confession_model_1.default.findById(mongoId).exec();
    if (!doc || doc.guildId !== guildId || doc.status !== "published" || !doc.publicMessageId) {
        return (0, t_1.t)(locale, "confession.reply_not_found");
    }
    const result = await (0, confession_service_1.handleConfessionReply)({
        confessionMongoId: mongoId,
        guildId,
        userId: interaction.user.id,
        content,
        channel: interaction.channel,
        publicMessageId: doc.publicMessageId,
        confessionNumber: doc.number,
    });
    if (result.ok)
        return (0, t_1.t)(locale, "confession.reply_success");
    switch (result.code) {
        case "banned":
            return result.expiresAt
                ? (0, t_1.t)(locale, "confession.banned_until", {
                    time: `<t:${Math.floor(result.expiresAt.getTime() / 1000)}:R>`,
                })
                : (0, t_1.t)(locale, "confession.banned");
        case "keyword_blocked":
            return (0, t_1.t)(locale, "confession.reply_keyword_blocked");
        case "insufficient_coin": {
            const balance = (await currency_service_1.default.getBalance(interaction.user.id, guildId)).coin;
            return (0, t_1.t)(locale, "confession.reply_insufficient_coin", { cost: confession_service_1.CONFESSION_REPLY_COST_COIN, balance });
        }
        case "not_found":
            return (0, t_1.t)(locale, "confession.reply_not_found");
        case "empty":
            return (0, t_1.t)(locale, "confession.reply_empty");
        case "thread_failed":
        case "send_failed":
            return (0, t_1.t)(locale, "confession.send_failed");
    }
}
