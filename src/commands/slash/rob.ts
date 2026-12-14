import { ChatInputCommandInteraction, EmbedBuilder, MessageFlags, SlashCommandBuilder } from "discord.js";
import type { User } from "discord.js";
import redis from "../../connector/redis";
import CurrencyService from "../../services/economy/currency.service";
import SocialService from "../../services/economy/social.service";
import GuildSocialConfigModel, { IGuildSocialConfig } from "../../models/guildSocialConfig.model";
import Reply from "../../util/decorator/reply";
import { descriptionLocales } from "../../util/i18n/commandLocales";
import { resolveGuildLocale, resolveLocale } from "../../util/i18n/locale";
import { t } from "../../util/i18n/t";
import type { SupportedLocale } from "../../util/i18n/index";
import EconomyAdminService from "../../services/economy/economyAdmin.service";
import QuestService from "../../services/quest/quest.service";
import EconomyLogService from "../../services/economy/economyLog.service";

const CONFIG_CACHE_TTL = 300;
const ROB_COOLDOWN = 21600; // 6 hours in seconds
const ROB_IMMUNITY = 7200; // 2 hours in seconds
const ROB_TARGET_LOCK = 15; // seconds — serializes concurrent robs on the same target

async function getSocialConfig(guildId: string): Promise<IGuildSocialConfig> {
    const cacheKey = `social_config:${guildId}`;
    const cached = await redis.getJson(cacheKey);
    if (cached) return cached as IGuildSocialConfig;

    const config = await GuildSocialConfigModel.findOneAndUpdate(
        { guildId },
        { $setOnInsert: { guildId } },
        { upsert: true, returnDocument: "after" }
    );

    await redis.setJson(cacheKey, config.toObject(), CONFIG_CACHE_TTL);
    return config;
}

interface RobContext {
    interaction: ChatInputCommandInteraction;
    locale: SupportedLocale;
    guildId: string;
    robberId: string;
    target: User;
    config: IGuildSocialConfig;
}

function errorEmbed(description: string): EmbedBuilder {
    return new EmbedBuilder().setDescription(description).setColor(0xed4245);
}

/** Validation that needs no locks: feature toggle, bot target, self target. */
function validateTarget(ctx: RobContext): EmbedBuilder | null {
    if (!ctx.config.enabled) return errorEmbed(t(ctx.locale, "gift.disabled"));
    if (ctx.target.bot) return errorEmbed(t(ctx.locale, "rob.bot_error"));
    if (ctx.target.id === ctx.robberId) return errorEmbed(t(ctx.locale, "rob.self_error"));
    return null;
}

function immuneEmbed(ctx: RobContext, seconds: number): EmbedBuilder {
    return errorEmbed(
        t(ctx.locale, "rob.target_immune", {
            target: ctx.target.username,
            time: SocialService.formatCooldown(Math.max(seconds, 1)),
        })
    );
}

function logRobSuccess(guildId: string, robberId: string, targetId: string, amount: number): void {
    EconomyLogService.shouldLog(guildId, "rob_success")
        .then(async (should) => {
            if (!should) return;
            const logLocale = await resolveGuildLocale(guildId).catch((): SupportedLocale => "en");
            const logEmbed = new EmbedBuilder()
                .setTitle(t(logLocale, "economy.log.rob_success"))
                .setDescription(
                    t(logLocale, "economy.log.rob_success_desc", {
                        robber: robberId,
                        target: targetId,
                        amount: String(amount),
                    })
                )
                .setColor(0xed4245)
                .setTimestamp();
            EconomyLogService.sendLog(guildId, logEmbed);
        })
        .catch(() => {});
}

/** Move the stolen coins. Returns false when the target no longer has enough (escaped). */
async function transferLoot(ctx: RobContext, amount: number, percentage: number): Promise<boolean> {
    try {
        await CurrencyService.deduct(ctx.target.id, ctx.guildId, amount, 0, "rob", {
            robberId: ctx.robberId,
            stealPct: percentage,
            stealAmount: amount,
        });
    } catch (deductError) {
        if (deductError instanceof CurrencyService.InsufficientFundsError) return false;
        throw deductError;
    }
    await CurrencyService.addCoin(ctx.robberId, ctx.guildId, amount, "rob", {
        targetId: ctx.target.id,
        stealPct: percentage,
        stealAmount: amount,
    });
    return true;
}

async function applyPenalty(ctx: RobContext, amount: number, percentage: number): Promise<EmbedBuilder> {
    const { locale, interaction, target } = ctx;
    if (amount <= 0) {
        return new EmbedBuilder()
            .setTitle(`🚔 ${t(locale, "rob.title.fail")}`)
            .setDescription(t(locale, "rob.fail_broke", { robber: interaction.user.username, target: target.username }))
            .setColor(0xed4245);
    }
    try {
        await CurrencyService.deduct(ctx.robberId, ctx.guildId, amount, 0, "rob_penalty", {
            targetId: target.id,
            penaltyPct: percentage,
            penaltyAmount: amount,
        });
    } catch {
        // If deduct fails (insufficient after calculation), skip penalty
    }
    return new EmbedBuilder()
        .setTitle(`🚔 ${t(locale, "rob.title.fail")}`)
        .setDescription(
            t(locale, "rob.fail", {
                robber: interaction.user.username,
                target: target.username,
                penalty: String(amount),
            })
        )
        .setColor(0xed4245);
}

interface RobBalances {
    robberCoin: number;
    targetCoin: number;
}

/** Read both balances fresh, after the locks are held, so the steal is computed from current state. */
async function readRobBalances(ctx: RobContext): Promise<RobBalances> {
    const [robberBalance, targetBalance] = await Promise.all([
        CurrencyService.getBalance(ctx.robberId, ctx.guildId),
        CurrencyService.getBalance(ctx.target.id, ctx.guildId),
    ]);
    return { robberCoin: robberBalance.coin, targetCoin: targetBalance.coin };
}

/** Roll and settle the rob. Caller must already hold the robber cooldown and the target lock. */
async function settleRob(ctx: RobContext, immunityKey: string, balances: RobBalances): Promise<EmbedBuilder> {
    const { locale, interaction, target, guildId, robberId } = ctx;
    const result = SocialService.rollRob(balances.robberCoin, balances.targetCoin, ctx.config);

    if (!result.success) return applyPenalty(ctx, result.amount, result.percentage);

    const robbed = result.amount > 0 && (await transferLoot(ctx, result.amount, result.percentage));
    if (!robbed) {
        return new EmbedBuilder()
            .setTitle(`🏃 ${t(locale, "rob.title.fail")}`)
            .setDescription(t(locale, "rob.fail_escaped", { target: target.username }))
            .setColor(0xe67e22);
    }

    await redis.setJson(immunityKey, 1, ROB_IMMUNITY);
    await QuestService.trackProgress(robberId, guildId, "rob_success").catch(() => {});
    logRobSuccess(guildId, robberId, target.id, result.amount);

    return new EmbedBuilder()
        .setTitle(`💰 ${t(locale, "rob.title.success")}`)
        .setDescription(
            t(locale, "rob.success", {
                robber: interaction.user.username,
                amount: String(result.amount),
                target: target.username,
            })
        )
        .setColor(0x57f287);
}

/**
 * Pre-checks that run while holding the target lock. Returns an embed to show when the rob
 * cannot proceed (the caller then releases the robber cooldown), or null to proceed.
 */
async function checkTargetState(ctx: RobContext, immunityKey: string): Promise<EmbedBuilder | null> {
    const immunityRemaining = await redis.ttlKey(immunityKey);
    if (immunityRemaining > 0) return immuneEmbed(ctx, immunityRemaining);

    const targetBalance = await CurrencyService.getBalance(ctx.target.id, ctx.guildId);
    if (targetBalance.coin < ctx.config.robMinBalance) {
        return errorEmbed(t(ctx.locale, "rob.target_poor", { target: ctx.target.username }));
    }
    return null;
}

async function runRob(ctx: RobContext): Promise<EmbedBuilder> {
    const { guildId, robberId, target, locale } = ctx;

    // Claim the robber cooldown atomically BEFORE anything else — concurrent /rob calls race
    // on SET NX and only the winner proceeds. Always kept after an attempt (success or fail).
    const cdKey = `rob_cd:${guildId}:${robberId}`;
    if (!(await redis.setKeyNX(cdKey, "1", ROB_COOLDOWN))) {
        const cdRemaining = Math.max(await redis.ttlKey(cdKey), 1);
        return errorEmbed(t(locale, "rob.cooldown", { time: SocialService.formatCooldown(cdRemaining) }));
    }

    // Serialize robs on the same target so two robbers can't both bypass immunity.
    const lockKey = `rob_lock:${guildId}:${target.id}`;
    if (!(await redis.setKeyNX(lockKey, "1", ROB_TARGET_LOCK))) {
        await redis.deleteKey(cdKey).catch(() => 0);
        return immuneEmbed(ctx, await redis.ttlKey(lockKey));
    }

    const immunityKey = `rob_immunity:${guildId}:${target.id}`;
    let attempted = false;
    try {
        const blocked = await checkTargetState(ctx, immunityKey);
        if (blocked) return blocked;
        const balances = await readRobBalances(ctx);
        // From the roll on, the attempt counts: the cooldown is kept even if settling fails later
        attempted = true;
        return await settleRob(ctx, immunityKey, balances);
    } finally {
        // Validation failures and errors before the roll don't cost the robber their cooldown.
        if (!attempted) await redis.deleteKey(cdKey).catch(() => 0);
        await redis.deleteKey(lockKey).catch(() => 0);
    }
}

export default {
    data: new SlashCommandBuilder()
        .setName("rob")
        .setDescription("Attempt to rob coins from another user")
        .setDescriptionLocalizations(descriptionLocales("cmd.rob.desc"))
        .addUserOption((opt) => opt.setName("user").setDescription("User to rob").setRequired(true)),

    async execute(interaction: ChatInputCommandInteraction) {
        if (!interaction.inGuild()) {
            const locale = await resolveLocale(interaction).catch(() => "en" as const);
            await interaction.reply({ content: t(locale, "common.guild_only"), flags: MessageFlags.Ephemeral });
            return;
        }

        await interaction.deferReply();

        const locale = await resolveLocale(interaction).catch((): SupportedLocale => "en");

        if (await EconomyAdminService.isFrozen(interaction.user.id, interaction.guildId!)) {
            await interaction.editReply(t(locale, "common.frozen"));
            return;
        }

        const guildId = interaction.guildId!;
        const robberId = interaction.user.id;
        const target = interaction.options.getUser("user", true);

        try {
            const config = await getSocialConfig(guildId);
            const ctx: RobContext = { interaction, locale, guildId, robberId, target, config };

            const invalid = validateTarget(ctx);
            if (invalid) return Reply.embedEdit(interaction, invalid);

            return Reply.embedEdit(interaction, await runRob(ctx));
        } catch {
            const errLocale = await resolveLocale(interaction).catch((): SupportedLocale => "en");
            const embed = new EmbedBuilder().setDescription(t(errLocale, "common.error")).setColor(0xed4245);
            return Reply.embedEdit(interaction, embed);
        }
    },
};
