import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    GuildMember,
    MessageFlags,
    MessageType,
    RepliableInteraction,
    VoiceChannel,
} from "discord.js";

import redis from "../../connector/redis";
import { FOOTER } from "../config/index";
import { BUTTON_ID } from "../config/button";
import { resolveLocale } from "../i18n/locale";
import type { LocaleInteraction } from "../i18n/locale";
import { t } from "../i18n/t";
import type { SupportedLocale } from "../i18n/index";

const TTL_12H = 60 * 60 * 12;

/**
 * Check if the interaction user is the owner of the voice channel.
 * Returns the voice channel if valid, or null (and replies with error) if not.
 */
async function replyOrEdit(interaction: RepliableInteraction, content: string): Promise<void> {
    if (interaction.deferred || interaction.replied) {
        await interaction.editReply({ content });
    } else {
        await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    }
}

export async function validateOwner(
    interaction: RepliableInteraction,
    locale?: SupportedLocale
): Promise<VoiceChannel | null> {
    const resolvedLocale = locale ?? (await resolveLocale(interaction as LocaleInteraction));
    const member = interaction.member as GuildMember;
    const voiceChannel = member?.voice.channel as VoiceChannel | null;

    if (!voiceChannel) {
        await replyOrEdit(interaction, t(resolvedLocale, "voice.not_in_channel"));
        return null;
    }

    const ownerId = await redis.getJson<string>(voiceChannel.id);
    if (ownerId !== interaction.user.id) {
        await replyOrEdit(interaction, t(resolvedLocale, "voice.not_owner"));
        return null;
    }

    return voiceChannel;
}

/**
 * Check cooldown for an action. Returns true if action is allowed, false if on cooldown.
 * If on cooldown, replies with ephemeral message.
 */
export async function checkCooldown(
    interaction: RepliableInteraction,
    redisKey: string,
    locale?: SupportedLocale
): Promise<boolean> {
    const resolvedLocale = locale ?? (await resolveLocale(interaction as LocaleInteraction));
    const ttl = await redis.ttlKey(redisKey);
    if (ttl > 0) {
        await replyOrEdit(interaction, t(resolvedLocale, "voice.cooldown", { seconds: ttl }));
        return false;
    }
    return true;
}

/**
 * Set cooldown for an action.
 */
export async function setCooldown(redisKey: string, seconds: number): Promise<void> {
    await redis.setJson(redisKey, 1, seconds);
}

/**
 * Discord allows 2 channel renames per 10 minutes per channel. Spacing renames just over 5 minutes
 * apart keeps users inside that limit instead of hitting a 429 that discord.js would silently queue
 * for minutes.
 */
export const VOICE_RENAME_COOLDOWN_SEC = 310;
const RENAME_WAIT_MS = 4_000;

/**
 * Rename a temp voice channel without blocking the interaction on Discord's rename rate limit.
 * Resolves "done" once the rename applied, or "queued" if discord.js is still waiting out a rate
 * limit (the rename then applies later on its own and the panel is refreshed when it does).
 */
export async function renameVoiceChannel(
    voiceChannel: VoiceChannel,
    name: string,
    locale: SupportedLocale
): Promise<"done" | "queued"> {
    const rename = voiceChannel
        .setName(`* ${name}`, `setVoiceName to ${name} ${FOOTER.text}`)
        .then(() => "done" as const);

    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<"queued">((resolve) => {
        timer = setTimeout(() => resolve("queued"), RENAME_WAIT_MS);
    });

    try {
        const outcome = await Promise.race([rename, waited]);
        if (outcome === "queued") {
            // Refresh the panel once the delayed rename lands; swallow late failures (logged by caller context)
            rename.then(() => updatePanel(voiceChannel, locale)).catch(() => {});
        }
        return outcome;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Rename with the rename cooldown held: the cooldown starts before the request (so a rate-limited
 * rename can't be retried immediately) but is released if Discord rejects the rename outright
 * (invalid/blocked name, missing permission), so the user can retry with a valid name.
 */
export async function renameWithCooldown(
    voiceChannel: VoiceChannel,
    name: string,
    locale: SupportedLocale
): Promise<"done" | "queued"> {
    const cdKey = `setVoiceName:${voiceChannel.id}`;
    await setCooldown(cdKey, VOICE_RENAME_COOLDOWN_SEC);
    try {
        return await renameVoiceChannel(voiceChannel, name, locale);
    } catch (error) {
        await redis.deleteKey(cdKey).catch(() => 0);
        throw error;
    }
}

/**
 * Build the control panel embed showing owner and status.
 */
export async function buildPanelEmbed(
    channelId: string,
    ownerId: string,
    locale: SupportedLocale
): Promise<EmbedBuilder> {
    const state: string = (await redis.getJson<string>(`state:${channelId}`)) || "unlocked";
    const permitted: string[] = (await redis.getJson<string[]>(`permitted:${channelId}`)) || [];
    const blocked: string[] = (await redis.getJson<string[]>(`blocked:${channelId}`)) || [];

    const statusMap: Record<string, string> = {
        unlocked: t(locale, "voice.panel.status_unlocked"),
        locked: t(locale, "voice.panel.status_locked"),
        hidden: t(locale, "voice.panel.status_hidden"),
    };

    const statusText = statusMap[state] ?? t(locale, "voice.panel.status_unlocked");

    const embed = new EmbedBuilder()
        .setTitle(t(locale, "voice.panel.title"))
        .setColor("Random")
        .setTimestamp()
        .setDescription(t(locale, "voice.panel.description", { ownerId, status: statusText }));

    if (FOOTER.text) {
        embed.setFooter({ text: FOOTER.text, iconURL: FOOTER.icon || undefined });
    }

    if (permitted.length > 0) {
        embed.addFields({
            name: t(locale, "voice.panel.permitted"),
            value: permitted.map((id) => `<@${id}>`).join(", "),
        });
    }

    if (blocked.length > 0) {
        embed.addFields({
            name: t(locale, "voice.panel.blocked"),
            value: blocked.map((id) => `<@${id}>`).join(", "),
        });
    }

    return embed;
}

/**
 * Build the button rows for the control panel.
 */
export function buildPanelRows(locale: SupportedLocale): ActionRowBuilder<ButtonBuilder>[] {
    const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(BUTTON_ID.VOICE_LOCK)
            .setEmoji("🔒")
            .setLabel(t(locale, "voice.btn.lock"))
            .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId(BUTTON_ID.VOICE_UNLOCK)
            .setEmoji("🔓")
            .setLabel(t(locale, "voice.btn.unlock"))
            .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId(BUTTON_ID.VOICE_HIDE)
            .setEmoji("👁️")
            .setLabel(t(locale, "voice.btn.hide"))
            .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId(BUTTON_ID.VOICE_RENAME)
            .setEmoji("✏️")
            .setLabel(t(locale, "voice.btn.rename"))
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId(BUTTON_ID.VOICE_LIMIT)
            .setEmoji("👥")
            .setLabel(t(locale, "voice.btn.limit"))
            .setStyle(ButtonStyle.Primary)
    );

    const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(BUTTON_ID.VOICE_PERMIT)
            .setEmoji("✅")
            .setLabel(t(locale, "voice.btn.permit"))
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(BUTTON_ID.VOICE_BLOCK)
            .setEmoji("🚫")
            .setLabel(t(locale, "voice.btn.block"))
            .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
            .setCustomId(BUTTON_ID.VOICE_KICK)
            .setEmoji("👢")
            .setLabel(t(locale, "voice.btn.kick"))
            .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
            .setCustomId(BUTTON_ID.VOICE_TRANSFER)
            .setEmoji("🔄")
            .setLabel(t(locale, "voice.btn.transfer"))
            .setStyle(ButtonStyle.Primary)
    );

    return [row1, row2];
}

/**
 * Update the control panel message in the voice channel.
 */
export async function updatePanel(voiceChannel: VoiceChannel, locale: SupportedLocale): Promise<void> {
    const panelMessageId = await redis.getJson<string>(`panel:${voiceChannel.id}`);
    if (!panelMessageId) return;

    const ownerId = await redis.getJson<string>(voiceChannel.id);
    if (!ownerId) return;

    try {
        const message = await voiceChannel.messages.fetch(panelMessageId);
        const embed = await buildPanelEmbed(voiceChannel.id, ownerId, locale);
        await message.edit({ embeds: [embed], components: buildPanelRows(locale) });
    } catch {
        // Message may have been deleted, ignore
    }
}

/**
 * Send the control panel to the voice channel text chat, mention owner, pin it, and store the message ID.
 */
export async function sendPanel(voiceChannel: VoiceChannel, ownerId: string, locale: SupportedLocale): Promise<void> {
    const embed = await buildPanelEmbed(voiceChannel.id, ownerId, locale);
    const rows = buildPanelRows(locale);
    const message = await voiceChannel.send({
        content: t(locale, "voice.panel.owner_mention", { ownerId }),
        embeds: [embed],
        components: rows,
    });
    await redis.setJson(`panel:${voiceChannel.id}`, message.id, TTL_12H);

    // Pin the panel and delete the "pinned a message" system message
    try {
        await message.pin();
        const messages = await voiceChannel.messages.fetch({ limit: 5 });
        const pinSystemMsg = messages.find((m) => m.type === MessageType.ChannelPinnedMessage);
        if (pinSystemMsg) await pinSystemMsg.delete();
    } catch {
        // Ignore if pin fails (missing permissions)
    }
}

/**
 * Clean up all Redis keys for a voice channel.
 */
export async function cleanupRedisKeys(channelId: string): Promise<void> {
    await Promise.all([
        redis.deleteKey(channelId),
        redis.deleteKey(`panel:${channelId}`),
        redis.deleteKey(`state:${channelId}`),
        redis.deleteKey(`blocked:${channelId}`),
        redis.deleteKey(`permitted:${channelId}`),
    ]);
}
