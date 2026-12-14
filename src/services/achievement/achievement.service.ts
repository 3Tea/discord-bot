import MemberXPModel from "../../models/memberXP.model";
import UserEconomyModel from "../../models/userEconomy.model";
import UserWalletModel from "../../models/userWallet.model";
import UserQuestModel from "../../models/userQuest.model";
import TransactionModel from "../../models/transaction.model";
import UserAchievementModel from "../../models/userAchievement.model";
import CurrencyService from "../economy/currency.service";
import WalletService from "../economy/wallet.service";
import redis from "../../connector/redis/index";
import {
    ACHIEVEMENTS,
    CATEGORY_ORDER,
    type AchievementCategory,
    type AchievementDef,
    type UserStats,
} from "./achievement.config";
import { logger } from "../../util/log/logger.mixed";

// ── Public interfaces ────────────────────────────────────────────────────────

export interface AchievementStatus {
    def: AchievementDef;
    unlocked: boolean;
    unlockedAt?: Date;
    progress?: { current: number; target: number };
}

export interface CheckResult {
    all: AchievementStatus[];
    newUnlocks: AchievementDef[];
    stats: UserStats;
}

// ── Cache keys ───────────────────────────────────────────────────────────────

const STATS_CACHE_TTL = 60;
const statsKey = (guildId: string, userId: string) => `achievement_stats:${guildId}:${userId}`;
const unlockedKey = (guildId: string, userId: string) => `achievement_unlocked:${guildId}:${userId}`;

// ── Transaction types tracked for count aggregation ─────────────────────────

const COUNTED_TYPES = ["pray", "gambling", "gift", "rob", "work", "fish"] as const;
type CountedType = (typeof COUNTED_TYPES)[number];

interface TypeCount {
    _id: CountedType;
    count: number;
}

// ── 1. fetchUserStats ────────────────────────────────────────────────────────

export async function fetchUserStats(userId: string, guildId: string): Promise<UserStats> {
    const cacheKey = statsKey(guildId, userId);
    const cached = (await redis.getJson(cacheKey)) as UserStats | null;
    if (cached) return cached;

    const [memberXP, userEconomy, userWallet, latestQuest, typeCounts] = await Promise.all([
        MemberXPModel.findOne({ guildId, userId }).lean(),
        UserEconomyModel.findOne({ guildId, userId }).lean(),
        UserWalletModel.findOne({ userId }).lean(),
        UserQuestModel.findOne({ userId }).sort({ date: -1 }).lean(),
        TransactionModel.aggregate<TypeCount>([
            { $match: { userId, guildId, type: { $in: [...COUNTED_TYPES] } } },
            { $group: { _id: "$type", count: { $sum: 1 } } },
        ]),
    ]);

    const typeMap = new Map<CountedType, number>(typeCounts.map((tc) => [tc._id, tc.count]));

    const stats: UserStats = {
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

    await redis.setJson(cacheKey, stats, STATS_CACHE_TTL);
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
async function claimGlobalStarReward(userId: string, guildId: string, achievementId: string): Promise<boolean> {
    const res = await UserAchievementModel.updateOne(
        { userId, guildId: GLOBAL_GUILD_ID, achievementId },
        {
            $setOnInsert: {
                userId,
                guildId: GLOBAL_GUILD_ID,
                achievementId,
                unlockedAt: new Date(),
                rewardPaid: true,
            },
        },
        { upsert: true }
    );
    if (res.upsertedCount !== 1) return false;

    // Legacy: before this marker existed, stars were paid on every per-guild unlock. An older
    // unlock in another guild means the stars were already paid (fresh rows are concurrent unlocks).
    const paidBefore = await UserAchievementModel.exists({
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
async function grantUnlockRewards(userId: string, guildId: string, def: AchievementDef): Promise<AchievementDef> {
    const meta: Record<string, unknown> = {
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
        } catch (error) {
            logReward("star claim", def.id, userId, error);
        }
    }

    // Each reward is paid independently: one failing never cancels the others
    const payments: Array<[string, Promise<unknown>]> = [];
    if (def.reward.coin && def.reward.coin > 0) {
        payments.push(["coin", CurrencyService.addCoin(userId, guildId, def.reward.coin, "achievement_reward", meta)]);
    }
    if (def.reward.gem && def.reward.gem > 0) {
        payments.push(["gem", CurrencyService.addGem(userId, guildId, def.reward.gem, "achievement_reward", meta)]);
    }
    if (payStar) {
        payments.push(["star", WalletService.addStar(userId, starAmount, "achievement_reward", meta)]);
    }

    const results = await Promise.allSettled(payments.map(([, payment]) => payment));
    for (const [index, result] of results.entries()) {
        if (result.status === "fulfilled") continue;
        const kind = payments[index]?.[0] ?? "reward";
        logReward(kind, def.id, userId, result.reason);
        if (kind === "star") {
            // Stars weren't paid: release the marker so a later unlock in any server can pay them
            payStar = false;
            await UserAchievementModel.deleteOne({ userId, guildId: GLOBAL_GUILD_ID, achievementId: def.id }).catch(
                () => {}
            );
        }
    }

    return starAmount > 0 && !payStar ? { ...def, reward: { ...def.reward, star: undefined } } : def;
}

function logReward(kind: string, achievementId: string, userId: string, error: unknown): void {
    const message = error instanceof Error ? error.message : "Unknown error";
    logger.error(`Achievement ${kind} payment failed for ${achievementId} (user=${userId}): ${message}`);
}

// ── 2. checkAndUnlock ────────────────────────────────────────────────────────

export async function checkAndUnlock(userId: string, guildId: string): Promise<CheckResult> {
    // Step 1: Fetch stats (uses cache if available)
    const stats = await fetchUserStats(userId, guildId);

    // Step 2: Fetch already-unlocked achievement IDs (cache-first)
    const cachedUnlocked = await redis.getJson(unlockedKey(guildId, userId));
    let unlockedMap: Map<string, Date>;
    if (cachedUnlocked) {
        unlockedMap = new Map(
            Object.entries(cachedUnlocked as Record<string, string>).map(([k, v]) => [k, new Date(v)])
        );
    } else {
        const unlockedDocs = await UserAchievementModel.find({ userId, guildId })
            .select("achievementId unlockedAt")
            .lean();
        unlockedMap = new Map<string, Date>(unlockedDocs.map((doc) => [doc.achievementId, doc.unlockedAt]));
        await redis.setJson(unlockedKey(guildId, userId), Object.fromEntries(unlockedMap), 60);
    }

    // Step 3: Find newly qualifying achievements
    const newUnlockDefs: AchievementDef[] = [];
    for (const def of ACHIEVEMENTS) {
        if (!unlockedMap.has(def.id) && def.condition(stats)) {
            newUnlockDefs.push(def);
        }
    }

    // Step 4: Persist new unlocks (upsert to avoid duplicates in race conditions)
    const actuallyUnlockedDefs: AchievementDef[] = [];
    if (newUnlockDefs.length > 0) {
        const now = new Date();
        const bulkResult = await UserAchievementModel.bulkWrite(
            newUnlockDefs.map((def) => ({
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
            })),
            { ordered: false }
        );

        // Build set of achievement IDs that were actually inserted (not already present)
        const actuallyInserted = new Set<string>();
        if (bulkResult.upsertedCount > 0) {
            for (let i = 0; i < newUnlockDefs.length; i++) {
                if (bulkResult.upsertedIds[i] !== undefined) {
                    actuallyInserted.add(newUnlockDefs[i].id);
                }
            }
        }

        // Step 5: Pay rewards only for achievements actually inserted this run
        for (const def of newUnlockDefs) {
            if (!actuallyInserted.has(def.id)) continue;

            actuallyUnlockedDefs.push(await grantUnlockRewards(userId, guildId, def));

            // Register the new unlock in the local map for accurate status building below
            unlockedMap.set(def.id, now);
        }

        // Step 6: Invalidate both caches after unlocks
        await Promise.all([redis.deleteKey(statsKey(guildId, userId)), redis.deleteKey(unlockedKey(guildId, userId))]);
    }

    // Step 7: Build full status list
    const all: AchievementStatus[] = ACHIEVEMENTS.map((def) => {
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

export async function getUnlockedCount(userId: string, guildId: string): Promise<{ unlocked: number; total: number }> {
    const unlocked = await UserAchievementModel.countDocuments({ userId, guildId });
    return { unlocked, total: ACHIEVEMENTS.length };
}

// ── 4. getByCategory ────────────────────────────────────────────────────────

export function getByCategory(statuses: AchievementStatus[]): Map<AchievementCategory, AchievementStatus[]> {
    const map = new Map<AchievementCategory, AchievementStatus[]>(CATEGORY_ORDER.map((cat) => [cat, []]));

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

export default AchievementService;
