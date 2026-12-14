import { Events, GuildMember, MessageFlags, ModalSubmitInteraction, VoiceChannel } from "discord.js";

import redis from "../connector/redis";
import { enforceBlocklist } from "../util/blocklist/enforce";
import { BUTTON_ID } from "../util/config/button";
import { FOOTER } from "../util/config";
import { renameVoiceChannel, setCooldown, updatePanel, VOICE_RENAME_COOLDOWN_SEC } from "../util/voice/helpers";
import type { SupportedLocale } from "../util/i18n/index";
import { resolveLocale } from "../util/i18n/locale";
import { t } from "../util/i18n/t";
import { logger } from "../util/log/logger.mixed";

const VOICE_MODAL_IDS: readonly string[] = [BUTTON_ID.VOICE_MODAL_RENAME, BUTTON_ID.VOICE_MODAL_LIMIT];
const LIMIT_COOLDOWN_SEC = 120;

/** Resolve the caller's owned temp voice channel, or reply with why not and return null. */
async function resolveOwnedChannel(
    interaction: ModalSubmitInteraction,
    locale: SupportedLocale
): Promise<VoiceChannel | null> {
    const member = interaction.member as GuildMember;
    const voiceChannel = member?.voice.channel as VoiceChannel | null;
    if (!voiceChannel) {
        await interaction.editReply({ content: t(locale, "voice.not_in_channel") });
        return null;
    }

    const ownerId = await redis.getJson(voiceChannel.id);
    if (ownerId !== interaction.user.id) {
        await interaction.editReply({ content: t(locale, "voice.not_owner") });
        return null;
    }
    return voiceChannel;
}

async function handleRename(
    interaction: ModalSubmitInteraction,
    voiceChannel: VoiceChannel,
    locale: SupportedLocale
): Promise<void> {
    const name = interaction.fields.getTextInputValue("voice_name_input");
    // Start the cooldown before the request so a rate-limited rename can't be retried immediately
    await setCooldown(`setVoiceName:${voiceChannel.id}`, VOICE_RENAME_COOLDOWN_SEC);
    const outcome = await renameVoiceChannel(voiceChannel, name, locale);

    if (outcome === "done") await updatePanel(voiceChannel, locale);
    const key = outcome === "done" ? "voice.renamed" : "voice.rename_queued";
    // The name is user-controlled: never let it ping anyone
    await interaction.editReply({ content: t(locale, key, { name }), allowedMentions: { parse: [] } });
}

async function handleLimit(
    interaction: ModalSubmitInteraction,
    voiceChannel: VoiceChannel,
    locale: SupportedLocale
): Promise<void> {
    const raw = interaction.fields.getTextInputValue("voice_limit_input");
    const limit = Number.parseInt(raw, 10);
    if (Number.isNaN(limit) || limit < 0 || limit > 99) {
        await interaction.editReply({ content: t(locale, "voice.modal.limit_invalid") });
        return;
    }
    await voiceChannel.setUserLimit(limit, `userLimit to ${limit} ${FOOTER.text}`);
    await setCooldown(`setUserLimit:${voiceChannel.id}`, LIMIT_COOLDOWN_SEC);
    await updatePanel(voiceChannel, locale);
    await interaction.editReply({ content: t(locale, "voice.limit_set", { limit }) });
}

export default {
    name: Events.InteractionCreate,
    once: false,
    async execute(interaction: ModalSubmitInteraction) {
        if (!interaction.isModalSubmit()) return;
        if (await enforceBlocklist(interaction)) return;

        // Only handle voice modals — other modals (e.g. confession reply) are handled by awaitModalSubmit in their button handlers
        if (!VOICE_MODAL_IDS.includes(interaction.customId)) return;

        const locale = await resolveLocale(interaction).catch((): SupportedLocale => "en");

        try {
            // Acknowledge first: channel edits can be slow or rate-limited well past Discord's 3s window
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            const voiceChannel = await resolveOwnedChannel(interaction, locale);
            if (!voiceChannel) return;

            if (interaction.customId === BUTTON_ID.VOICE_MODAL_RENAME) {
                await handleRename(interaction, voiceChannel, locale);
            } else {
                await handleLimit(interaction, voiceChannel, locale);
            }
        } catch (error) {
            logger.error(
                `[modal:${interaction.customId}] ${error instanceof Error ? (error.stack ?? error.message) : "Unknown error"}`
            );
            const content = t(locale, "common.error");
            if (interaction.deferred || interaction.replied) {
                await interaction.editReply({ content }).catch(() => {});
            } else {
                await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
            }
        }
    },
};
