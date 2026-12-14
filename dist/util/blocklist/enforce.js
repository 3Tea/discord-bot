"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.enforceBlocklist = enforceBlocklist;
exports.isUserBlockedQuick = isUserBlockedQuick;
const discord_js_1 = require("discord.js");
const blocklist_service_1 = require("../../services/blocklist/blocklist.service");
const locale_1 = require("../i18n/locale");
const t_1 = require("../i18n/t");
function isLocaleInteraction(interaction) {
    return (interaction.isChatInputCommand() ||
        interaction.isButton() ||
        interaction.isModalSubmit() ||
        interaction.isUserSelectMenu() ||
        interaction.isRoleSelectMenu() ||
        interaction.isStringSelectMenu() ||
        interaction.isMentionableSelectMenu() ||
        interaction.isChannelSelectMenu());
}
async function replyBlocked(interaction, i18nKey, reason) {
    if (!interaction.isRepliable())
        return;
    const shouldNotify = await blocklist_service_1.BlocklistService.shouldNotifyBlockedUser(interaction.user.id);
    if (!shouldNotify)
        return;
    try {
        const locale = isLocaleInteraction(interaction)
            ? await (0, locale_1.resolveLocale)(interaction).catch(() => "en")
            : "en";
        await interaction.reply({
            content: (0, t_1.t)(locale, i18nKey, { reason }),
            flags: discord_js_1.MessageFlags.Ephemeral,
        });
    }
    catch {
        // ignore expired or already-replied interactions
    }
}
async function enforceBlocklist(interaction) {
    if (interaction.guildId) {
        const { blocked, reason } = await blocklist_service_1.BlocklistService.isGuildBlocked(interaction.guildId);
        if (blocked) {
            await replyBlocked(interaction, "blocklist.guild_blocked", reason ?? "—");
            return true;
        }
    }
    const { blocked, reason } = await blocklist_service_1.BlocklistService.isUserBlocked(interaction.user.id);
    if (!blocked)
        return false;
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
async function isUserBlockedQuick(userId) {
    try {
        const { blocked } = await blocklist_service_1.BlocklistService.isUserBlocked(userId);
        return blocked;
    }
    catch {
        return false;
    }
}
