"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
// src/events/interactionCreate.ts
const discord_js_1 = require("discord.js");
const client_1 = __importDefault(require("../client"));
const commandLog_service_1 = require("../services/commandLog.service");
const locale_1 = require("../util/i18n/locale");
const t_1 = require("../util/i18n/t");
const audit_service_1 = require("../services/audit/audit.service");
const botOutputAudit_service_1 = require("../services/audit/botOutputAudit.service");
const enforce_1 = require("../util/blocklist/enforce");
function serializeOptions(data) {
    const result = {};
    for (const opt of data) {
        if (opt.type === 1) {
            // Subcommand
            result._subcommand = opt.name;
            if (opt.options)
                Object.assign(result, serializeOptions(opt.options));
        }
        else if (opt.type === 2) {
            // SubcommandGroup
            result._group = opt.name;
            if (opt.options)
                Object.assign(result, serializeOptions(opt.options));
        }
        else {
            result[opt.name] = opt.value;
        }
    }
    return result;
}
/**
 * Subcommands whose option values are anonymous by design and must never be
 * persisted (CommandLog) or replayed to the dev audit channels. Keyed by
 * command name → set of subcommand names. Admin subcommands of the same
 * command (setup, ban, filter-*) stay fully logged for moderation audit.
 */
const ANONYMOUS_SUBCOMMANDS = {
    confession: new Set(["submit"]),
};
const REDACTED_VALUE = "[redacted]";
function isAnonymousInvocation(interaction) {
    const subcommands = ANONYMOUS_SUBCOMMANDS[interaction.commandName];
    if (!subcommands)
        return false;
    const sub = interaction.options.getSubcommand(false);
    return sub !== null && subcommands.has(sub);
}
/** Keep the structural keys (_group/_subcommand) and replace every option value. */
function redactOptions(options) {
    const result = {};
    for (const [key, value] of Object.entries(options)) {
        result[key] = key === "_group" || key === "_subcommand" ? value : REDACTED_VALUE;
    }
    return result;
}
exports.default = {
    name: discord_js_1.Events.InteractionCreate,
    once: false,
    async execute(interaction) {
        if (!interaction.isChatInputCommand())
            return;
        if (await (0, enforce_1.enforceBlocklist)(interaction))
            return;
        const command = client_1.default?.commands.get(interaction.commandName);
        if (!command) {
            console.error(`No command matching ${interaction.commandName} was found.`);
            return;
        }
        console.log(`/${interaction.commandName} => username: ${interaction.user.username} ID: ${interaction.user.id}`);
        const startTime = Date.now();
        let success = true;
        let errorMessage;
        try {
            await command.execute(interaction);
        }
        catch (error) {
            success = false;
            errorMessage = error instanceof Error ? error.message : "Unknown error";
            console.error(error);
            const locale = await (0, locale_1.resolveLocale)(interaction).catch(() => "en");
            const errorMsg = (0, t_1.t)(locale, "common.error");
            try {
                if (!interaction.replied && !interaction.deferred) {
                    await interaction.reply({
                        content: errorMsg,
                        flags: discord_js_1.MessageFlags.Ephemeral,
                    });
                }
                else {
                    await interaction.editReply({
                        content: errorMsg,
                    });
                }
            }
            catch {
                // Interaction token expired or reply message was deleted — nothing else we can do.
            }
        }
        const latencyMs = Date.now() - startTime;
        const anonymous = isAnonymousInvocation(interaction);
        const serialized = serializeOptions(interaction.options.data);
        const entry = {
            commandName: interaction.commandName,
            userId: interaction.user.id,
            username: interaction.user.username,
            guildId: interaction.guildId ?? "DM",
            channelId: interaction.channelId,
            options: anonymous ? redactOptions(serialized) : serialized,
            success,
            errorMessage,
            latencyMs,
        };
        commandLog_service_1.CommandLogService.pushLog(entry);
        // Always drain the capture so it doesn't linger; never replay anonymous replies
        // (they can echo the confession content/number next to the author's identity).
        const captured = botOutputAudit_service_1.BotOutputAudit.takeInteractionCapture(interaction.id);
        audit_service_1.AuditService.onCommandExecuted(entry, anonymous ? undefined : captured);
    },
};
