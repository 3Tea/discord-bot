"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const userQuest_model_1 = __importDefault(require("../../models/userQuest.model"));
const currency_service_1 = __importDefault(require("../economy/currency.service"));
const wallet_service_1 = __importDefault(require("../economy/wallet.service"));
const premium_service_1 = __importDefault(require("../premium/premium.service"));
const index_1 = __importDefault(require("../../connector/redis/index"));
const utc_1 = require("../../util/date/utc");
const quest_config_1 = require("./quest.config");
function cacheKey(userId, date) {
    return `quest:${userId}:${date}`;
}
function isConsecutiveDate(prev, current) {
    const prevDate = new Date(prev + "T00:00:00Z");
    const currDate = new Date(current + "T00:00:00Z");
    const diffMs = currDate.getTime() - prevDate.getTime();
    return diffMs === 24 * 60 * 60 * 1000;
}
async function getOrCreateToday(userId) {
    const date = (0, quest_config_1.getTodayDateKey)();
    // Check DB for existing record (single query, no misleading cache-then-DB pattern)
    const existing = await userQuest_model_1.default.findOne({ userId, date });
    if (existing)
        return existing;
    const templates = (0, quest_config_1.generateDailyQuests)(userId, date);
    const quests = templates.map((t) => ({
        questId: t.id,
        progress: 0,
        target: t.target,
        completed: false,
        rewardPaid: false,
    }));
    const prevRecords = await userQuest_model_1.default.find({ userId }).sort({ date: -1 }).limit(1).lean();
    const prev = prevRecords[0];
    let questStreak = 0;
    let lastQuestDate = null;
    if (prev) {
        questStreak = prev.questStreak ?? 0;
        lastQuestDate = prev.lastQuestDate ?? null;
    }
    let doc;
    try {
        doc = await userQuest_model_1.default.create({
            userId,
            date,
            quests,
            claimed: false,
            questStreak,
            lastQuestDate,
        });
    }
    catch (error) {
        // Handle race condition: concurrent first access creates duplicate key
        if (error instanceof Error && "code" in error && error.code === 11000) {
            const existing = await userQuest_model_1.default.findOne({ userId, date });
            if (existing)
                return existing;
        }
        throw error;
    }
    await index_1.default.setJson(cacheKey(userId, date), doc.quests, (0, utc_1.secondsUntilUTCMidnight)());
    return doc;
}
/**
 * Atomically advance one quest by 1. Returns the updated quest list, or null when no
 * matching quest could be advanced (none matches, or a concurrent call already filled it).
 */
async function incrementQuest(userId, date, entry) {
    const updated = await userQuest_model_1.default.findOneAndUpdate({
        userId,
        date,
        quests: { $elemMatch: { questId: entry.questId, completed: false, progress: { $lt: entry.target } } },
    }, { $inc: { "quests.$.progress": 1 } }, { returnDocument: "after" }).lean();
    return updated ? updated.quests : null;
}
/**
 * Flip a filled quest to completed exactly once and pay its coin reward.
 * The guarded update makes concurrent callers race on the flip — only the winner pays.
 */
async function completeQuest(userId, guildId, date, entry) {
    const template = (0, quest_config_1.getQuestTemplate)(entry.questId);
    if (!template)
        return undefined;
    const flipped = await userQuest_model_1.default.updateOne({ userId, date, quests: { $elemMatch: { questId: entry.questId, completed: false } } }, { $set: { "quests.$.completed": true } });
    if (flipped.modifiedCount !== 1)
        return undefined;
    const tier = await premium_service_1.default.getTier(userId);
    const coinReward = (0, quest_config_1.getQuestCoinReward)(template.difficulty, tier);
    await currency_service_1.default.addCoin(userId, guildId, coinReward, "quest_reward", {
        questId: entry.questId,
        difficulty: template.difficulty,
    });
    await userQuest_model_1.default.updateOne({ userId, date, "quests.questId": entry.questId }, { $set: { "quests.$.rewardPaid": true } });
    return { name: template.nameKey, reward: coinReward };
}
function findOpenQuest(quests, trigger) {
    return quests.find((q) => !q.completed && q.progress < q.target && questMatchesTrigger(q, trigger));
}
function questMatchesTrigger(q, trigger) {
    const template = (0, quest_config_1.getQuestTemplate)(q.questId);
    return template ? template.triggers.includes(trigger) : false;
}
/**
 * A quest can reach its target without being flipped to completed if a previous completion
 * failed mid-way (DB blip, restart). Finish it on the next matching event; the guarded flip in
 * completeQuest still guarantees the coin reward is paid at most once.
 */
async function recoverFilledQuest(userId, guildId, date, quests, trigger) {
    const filled = quests.find((q) => !q.completed && q.progress >= q.target && questMatchesTrigger(q, trigger));
    return filled ? completeQuest(userId, guildId, date, filled) : undefined;
}
/**
 * Advance one open quest for this trigger. Retries once with a fresh read if a concurrent call
 * filled the quest we targeted, so the event can still count toward another quest.
 */
async function advanceOpenQuest(userId, date, initial, trigger) {
    let quests = initial;
    for (let attempt = 0; attempt < 2; attempt++) {
        const open = findOpenQuest(quests, trigger);
        if (!open)
            return null;
        const updated = await incrementQuest(userId, date, open);
        if (updated)
            return { quests: updated, questId: open.questId };
        const fresh = await userQuest_model_1.default.findOne({ userId, date }).lean();
        if (!fresh)
            return null;
        quests = fresh.quests;
    }
    return null;
}
async function trackProgress(userId, guildId, trigger) {
    const doc = await getOrCreateToday(userId);
    const date = (0, quest_config_1.getTodayDateKey)();
    const recovered = await recoverFilledQuest(userId, guildId, date, doc.quests, trigger);
    const advanced = await advanceOpenQuest(userId, date, doc.quests, trigger);
    let questCompleted = recovered;
    let quests;
    if (advanced) {
        quests = advanced.quests;
        const entry = quests.find((q) => q.questId === advanced.questId);
        if (entry && entry.progress >= entry.target && !entry.completed) {
            const completed = await completeQuest(userId, guildId, date, entry);
            if (completed)
                entry.completed = true;
            questCompleted = completed ?? questCompleted;
        }
    }
    else if (recovered) {
        const fresh = await userQuest_model_1.default.findOne({ userId, date }).lean();
        quests = fresh?.quests ?? doc.quests;
    }
    else {
        return null;
    }
    await index_1.default.setJson(cacheKey(userId, date), quests, (0, utc_1.secondsUntilUTCMidnight)());
    const allComplete = quests.every((q) => q.completed);
    return {
        questCompleted,
        allComplete: allComplete && !doc.claimed ? true : undefined,
    };
}
async function payStreakBonus(userId, date, newStreak, tier) {
    for (const milestone of quest_config_1.QUEST_STREAK_MILESTONES) {
        if (newStreak === milestone.days) {
            const bonus = milestone.rewards[tier ?? "free"];
            await wallet_service_1.default.addStar(userId, bonus, "quest_streak", {
                date,
                streakDays: milestone.days,
            });
            return bonus;
        }
    }
    return 0;
}
async function claim(userId) {
    const doc = await getOrCreateToday(userId);
    const date = (0, quest_config_1.getTodayDateKey)();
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
    const claimed = await userQuest_model_1.default.findOneAndUpdate({ userId, date, claimed: false, quests: { $not: { $elemMatch: { completed: false } } } }, { $set: { claimed: true, questStreak: newStreak, lastQuestDate: date } }, { returnDocument: "after" });
    if (!claimed) {
        return { success: false, alreadyClaimed: true };
    }
    await index_1.default.deleteKey(cacheKey(userId, date));
    const tier = await premium_service_1.default.getTier(userId);
    const starReward = (0, quest_config_1.getQuestStarReward)(tier);
    await wallet_service_1.default.addStar(userId, starReward, "quest_complete", { date });
    const streakBonus = await payStreakBonus(userId, date, newStreak, tier);
    return {
        success: true,
        starReward,
        streakBonus: streakBonus > 0 ? streakBonus : undefined,
        streakDays: streakBonus > 0 ? newStreak : undefined,
    };
}
exports.default = { getOrCreateToday, trackProgress, claim };
