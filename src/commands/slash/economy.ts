import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelType,
    ChatInputCommandInteraction,
    ComponentType,
    EmbedBuilder,
    MessageFlags,
    PermissionFlagsBits,
    SlashCommandBuilder,
    TextChannel,
} from "discord.js";
import type { ButtonInteraction, Message } from "discord.js";
import redis from "../../connector/redis";
import CurrencyService from "../../services/economy/currency.service";
import EconomyAdminService from "../../services/economy/economyAdmin.service";
import EconomyBulkService from "../../services/economy/economyBulk.service";
import EconomyLogService from "../../services/economy/economyLog.service";
import EconomySnapshotModel from "../../models/economySnapshot.model";
import EconomyLogConfigModel from "../../models/economyLogConfig.model";
import GuildEconomyRewardConfigModel from "../../models/guildEconomyRewardConfig.model";
import GuildGamblingConfigModel from "../../models/guildGamblingConfig.model";
import GuildWorkConfigModel from "../../models/guildWorkConfig.model";
import GuildSocialConfigModel from "../../models/guildSocialConfig.model";
import UserEconomyModel from "../../models/userEconomy.model";
import TransactionModel from "../../models/transaction.model";
import { invalidateRewardConfigCache } from "../../util/economy/activityReward";
import { GUILD_MEMBERS_INTENT } from "../../util/config/index";
import { descriptionLocales } from "../../util/i18n/commandLocales";
import { resolveGuildLocale, resolveLocale } from "../../util/i18n/locale";
import { t } from "../../util/i18n/t";
import { logger } from "../../util/log/logger.mixed";
import type { SupportedLocale } from "../../util/i18n/index";
import type { SnapshotScope } from "../../models/economySnapshot.model";

function fallbackLocale(): SupportedLocale {
    return "en";
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : "Unknown error";
}

// --- Shared helpers ---

type BalanceField = "coin" | "gem";

/**
 * Admin balance adjustment. Positive amounts go through CurrencyService; negative amounts are applied
 * atomically with a floor so a balance can never be pushed below 0 (or further below 0 if a legacy
 * balance is already negative). Returns the delta actually applied and the resulting total.
 */
async function adjustBalanceClamped(
    userId: string,
    guildId: string,
    field: BalanceField,
    amount: number
): Promise<{ applied: number; total: number }> {
    if (amount >= 0) {
        const updated =
            field === "coin"
                ? await CurrencyService.addCoin(userId, guildId, amount, "admin", { action: "add-coin" })
                : await CurrencyService.addGem(userId, guildId, amount, "admin", { action: "add-gem" });
        return { applied: amount, total: updated[field] };
    }

    // Ensure the document exists so the pipeline update below always matches
    await CurrencyService.getBalance(userId, guildId);

    const current = { $ifNull: [`$${field}`, 0] };
    const before = await UserEconomyModel.findOneAndUpdate(
        { userId, guildId },
        [{ $set: { [field]: { $max: [{ $min: [0, current] }, { $add: [current, amount] }] } } }],
        { returnDocument: "before", updatePipeline: true }
    ).lean();

    const prev = before?.[field] ?? 0;
    const total = Math.max(Math.min(0, prev), prev + amount);
    const applied = total - prev;

    await TransactionModel.create({
        userId,
        guildId,
        type: "admin",
        coinDelta: field === "coin" ? applied : 0,
        gemDelta: field === "gem" ? applied : 0,
        metadata: { action: `add-${field}`, requested: amount },
    });

    return { applied, total };
}

type EconomyLogEvent = Parameters<typeof EconomyLogService.shouldLog>[1];

/** Fire-and-forget economy log entry, rendered in the guild's locale (the log channel is shared). */
function sendEconomyLog(
    guildId: string,
    event: EconomyLogEvent,
    titleKey: string,
    descKey: string,
    params: Record<string, string | number>,
    color: number
): void {
    EconomyLogService.shouldLog(guildId, event)
        .then(async (should) => {
            if (!should) return;
            const guildLocale = await resolveGuildLocale(guildId);
            const logEmbed = new EmbedBuilder()
                .setTitle(t(guildLocale, titleKey))
                .setDescription(t(guildLocale, descKey, params))
                .setColor(color)
                .setTimestamp();
            await EconomyLogService.sendLog(guildId, logEmbed);
        })
        .catch(() => {});
}

function buildConfirmRow(
    locale: SupportedLocale,
    confirmId: string,
    cancelId: string
): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(confirmId).setLabel(t(locale, "btn.confirm")).setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(cancelId).setLabel(t(locale, "btn.cancel")).setStyle(ButtonStyle.Secondary)
    );
}

/** Waits up to 30s for the invoking admin to click confirm/cancel. Returns null on timeout. */
async function awaitConfirmation(message: Message, userId: string): Promise<ButtonInteraction | null> {
    try {
        const i = await message.awaitMessageComponent({
            componentType: ComponentType.Button,
            time: 30_000,
            filter: (btn) => btn.user.id === userId,
        });
        await i.deferUpdate();
        return i;
    } catch {
        return null;
    }
}

async function editWithEmbed(
    interaction: ChatInputCommandInteraction,
    description: string,
    color: number
): Promise<void> {
    await interaction
        .editReply({ embeds: [new EmbedBuilder().setDescription(description).setColor(color)], components: [] })
        .catch(() => {});
}

async function handleBalance(
    interaction: ChatInputCommandInteraction,
    subcommand: string,
    locale: SupportedLocale,
    guildId: string
): Promise<EmbedBuilder> {
    switch (subcommand) {
        case "set-coin": {
            const target = interaction.options.getUser("user", true);
            const amount = interaction.options.getInteger("amount", true);
            const updated = await CurrencyService.setCoin(target.id, guildId, amount);
            return new EmbedBuilder()
                .setDescription(
                    t(locale, "economy.set_coin", { userId: target.id, amount: updated.coin.toLocaleString() })
                )
                .setColor(0x5865f2);
        }
        case "add-coin": {
            const target = interaction.options.getUser("user", true);
            const amount = interaction.options.getInteger("amount", true);
            const { applied, total } = await adjustBalanceClamped(target.id, guildId, "coin", amount);
            return new EmbedBuilder()
                .setDescription(
                    t(locale, "economy.add_coin", {
                        userId: target.id,
                        amount: applied.toLocaleString(),
                        total: total.toLocaleString(),
                    })
                )
                .setColor(applied >= 0 ? 0x57f287 : 0xed4245);
        }
        case "set-gem": {
            const target = interaction.options.getUser("user", true);
            const amount = interaction.options.getInteger("amount", true);
            const updated = await CurrencyService.setGem(target.id, guildId, amount);
            return new EmbedBuilder()
                .setDescription(
                    t(locale, "economy.set_gem", { userId: target.id, amount: updated.gem.toLocaleString() })
                )
                .setColor(0x5865f2);
        }
        case "add-gem": {
            const target = interaction.options.getUser("user", true);
            const amount = interaction.options.getInteger("amount", true);
            const { applied, total } = await adjustBalanceClamped(target.id, guildId, "gem", amount);
            return new EmbedBuilder()
                .setDescription(
                    t(locale, "economy.add_gem", {
                        userId: target.id,
                        amount: applied.toLocaleString(),
                        total: total.toLocaleString(),
                    })
                )
                .setColor(applied >= 0 ? 0x57f287 : 0xed4245);
        }
        default:
            return new EmbedBuilder().setDescription(t(locale, "common.unknown_subcommand")).setColor(0xed4245);
    }
}

async function handleConfig(
    interaction: ChatInputCommandInteraction,
    subcommand: string,
    locale: SupportedLocale,
    guildId: string
): Promise<EmbedBuilder> {
    switch (subcommand) {
        case "reward-view": {
            const config = await GuildEconomyRewardConfigModel.findOneAndUpdate(
                { guildId },
                { $setOnInsert: { guildId } },
                { upsert: true, returnDocument: "after" }
            );
            const milestones =
                config.gemMilestones instanceof Map
                    ? config.gemMilestones
                    : new Map(Object.entries(config.gemMilestones ?? {}));
            const milestoneStr =
                [...milestones.entries()]
                    .sort(([a], [b]) => Number(a) - Number(b))
                    .map(([lvl, gems]) => `Lv.${lvl} → ${gems} 💎`)
                    .join("\n") || "—";

            return new EmbedBuilder()
                .setTitle(t(locale, "economy.reward_config.title"))
                .addFields(
                    {
                        name: t(locale, "economy.reward_config.enabled"),
                        value: config.enabled ? "✅" : "❌",
                        inline: true,
                    },
                    {
                        name: t(locale, "economy.reward_config.level_base"),
                        value: String(config.levelUpCoinBase),
                        inline: true,
                    },
                    {
                        name: t(locale, "economy.reward_config.level_per"),
                        value: String(config.levelUpCoinPerLevel),
                        inline: true,
                    },
                    {
                        name: t(locale, "economy.reward_config.voice_interval"),
                        value: `${config.voiceCoinInterval} min`,
                        inline: true,
                    },
                    {
                        name: t(locale, "economy.reward_config.voice_reward"),
                        value: String(config.voiceCoinReward),
                        inline: true,
                    },
                    { name: t(locale, "economy.reward_config.gem_milestones"), value: milestoneStr }
                )
                .setColor(0x5865f2);
        }
        case "reward-toggle": {
            const config = await GuildEconomyRewardConfigModel.findOneAndUpdate(
                { guildId },
                { $setOnInsert: { guildId } },
                { upsert: true, returnDocument: "after" }
            );
            const newEnabled = !config.enabled;
            await GuildEconomyRewardConfigModel.updateOne({ guildId }, { $set: { enabled: newEnabled } });
            await invalidateRewardConfigCache(guildId);
            return new EmbedBuilder()
                .setDescription(
                    t(locale, newEnabled ? "economy.reward_config.toggled_on" : "economy.reward_config.toggled_off")
                )
                .setColor(newEnabled ? 0x57f287 : 0xed4245);
        }
        case "reward-set": {
            const setting = interaction.options.getString("setting", true);
            const value = interaction.options.getInteger("value", true);
            await GuildEconomyRewardConfigModel.findOneAndUpdate(
                { guildId },
                { $set: { [setting]: value }, $setOnInsert: { guildId } },
                { upsert: true }
            );
            await invalidateRewardConfigCache(guildId);
            return new EmbedBuilder().setDescription(t(locale, "economy.reward_config.updated")).setColor(0x57f287);
        }
        case "reward-milestone": {
            const level = interaction.options.getInteger("level", true);
            const gems = interaction.options.getInteger("gems", true);
            if (gems > 0) {
                await GuildEconomyRewardConfigModel.findOneAndUpdate(
                    { guildId },
                    { $set: { [`gemMilestones.${level}`]: gems }, $setOnInsert: { guildId } },
                    { upsert: true }
                );
                await invalidateRewardConfigCache(guildId);
                return new EmbedBuilder()
                    .setDescription(
                        t(locale, "economy.reward_config.milestone_set", {
                            level: String(level),
                            gems: String(gems),
                        })
                    )
                    .setColor(0x57f287);
            } else {
                await GuildEconomyRewardConfigModel.findOneAndUpdate(
                    { guildId },
                    { $unset: { [`gemMilestones.${level}`]: "" }, $setOnInsert: { guildId } },
                    { upsert: true }
                );
                await invalidateRewardConfigCache(guildId);
                return new EmbedBuilder()
                    .setDescription(t(locale, "economy.reward_config.milestone_removed", { level: String(level) }))
                    .setColor(0xed4245);
            }
        }
        case "gambling-view": {
            const config = await GuildGamblingConfigModel.findOneAndUpdate(
                { guildId },
                { $setOnInsert: { guildId } },
                { upsert: true, returnDocument: "after" }
            );
            return new EmbedBuilder()
                .setTitle(t(locale, "gambling_config.title"))
                .addFields(
                    {
                        name: t(locale, "gambling_config.enabled"),
                        value: config.enabled ? "✅" : "❌",
                        inline: true,
                    },
                    { name: t(locale, "gambling_config.min_bet"), value: String(config.minBet), inline: true },
                    { name: t(locale, "gambling_config.max_bet"), value: String(config.maxBet), inline: true }
                )
                .setColor(0x5865f2);
        }
        case "gambling-toggle": {
            const config = await GuildGamblingConfigModel.findOneAndUpdate(
                { guildId },
                { $setOnInsert: { guildId } },
                { upsert: true, returnDocument: "after" }
            );
            const newEnabled = !config.enabled;
            await GuildGamblingConfigModel.updateOne({ guildId }, { $set: { enabled: newEnabled } });
            await redis.deleteKey(`gambling_config:${guildId}`);
            return new EmbedBuilder()
                .setDescription(t(locale, newEnabled ? "gambling_config.toggled_on" : "gambling_config.toggled_off"))
                .setColor(newEnabled ? 0x57f287 : 0xed4245);
        }
        case "gambling-set": {
            const setting = interaction.options.getString("setting", true);
            const value = interaction.options.getInteger("value", true);
            await GuildGamblingConfigModel.findOneAndUpdate(
                { guildId },
                { $set: { [setting]: value }, $setOnInsert: { guildId } },
                { upsert: true }
            );
            await redis.deleteKey(`gambling_config:${guildId}`);
            return new EmbedBuilder().setDescription(t(locale, "gambling_config.updated")).setColor(0x57f287);
        }
        case "work-view": {
            const wConfig = await GuildWorkConfigModel.findOneAndUpdate(
                { guildId },
                { $setOnInsert: { guildId } },
                { upsert: true, returnDocument: "after" }
            );
            return new EmbedBuilder()
                .setTitle(t(locale, "work_config.title"))
                .addFields(
                    {
                        name: t(locale, "work_config.enabled"),
                        value: wConfig.enabled ? "✅" : "❌",
                        inline: true,
                    },
                    {
                        name: t(locale, "work_config.work_min"),
                        value: String(wConfig.workMinReward),
                        inline: true,
                    },
                    {
                        name: t(locale, "work_config.work_max"),
                        value: String(wConfig.workMaxReward),
                        inline: true,
                    },
                    {
                        name: t(locale, "work_config.fish_multiplier"),
                        value: `×${wConfig.fishRewardMultiplier}`,
                        inline: true,
                    }
                )
                .setColor(0x5865f2);
        }
        case "work-toggle": {
            const wConfig = await GuildWorkConfigModel.findOneAndUpdate(
                { guildId },
                { $setOnInsert: { guildId } },
                { upsert: true, returnDocument: "after" }
            );
            const newEnabled = !wConfig.enabled;
            await GuildWorkConfigModel.updateOne({ guildId }, { $set: { enabled: newEnabled } });
            await redis.deleteKey(`work_config:${guildId}`);
            return new EmbedBuilder()
                .setDescription(t(locale, newEnabled ? "work_config.toggled_on" : "work_config.toggled_off"))
                .setColor(newEnabled ? 0x57f287 : 0xed4245);
        }
        case "work-set": {
            const setting = interaction.options.getString("setting", true);
            const value = interaction.options.getInteger("value", true);
            await GuildWorkConfigModel.findOneAndUpdate(
                { guildId },
                { $set: { [setting]: value }, $setOnInsert: { guildId } },
                { upsert: true }
            );
            await redis.deleteKey(`work_config:${guildId}`);
            return new EmbedBuilder().setDescription(t(locale, "work_config.updated")).setColor(0x57f287);
        }
        case "social-view": {
            const sConfig = await GuildSocialConfigModel.findOneAndUpdate(
                { guildId },
                { $setOnInsert: { guildId } },
                { upsert: true, returnDocument: "after" }
            );
            return new EmbedBuilder()
                .setTitle(t(locale, "social_config.title"))
                .addFields(
                    {
                        name: t(locale, "social_config.enabled"),
                        value: sConfig.enabled ? "✅" : "❌",
                        inline: true,
                    },
                    {
                        name: t(locale, "social_config.gift_max"),
                        value: String(sConfig.giftMaxAmount),
                        inline: true,
                    },
                    {
                        name: t(locale, "social_config.rob_success_rate"),
                        value: `${Math.round(sConfig.robSuccessRate * 100)}%`,
                        inline: true,
                    },
                    {
                        name: t(locale, "social_config.rob_steal_range"),
                        value: `${sConfig.robStealMinPct}-${sConfig.robStealMaxPct}%`,
                        inline: true,
                    },
                    {
                        name: t(locale, "social_config.rob_penalty_range"),
                        value: `${sConfig.robPenaltyMinPct}-${sConfig.robPenaltyMaxPct}%`,
                        inline: true,
                    },
                    {
                        name: t(locale, "social_config.rob_min_balance"),
                        value: String(sConfig.robMinBalance),
                        inline: true,
                    }
                )
                .setColor(0x5865f2);
        }
        case "social-toggle": {
            const sConfig = await GuildSocialConfigModel.findOneAndUpdate(
                { guildId },
                { $setOnInsert: { guildId } },
                { upsert: true, returnDocument: "after" }
            );
            const newEnabled = !sConfig.enabled;
            await GuildSocialConfigModel.updateOne({ guildId }, { $set: { enabled: newEnabled } });
            await redis.deleteKey(`social_config:${guildId}`);
            return new EmbedBuilder()
                .setDescription(t(locale, newEnabled ? "social_config.toggled_on" : "social_config.toggled_off"))
                .setColor(newEnabled ? 0x57f287 : 0xed4245);
        }
        case "social-set": {
            const setting = interaction.options.getString("setting", true);
            const value = interaction.options.getInteger("value", true);
            await GuildSocialConfigModel.findOneAndUpdate(
                { guildId },
                { $set: { [setting]: value }, $setOnInsert: { guildId } },
                { upsert: true }
            );
            await redis.deleteKey(`social_config:${guildId}`);
            return new EmbedBuilder().setDescription(t(locale, "social_config.updated")).setColor(0x57f287);
        }
        default:
            return new EmbedBuilder().setDescription(t(locale, "common.unknown_subcommand")).setColor(0xed4245);
    }
}

async function handleReset(
    interaction: ChatInputCommandInteraction,
    locale: SupportedLocale,
    guildId: string
): Promise<void> {
    const scope = interaction.options.getString("scope", true) as SnapshotScope;
    const targetUser = interaction.options.getUser("target");
    const target = targetUser ? targetUser.id : "server";
    const targetLabel = targetUser ? `<@${targetUser.id}>` : t(locale, "economy.admin.reset.target_server");

    const affectedCount = await EconomyAdminService.countAffected(guildId, scope, target);

    const confirmEmbed = new EmbedBuilder()
        .setTitle(t(locale, "economy.admin.reset.confirm_title"))
        .setDescription(
            t(locale, "economy.admin.reset.confirm_desc", { scope, target: targetLabel, total: affectedCount })
        )
        .setColor(0xfee75c);

    const message = await interaction.editReply({
        embeds: [confirmEmbed],
        components: [buildConfirmRow(locale, "reset_confirm", "reset_cancel")],
    });

    const choice = await awaitConfirmation(message, interaction.user.id);
    if (!choice) {
        await editWithEmbed(interaction, t(locale, "economy.admin.reset.timeout"), 0xed4245);
        return;
    }
    if (choice.customId === "reset_cancel") {
        await editWithEmbed(interaction, t(locale, "economy.admin.reset.cancelled"), 0xed4245);
        return;
    }

    // The confirmation wait and the operation are handled separately: a failure here must never be
    // reported as "timed out", and the admin needs the snapshot ID if balances were already touched.
    const startedAt = new Date();
    let result: { snapshotId: string; affectedCount: number };
    try {
        result = await EconomyAdminService.resetEconomy(guildId, scope, target, interaction.user.id);
    } catch (error) {
        logger.error(`[economy:reset] guild=${guildId} scope=${scope} target=${target}: ${errorMessage(error)}`);
        const snapshot = await EconomySnapshotModel.findOne({
            guildId,
            createdBy: interaction.user.id,
            createdAt: { $gte: startedAt },
        })
            .sort({ createdAt: -1 })
            .select("snapshotId")
            .lean()
            .catch(() => null);
        const description = snapshot
            ? t(locale, "economy.admin.reset.failed_snapshot", { snapshotId: snapshot.snapshotId })
            : t(locale, "common.error");
        await editWithEmbed(interaction, description, 0xed4245);
        return;
    }

    await editWithEmbed(
        interaction,
        t(locale, "economy.admin.reset.success", {
            scope,
            total: result.affectedCount,
            snapshotId: result.snapshotId,
        }),
        0x57f287
    );

    sendEconomyLog(
        guildId,
        "reset",
        "economy.log.reset",
        targetUser ? "economy.log.desc.reset_user" : "economy.log.desc.reset_server",
        {
            adminId: interaction.user.id,
            scope,
            userId: target,
            total: result.affectedCount,
            snapshotId: result.snapshotId,
        },
        0xfee75c
    );
}

async function handleRollback(
    interaction: ChatInputCommandInteraction,
    locale: SupportedLocale,
    guildId: string
): Promise<void> {
    const snapshotId = interaction.options.getString("id", true);
    const snapshot = await EconomySnapshotModel.findOne({ snapshotId, guildId, restoredAt: null }).lean();
    if (!snapshot) {
        await editWithEmbed(interaction, t(locale, "economy.admin.rollback.not_found"), 0xed4245);
        return;
    }

    const snapDate = snapshot.createdAt.toISOString().slice(0, 10);
    const confirmEmbed = new EmbedBuilder()
        .setTitle(t(locale, "economy.admin.rollback.confirm_title"))
        .setDescription(
            t(locale, "economy.admin.rollback.confirm_desc", {
                snapshotId,
                scope: snapshot.scope,
                date: snapDate,
                total: snapshot.data.length,
            })
        )
        .setColor(0xfee75c);

    const message = await interaction.editReply({
        embeds: [confirmEmbed],
        components: [buildConfirmRow(locale, "rb_confirm", "rb_cancel")],
    });

    const choice = await awaitConfirmation(message, interaction.user.id);
    if (!choice) {
        await editWithEmbed(interaction, t(locale, "economy.admin.rollback.timeout"), 0xed4245);
        return;
    }
    if (choice.customId === "rb_cancel") {
        await editWithEmbed(interaction, t(locale, "economy.admin.rollback.cancelled"), 0xed4245);
        return;
    }

    let restoredCount: number;
    try {
        ({ restoredCount } = await EconomyAdminService.rollbackSnapshot(snapshotId, guildId));
    } catch (error) {
        logger.error(`[economy:rollback] guild=${guildId} snapshot=${snapshotId}: ${errorMessage(error)}`);
        await editWithEmbed(interaction, t(locale, "common.error"), 0xed4245);
        return;
    }

    await editWithEmbed(
        interaction,
        t(locale, "economy.admin.rollback.success", { total: restoredCount, scope: snapshot.scope }),
        0x57f287
    );

    sendEconomyLog(
        guildId,
        "admin_action",
        "economy.log.admin_action",
        "economy.log.desc.rollback",
        { adminId: interaction.user.id, snapshotId, scope: snapshot.scope, total: restoredCount },
        0xfee75c
    );
}

async function handleAdmin(
    interaction: ChatInputCommandInteraction,
    subcommand: string,
    locale: SupportedLocale,
    guildId: string
): Promise<void> {
    switch (subcommand) {
        case "dashboard": {
            const [circulation, flow, sources, sinks, wealth, weekComp, anomalies] = await Promise.all([
                EconomyAdminService.getCirculation(guildId),
                EconomyAdminService.getFlow24h(guildId),
                EconomyAdminService.getSourceBreakdown(guildId, "earn"),
                EconomyAdminService.getSourceBreakdown(guildId, "sink"),
                EconomyAdminService.getWealthDistribution(guildId),
                EconomyAdminService.getWeekComparison(guildId),
                EconomyAdminService.detectAnomalies(guildId),
            ]);

            const topRichestStr =
                circulation.topRichest.length > 0
                    ? circulation.topRichest
                          .map(
                              (u, i) =>
                                  `${i + 1}. <@${u.userId}> — ${u.coin.toLocaleString()} 🪙 | ${u.gem.toLocaleString()} 💎`
                          )
                          .join("\n")
                    : "—";

            const sourcesStr =
                sources.length > 0
                    ? sources.map((s) => `${s.type}: **${s.total.toLocaleString()}** (${s.pct}%)`).join("\n")
                    : "—";

            const sinksStr =
                sinks.length > 0
                    ? sinks.map((s) => `${s.type}: **${s.total.toLocaleString()}** (${s.pct}%)`).join("\n")
                    : "—";

            const wealthStr =
                wealth.length > 0 ? wealth.map((b) => `${b.label}: **${b.count}** users`).join("\n") : "—";

            const netDirection =
                flow.coinNet >= 0
                    ? t(locale, "economy.admin.dashboard.inflationary")
                    : t(locale, "economy.admin.dashboard.deflationary");

            const activeDelta = weekComp.thisWeekActive - weekComp.lastWeekActive;
            const activeDeltaStr = activeDelta >= 0 ? `+${activeDelta}` : String(activeDelta);

            const anomalyLines = anomalies.map((a) => {
                if (a.type === "earning_spike") {
                    return t(locale, "economy.admin.dashboard.anomaly_earning", {
                        userId: a.userId,
                        value: String(a.value),
                        threshold: String(a.threshold),
                    });
                }
                if (a.type === "gambling_abuse") {
                    return t(locale, "economy.admin.dashboard.anomaly_gambling", {
                        userId: a.userId,
                        value: String(a.value),
                        threshold: String(a.threshold),
                    });
                }
                return t(locale, "economy.admin.dashboard.anomaly_rob", {
                    userId: a.userId,
                    value: String(a.value),
                    threshold: String(a.threshold),
                });
            });
            const anomalyStr =
                anomalyLines.length > 0 ? anomalyLines.join("\n") : t(locale, "economy.admin.dashboard.no_anomalies");

            const embed = new EmbedBuilder()
                .setTitle(t(locale, "economy.admin.dashboard.title"))
                .addFields(
                    {
                        name: t(locale, "economy.admin.dashboard.circulation"),
                        value: t(locale, "economy.admin.dashboard.circulation_value", {
                            totalCoin: circulation.totalCoin.toLocaleString(),
                            totalGem: circulation.totalGem.toLocaleString(),
                            activeUsers: String(circulation.activeUsers),
                        }),
                        inline: false,
                    },
                    {
                        name: t(locale, "economy.admin.dashboard.flow_24h"),
                        value: t(locale, "economy.admin.dashboard.flow_value", {
                            earned: flow.coinEarned.toLocaleString(),
                            spent: flow.coinSpent.toLocaleString(),
                            net: Math.abs(flow.coinNet).toLocaleString(),
                            direction: netDirection,
                        }),
                        inline: false,
                    },
                    { name: t(locale, "economy.admin.dashboard.sources"), value: sourcesStr, inline: true },
                    { name: t(locale, "economy.admin.dashboard.sinks"), value: sinksStr, inline: true },
                    { name: t(locale, "economy.admin.dashboard.wealth"), value: wealthStr, inline: false },
                    {
                        name: t(locale, "economy.admin.dashboard.week_compare"),
                        value: t(locale, "economy.admin.dashboard.week_value", {
                            thisWeek: weekComp.thisWeekCoin.toLocaleString(),
                            changePct: String(weekComp.coinChangePct),
                            thisActive: String(weekComp.thisWeekActive),
                            activeDelta: activeDeltaStr,
                        }),
                        inline: false,
                    },
                    { name: t(locale, "economy.admin.dashboard.top_richest"), value: topRichestStr, inline: false },
                    { name: t(locale, "economy.admin.dashboard.anomalies"), value: anomalyStr, inline: false }
                )
                .setColor(0x5865f2)
                .setTimestamp();

            await interaction.editReply({ embeds: [embed] });
            return;
        }

        case "history": {
            const target = interaction.options.getUser("user", true);
            const type = interaction.options.getString("type") ?? "all";
            const minAmount = interaction.options.getInteger("min-amount") ?? undefined;

            let page = 0;

            const buildHistoryEmbed = async (
                currentPage: number
            ): Promise<{ embed: EmbedBuilder; hasNext: boolean; hasPrev: boolean }> => {
                const result = await EconomyAdminService.getHistory({
                    userId: target.id,
                    guildId,
                    type,
                    minAmount,
                    page: currentPage,
                });
                const embed = new EmbedBuilder()
                    .setTitle(t(locale, "economy.admin.history.title", { username: target.username }))
                    .setColor(0x5865f2);

                if (result.transactions.length === 0) {
                    embed.setDescription(t(locale, "economy.admin.history.empty"));
                } else {
                    const lines = result.transactions.map((tx) => {
                        const coinStr = tx.coinDelta !== 0 ? ` ${tx.coinDelta > 0 ? "+" : ""}${tx.coinDelta} 🪙` : "";
                        const gemStr = tx.gemDelta !== 0 ? ` ${tx.gemDelta > 0 ? "+" : ""}${tx.gemDelta} 💎` : "";
                        const date = tx.createdAt.toISOString().slice(0, 10);
                        return `\`#${tx.shortId}\` **${tx.type}**${coinStr}${gemStr} — ${date}`;
                    });
                    embed.setDescription(lines.join("\n"));
                    embed.setFooter({
                        text: t(locale, "economy.admin.history.page", {
                            current: result.page + 1,
                            total: result.totalPages,
                            totalCount: result.totalCount,
                        }),
                    });
                }

                return { embed, hasNext: result.page + 1 < result.totalPages, hasPrev: result.page > 0 };
            };

            const buildRow = (
                hasPrev: boolean,
                hasNext: boolean,
                disabled = false
            ): ActionRowBuilder<ButtonBuilder> => {
                return new ActionRowBuilder<ButtonBuilder>().addComponents(
                    new ButtonBuilder()
                        .setCustomId("hist_prev")
                        .setLabel("◀")
                        .setStyle(ButtonStyle.Secondary)
                        .setDisabled(disabled || !hasPrev),
                    new ButtonBuilder()
                        .setCustomId("hist_next")
                        .setLabel("▶")
                        .setStyle(ButtonStyle.Secondary)
                        .setDisabled(disabled || !hasNext)
                );
            };

            const { embed: firstEmbed, hasNext, hasPrev } = await buildHistoryEmbed(page);
            const row = buildRow(hasPrev, hasNext);
            const message = await interaction.editReply({ embeds: [firstEmbed], components: [row] });

            while (true) {
                try {
                    const i = await message.awaitMessageComponent({
                        componentType: ComponentType.Button,
                        time: 60_000,
                        filter: (btn) => btn.user.id === interaction.user.id,
                    });
                    await i.deferUpdate();

                    if (i.customId === "hist_next") page++;
                    else if (i.customId === "hist_prev") page = Math.max(0, page - 1);

                    const { embed: nextEmbed, hasNext: hn, hasPrev: hp } = await buildHistoryEmbed(page);
                    await i.editReply({ embeds: [nextEmbed], components: [buildRow(hp, hn)] });
                } catch {
                    break;
                }
            }

            const { embed: finalEmbed, hasNext: fhn, hasPrev: fhp } = await buildHistoryEmbed(page);
            await interaction
                .editReply({ embeds: [finalEmbed], components: [buildRow(fhp, fhn, true)] })
                .catch(() => {});
            return;
        }

        case "reverse": {
            const shortId = interaction.options.getString("id", true);
            try {
                const result = await EconomyAdminService.reverseTransaction(shortId, guildId, interaction.user.id);
                const embed = new EmbedBuilder()
                    .setDescription(
                        t(locale, "economy.admin.reverse.success", {
                            shortId,
                            type: result.original.type,
                            coinDelta: String(result.original.coinDelta),
                            gemDelta: String(result.original.gemDelta),
                            reversedId: result.reversedId,
                        })
                    )
                    .setColor(0x57f287);
                await interaction.editReply({ embeds: [embed] });

                sendEconomyLog(
                    guildId,
                    "admin_action",
                    "economy.log.admin_action",
                    "economy.log.desc.reverse",
                    {
                        adminId: interaction.user.id,
                        shortId,
                        type: result.original.type,
                        coinDelta: result.original.coinDelta,
                        gemDelta: result.original.gemDelta,
                        reversedId: result.reversedId,
                    },
                    0xfee75c
                );
            } catch (error) {
                const msg = error instanceof Error ? error.message : "";
                let key = "common.error";
                if (msg === "TRANSACTION_NOT_FOUND") key = "economy.admin.reverse.not_found";
                else if (msg === "AMBIGUOUS_ID") key = "economy.admin.reverse.ambiguous";
                else if (msg === "ALREADY_REVERSED") key = "economy.admin.reverse.already_reversed";
                else if (msg === "NOT_REVERSIBLE") key = "economy.admin.reverse.not_reversible";
                await interaction.editReply({
                    embeds: [new EmbedBuilder().setDescription(t(locale, key)).setColor(0xed4245)],
                });
            }
            return;
        }

        case "freeze": {
            const target = interaction.options.getUser("user", true);
            const reason = interaction.options.getString("reason") ?? "";
            await EconomyAdminService.freeze(target.id, guildId, interaction.user.id, reason);
            const reasonSuffix = reason ? t(locale, "economy.admin.freeze.reason_suffix", { reason }) : "";
            const embed = new EmbedBuilder()
                .setDescription(t(locale, "economy.admin.freeze.success", { userId: target.id, reason: reasonSuffix }))
                .setColor(0xed4245);
            await interaction.editReply({ embeds: [embed] });

            sendEconomyLog(
                guildId,
                "freeze",
                "economy.log.freeze",
                reason ? "economy.log.desc.freeze_reason" : "economy.log.desc.freeze",
                { adminId: interaction.user.id, userId: target.id, reason },
                0xed4245
            );
            return;
        }

        case "unfreeze": {
            const target = interaction.options.getUser("user", true);
            const wasFound = await EconomyAdminService.unfreeze(target.id, guildId);
            if (!wasFound) {
                await interaction.editReply({
                    embeds: [
                        new EmbedBuilder()
                            .setDescription(t(locale, "economy.admin.unfreeze.not_found"))
                            .setColor(0xed4245),
                    ],
                });
                return;
            }
            const embed = new EmbedBuilder()
                .setDescription(t(locale, "economy.admin.unfreeze.success", { userId: target.id }))
                .setColor(0x57f287);
            await interaction.editReply({ embeds: [embed] });

            sendEconomyLog(
                guildId,
                "freeze",
                "economy.log.unfreeze",
                "economy.log.desc.unfreeze",
                { adminId: interaction.user.id, userId: target.id },
                0x57f287
            );
            return;
        }

        case "reset":
            await handleReset(interaction, locale, guildId);
            return;

        case "rollback":
            await handleRollback(interaction, locale, guildId);
            return;

        case "log-setup": {
            const channel = interaction.options.getChannel("channel", true) as TextChannel;
            const me = interaction.guild?.members.me;
            if (me) {
                const perms = channel.permissionsFor(me);
                if (!perms?.has([PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
                    await interaction.editReply({
                        embeds: [
                            new EmbedBuilder()
                                .setDescription(t(locale, "economy.admin.log.setup_invalid"))
                                .setColor(0xed4245),
                        ],
                    });
                    return;
                }
            }

            await EconomyLogConfigModel.findOneAndUpdate(
                { guildId },
                { $set: { channelId: channel.id, enabled: true }, $setOnInsert: { guildId } },
                { upsert: true }
            );
            await EconomyLogService.invalidateConfigCache(guildId);

            const embed = new EmbedBuilder()
                .setDescription(t(locale, "economy.admin.log.setup_success", { channelId: channel.id }))
                .setColor(0x57f287);
            await interaction.editReply({ embeds: [embed] });

            sendEconomyLog(
                guildId,
                "admin_action",
                "economy.log.admin_action",
                "economy.log.desc.log_setup",
                { adminId: interaction.user.id, channelId: channel.id },
                0xfee75c
            );
            return;
        }

        case "log-config": {
            const logCfg = await EconomyLogConfigModel.findOne({ guildId });
            if (!logCfg) {
                await interaction.editReply({
                    embeds: [
                        new EmbedBuilder().setDescription(t(locale, "economy.admin.log.not_setup")).setColor(0xed4245),
                    ],
                });
                return;
            }

            const setting = interaction.options.getString("setting", true);
            const value = interaction.options.getInteger("value", true);

            const booleanSettings = ["robSuccess", "adminActions", "bulkOperations"];
            const updateValue = booleanSettings.includes(setting) ? value > 0 : value;

            await EconomyLogConfigModel.updateOne({ guildId }, { $set: { [`thresholds.${setting}`]: updateValue } });
            await EconomyLogService.invalidateConfigCache(guildId);

            let displayValue = String(value);
            if (booleanSettings.includes(setting)) displayValue = value > 0 ? "✅" : "❌";
            const embed = new EmbedBuilder()
                .setDescription(t(locale, "economy.admin.log.config_updated", { setting, value: displayValue }))
                .setColor(0x57f287);
            await interaction.editReply({ embeds: [embed] });
            return;
        }

        default:
            await interaction.editReply(t(locale, "common.unknown_subcommand"));
    }
}

type BulkTargets = { userIds: string[] } | { errorKey: string };

/**
 * Resolve who a bulk operation applies to.
 * - With the GuildMembers intent: every non-bot guild member (optionally filtered by role).
 * - Without it, a full member list can't be fetched (the request never completes), so the target set is
 *   every user with an economy record in this guild. Role filtering needs member role data, which is
 *   unavailable without the intent, so it is rejected with an explanation instead of silently using a
 *   partial cache.
 */
async function resolveBulkTargets(
    interaction: ChatInputCommandInteraction,
    guildId: string,
    roleId?: string
): Promise<BulkTargets> {
    const guild = interaction.guild;
    if (!guild) return { errorKey: "common.guild_only" };

    if (GUILD_MEMBERS_INTENT) {
        const members = await guild.members.fetch();
        const eligible = [...members.values()].filter((m) => !m.user.bot && (!roleId || m.roles.cache.has(roleId)));
        return { userIds: eligible.map((m) => m.id) };
    }

    if (roleId) return { errorKey: "economy.bulk.role_requires_intent" };

    const userIds = await UserEconomyModel.distinct("userId", { guildId });
    const botId = interaction.client.user.id;
    return {
        userIds: userIds.filter((id) => id !== botId && guild.members.cache.get(id)?.user.bot !== true),
    };
}

async function handleBulk(
    interaction: ChatInputCommandInteraction,
    subcommand: string,
    locale: SupportedLocale,
    guildId: string
): Promise<void> {
    if (subcommand !== "distribute" && subcommand !== "tax") {
        await interaction.editReply(t(locale, "common.unknown_subcommand"));
        return;
    }

    const cooldown = await EconomyBulkService.checkCooldown(guildId);
    if (cooldown > 0) {
        await editWithEmbed(interaction, t(locale, "economy.bulk.cooldown", { seconds: String(cooldown) }), 0xed4245);
        return;
    }

    const amount = interaction.options.getInteger("amount", true);
    const currency = interaction.options.getString("currency", true) as "coin" | "gem";
    const role = interaction.options.getRole("role");

    const targets = await resolveBulkTargets(interaction, guildId, role?.id);
    if ("errorKey" in targets) {
        await editWithEmbed(interaction, t(locale, targets.errorKey), 0xed4245);
        return;
    }
    const { userIds } = targets;

    if (userIds.length === 0) {
        await editWithEmbed(interaction, t(locale, "economy.bulk.no_members"), 0xed4245);
        return;
    }

    const actionLabel = t(locale, `economy.bulk.action.${subcommand}`);
    const targetLabel = role ? `<@&${role.id}>` : t(locale, "economy.bulk.target_all");
    const currencyLabel = currency === "coin" ? "🪙 coin" : "💎 gem";

    let confirmDesc = t(locale, "economy.bulk.confirm_desc", {
        action: actionLabel,
        amount: amount.toLocaleString(),
        currency: currencyLabel,
        target: targetLabel,
        total: userIds.length,
    });
    if (!GUILD_MEMBERS_INTENT) confirmDesc += `\n\n${t(locale, "economy.bulk.no_intent_note")}`;

    const confirmEmbed = new EmbedBuilder()
        .setTitle(t(locale, "economy.bulk.confirm_title", { action: actionLabel }))
        .setDescription(confirmDesc)
        .setColor(0xfee75c);

    const message = await interaction.editReply({
        embeds: [confirmEmbed],
        components: [buildConfirmRow(locale, "bulk_confirm", "bulk_cancel")],
    });

    const choice = await awaitConfirmation(message, interaction.user.id);
    if (!choice) {
        await editWithEmbed(interaction, t(locale, "economy.bulk.timeout"), 0xed4245);
        return;
    }
    if (choice.customId === "bulk_cancel") {
        await editWithEmbed(interaction, t(locale, "economy.bulk.cancelled"), 0xed4245);
        return;
    }

    const roleId = role?.id;
    let result: { affectedCount: number; totalAmount: number };
    try {
        result =
            subcommand === "distribute"
                ? await EconomyBulkService.distribute(guildId, userIds, amount, currency, interaction.user.id, roleId)
                : await EconomyBulkService.tax(guildId, userIds, amount, currency, interaction.user.id, roleId);
    } catch (error) {
        logger.error(`[economy:bulk] guild=${guildId} ${subcommand}: ${errorMessage(error)}`);
        await editWithEmbed(interaction, t(locale, "common.error"), 0xed4245);
        return;
    }

    const successKey = subcommand === "distribute" ? "economy.bulk.distribute_success" : "economy.bulk.tax_success";
    await editWithEmbed(
        interaction,
        t(locale, successKey, {
            amount: amount.toLocaleString(),
            currency: currencyLabel,
            total: result.affectedCount,
        }),
        0x57f287
    );

    sendEconomyLog(
        guildId,
        "bulk_operation",
        "economy.log.bulk_op",
        role ? "economy.log.desc.bulk_role" : "economy.log.desc.bulk_all",
        {
            adminId: interaction.user.id,
            action: subcommand,
            amount,
            currency,
            affected: result.affectedCount,
            totalAmount: result.totalAmount,
            roleId: role?.id ?? "",
        },
        0xfee75c
    );
}

export default {
    data: new SlashCommandBuilder()
        .setName("economy")
        .setDescription("Economy management (admin)")
        .setDescriptionLocalizations(descriptionLocales("cmd.economy.desc"))
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addSubcommandGroup((group) =>
            group
                .setName("balance")
                .setDescription("Manage user currency")
                .setDescriptionLocalizations(descriptionLocales("cmd.economy.balance.desc"))
                .addSubcommand((sub) =>
                    sub
                        .setName("set-coin")
                        .setDescription("Set a user's coin")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.set-coin.desc"))
                        .addUserOption((opt) =>
                            opt
                                .setName("user")
                                .setDescription("Target user")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.set-coin.user.desc"))
                                .setRequired(true)
                        )
                        .addIntegerOption((opt) =>
                            opt
                                .setName("amount")
                                .setDescription("Coin amount")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.set-coin.amount.desc"))
                                .setMinValue(0)
                                .setRequired(true)
                        )
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("add-coin")
                        .setDescription("Add coin to a user")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.add-coin.desc"))
                        .addUserOption((opt) =>
                            opt
                                .setName("user")
                                .setDescription("Target user")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.add-coin.user.desc"))
                                .setRequired(true)
                        )
                        .addIntegerOption((opt) =>
                            opt
                                .setName("amount")
                                .setDescription("Coin to add")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.add-coin.amount.desc"))
                                .setRequired(true)
                        )
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("set-gem")
                        .setDescription("Set a user's gem")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.set-gem.desc"))
                        .addUserOption((opt) =>
                            opt
                                .setName("user")
                                .setDescription("Target user")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.set-gem.user.desc"))
                                .setRequired(true)
                        )
                        .addIntegerOption((opt) =>
                            opt
                                .setName("amount")
                                .setDescription("Gem amount")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.set-gem.amount.desc"))
                                .setMinValue(0)
                                .setRequired(true)
                        )
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("add-gem")
                        .setDescription("Add gem to a user")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.add-gem.desc"))
                        .addUserOption((opt) =>
                            opt
                                .setName("user")
                                .setDescription("Target user")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.add-gem.user.desc"))
                                .setRequired(true)
                        )
                        .addIntegerOption((opt) =>
                            opt
                                .setName("amount")
                                .setDescription("Gem to add")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.add-gem.amount.desc"))
                                .setRequired(true)
                        )
                )
        )
        .addSubcommandGroup((group) =>
            group
                .setName("config")
                .setDescription("Manage server economy configuration")
                .setDescriptionLocalizations(descriptionLocales("cmd.economy.config.desc"))
                .addSubcommand((sub) =>
                    sub
                        .setName("reward-view")
                        .setDescription("View passive reward config")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.config.reward-view.desc"))
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("reward-toggle")
                        .setDescription("Enable/disable passive rewards")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.config.reward-toggle.desc"))
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("reward-set")
                        .setDescription("Set a reward config value")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.config.reward-set.desc"))
                        .addStringOption((opt) =>
                            opt
                                .setName("setting")
                                .setDescription("Setting to change")
                                .setRequired(true)
                                .addChoices(
                                    { name: "level-coin-base", value: "levelUpCoinBase" },
                                    { name: "level-coin-per-level", value: "levelUpCoinPerLevel" },
                                    { name: "voice-interval", value: "voiceCoinInterval" },
                                    { name: "voice-reward", value: "voiceCoinReward" }
                                )
                        )
                        .addIntegerOption((opt) =>
                            opt.setName("value").setDescription("New value").setMinValue(0).setRequired(true)
                        )
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("reward-milestone")
                        .setDescription("Set/remove a gem milestone (gems=0 removes)")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.config.reward-milestone.desc"))
                        .addIntegerOption((opt) =>
                            opt
                                .setName("level")
                                .setDescription("Level for the milestone")
                                .setMinValue(1)
                                .setRequired(true)
                        )
                        .addIntegerOption((opt) =>
                            opt
                                .setName("gems")
                                .setDescription("Gem reward (0 to remove)")
                                .setMinValue(0)
                                .setRequired(true)
                        )
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("gambling-view")
                        .setDescription("View gambling config")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.config.gambling-view.desc"))
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("gambling-toggle")
                        .setDescription("Enable/disable gambling")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.config.gambling-toggle.desc"))
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("gambling-set")
                        .setDescription("Set a gambling config value")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.config.gambling-set.desc"))
                        .addStringOption((opt) =>
                            opt
                                .setName("setting")
                                .setDescription("Setting to change")
                                .setRequired(true)
                                .addChoices({ name: "min-bet", value: "minBet" }, { name: "max-bet", value: "maxBet" })
                        )
                        .addIntegerOption((opt) =>
                            opt.setName("value").setDescription("New value").setMinValue(0).setRequired(true)
                        )
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("work-view")
                        .setDescription("View work & fish config")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.config.work-view.desc"))
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("work-toggle")
                        .setDescription("Enable/disable work & fish commands")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.config.work-toggle.desc"))
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("work-set")
                        .setDescription("Set a work/fish config value")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.config.work-set.desc"))
                        .addStringOption((opt) =>
                            opt
                                .setName("setting")
                                .setDescription("Setting to change")
                                .setRequired(true)
                                .addChoices(
                                    { name: "work-min-reward", value: "workMinReward" },
                                    { name: "work-max-reward", value: "workMaxReward" }
                                )
                        )
                        .addIntegerOption((opt) =>
                            opt.setName("value").setDescription("New value").setMinValue(0).setRequired(true)
                        )
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("social-view")
                        .setDescription("View gift & rob config")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.config.social-view.desc"))
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("social-toggle")
                        .setDescription("Enable/disable gift & rob commands")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.config.social-toggle.desc"))
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("social-set")
                        .setDescription("Set a social config value")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.config.social-set.desc"))
                        .addStringOption((opt) =>
                            opt
                                .setName("setting")
                                .setDescription("Setting to change")
                                .setRequired(true)
                                .addChoices(
                                    { name: "gift-max-amount", value: "giftMaxAmount" },
                                    { name: "rob-min-balance", value: "robMinBalance" }
                                )
                        )
                        .addIntegerOption((opt) =>
                            opt.setName("value").setDescription("New value").setMinValue(0).setRequired(true)
                        )
                )
        )
        // ─── admin group ───────────────────────────────────
        .addSubcommandGroup((group) =>
            group
                .setName("admin")
                .setDescription("Admin tools: dashboard, audit, reset, logs")
                .setDescriptionLocalizations(descriptionLocales("cmd.economy.admin.desc"))
                .addSubcommand((sub) =>
                    sub
                        .setName("dashboard")
                        .setDescription("View server economy dashboard")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.admin.dashboard.desc"))
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("history")
                        .setDescription("View a user's transaction history")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.admin.history.desc"))
                        .addUserOption((opt) =>
                            opt
                                .setName("user")
                                .setDescription("User to inspect")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.admin.history.user.desc"))
                                .setRequired(true)
                        )
                        .addStringOption((opt) =>
                            opt
                                .setName("type")
                                .setDescription("Filter by type")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.admin.history.type.desc"))
                                .addChoices(
                                    { name: "all", value: "all" },
                                    { name: "pray", value: "pray" },
                                    { name: "curse", value: "curse" },
                                    { name: "work", value: "work" },
                                    { name: "fish", value: "fish" },
                                    { name: "gambling", value: "gambling" },
                                    { name: "gift", value: "gift" },
                                    { name: "rob", value: "rob" },
                                    { name: "purchase", value: "purchase" },
                                    { name: "admin", value: "admin" }
                                )
                        )
                        .addIntegerOption((opt) =>
                            opt
                                .setName("min-amount")
                                .setDescription("Minimum amount")
                                .setDescriptionLocalizations(
                                    descriptionLocales("cmd.economy.admin.history.min_amount.desc")
                                )
                                .setMinValue(1)
                        )
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("reverse")
                        .setDescription("Reverse a specific transaction")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.admin.reverse.desc"))
                        .addStringOption((opt) =>
                            opt
                                .setName("id")
                                .setDescription("Transaction short ID")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.admin.reverse.id.desc"))
                                .setRequired(true)
                        )
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("freeze")
                        .setDescription("Freeze a user's economy access")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.admin.freeze.desc"))
                        .addUserOption((opt) =>
                            opt
                                .setName("user")
                                .setDescription("User to freeze")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.admin.freeze.user.desc"))
                                .setRequired(true)
                        )
                        .addStringOption((opt) =>
                            opt
                                .setName("reason")
                                .setDescription("Reason")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.admin.freeze.reason.desc"))
                        )
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("unfreeze")
                        .setDescription("Unfreeze a user's economy access")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.admin.unfreeze.desc"))
                        .addUserOption((opt) =>
                            opt
                                .setName("user")
                                .setDescription("User to unfreeze")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.admin.unfreeze.user.desc"))
                                .setRequired(true)
                        )
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("reset")
                        .setDescription("Reset economy (auto-snapshots)")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.admin.reset.desc"))
                        .addStringOption((opt) =>
                            opt
                                .setName("scope")
                                .setDescription("What to reset")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.admin.reset.scope.desc"))
                                .setRequired(true)
                                .addChoices(
                                    { name: "coin", value: "coin" },
                                    { name: "gem", value: "gem" },
                                    { name: "streak", value: "streak" },
                                    { name: "all", value: "all" }
                                )
                        )
                        .addUserOption((opt) =>
                            opt
                                .setName("target")
                                .setDescription("Specific user (blank = server)")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.admin.reset.target.desc"))
                        )
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("rollback")
                        .setDescription("Restore from a snapshot")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.admin.rollback.desc"))
                        .addStringOption((opt) =>
                            opt
                                .setName("id")
                                .setDescription("Snapshot ID")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.admin.rollback.id.desc"))
                                .setRequired(true)
                        )
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("log-setup")
                        .setDescription("Set economy log channel")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.admin.log_setup.desc"))
                        .addChannelOption((opt) =>
                            opt
                                .setName("channel")
                                .setDescription("Log channel")
                                .setDescriptionLocalizations(
                                    descriptionLocales("cmd.economy.admin.log_setup.channel.desc")
                                )
                                .setRequired(true)
                                .addChannelTypes(ChannelType.GuildText)
                        )
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("log-config")
                        .setDescription("Configure log thresholds")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.admin.log_config.desc"))
                        .addStringOption((opt) =>
                            opt
                                .setName("setting")
                                .setDescription("Setting to change")
                                .setDescriptionLocalizations(
                                    descriptionLocales("cmd.economy.admin.log_config.setting.desc")
                                )
                                .setRequired(true)
                                .addChoices(
                                    { name: "coin-threshold", value: "coinTransaction" },
                                    { name: "gem-threshold", value: "gemTransaction" },
                                    { name: "gambling-threshold", value: "gamblingWin" },
                                    { name: "rob-success", value: "robSuccess" },
                                    { name: "admin-actions", value: "adminActions" },
                                    { name: "bulk-operations", value: "bulkOperations" }
                                )
                        )
                        .addIntegerOption((opt) =>
                            opt
                                .setName("value")
                                .setDescription("New value (0 = off for boolean settings)")
                                .setDescriptionLocalizations(
                                    descriptionLocales("cmd.economy.admin.log_config.value.desc")
                                )
                                .setMinValue(0)
                                .setRequired(true)
                        )
                )
        )
        // ─── bulk group ────────────────────────────────────
        .addSubcommandGroup((group) =>
            group
                .setName("bulk")
                .setDescription("Bulk currency operations")
                .setDescriptionLocalizations(descriptionLocales("cmd.economy.bulk.desc"))
                .addSubcommand((sub) =>
                    sub
                        .setName("distribute")
                        .setDescription("Distribute currency to members")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.bulk.distribute.desc"))
                        .addIntegerOption((opt) =>
                            opt
                                .setName("amount")
                                .setDescription("Amount per member")
                                .setDescriptionLocalizations(
                                    descriptionLocales("cmd.economy.bulk.distribute.amount.desc")
                                )
                                .setMinValue(1)
                                .setRequired(true)
                        )
                        .addStringOption((opt) =>
                            opt
                                .setName("currency")
                                .setDescription("Currency type")
                                .setDescriptionLocalizations(
                                    descriptionLocales("cmd.economy.bulk.distribute.currency.desc")
                                )
                                .setRequired(true)
                                .addChoices({ name: "coin", value: "coin" }, { name: "gem", value: "gem" })
                        )
                        .addRoleOption((opt) =>
                            opt
                                .setName("role")
                                .setDescription("Target role (blank = all)")
                                .setDescriptionLocalizations(
                                    descriptionLocales("cmd.economy.bulk.distribute.role.desc")
                                )
                        )
                )
                .addSubcommand((sub) =>
                    sub
                        .setName("tax")
                        .setDescription("Collect currency from members")
                        .setDescriptionLocalizations(descriptionLocales("cmd.economy.bulk.tax.desc"))
                        .addIntegerOption((opt) =>
                            opt
                                .setName("amount")
                                .setDescription("Amount per member")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.bulk.tax.amount.desc"))
                                .setMinValue(1)
                                .setRequired(true)
                        )
                        .addStringOption((opt) =>
                            opt
                                .setName("currency")
                                .setDescription("Currency type")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.bulk.tax.currency.desc"))
                                .setRequired(true)
                                .addChoices({ name: "coin", value: "coin" }, { name: "gem", value: "gem" })
                        )
                        .addRoleOption((opt) =>
                            opt
                                .setName("role")
                                .setDescription("Target role (blank = all)")
                                .setDescriptionLocalizations(descriptionLocales("cmd.economy.bulk.tax.role.desc"))
                        )
                )
        ),

    async execute(interaction: ChatInputCommandInteraction) {
        if (!interaction.inGuild()) {
            const locale = await resolveLocale(interaction).catch(() => "en" as const);
            await interaction.reply({ content: t(locale, "common.guild_only"), flags: MessageFlags.Ephemeral });
            return;
        }

        // setDefaultMemberPermissions is only a default — server admins can grant the command to anyone
        // via Integrations overrides. Enforce Administrator on the bot side as well.
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
            const locale = await resolveLocale(interaction).catch(fallbackLocale);
            await interaction.reply({ content: t(locale, "common.no_permission"), flags: MessageFlags.Ephemeral });
            return;
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        try {
            const locale = await resolveLocale(interaction);
            const guildId = interaction.guildId!;
            const group = interaction.options.getSubcommandGroup(true);
            const subcommand = interaction.options.getSubcommand(true);

            let embed: EmbedBuilder;

            switch (group) {
                case "balance":
                    embed = await handleBalance(interaction, subcommand, locale, guildId);
                    break;
                case "config":
                    embed = await handleConfig(interaction, subcommand, locale, guildId);
                    break;
                case "admin":
                    await handleAdmin(interaction, subcommand, locale, guildId);
                    return;
                case "bulk":
                    await handleBulk(interaction, subcommand, locale, guildId);
                    return;
                default:
                    await interaction.editReply(t(locale, "common.unknown_subcommand"));
                    return;
            }

            await interaction.editReply({ embeds: [embed] });
        } catch (error) {
            logger.error(`[economy] ${errorMessage(error)}`);
            const locale = await resolveLocale(interaction).catch(fallbackLocale);
            await interaction
                .editReply({ content: t(locale, "common.error"), embeds: [], components: [] })
                .catch(() => {});
        }
    },
};
