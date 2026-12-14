import { Interaction, MessageFlags } from "discord.js";
import { BlocklistService } from "../../services/blocklist/blocklist.service";
import { resolveLocale, LocaleInteraction } from "../i18n/locale";
import { t } from "../i18n/t";

function isLocaleInteraction(interaction: Interaction): interaction is LocaleInteraction {
    return (
        interaction.isChatInputCommand() ||
        interaction.isButton() ||
        interaction.isModalSubmit() ||
        interaction.isUserSelectMenu() ||
        interaction.isRoleSelectMenu() ||
        interaction.isStringSelectMenu() ||
        interaction.isMentionableSelectMenu() ||
        interaction.isChannelSelectMenu()
    );
}

async function replyBlocked(interaction: Interaction, i18nKey: string, reason: string): Promise<void> {
    if (!interaction.isRepliable()) return;
    const shouldNotify = await BlocklistService.shouldNotifyBlockedUser(interaction.user.id);
    if (!shouldNotify) return;
    try {
        const locale = isLocaleInteraction(interaction)
            ? await resolveLocale(interaction).catch(() => "en" as const)
            : ("en" as const);
        await interaction.reply({
            content: t(locale, i18nKey, { reason }),
            flags: MessageFlags.Ephemeral,
        });
    } catch {
        // ignore expired or already-replied interactions
    }
}

export async function enforceBlocklist(interaction: Interaction): Promise<boolean> {
    if (interaction.guildId) {
        const { blocked, reason } = await BlocklistService.isGuildBlocked(interaction.guildId);
        if (blocked) {
            await replyBlocked(interaction, "blocklist.guild_blocked", reason ?? "—");
            return true;
        }
    }

    const { blocked, reason } = await BlocklistService.isUserBlocked(interaction.user.id);
    if (!blocked) return false;

    await replyBlocked(interaction, "blocklist.user_blocked", reason ?? "—");
    return true;
}

/**
 * Boolean blocklist check for message-component collectors.
 *
 * The global interaction dispatchers call {@link enforceBlocklist} for every component, but
 * after the first ephemeral notice (one per 10 min) they stay silent and do NOT stop
 * collectors registered on the message (team-dungeon join, PvP accept, gamble replay, …)
 * from receiving the click. Use this inside a collector `filter` (async filters are
 * supported) or right before acting on a collected interaction:
 *
 * ```ts
 * filter: async (i) => !(await isUserBlockedQuick(i.user.id)) && ...
 * ```
 *
 * Redis-cached (1h, negative-cached) via BlocklistService.isUserBlocked. Fails open on
 * lookup errors so a Mongo/Redis hiccup never breaks gameplay.
 */
export async function isUserBlockedQuick(userId: string): Promise<boolean> {
    try {
        const { blocked } = await BlocklistService.isUserBlocked(userId);
        return blocked;
    } catch {
        return false;
    }
}
