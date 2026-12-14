import {
    ChannelType,
    ChatInputCommandInteraction,
    EmbedBuilder,
    MessageFlags,
    PermissionFlagsBits,
    SlashCommandBuilder,
    TextChannel,
} from "discord.js";
import {
    resolveLocale,
    setUserLocale,
    resetUserLocale,
    setGuildLocale,
    resetGuildLocale,
} from "../../util/i18n/locale";
import { t } from "../../util/i18n/t";
import { SUPPORTED_LOCALES } from "../../util/i18n/index";
import type { SupportedLocale } from "../../util/i18n/index";
import { descriptionLocales } from "../../util/i18n/commandLocales";
import GuildNotificationConfigModel, { NotificationType } from "../../models/guildNotificationConfig.model";
import { invalidateNotificationCache, getNotificationConfig } from "../../services/notification/notificationService";
import { GUILD_MEMBERS_INTENT } from "../../util/config/index";

/** Notification types driven by member join/leave/update events — these need the GuildMembers intent. */
const MEMBER_EVENT_TYPES: ReadonlySet<NotificationType> = new Set<NotificationType>([
    NotificationType.Welcome,
    NotificationType.Goodbye,
    NotificationType.Boost,
    NotificationType.Milestone,
]);

function intentWarningSuffix(locale: SupportedLocale, type: NotificationType): string {
    if (GUILD_MEMBERS_INTENT || !MEMBER_EVENT_TYPES.has(type)) return "";
    return `\n${t(locale, "notification.settings.intent_warning")}`;
}

export default {
    data: new SlashCommandBuilder()
        .setName("settings")
        .setDescription("Bot settings")
        .setDescriptionLocalizations(descriptionLocales("cmd.settings.desc"))
        .addSubcommand((sub) =>
            sub
                .setName("language")
                .setDescription("Set your preferred language")
                .setDescriptionLocalizations(descriptionLocales("cmd.settings.language.desc"))
                .addStringOption((opt) =>
                    opt
                        .setName("locale")
                        .setDescription("Language")
                        .setDescriptionLocalizations(descriptionLocales("cmd.settings.language.locale.desc"))
                        .addChoices(
                            { name: "English", value: "en" },
                            { name: "Tiếng Việt", value: "vi" },
                            { name: "Bahasa Indonesia", value: "id" },
                            { name: "Español", value: "es" },
                            { name: "日本語", value: "ja" },
                            { name: "中文", value: "zh" },
                            { name: "한국어", value: "ko" },
                            { name: "Português (Brasil)", value: "pt-BR" },
                            { name: "Français", value: "fr" },
                            { name: "Deutsch", value: "de" },
                            { name: "Русский", value: "ru" },
                            { name: "Türkçe", value: "tr" },
                            { name: "Italiano", value: "it" },
                            { name: "Polski", value: "pl" },
                            { name: "Nederlands", value: "nl" }
                        )
                )
                .addBooleanOption((opt) =>
                    opt
                        .setName("reset")
                        .setDescription("Reset to auto-detect")
                        .setDescriptionLocalizations(descriptionLocales("cmd.settings.language.reset.desc"))
                )
        )
        .addSubcommand((sub) =>
            sub
                .setName("server-language")
                .setDescription("Set the server default language (Manage Guild)")
                .setDescriptionLocalizations(descriptionLocales("cmd.settings.server-language.desc"))
                .addStringOption((opt) =>
                    opt
                        .setName("locale")
                        .setDescription("Language")
                        .setDescriptionLocalizations(descriptionLocales("cmd.settings.server-language.locale.desc"))
                        .addChoices(
                            { name: "English", value: "en" },
                            { name: "Tiếng Việt", value: "vi" },
                            { name: "Bahasa Indonesia", value: "id" },
                            { name: "Español", value: "es" },
                            { name: "日本語", value: "ja" },
                            { name: "中文", value: "zh" },
                            { name: "한국어", value: "ko" },
                            { name: "Português (Brasil)", value: "pt-BR" },
                            { name: "Français", value: "fr" },
                            { name: "Deutsch", value: "de" },
                            { name: "Русский", value: "ru" },
                            { name: "Türkçe", value: "tr" },
                            { name: "Italiano", value: "it" },
                            { name: "Polski", value: "pl" },
                            { name: "Nederlands", value: "nl" }
                        )
                )
                .addBooleanOption((opt) =>
                    opt
                        .setName("reset")
                        .setDescription("Reset to auto-detect")
                        .setDescriptionLocalizations(descriptionLocales("cmd.settings.server-language.reset.desc"))
                )
        )
        .addSubcommandGroup((group) =>
            group
                .setName("notifications")
                .setDescription("Configure server notifications")
                .setDescriptionLocalizations(descriptionLocales("cmd.settings.notifications.desc"))
                .addSubcommand((sub) =>
                    sub
                        .setName("view")
                        .setDescription("View notification settings")
                        .setDescriptionLocalizations(descriptionLocales("cmd.settings.notifications.view.desc"))
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("toggle")
                        .setDescription("Toggle a notification type on/off")
                        .setDescriptionLocalizations(descriptionLocales("cmd.settings.notifications.toggle.desc"))
                        .addStringOption((opt) =>
                            opt
                                .setName("type")
                                .setDescription("Notification type")
                                .setDescriptionLocalizations(
                                    descriptionLocales("cmd.settings.notifications.toggle.type.desc")
                                )
                                .setRequired(true)
                                .addChoices(
                                    { name: "Welcome", value: "welcome" },
                                    { name: "Goodbye", value: "goodbye" },
                                    { name: "Level Up", value: "level_up" },
                                    { name: "Boost", value: "boost" },
                                    { name: "Milestone", value: "milestone" }
                                )
                        )
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("channel")
                        .setDescription("Set notification channel")
                        .setDescriptionLocalizations(descriptionLocales("cmd.settings.notifications.channel.desc"))
                        .addStringOption((opt) =>
                            opt
                                .setName("type")
                                .setDescription("Notification type")
                                .setDescriptionLocalizations(
                                    descriptionLocales("cmd.settings.notifications.channel.type.desc")
                                )
                                .setRequired(true)
                                .addChoices(
                                    { name: "Welcome", value: "welcome" },
                                    { name: "Goodbye", value: "goodbye" },
                                    { name: "Level Up", value: "level_up" },
                                    { name: "Boost", value: "boost" },
                                    { name: "Milestone", value: "milestone" }
                                )
                        )
                        .addChannelOption((opt) =>
                            opt
                                .setName("channel")
                                .setDescription("Target channel")
                                .setDescriptionLocalizations(
                                    descriptionLocales("cmd.settings.notifications.channel.channel.desc")
                                )
                                .setRequired(true)
                                .addChannelTypes(ChannelType.GuildText)
                        )
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("milestone-thresholds")
                        .setDescription("Set milestone member thresholds")
                        .setDescriptionLocalizations(
                            descriptionLocales("cmd.settings.notifications.milestone-thresholds.desc")
                        )
                        .addStringOption((opt) =>
                            opt
                                .setName("thresholds")
                                .setDescription("Comma-separated numbers (e.g. 50,100,500,1000)")
                                .setDescriptionLocalizations(
                                    descriptionLocales(
                                        "cmd.settings.notifications.milestone-thresholds.thresholds.desc"
                                    )
                                )
                                .setRequired(true)
                        )
                )
        ),
    async execute(interaction: ChatInputCommandInteraction) {
        const subcommand = interaction.options.getSubcommand(true);
        const subcommandGroup = interaction.options.getSubcommandGroup(false);
        const locale = await resolveLocale(interaction);

        if (subcommandGroup === "notifications") {
            if (!interaction.inGuild()) {
                await interaction.reply({ content: t(locale, "common.guild_only"), flags: MessageFlags.Ephemeral });
                return;
            }

            // Require ManageGuild
            if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
                await interaction.reply({
                    content: t(locale, "common.no_permission"),
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }

            const guildId = interaction.guildId!;

            if (subcommand === "view") {
                await interaction.deferReply({ flags: MessageFlags.Ephemeral });

                const types = Object.values(NotificationType);
                const icons: Record<NotificationType, string> = {
                    welcome: "\uD83D\uDCE5",
                    goodbye: "\uD83D\uDCE4",
                    level_up: "\u2B06\uFE0F",
                    boost: "\uD83D\uDE80",
                    milestone: "\uD83C\uDFAF",
                };

                const configs = await Promise.all(types.map((type) => getNotificationConfig(guildId, type)));
                const lines = types.map((type, i) => {
                    const config = configs[i];
                    const label = `${icons[type]} ${t(locale, `notification.settings.label.${type}`)}`;
                    const status = config.enabled
                        ? `\u2705 ${t(locale, "notification.settings.status_enabled")}`
                        : `\u274C ${t(locale, "notification.settings.status_disabled")}`;
                    let channel = t(locale, "notification.settings.no_channel");
                    if (config.channelId) {
                        channel = `<#${config.channelId}>`;
                    } else if (type === "level_up" && config.enabled) {
                        channel = t(locale, "notification.settings.current_channel");
                    }
                    let line = `${label} \u2014 ${status} \u2192 ${channel}`;
                    if (type === "milestone" && config.options?.thresholds?.length) {
                        line += ` (${config.options.thresholds.join(", ")})`;
                    }
                    return line;
                });

                if (!GUILD_MEMBERS_INTENT) {
                    lines.push("", t(locale, "notification.settings.intent_warning"));
                }

                const embed = new EmbedBuilder()
                    .setColor(0x5865f2)
                    .setTitle(t(locale, "notification.settings.title"))
                    .setDescription(lines.join("\n"))
                    .setTimestamp();

                await interaction.editReply({ embeds: [embed] });
                return;
            }

            if (subcommand === "toggle") {
                const type = interaction.options.getString("type", true) as NotificationType;

                // Ensure doc exists, then atomically flip enabled
                await GuildNotificationConfigModel.findOneAndUpdate(
                    { guildId, type },
                    { $setOnInsert: { guildId, type } },
                    { upsert: true }
                );
                const config = await GuildNotificationConfigModel.findOneAndUpdate(
                    { guildId, type },
                    [{ $set: { enabled: { $not: "$enabled" } } }],
                    // Mongoose 9 rejects array (pipeline) updates unless explicitly allowed
                    { returnDocument: "after", updatePipeline: true }
                );
                await invalidateNotificationCache(guildId, type);

                const enabled = config?.enabled ?? false;
                const key = enabled ? "notification.settings.toggled_on" : "notification.settings.toggled_off";
                await interaction.reply({
                    content: t(locale, key, { type }) + (enabled ? intentWarningSuffix(locale, type) : ""),
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }

            if (subcommand === "channel") {
                const type = interaction.options.getString("type", true) as NotificationType;
                const channel = interaction.options.getChannel("channel", true) as TextChannel;

                // Validate bot can send to this channel
                const me = interaction.guild?.members.me;
                if (me) {
                    const perms = channel.permissionsFor(me);
                    if (!perms?.has([PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
                        await interaction.reply({
                            content: t(locale, "notification.settings.no_permissions"),
                            flags: MessageFlags.Ephemeral,
                        });
                        return;
                    }
                }

                await GuildNotificationConfigModel.findOneAndUpdate(
                    { guildId, type },
                    { $set: { channelId: channel.id }, $setOnInsert: { guildId, type } },
                    { upsert: true }
                );
                await invalidateNotificationCache(guildId, type);

                await interaction.reply({
                    content:
                        t(locale, "notification.settings.channel_set", {
                            type,
                            channel: `<#${channel.id}>`,
                        }) + intentWarningSuffix(locale, type),
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }

            if (subcommand === "milestone-thresholds") {
                const raw = interaction.options.getString("thresholds", true);
                const thresholds = raw
                    .split(",")
                    .map((s) => parseInt(s.trim(), 10))
                    .filter((n) => !isNaN(n) && n > 0 && n <= 1_000_000)
                    .sort((a, b) => a - b);

                if (thresholds.length === 0) {
                    await interaction.reply({
                        content: t(locale, "notification.settings.invalid_thresholds"),
                        flags: MessageFlags.Ephemeral,
                    });
                    return;
                }

                await GuildNotificationConfigModel.findOneAndUpdate(
                    { guildId, type: NotificationType.Milestone },
                    {
                        $set: { "options.thresholds": thresholds },
                        $setOnInsert: { guildId, type: NotificationType.Milestone },
                    },
                    { upsert: true }
                );
                await invalidateNotificationCache(guildId, NotificationType.Milestone);

                await interaction.reply({
                    content:
                        t(locale, "notification.settings.thresholds_set", {
                            thresholds: thresholds.join(", "),
                        }) + intentWarningSuffix(locale, NotificationType.Milestone),
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }
        }

        const LANGUAGE_NAMES: Record<string, string> = {
            en: "English",
            vi: "Tiếng Việt",
            id: "Bahasa Indonesia",
            es: "Español",
            ja: "日本語",
            zh: "中文",
            ko: "한국어",
            "pt-BR": "Português (Brasil)",
            fr: "Français",
            de: "Deutsch",
            ru: "Русский",
            tr: "Türkçe",
            it: "Italiano",
            pl: "Polski",
            nl: "Nederlands",
        };

        if (subcommand === "language") {
            const reset = interaction.options.getBoolean("reset");
            const newLocale = interaction.options.getString("locale") as SupportedLocale | null;

            if (reset) {
                await resetUserLocale(interaction.user.id);
                const responseLocale = await resolveLocale(interaction);
                await interaction.reply({
                    content: t(responseLocale, "settings.language_reset"),
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }

            if (newLocale && (SUPPORTED_LOCALES as readonly string[]).includes(newLocale)) {
                await setUserLocale(interaction.user.id, newLocale);
                await interaction.reply({
                    content: t(newLocale, "settings.language_set", {
                        language: LANGUAGE_NAMES[newLocale] ?? newLocale,
                    }),
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }

            await interaction.reply({
                content: t(locale, "settings.language_set", { language: LANGUAGE_NAMES[locale] ?? locale }),
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        if (subcommand === "server-language") {
            if (!interaction.inGuild()) {
                await interaction.reply({ content: t(locale, "common.guild_only"), flags: MessageFlags.Ephemeral });
                return;
            }

            const memberPerms = interaction.memberPermissions;
            if (!memberPerms?.has(PermissionFlagsBits.ManageGuild)) {
                await interaction.reply({
                    content: t(locale, "common.no_permission"),
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }

            const reset = interaction.options.getBoolean("reset");
            const newLocale = interaction.options.getString("locale") as SupportedLocale | null;
            const guildId = interaction.guildId!;

            if (reset) {
                await resetGuildLocale(guildId);
                const responseLocale = await resolveLocale(interaction);
                await interaction.reply({
                    content: t(responseLocale, "settings.server_language_reset"),
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }

            if (newLocale && (SUPPORTED_LOCALES as readonly string[]).includes(newLocale)) {
                await setGuildLocale(guildId, newLocale);
                await interaction.reply({
                    content: t(newLocale, "settings.server_language_set", {
                        language: LANGUAGE_NAMES[newLocale] ?? newLocale,
                    }),
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }

            await interaction.reply({
                content: t(locale, "settings.server_language_set", {
                    language: LANGUAGE_NAMES[locale] ?? locale,
                }),
                flags: MessageFlags.Ephemeral,
            });
        }
    },
};
