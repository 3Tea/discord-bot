"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const discord_js_1 = require("discord.js");
const redis_1 = __importDefault(require("../connector/redis"));
const enforce_1 = require("../util/blocklist/enforce");
const button_1 = require("../util/config/button");
const config_1 = require("../util/config");
const helpers_1 = require("../util/voice/helpers");
const locale_1 = require("../util/i18n/locale");
const t_1 = require("../util/i18n/t");
const logger_mixed_1 = require("../util/log/logger.mixed");
const VOICE_MODAL_IDS = [button_1.BUTTON_ID.VOICE_MODAL_RENAME, button_1.BUTTON_ID.VOICE_MODAL_LIMIT];
const LIMIT_COOLDOWN_SEC = 120;
/** Resolve the caller's owned temp voice channel, or reply with why not and return null. */
async function resolveOwnedChannel(interaction, locale) {
    const member = interaction.member;
    const voiceChannel = member?.voice.channel;
    if (!voiceChannel) {
        await interaction.editReply({ content: (0, t_1.t)(locale, "voice.not_in_channel") });
        return null;
    }
    const ownerId = await redis_1.default.getJson(voiceChannel.id);
    if (ownerId !== interaction.user.id) {
        await interaction.editReply({ content: (0, t_1.t)(locale, "voice.not_owner") });
        return null;
    }
    return voiceChannel;
}
async function handleRename(interaction, voiceChannel, locale) {
    const name = interaction.fields.getTextInputValue("voice_name_input");
    // Cooldown starts before the request; released if Discord rejects the rename outright
    const outcome = await (0, helpers_1.renameWithCooldown)(voiceChannel, name, locale);
    if (outcome === "done")
        await (0, helpers_1.updatePanel)(voiceChannel, locale);
    const key = outcome === "done" ? "voice.renamed" : "voice.rename_queued";
    // The name is user-controlled: never let it ping anyone
    await interaction.editReply({ content: (0, t_1.t)(locale, key, { name }), allowedMentions: { parse: [] } });
}
async function handleLimit(interaction, voiceChannel, locale) {
    const raw = interaction.fields.getTextInputValue("voice_limit_input");
    const limit = Number.parseInt(raw, 10);
    if (Number.isNaN(limit) || limit < 0 || limit > 99) {
        await interaction.editReply({ content: (0, t_1.t)(locale, "voice.modal.limit_invalid") });
        return;
    }
    await voiceChannel.setUserLimit(limit, `userLimit to ${limit} ${config_1.FOOTER.text}`);
    await (0, helpers_1.setCooldown)(`setUserLimit:${voiceChannel.id}`, LIMIT_COOLDOWN_SEC);
    await (0, helpers_1.updatePanel)(voiceChannel, locale);
    await interaction.editReply({ content: (0, t_1.t)(locale, "voice.limit_set", { limit }) });
}
exports.default = {
    name: discord_js_1.Events.InteractionCreate,
    once: false,
    async execute(interaction) {
        if (!interaction.isModalSubmit())
            return;
        if (await (0, enforce_1.enforceBlocklist)(interaction))
            return;
        // Only handle voice modals — other modals (e.g. confession reply) are handled by awaitModalSubmit in their button handlers
        if (!VOICE_MODAL_IDS.includes(interaction.customId))
            return;
        const locale = await (0, locale_1.resolveLocale)(interaction).catch(() => "en");
        try {
            // Acknowledge first: channel edits can be slow or rate-limited well past Discord's 3s window
            await interaction.deferReply({ flags: discord_js_1.MessageFlags.Ephemeral });
            const voiceChannel = await resolveOwnedChannel(interaction, locale);
            if (!voiceChannel)
                return;
            if (interaction.customId === button_1.BUTTON_ID.VOICE_MODAL_RENAME) {
                await handleRename(interaction, voiceChannel, locale);
            }
            else {
                await handleLimit(interaction, voiceChannel, locale);
            }
        }
        catch (error) {
            logger_mixed_1.logger.error(`[modal:${interaction.customId}] ${error instanceof Error ? (error.stack ?? error.message) : "Unknown error"}`);
            const content = (0, t_1.t)(locale, "common.error");
            if (interaction.deferred || interaction.replied) {
                await interaction.editReply({ content }).catch(() => { });
            }
            else {
                await interaction.reply({ content, flags: discord_js_1.MessageFlags.Ephemeral }).catch(() => { });
            }
        }
    },
};
