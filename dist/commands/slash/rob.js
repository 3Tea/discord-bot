"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const discord_js_1 = require("discord.js");
const redis_1 = __importDefault(require("../../connector/redis"));
const currency_service_1 = __importDefault(require("../../services/economy/currency.service"));
const social_service_1 = __importDefault(require("../../services/economy/social.service"));
const guildSocialConfig_model_1 = __importDefault(require("../../models/guildSocialConfig.model"));
const reply_1 = __importDefault(require("../../util/decorator/reply"));
const commandLocales_1 = require("../../util/i18n/commandLocales");
const locale_1 = require("../../util/i18n/locale");
const t_1 = require("../../util/i18n/t");
const economyAdmin_service_1 = __importDefault(require("../../services/economy/economyAdmin.service"));
const quest_service_1 = __importDefault(require("../../services/quest/quest.service"));
const economyLog_service_1 = __importDefault(require("../../services/economy/economyLog.service"));
const CONFIG_CACHE_TTL = 300;
const ROB_COOLDOWN = 21600; // 6 hours in seconds
const ROB_IMMUNITY = 7200; // 2 hours in seconds
const ROB_TARGET_LOCK = 15; // seconds — serializes concurrent robs on the same target
async function getSocialConfig(guildId) {
    const cacheKey = `social_config:${guildId}`;
    const cached = await redis_1.default.getJson(cacheKey);
    if (cached)
        return cached;
    const config = await guildSocialConfig_model_1.default.findOneAndUpdate({ guildId }, { $setOnInsert: { guildId } }, { upsert: true, returnDocument: "after" });
    await redis_1.default.setJson(cacheKey, config.toObject(), CONFIG_CACHE_TTL);
    return config;
}
function errorEmbed(description) {
    return new discord_js_1.EmbedBuilder().setDescription(description).setColor(0xed4245);
}
/** Validation that needs no locks: feature toggle, bot target, self target. */
function validateTarget(ctx) {
    if (!ctx.config.enabled)
        return errorEmbed((0, t_1.t)(ctx.locale, "gift.disabled"));
    if (ctx.target.bot)
        return errorEmbed((0, t_1.t)(ctx.locale, "rob.bot_error"));
    if (ctx.target.id === ctx.robberId)
        return errorEmbed((0, t_1.t)(ctx.locale, "rob.self_error"));
    return null;
}
function immuneEmbed(ctx, seconds) {
    return errorEmbed((0, t_1.t)(ctx.locale, "rob.target_immune", {
        target: ctx.target.username,
        time: social_service_1.default.formatCooldown(Math.max(seconds, 1)),
    }));
}
function logRobSuccess(guildId, robberId, targetId, amount) {
    economyLog_service_1.default.shouldLog(guildId, "rob_success")
        .then(async (should) => {
        if (!should)
            return;
        const logLocale = await (0, locale_1.resolveGuildLocale)(guildId).catch(() => "en");
        const logEmbed = new discord_js_1.EmbedBuilder()
            .setTitle((0, t_1.t)(logLocale, "economy.log.rob_success"))
            .setDescription((0, t_1.t)(logLocale, "economy.log.rob_success_desc", {
            robber: robberId,
            target: targetId,
            amount: String(amount),
        }))
            .setColor(0xed4245)
            .setTimestamp();
        economyLog_service_1.default.sendLog(guildId, logEmbed);
    })
        .catch(() => { });
}
/** Move the stolen coins. Returns false when the target no longer has enough (escaped). */
async function transferLoot(ctx, amount, percentage) {
    try {
        await currency_service_1.default.deduct(ctx.target.id, ctx.guildId, amount, 0, "rob", {
            robberId: ctx.robberId,
            stealPct: percentage,
            stealAmount: amount,
        });
    }
    catch (deductError) {
        if (deductError instanceof currency_service_1.default.InsufficientFundsError)
            return false;
        throw deductError;
    }
    await currency_service_1.default.addCoin(ctx.robberId, ctx.guildId, amount, "rob", {
        targetId: ctx.target.id,
        stealPct: percentage,
        stealAmount: amount,
    });
    return true;
}
async function applyPenalty(ctx, amount, percentage) {
    const { locale, interaction, target } = ctx;
    if (amount <= 0) {
        return new discord_js_1.EmbedBuilder()
            .setTitle(`🚔 ${(0, t_1.t)(locale, "rob.title.fail")}`)
            .setDescription((0, t_1.t)(locale, "rob.fail_broke", { robber: interaction.user.username, target: target.username }))
            .setColor(0xed4245);
    }
    try {
        await currency_service_1.default.deduct(ctx.robberId, ctx.guildId, amount, 0, "rob_penalty", {
            targetId: target.id,
            penaltyPct: percentage,
            penaltyAmount: amount,
        });
    }
    catch {
        // If deduct fails (insufficient after calculation), skip penalty
    }
    return new discord_js_1.EmbedBuilder()
        .setTitle(`🚔 ${(0, t_1.t)(locale, "rob.title.fail")}`)
        .setDescription((0, t_1.t)(locale, "rob.fail", {
        robber: interaction.user.username,
        target: target.username,
        penalty: String(amount),
    }))
        .setColor(0xed4245);
}
/** Read both balances fresh, after the locks are held, so the steal is computed from current state. */
async function readRobBalances(ctx) {
    const [robberBalance, targetBalance] = await Promise.all([
        currency_service_1.default.getBalance(ctx.robberId, ctx.guildId),
        currency_service_1.default.getBalance(ctx.target.id, ctx.guildId),
    ]);
    return { robberCoin: robberBalance.coin, targetCoin: targetBalance.coin };
}
/** Roll and settle the rob. Caller must already hold the robber cooldown and the target lock. */
async function settleRob(ctx, immunityKey, balances) {
    const { locale, interaction, target, guildId, robberId } = ctx;
    const result = social_service_1.default.rollRob(balances.robberCoin, balances.targetCoin, ctx.config);
    if (!result.success)
        return applyPenalty(ctx, result.amount, result.percentage);
    const robbed = result.amount > 0 && (await transferLoot(ctx, result.amount, result.percentage));
    if (!robbed) {
        return new discord_js_1.EmbedBuilder()
            .setTitle(`🏃 ${(0, t_1.t)(locale, "rob.title.fail")}`)
            .setDescription((0, t_1.t)(locale, "rob.fail_escaped", { target: target.username }))
            .setColor(0xe67e22);
    }
    await redis_1.default.setJson(immunityKey, 1, ROB_IMMUNITY);
    await quest_service_1.default.trackProgress(robberId, guildId, "rob_success").catch(() => { });
    logRobSuccess(guildId, robberId, target.id, result.amount);
    return new discord_js_1.EmbedBuilder()
        .setTitle(`💰 ${(0, t_1.t)(locale, "rob.title.success")}`)
        .setDescription((0, t_1.t)(locale, "rob.success", {
        robber: interaction.user.username,
        amount: String(result.amount),
        target: target.username,
    }))
        .setColor(0x57f287);
}
/**
 * Pre-checks that run while holding the target lock. Returns an embed to show when the rob
 * cannot proceed (the caller then releases the robber cooldown), or null to proceed.
 */
async function checkTargetState(ctx, immunityKey) {
    const immunityRemaining = await redis_1.default.ttlKey(immunityKey);
    if (immunityRemaining > 0)
        return immuneEmbed(ctx, immunityRemaining);
    const targetBalance = await currency_service_1.default.getBalance(ctx.target.id, ctx.guildId);
    if (targetBalance.coin < ctx.config.robMinBalance) {
        return errorEmbed((0, t_1.t)(ctx.locale, "rob.target_poor", { target: ctx.target.username }));
    }
    return null;
}
async function runRob(ctx) {
    const { guildId, robberId, target, locale } = ctx;
    // Claim the robber cooldown atomically BEFORE anything else — concurrent /rob calls race
    // on SET NX and only the winner proceeds. Always kept after an attempt (success or fail).
    const cdKey = `rob_cd:${guildId}:${robberId}`;
    if (!(await redis_1.default.setKeyNX(cdKey, "1", ROB_COOLDOWN))) {
        const cdRemaining = Math.max(await redis_1.default.ttlKey(cdKey), 1);
        return errorEmbed((0, t_1.t)(locale, "rob.cooldown", { time: social_service_1.default.formatCooldown(cdRemaining) }));
    }
    // Serialize robs on the same target so two robbers can't both bypass immunity.
    const lockKey = `rob_lock:${guildId}:${target.id}`;
    if (!(await redis_1.default.setKeyNX(lockKey, "1", ROB_TARGET_LOCK))) {
        await redis_1.default.deleteKey(cdKey).catch(() => 0);
        return immuneEmbed(ctx, await redis_1.default.ttlKey(lockKey));
    }
    const immunityKey = `rob_immunity:${guildId}:${target.id}`;
    let attempted = false;
    try {
        const blocked = await checkTargetState(ctx, immunityKey);
        if (blocked)
            return blocked;
        const balances = await readRobBalances(ctx);
        // From the roll on, the attempt counts: the cooldown is kept even if settling fails later
        attempted = true;
        return await settleRob(ctx, immunityKey, balances);
    }
    finally {
        // Validation failures and errors before the roll don't cost the robber their cooldown.
        if (!attempted)
            await redis_1.default.deleteKey(cdKey).catch(() => 0);
        await redis_1.default.deleteKey(lockKey).catch(() => 0);
    }
}
exports.default = {
    data: new discord_js_1.SlashCommandBuilder()
        .setName("rob")
        .setDescription("Attempt to rob coins from another user")
        .setDescriptionLocalizations((0, commandLocales_1.descriptionLocales)("cmd.rob.desc"))
        .addUserOption((opt) => opt.setName("user").setDescription("User to rob").setRequired(true)),
    async execute(interaction) {
        if (!interaction.inGuild()) {
            const locale = await (0, locale_1.resolveLocale)(interaction).catch(() => "en");
            await interaction.reply({ content: (0, t_1.t)(locale, "common.guild_only"), flags: discord_js_1.MessageFlags.Ephemeral });
            return;
        }
        await interaction.deferReply();
        const locale = await (0, locale_1.resolveLocale)(interaction).catch(() => "en");
        if (await economyAdmin_service_1.default.isFrozen(interaction.user.id, interaction.guildId)) {
            await interaction.editReply((0, t_1.t)(locale, "common.frozen"));
            return;
        }
        const guildId = interaction.guildId;
        const robberId = interaction.user.id;
        const target = interaction.options.getUser("user", true);
        try {
            const config = await getSocialConfig(guildId);
            const ctx = { interaction, locale, guildId, robberId, target, config };
            const invalid = validateTarget(ctx);
            if (invalid)
                return reply_1.default.embedEdit(interaction, invalid);
            return reply_1.default.embedEdit(interaction, await runRob(ctx));
        }
        catch {
            const errLocale = await (0, locale_1.resolveLocale)(interaction).catch(() => "en");
            const embed = new discord_js_1.EmbedBuilder().setDescription((0, t_1.t)(errLocale, "common.error")).setColor(0xed4245);
            return reply_1.default.embedEdit(interaction, embed);
        }
    },
};
