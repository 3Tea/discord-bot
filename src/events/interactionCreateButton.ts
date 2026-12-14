import { ButtonInteraction, Events, MessageFlags } from "discord.js";

import client from "../client";
import { enforceBlocklist } from "../util/blocklist/enforce";
import { resolveLocale } from "../util/i18n/locale";
import { t } from "../util/i18n/t";
import { logger } from "../util/log/logger.mixed";

// Unregistered button IDs belong to message component collectors. Every collector in this codebase
// lives at most a few minutes (30–120s) and edits its message on each collected click, so a message
// with no activity for this long cannot have a live collector: its buttons are dead (bot restarted or
// collector ended). Only then answer, immediately, instead of letting Discord show "This interaction
// failed". Recent messages are left alone so we never race a live collector's own acknowledgement.
const COLLECTOR_QUIET_MS = 10 * 60_000;

function hasRecentActivity(interaction: ButtonInteraction): boolean {
    const { createdTimestamp, editedTimestamp } = interaction.message;
    const lastActivity = Math.max(createdTimestamp, editedTimestamp ?? 0);
    return Date.now() - lastActivity < COLLECTOR_QUIET_MS;
}

async function replyExpired(interaction: ButtonInteraction): Promise<void> {
    if (hasRecentActivity(interaction)) return;
    const locale = await resolveLocale(interaction).catch(() => "en" as const);
    await interaction
        .reply({ content: t(locale, "common.interaction_expired"), flags: MessageFlags.Ephemeral })
        .catch(() => {
            // Acknowledged elsewhere or the token expired — nothing to do
        });
}

/** Report a handler failure privately. After deferUpdate(), editReply() would overwrite the public message. */
async function replyHandlerError(interaction: ButtonInteraction): Promise<void> {
    const locale = await resolveLocale(interaction).catch(() => "en" as const);
    const payload = { content: t(locale, "common.error"), flags: MessageFlags.Ephemeral } as const;
    if (interaction.replied || interaction.deferred) {
        await interaction.followUp(payload);
    } else {
        await interaction.reply(payload);
    }
}

export default {
    name: Events.InteractionCreate,
    once: false,
    async execute(interaction: ButtonInteraction) {
        if (!interaction.isButton()) return;
        if (await enforceBlocklist(interaction)) return;

        let button = client?.buttons.get(interaction.customId);
        if (!button && interaction.customId.includes(":")) {
            const prefix = interaction.customId.split(":")[0] ?? "";
            button = client?.buttons.get(prefix);
        }

        if (!button) {
            // Unregistered buttons are handled by message component collectors
            await replyExpired(interaction);
            return;
        }

        try {
            await button.execute(interaction);
        } catch (error) {
            logger.error(
                `[button:${interaction.customId}] ${error instanceof Error ? (error.stack ?? error.message) : "Unknown error"}`
            );
            await replyHandlerError(interaction).catch(() => {
                // Interaction expired — nothing more we can do
            });
        }
    },
};
