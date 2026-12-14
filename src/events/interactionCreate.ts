// src/events/interactionCreate.ts
import { ChatInputCommandInteraction, Events, MessageFlags } from "discord.js";
import client from "../client";
import { CommandLogService } from "../services/commandLog.service";
import { resolveLocale } from "../util/i18n/locale";
import { t } from "../util/i18n/t";
import type { CommandInteractionOption } from "discord.js";
import { AuditService } from "../services/audit/audit.service";
import { BotOutputAudit } from "../services/audit/botOutputAudit.service";
import { enforceBlocklist } from "../util/blocklist/enforce";

function serializeOptions(data: readonly CommandInteractionOption[]): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const opt of data) {
        if (opt.type === 1) {
            // Subcommand
            result._subcommand = opt.name;
            if (opt.options) Object.assign(result, serializeOptions(opt.options));
        } else if (opt.type === 2) {
            // SubcommandGroup
            result._group = opt.name;
            if (opt.options) Object.assign(result, serializeOptions(opt.options));
        } else {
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
const ANONYMOUS_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
    confession: new Set(["submit"]),
};

const REDACTED_VALUE = "[redacted]";

function isAnonymousInvocation(interaction: ChatInputCommandInteraction): boolean {
    const subcommands = ANONYMOUS_SUBCOMMANDS[interaction.commandName];
    if (!subcommands) return false;
    const sub = interaction.options.getSubcommand(false);
    return sub !== null && subcommands.has(sub);
}

/** Keep the structural keys (_group/_subcommand) and replace every option value. */
function redactOptions(options: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(options)) {
        result[key] = key === "_group" || key === "_subcommand" ? value : REDACTED_VALUE;
    }
    return result;
}

export default {
    name: Events.InteractionCreate,
    once: false,
    async execute(interaction: ChatInputCommandInteraction) {
        if (!interaction.isChatInputCommand()) return;
        if (await enforceBlocklist(interaction)) return;

        const command = client?.commands.get(interaction.commandName);

        if (!command) {
            console.error(`No command matching ${interaction.commandName} was found.`);
            return;
        }

        console.log(`/${interaction.commandName} => username: ${interaction.user.username} ID: ${interaction.user.id}`);

        const startTime = Date.now();
        let success = true;
        let errorMessage: string | undefined;

        try {
            await command.execute(interaction);
        } catch (error) {
            success = false;
            errorMessage = error instanceof Error ? error.message : "Unknown error";
            console.error(error);
            const locale = await resolveLocale(interaction).catch(() => "en" as const);
            const errorMsg = t(locale, "common.error");
            try {
                if (!interaction.replied && !interaction.deferred) {
                    await interaction.reply({
                        content: errorMsg,
                        flags: MessageFlags.Ephemeral,
                    });
                } else {
                    await interaction.editReply({
                        content: errorMsg,
                    });
                }
            } catch {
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

        CommandLogService.pushLog(entry);
        // Always drain the capture so it doesn't linger; never replay anonymous replies
        // (they can echo the confession content/number next to the author's identity).
        const captured = BotOutputAudit.takeInteractionCapture(interaction.id);
        AuditService.onCommandExecuted(entry, anonymous ? undefined : captured);
    },
};
