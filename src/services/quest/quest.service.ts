import UserQuestModel, { IUserQuest, IQuestProgress } from "../../models/userQuest.model";
import CurrencyService from "../economy/currency.service";
import WalletService from "../economy/wallet.service";
import PremiumService from "../premium/premium.service";
import redis from "../../connector/redis/index";
import { secondsUntilUTCMidnight } from "../../util/date/utc";
import {
    generateDailyQuests,
    getQuestCoinReward,
    getQuestStarReward,
    getQuestTemplate,
    getTodayDateKey,
    QUEST_STREAK_MILESTONES,
} from "./quest.config";

function cacheKey(userId: string, date: string): string {
    return `quest:${userId}:${date}`;
}

function isConsecutiveDate(prev: string, current: string): boolean {
    const prevDate = new Date(prev + "T00:00:00Z");
    const currDate = new Date(current + "T00:00:00Z");
    const diffMs = currDate.getTime() - prevDate.getTime();
    return diffMs === 24 * 60 * 60 * 1000;
}

async function getOrCreateToday(userId: string): Promise<IUserQuest> {
    const date = getTodayDateKey();

    // Check DB for existing record (single query, no misleading cache-then-DB pattern)
    const existing = await UserQuestModel.findOne({ userId, date });
    if (existing) return existing;

    const templates = generateDailyQuests(userId, date);
    const quests: IQuestProgress[] = templates.map((t) => ({
        questId: t.id,
        progress: 0,
        target: t.target,
        completed: false,
        rewardPaid: false,
    }));

    const prevRecords = await UserQuestModel.find({ userId }).sort({ date: -1 }).limit(1).lean();
    const prev = prevRecords[0];
    let questStreak = 0;
    let lastQuestDate: string | null = null;

    if (prev) {
        questStreak = prev.questStreak ?? 0;
        lastQuestDate = prev.lastQuestDate ?? null;
    }

    let doc;
    try {
        doc = await UserQuestModel.create({
            userId,
            date,
            quests,
            claimed: false,
            questStreak,
            lastQuestDate,
        });
    } catch (error) {
        // Handle race condition: concurrent first access creates duplicate key
        if (error instanceof Error && "code" in error && (error as Record<string, unknown>).code === 11000) {
            const existing = await UserQuestModel.findOne({ userId, date });
            if (existing) return existing;
        }
        throw error;
    }

    await redis.setJson(cacheKey(userId, date), doc.quests, secondsUntilUTCMidnight());
    return doc;
}

export interface TrackResult {
    questCompleted?: { name: string; reward: number };
    allComplete?: boolean;
}

/**
 * Atomically advance one quest by 1. Returns the updated quest list, or null when no
 * matching quest could be advanced (none matches, or a concurrent call already filled it).
 */
async function incrementQuest(userId: string, date: string, entry: IQuestProgress): Promise<IQuestProgress[] | null> {
    const updated = await UserQuestModel.findOneAndUpdate(
        {
            userId,
            date,
            quests: { $elemMatch: { questId: entry.questId, completed: false, progress: { $lt: entry.target } } },
        },
        { $inc: { "quests.$.progress": 1 } },
        { returnDocument: "after" }
    ).lean();
    return updated ? updated.quests : null;
}

/**
 * Flip a filled quest to completed exactly once and pay its coin reward.
 * The guarded update makes concurrent callers race on the flip — only the winner pays.
 */
async function completeQuest(
    userId: string,
    guildId: string,
    date: string,
    entry: IQuestProgress
): Promise<TrackResult["questCompleted"]> {
    const template = getQuestTemplate(entry.questId);
    if (!template) return undefined;

    const flipped = await UserQuestModel.updateOne(
        { userId, date, quests: { $elemMatch: { questId: entry.questId, completed: false } } },
        { $set: { "quests.$.completed": true } }
    );
    if (flipped.modifiedCount !== 1) return undefined;

    const tier = await PremiumService.getTier(userId);
    const coinReward = getQuestCoinReward(template.difficulty, tier);
    await CurrencyService.addCoin(userId, guildId, coinReward, "quest_reward", {
        questId: entry.questId,
        difficulty: template.difficulty,
    });
    await UserQuestModel.updateOne(
        { userId, date, "quests.questId": entry.questId },
        { $set: { "quests.$.rewardPaid": true } }
    );

    return { name: template.nameKey, reward: coinReward };
}

function findOpenQuest(quests: IQuestProgress[], trigger: string): IQuestProgress | undefined {
    return quests.find((q) => {
        if (q.completed || q.progress >= q.target) return false;
        const template = getQuestTemplate(q.questId);
        return template ? template.triggers.includes(trigger) : false;
    });
}

async function trackProgress(userId: string, guildId: string, trigger: string): Promise<TrackResult | null> {
    const doc = await getOrCreateToday(userId);
    const date = getTodayDateKey();

    // Retry once with a fresh read if a concurrent call filled the quest we targeted,
    // so the event can still count toward another quest with the same trigger.
    let quests: IQuestProgress[] = doc.quests;
    let updatedQuests: IQuestProgress[] | null = null;
    let advanced: IQuestProgress | undefined;
    for (let attempt = 0; attempt < 2 && !updatedQuests; attempt++) {
        advanced = findOpenQuest(quests, trigger);
        if (!advanced) return null;
        updatedQuests = await incrementQuest(userId, date, advanced);
        if (!updatedQuests) {
            const fresh = await UserQuestModel.findOne({ userId, date }).lean();
            if (!fresh) return null;
            quests = fresh.quests;
        }
    }
    if (!updatedQuests || !advanced) return null;

    const questId = advanced.questId;
    const entry = updatedQuests.find((q) => q.questId === questId);
    let questCompleted: TrackResult["questCompleted"];
    if (entry && entry.progress >= entry.target && !entry.completed) {
        questCompleted = await completeQuest(userId, guildId, date, entry);
        if (questCompleted) entry.completed = true;
    }

    await redis.setJson(cacheKey(userId, date), updatedQuests, secondsUntilUTCMidnight());

    const allComplete = updatedQuests.every((q) => q.completed);

    return {
        questCompleted,
        allComplete: allComplete && !doc.claimed ? true : undefined,
    };
}

interface ClaimResult {
    success: boolean;
    starReward?: number;
    streakBonus?: number;
    streakDays?: number;
    alreadyClaimed?: boolean;
    notComplete?: boolean;
    completedCount?: number;
}

async function payStreakBonus(
    userId: string,
    date: string,
    newStreak: number,
    tier: Awaited<ReturnType<typeof PremiumService.getTier>>
): Promise<number> {
    for (const milestone of QUEST_STREAK_MILESTONES) {
        if (newStreak === milestone.days) {
            const bonus = milestone.rewards[tier ?? "free"];
            await WalletService.addStar(userId, bonus, "quest_streak", {
                date,
                streakDays: milestone.days,
            });
            return bonus;
        }
    }
    return 0;
}

async function claim(userId: string): Promise<ClaimResult> {
    const doc = await getOrCreateToday(userId);
    const date = getTodayDateKey();

    const completedCount = doc.quests.filter((q) => q.completed).length;

    if (completedCount < 3) {
        return { success: false, notComplete: true, completedCount };
    }

    if (doc.claimed) {
        return { success: false, alreadyClaimed: true };
    }

    // questStreak / lastQuestDate only change through this guarded claim, so the values read
    // above are still the pre-claim values for whichever concurrent call wins the update below.
    let newStreak = 1;
    if (doc.lastQuestDate && isConsecutiveDate(doc.lastQuestDate, date)) {
        newStreak = doc.questStreak + 1;
    }

    // Claim atomically BEFORE paying — concurrent /quest claim calls race here and only one wins.
    const claimed = await UserQuestModel.findOneAndUpdate(
        { userId, date, claimed: false, quests: { $not: { $elemMatch: { completed: false } } } },
        { $set: { claimed: true, questStreak: newStreak, lastQuestDate: date } },
        { returnDocument: "after" }
    );
    if (!claimed) {
        return { success: false, alreadyClaimed: true };
    }

    await redis.deleteKey(cacheKey(userId, date));

    const tier = await PremiumService.getTier(userId);
    const starReward = getQuestStarReward(tier);
    await WalletService.addStar(userId, starReward, "quest_complete", { date });

    const streakBonus = await payStreakBonus(userId, date, newStreak, tier);

    return {
        success: true,
        starReward,
        streakBonus: streakBonus > 0 ? streakBonus : undefined,
        streakDays: streakBonus > 0 ? newStreak : undefined,
    };
}

export default { getOrCreateToday, trackProgress, claim };
