import {
    ActionRowBuilder,
    ChatInputCommandInteraction,
    EmbedBuilder,
    MessageFlags,
    SlashCommandBuilder,
    type MessageActionRowComponentBuilder,
} from "discord.js";
import redis from "../../connector/redis";
import CurrencyService from "../../services/economy/currency.service";
import WorkService from "../../services/economy/work.service";
import GuildWorkConfigModel, { IGuildWorkConfig } from "../../models/guildWorkConfig.model";
import Reply from "../../util/decorator/reply";
import { descriptionLocales } from "../../util/i18n/commandLocales";
import { resolveLocale } from "../../util/i18n/locale";
import { t } from "../../util/i18n/t";
import type { SupportedLocale } from "../../util/i18n/index";
import EconomyAdminService from "../../services/economy/economyAdmin.service";
import PremiumService from "../../services/premium/premium.service";
import { buildPremiumButton } from "../../util/premium/upgradeButton";
import { TIER_CONFIG } from "../../services/premium/premium.config";
import { tryStarDrop } from "../../util/economy/starDrop";
import QuestService from "../../services/quest/quest.service";
import GuildQuestService from "../../services/rpg/guildQuest.service";

const CONFIG_CACHE_TTL = 300;

async function getWorkConfig(guildId: string): Promise<IGuildWorkConfig> {
    const cacheKey = `work_config:${guildId}`;
    const cached = await redis.getJson(cacheKey);
    if (cached) return cached as IGuildWorkConfig;

    const config = await GuildWorkConfigModel.findOneAndUpdate(
        { guildId },
        { $setOnInsert: { guildId } },
        { upsert: true, returnDocument: "after" }
    );

    await redis.setJson(cacheKey, config.toObject(), CONFIG_CACHE_TTL);
    return config;
}

async function replyCooldown(
    interaction: ChatInputCommandInteraction,
    locale: SupportedLocale,
    remaining: number,
    cooldownMs: number
): Promise<unknown> {
    let description = t(locale, "work.cooldown", { time: WorkService.formatCooldown(remaining) });
    const isFreeTier = cooldownMs === TIER_CONFIG.free.workCooldownMs;
    if (isFreeTier) {
        const reduced = WorkService.formatCooldown(TIER_CONFIG.star.workCooldownMs / 1000);
        description += `\n${t(locale, "premium.cooldown_hint", { reduced })}`;
    }
    const embed = new EmbedBuilder().setDescription(description).setColor(0xed4245);
    if (isFreeTier) {
        const row = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(buildPremiumButton(locale));
        return Reply.embedEditComponents(interaction, embed, [row]);
    }
    return Reply.embedEdit(interaction, embed);
}

export default {
    data: new SlashCommandBuilder()
        .setName("work")
        .setDescription("Work a job to earn coins")
        .setDescriptionLocalizations(descriptionLocales("cmd.work.desc")),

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
        const userId = interaction.user.id;

        try {
            const config = await getWorkConfig(guildId);
            const tierConfig = await PremiumService.getConfig(userId);

            if (!config.enabled) {
                const embed = new EmbedBuilder().setDescription(t(locale, "work.disabled")).setColor(0xed4245);
                return Reply.embedEdit(interaction, embed);
            }

            // Claim the cooldown atomically BEFORE paying — concurrent /work calls race on SET NX
            // and only the winner gets paid (premium tier determines duration).
            const cdKey = `work_cd:${guildId}:${userId}`;
            const acquired = await redis.setKeyNX(cdKey, "1", Math.ceil(tierConfig.workCooldownMs / 1000));
            if (!acquired) {
                const remaining = Math.max(await redis.ttlKey(cdKey), 1);
                return replyCooldown(interaction, locale, remaining, tierConfig.workCooldownMs);
            }

            // Roll reward
            const reward = WorkService.rollWorkReward(config.workMinReward, config.workMaxReward);
            const textIndex = WorkService.rollWorkText();

            // Pay out — release the cooldown if the payout itself fails so the user can retry
            try {
                await CurrencyService.addCoin(userId, guildId, reward, "work", { reward });
            } catch (error) {
                await redis.deleteKey(cdKey).catch(() => 0);
                throw error;
            }

            const gotStar = await tryStarDrop(userId, 0.04, "work");

            // Build embed
            const flavorText = t(locale, `work.texts.${textIndex}`);
            const descLines = [
                t(locale, "work.flavor", { username: interaction.user.username, text: flavorText }),
                t(locale, "work.reward", { amount: String(reward) }),
            ];
            if (gotStar) {
                descLines.push("\n⭐ " + t(locale, "star_drop.found"));
            }
            const embed = new EmbedBuilder()
                .setTitle(`💼 ${t(locale, "work.title")}`)
                .setDescription(descLines.join("\n"))
                .setColor(0x57f287);

            await QuestService.trackProgress(userId, guildId, "work").catch(() => {});
            GuildQuestService.trackProgress(userId, "use_work", 1, interaction.guildId ?? undefined).catch(() => {});
            return Reply.embedEdit(interaction, embed);
        } catch {
            const errLocale = await resolveLocale(interaction).catch((): SupportedLocale => "en");
            const embed = new EmbedBuilder().setDescription(t(errLocale, "common.error")).setColor(0xed4245);
            return Reply.embedEdit(interaction, embed);
        }
    },
};
