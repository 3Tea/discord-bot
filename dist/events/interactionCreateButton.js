"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const discord_js_1 = require("discord.js");
const client_1 = __importDefault(require("../client"));
const enforce_1 = require("../util/blocklist/enforce");
const locale_1 = require("../util/i18n/locale");
const t_1 = require("../util/i18n/t");
const logger_mixed_1 = require("../util/log/logger.mixed");
// Unregistered button IDs belong to message component collectors. Every collector in this codebase
// lives at most a few minutes (30–120s) and edits its message on each collected click, so a message
// with no activity for this long cannot have a live collector: its buttons are dead (bot restarted or
// collector ended). Only then answer, immediately, instead of letting Discord show "This interaction
// failed". Recent messages are left alone so we never race a live collector's own acknowledgement.
const COLLECTOR_QUIET_MS = 10 * 60_000;
function hasRecentActivity(interaction) {
    const { createdTimestamp, editedTimestamp } = interaction.message;
    const lastActivity = Math.max(createdTimestamp, editedTimestamp ?? 0);
    return Date.now() - lastActivity < COLLECTOR_QUIET_MS;
}
async function replyExpired(interaction) {
    if (hasRecentActivity(interaction))
        return;
    const locale = await (0, locale_1.resolveLocale)(interaction).catch(() => "en");
    await interaction
        .reply({ content: (0, t_1.t)(locale, "common.interaction_expired"), flags: discord_js_1.MessageFlags.Ephemeral })
        .catch(() => {
        // Acknowledged elsewhere or the token expired — nothing to do
    });
}
/** Report a handler failure privately. After deferUpdate(), editReply() would overwrite the public message. */
async function replyHandlerError(interaction) {
    const locale = await (0, locale_1.resolveLocale)(interaction).catch(() => "en");
    const payload = { content: (0, t_1.t)(locale, "common.error"), flags: discord_js_1.MessageFlags.Ephemeral };
    if (interaction.replied || interaction.deferred) {
        await interaction.followUp(payload);
    }
    else {
        await interaction.reply(payload);
    }
}
exports.default = {
    name: discord_js_1.Events.InteractionCreate,
    once: false,
    async execute(interaction) {
        if (!interaction.isButton())
            return;
        if (await (0, enforce_1.enforceBlocklist)(interaction))
            return;
        let button = client_1.default?.buttons.get(interaction.customId);
        if (!button && interaction.customId.includes(":")) {
            const prefix = interaction.customId.split(":")[0] ?? "";
            button = client_1.default?.buttons.get(prefix);
        }
        if (!button) {
            // Unregistered buttons are handled by message component collectors
            await replyExpired(interaction);
            return;
        }
        try {
            await button.execute(interaction);
        }
        catch (error) {
            logger_mixed_1.logger.error(`[button:${interaction.customId}] ${error instanceof Error ? (error.stack ?? error.message) : "Unknown error"}`);
            await replyHandlerError(interaction).catch(() => {
                // Interaction expired — nothing more we can do
            });
        }
    },
};
