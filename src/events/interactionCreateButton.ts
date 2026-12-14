import { ButtonInteraction, Events, MessageFlags } from "discord.js";

import client from "../client";
import { enforceBlocklist } from "../util/blocklist/enforce";
import { resolveLocale } from "../util/i18n/locale";
import { t } from "../util/i18n/t";
import { logger } from "../util/log/logger.mixed";

// Unregistered button IDs belong to message component collectors. If nothing has acknowledged the
// click by then, no live collector owns it (bot restarted, collector ended, or the click came from
// someone the collector filters out), so tell the user instead of letting Discord show
// "This interaction failed". Kept below Discord's 3s acknowledgement deadline.
const UNHANDLED_ACK_GRACE_MS = 2_500;

function scheduleUnhandledFallback(interaction: ButtonInteraction): void {
    setTimeout(() => {
        if (interaction.replied || interaction.deferred) return;
        resolveLocale(interaction)
            .catch(() => "en" as const)
            .then((locale) =>
                interaction.reply({
                    content: t(locale, "common.interaction_expired"),
                    flags: MessageFlags.Ephemeral,
                })
            )
            .catch(() => {
                // A collector acknowledged it at the last moment, or the token expired — nothing to do
            });
    }, UNHANDLED_ACK_GRACE_MS);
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
            scheduleUnhandledFallback(interaction);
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
