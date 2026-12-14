import { ButtonInteraction, MessageFlags, TextChannel } from "discord.js";

import ConfessionModel from "../models/confession.model";
import {
    buildConfessionReplyModal,
    handleConfessionReply,
    isObjectIdString,
    CONFESSION_REPLY_COST_COIN,
} from "../services/confession/confession.service";
import CurrencyService from "../services/economy/currency.service";
import { BUTTON_ID } from "../util/config/button";
import type { SupportedLocale } from "../util/i18n/index";
import { resolveLocale } from "../util/i18n/locale";
import { t } from "../util/i18n/t";
import { logger } from "../util/log/logger.mixed";

export default {
    id: BUTTON_ID.CONFESSION_REPLY,
    async execute(interaction: ButtonInteraction): Promise<void> {
        const locale = await resolveLocale(interaction).catch(() => "en" as const);

        if (!interaction.inGuild() || !interaction.guildId) {
            await interaction.reply({ flags: MessageFlags.Ephemeral, content: t(locale, "confession.guild_only") });
            return;
        }

        const mongoId = interaction.customId.split(":")[1];
        if (!isObjectIdString(mongoId)) {
            await interaction.reply({ flags: MessageFlags.Ephemeral, content: t(locale, "confession.button.invalid") });
            return;
        }

        const modal = buildConfessionReplyModal(mongoId, {
            title: t(locale, "confession.reply_modal_title"),
            inputLabel: t(locale, "confession.reply_modal_label"),
        });

        await interaction.showModal(modal);

        const submitted = await interaction
            .awaitModalSubmit({
                filter: (i) =>
                    i.customId === `${BUTTON_ID.CONFESSION_REPLY_MODAL}:${mongoId}` &&
                    i.user.id === interaction.user.id,
                time: 300_000,
            })
            .catch(() => null);

        if (!submitted) return;

        try {
            await submitted.deferReply({ flags: MessageFlags.Ephemeral });
            const content = submitted.fields.getTextInputValue("reply_content");
            const message = await processReply(interaction, mongoId, content, locale);
            await submitted.editReply({ content: message });
        } catch (error) {
            logger.error(
                `[confessionReply] ${interaction.user.id}: ${error instanceof Error ? error.message : "Unknown error"}`
            );
            // Answer on the modal submission (not the original button) so the user's
            // ephemeral "thinking…" state always resolves.
            const payload = { content: t(locale, "common.error") };
            if (submitted.deferred || submitted.replied) {
                await submitted.editReply(payload).catch(() => {});
            } else {
                await submitted.reply({ ...payload, flags: MessageFlags.Ephemeral }).catch(() => {});
            }
        }
    },
};

/** Run the reply flow and return the localized message to show the replier. */
async function processReply(
    interaction: ButtonInteraction<"cached" | "raw">,
    mongoId: string,
    content: string,
    locale: SupportedLocale
): Promise<string> {
    const guildId = interaction.guildId;
    const doc = await ConfessionModel.findById(mongoId).exec();
    if (!doc || doc.guildId !== guildId || doc.status !== "published" || !doc.publicMessageId) {
        return t(locale, "confession.reply_not_found");
    }

    const result = await handleConfessionReply({
        confessionMongoId: mongoId,
        guildId,
        userId: interaction.user.id,
        content,
        channel: interaction.channel as TextChannel,
        publicMessageId: doc.publicMessageId,
        confessionNumber: doc.number,
    });

    if (result.ok) return t(locale, "confession.reply_success");

    switch (result.code) {
        case "banned":
            return result.expiresAt
                ? t(locale, "confession.banned_until", {
                      time: `<t:${Math.floor(result.expiresAt.getTime() / 1000)}:R>`,
                  })
                : t(locale, "confession.banned");
        case "keyword_blocked":
            return t(locale, "confession.reply_keyword_blocked");
        case "insufficient_coin": {
            const balance = (await CurrencyService.getBalance(interaction.user.id, guildId)).coin;
            return t(locale, "confession.reply_insufficient_coin", { cost: CONFESSION_REPLY_COST_COIN, balance });
        }
        case "not_found":
            return t(locale, "confession.reply_not_found");
        case "empty":
            return t(locale, "confession.reply_empty");
        case "thread_failed":
        case "send_failed":
            return t(locale, "confession.send_failed");
    }
}
