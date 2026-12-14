import { Events, MessageFlags, UserSelectMenuInteraction } from "discord.js";

import client from "../client";
import { enforceBlocklist } from "../util/blocklist/enforce";
import { resolveLocale } from "../util/i18n/locale";
import { t } from "../util/i18n/t";
import { logger } from "../util/log/logger.mixed";

/** Report a handler failure privately. After deferUpdate(), editReply() would overwrite the public message. */
async function replyHandlerError(interaction: UserSelectMenuInteraction): Promise<void> {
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
    async execute(interaction: UserSelectMenuInteraction) {
        if (!interaction.isUserSelectMenu()) return;
        if (await enforceBlocklist(interaction)) return;

        const handler = client?.selectMenus.get(interaction.customId);

        if (!handler) {
            // May belong to a message component collector — leave it to the collector
            logger.debug(`No select menu handler matching ${interaction.customId} was found.`);
            return;
        }

        try {
            await handler.execute(interaction);
        } catch (error) {
            logger.error(
                `[select:${interaction.customId}] ${error instanceof Error ? (error.stack ?? error.message) : "Unknown error"}`
            );
            await replyHandlerError(interaction).catch(() => {
                // Interaction expired — nothing more we can do
            });
        }
    },
};
