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
        if (!interaction.isUserSelectMenu())
            return;
        if (await (0, enforce_1.enforceBlocklist)(interaction))
            return;
        const handler = client_1.default?.selectMenus.get(interaction.customId);
        if (!handler) {
            // May belong to a message component collector — leave it to the collector
            logger_mixed_1.logger.debug(`No select menu handler matching ${interaction.customId} was found.`);
            return;
        }
        try {
            await handler.execute(interaction);
        }
        catch (error) {
            logger_mixed_1.logger.error(`[select:${interaction.customId}] ${error instanceof Error ? (error.stack ?? error.message) : "Unknown error"}`);
            await replyHandlerError(interaction).catch(() => {
                // Interaction expired — nothing more we can do
            });
        }
    },
};
