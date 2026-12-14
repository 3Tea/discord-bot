"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.fetchUserStats = fetchUserStats;
exports.checkAndUnlock = checkAndUnlock;
exports.getUnlockedCount = getUnlockedCount;
exports.getByCategory = getByCategory;
const memberXP_model_1 = __importDefault(require("../../models/memberXP.model"));
const userEconomy_model_1 = __importDefault(require("../../models/userEconomy.model"));
const userWallet_model_1 = __importDefault(require("../../models/userWallet.model"));
const userQuest_model_1 = __importDefault(require("../../models/userQuest.model"));
const transaction_model_1 = __importDefault(require("../../models/transaction.model"));
const userAchievement_model_1 = __importDefault(require("../../models/userAchievement.model"));
const currency_service_1 = __importDefault(require("../economy/currency.service"));
const wallet_service_1 = __importDefault(require("../economy/wallet.service"));
const index_1 = __importDefault(require("../../connector/redis/index"));
const achievement_config_1 = require("./achievement.config");
const logger_mixed_1 = require("../../util/log/logger.mixed");
// ── Cache keys ───────────────────────────────────────────────────────────────
const STATS_CACHE_TTL = 60;
const statsKey = (guildId, userId) => `achievement_stats:${guildId}:${userId}`;
const unlockedKey = (guildId, userId) => `achievement_unlocked:${guildId}:${userId}`;
// ── Transaction types tracked for count aggregation ─────────────────────────
const COUNTED_TYPES = ["pray", "gambling", "gift", "rob", "work", "fish"];
// ── 1. fetchUserStats ────────────────────────────────────────────────────────
async function fetchUserStats(userId, guildId) {
    const cacheKey = statsKey(guildId, userId);
    const cached = (await index_1.default.getJson(cacheKey));
    if (cached)
        return cached;
    const [memberXP, userEconomy, userWallet, latestQuest, typeCounts] = await Promise.all([
        memberXP_model_1.default.findOne({ guildId, userId }).lean(),
        userEconomy_model_1.default.findOne({ guildId, userId }).lean(),
        userWallet_model_1.default.findOne({ userId }).lean(),
        userQuest_model_1.default.findOne({ userId }).sort({ date: -1 }).lean(),
        transaction_model_1.default.aggregate([
            { $match: { userId, guildId, type: { $in: [...COUNTED_TYPES] } } },
            { $group: { _id: "$type", count: { $sum: 1 } } },
        ]),
    ]);
    const typeMap = new Map(typeCounts.map((tc) => [tc._id, tc.count]));
    const stats = {
        // From MemberXP
        level: memberXP?.level ?? 0,
        xp: memberXP?.xp ?? 0,
        messageCount: memberXP?.messageCount ?? 0,
        voiceMinutes: memberXP?.voiceMinutes ?? 0,
        reactionCount: memberXP?.reactionCount ?? 0,
        // From UserEconomy
        coin: userEconomy?.coin ?? 0,
        gem: userEconomy?.gem ?? 0,
        prayStreak: userEconomy?.prayStreak ?? 0,
        mineDepth: userEconomy?.mineDepth ?? 1,
        mineCheckpoint: userEconomy?.mineCheckpoint ?? 1,
        dungeonDepth: userEconomy?.dungeonDepth ?? 1,
        dungeonCheckpoint: userEconomy?.dungeonCheckpoint ?? 1,
        // From UserWallet
        star: userWallet?.star ?? 0,
        // From UserQuest
        questStreak: latestQuest?.questStreak ?? 0,
        // From Transaction aggregation
        totalPrayCount: typeMap.get("pray") ?? 0,
        totalGambleCount: typeMap.get("gambling") ?? 0,
        totalGiftCount: typeMap.get("gift") ?? 0,
        totalRobCount: typeMap.get("rob") ?? 0,
        totalWorkCount: typeMap.get("work") ?? 0,
        totalFishCount: typeMap.get("fish") ?? 0,
    };
    await index_1.default.setJson(cacheKey, stats, STATS_CACHE_TTL);
    return stats;
}
// ── Global star-reward dedup ────────────────────────────────────────────────
/** Pseudo guild ID for per-user (cross-server) achievement markers. Never a real snowflake. */
const GLOBAL_GUILD_ID = "global";
/**
 * Stars are a global currency, but achievements unlock per guild. Claim a per-user global marker
 * so each achievement's star reward is paid at most once across all servers. Returns true when
 * this call should pay the stars.
 */
async function claimGlobalStarReward(userId, guildId, achievementId) {
    const res = await userAchievement_model_1.default.updateOne({ userId, guildId: GLOBAL_GUILD_ID, achievementId }, {
        $setOnInsert: {
            userId,
            guildId: GLOBAL_GUILD_ID,
            achievementId,
            unlockedAt: new Date(),
            rewardPaid: true,
        },
    }, { upsert: true });
    if (res.upsertedCount !== 1)
        return false;
    // Legacy: before this marker existed, stars were paid on every per-guild unlock. An older
    // unlock in another guild means the stars were already paid (fresh rows are concurrent unlocks).
    const paidBefore = await userAchievement_model_1.default.exists({
        userId,
        achievementId,
        guildId: { $nin: [guildId, GLOBAL_GUILD_ID] },
        unlockedAt: { $lt: new Date(Date.now() - 60_000) },
    });
    return !paidBefore;
}
/**
 * Pay an achievement's rewards for a fresh unlock. Coin/gem are per guild; stars are paid only on
 * the user's first unlock across all servers. Returns the def as actually rewarded (star omitted
 * when not paid) so the caller reports the true reward. Payment failures are logged, not thrown.
 */
async function grantUnlockRewards(userId, guildId, def) {
    const meta = {
        achievementId: def.id,
        achievementName: def.nameKey,
    };
    const starAmount = def.reward.star ?? 0;
    // Claim the global star marker on its own so a failure here (transient error, or E11000 from
    // two servers unlocking at once) only skips the stars — never the per-guild coin/gem reward.
    let payStar = false;
    if (starAmount > 0) {
        try {
            payStar = await claimGlobalStarReward(userId, guildId, def.id);
        }
        catch (error) {
            logReward("star claim", def.id, userId, error);
        }
    }
    // Each reward is paid independently: one failing never cancels the others
    const payments = [];
    if (def.reward.coin && def.reward.coin > 0) {
        payments.push(["coin", currency_service_1.default.addCoin(userId, guildId, def.reward.coin, "achievement_reward", meta)]);
    }
    if (def.reward.gem && def.reward.gem > 0) {
        payments.push(["gem", currency_service_1.default.addGem(userId, guildId, def.reward.gem, "achievement_reward", meta)]);
    }
    if (payStar) {
        payments.push(["star", wallet_service_1.default.addStar(userId, starAmount, "achievement_reward", meta)]);
    }
    const results = await Promise.allSettled(payments.map(([, payment]) => payment));
    for (const [index, result] of results.entries()) {
        if (result.status === "fulfilled")
            continue;
        const kind = payments[index]?.[0] ?? "reward";
        logReward(kind, def.id, userId, result.reason);
        if (kind === "star") {
            // Stars weren't paid: release the marker so a later unlock in any server can pay them
            payStar = false;
            await userAchievement_model_1.default.deleteOne({ userId, guildId: GLOBAL_GUILD_ID, achievementId: def.id }).catch(() => { });
        }
    }
    return starAmount > 0 && !payStar ? { ...def, reward: { ...def.reward, star: undefined } } : def;
}
function logReward(kind, achievementId, userId, error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    logger_mixed_1.logger.error(`Achievement ${kind} payment failed for ${achievementId} (user=${userId}): ${message}`);
}
// ── 2. checkAndUnlock ────────────────────────────────────────────────────────
async function checkAndUnlock(userId, guildId) {
    // Step 1: Fetch stats (uses cache if available)
    const stats = await fetchUserStats(userId, guildId);
    // Step 2: Fetch already-unlocked achievement IDs (cache-first)
    const cachedUnlocked = await index_1.default.getJson(unlockedKey(guildId, userId));
    let unlockedMap;
    if (cachedUnlocked) {
        unlockedMap = new Map(Object.entries(cachedUnlocked).map(([k, v]) => [k, new Date(v)]));
    }
    else {
        const unlockedDocs = await userAchievement_model_1.default.find({ userId, guildId })
            .select("achievementId unlockedAt")
            .lean();
        unlockedMap = new Map(unlockedDocs.map((doc) => [doc.achievementId, doc.unlockedAt]));
        await index_1.default.setJson(unlockedKey(guildId, userId), Object.fromEntries(unlockedMap), 60);
    }
    // Step 3: Find newly qualifying achievements
    const newUnlockDefs = [];
    for (const def of achievement_config_1.ACHIEVEMENTS) {
        if (!unlockedMap.has(def.id) && def.condition(stats)) {
            newUnlockDefs.push(def);
        }
    }
    // Step 4: Persist new unlocks (upsert to avoid duplicates in race conditions)
    const actuallyUnlockedDefs = [];
    if (newUnlockDefs.length > 0) {
        const now = new Date();
        const bulkResult = await userAchievement_model_1.default.bulkWrite(newUnlockDefs.map((def) => ({
            updateOne: {
                filter: { userId, guildId, achievementId: def.id },
                update: {
                    $setOnInsert: {
                        userId,
                        guildId,
                        achievementId: def.id,
                        unlockedAt: now,
                        rewardPaid: true,
                    },
                },
                upsert: true,
            },
        })), { ordered: false });
        // Build set of achievement IDs that were actually inserted (not already present)
        const actuallyInserted = new Set();
        if (bulkResult.upsertedCount > 0) {
            for (let i = 0; i < newUnlockDefs.length; i++) {
                if (bulkResult.upsertedIds[i] !== undefined) {
                    actuallyInserted.add(newUnlockDefs[i].id);
                }
            }
        }
        // Step 5: Pay rewards only for achievements actually inserted this run
        for (const def of newUnlockDefs) {
            if (!actuallyInserted.has(def.id))
                continue;
            actuallyUnlockedDefs.push(await grantUnlockRewards(userId, guildId, def));
            // Register the new unlock in the local map for accurate status building below
            unlockedMap.set(def.id, now);
        }
        // Step 6: Invalidate both caches after unlocks
        await Promise.all([index_1.default.deleteKey(statsKey(guildId, userId)), index_1.default.deleteKey(unlockedKey(guildId, userId))]);
    }
    // Step 7: Build full status list
    const all = achievement_config_1.ACHIEVEMENTS.map((def) => {
        const unlockedAt = unlockedMap.get(def.id);
        if (unlockedAt) {
            return { def, unlocked: true, unlockedAt };
        }
        const progress = def.progress ? def.progress(stats) : undefined;
        return { def, unlocked: false, progress };
    });
    return { all, newUnlocks: actuallyUnlockedDefs, stats };
}
// ── 3. getUnlockedCount ──────────────────────────────────────────────────────
async function getUnlockedCount(userId, guildId) {
    const unlocked = await userAchievement_model_1.default.countDocuments({ userId, guildId });
    return { unlocked, total: achievement_config_1.ACHIEVEMENTS.length };
}
// ── 4. getByCategory ────────────────────────────────────────────────────────
function getByCategory(statuses) {
    const map = new Map(achievement_config_1.CATEGORY_ORDER.map((cat) => [cat, []]));
    for (const status of statuses) {
        const bucket = map.get(status.def.category);
        if (bucket) {
            bucket.push(status);
        }
    }
    return map;
}
// ── Default export (service object pattern) ──────────────────────────────────
const AchievementService = {
    fetchUserStats,
    checkAndUnlock,
    getUnlockedCount,
    getByCategory,
};
exports.default = AchievementService;
