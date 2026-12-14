import { ButtonInteraction, EmbedBuilder, MessageFlags } from "discord.js";
import redis from "../connector/redis";
import type { DungeonRunState } from "../services/economy/dungeon.service";
import { BUTTON_ID } from "../util/config/button";
import type { SupportedLocale } from "../util/i18n/index";
import { resolveLocale } from "../util/i18n/locale";
import { t } from "../util/i18n/t";
import PremiumService from "../services/premium/premium.service";
import QuestService from "../services/quest/quest.service";
import {
    processEncounter,
    schedulePendingTimeout,
    cancelCombatTimeout,
    cancelMerchantTimeout,
    isForeignRunMessage,
    replyNotYourRun,
    COMBAT_LOCK_TTL,
    RUN_TTL,
} from "../commands/slash/dungeon";

export default {
    id: BUTTON_ID.DUNGEON_CONTINUE,
    async execute(interaction: ButtonInteraction) {
        if (isForeignRunMessage(interaction)) {
            await replyNotYourRun(interaction);
            return;
        }

        // Same per-user lock as combat/merchant buttons: a double-click on "Go Deeper" would
        // otherwise resolve two encounters (and pay two treasure rewards) from one run state.
        const lockKey = `dungeon_lock:${interaction.user.id}`;
        if (!(await redis.setKeyNX(lockKey, "1", COMBAT_LOCK_TTL))) {
            await interaction.deferUpdate().catch(() => {});
            return;
        }

        try {
            await continueRun(interaction);
        } finally {
            await redis.deleteKey(lockKey);
        }
    },
};

async function continueRun(interaction: ButtonInteraction): Promise<void> {
    const userId = interaction.user.id;
    const runKey = `dungeon_run:${userId}`;

    const runState = await redis.getJson<DungeonRunState>(runKey);
    if (!runState) {
        const fallbackLocale = await resolveLocale(interaction).catch((): SupportedLocale => "en");
        await interaction.reply({
            content: t(fallbackLocale, "dungeon.run.timeout"),
            flags: MessageFlags.Ephemeral,
        });
        return;
    }

    if (runState.userId !== userId || isForeignRunMessage(interaction, runState)) {
        await replyNotYourRun(interaction);
        return;
    }

    await interaction.deferUpdate();
    // Cancel any pending timers from the previous encounter and drop its state (an unbought
    // merchant offer) so nothing stale can be bought or time out over the next encounter.
    cancelCombatTimeout(userId);
    cancelMerchantTimeout(userId);
    await redis.deleteKey(`dungeon_merchant:${userId}`);

    const locale = runState.locale as SupportedLocale;
    const tierConfig = await PremiumService.getConfig(userId);

    // Check if encounters exhausted
    if (runState.encountersLeft <= 0) {
        await redis.deleteKey(runKey);
        await redis.deleteKey(`dungeon_combat:${userId}`);
        await redis.deleteKey(`dungeon_merchant:${userId}`);
        const cdKey = `dungeon_cd:${userId}`;
        await redis.setJson(cdKey, 1, tierConfig.dungeonCooldownMs / 1000);
        await QuestService.trackProgress(userId, interaction.guildId ?? "", "dungeon").catch(() => {});

        const embed = new EmbedBuilder()
            .setTitle(`🏰 ${t(locale, "dungeon.title")}`)
            .setDescription(
                [
                    t(locale, "dungeon.run.max_reached"),
                    "",
                    t(locale, "dungeon.run.gold_summary", {
                        gold: String(runState.accumulatedGold),
                        exp: String(runState.accumulatedExp),
                    }),
                ].join("\n")
            )
            .setColor(0x3498db);
        await interaction.editReply({ embeds: [embed], components: [] });
        return;
    }

    // Decrement encounters
    runState.encountersLeft -= 1;

    // Process next encounter
    const { embed, rows, runEnded, pending } = await processEncounter(runState);

    if (runEnded) {
        await redis.deleteKey(runKey);
        await redis.deleteKey(`dungeon_combat:${userId}`);
        await redis.deleteKey(`dungeon_merchant:${userId}`);
        const cdKey = `dungeon_cd:${userId}`;
        await redis.setJson(cdKey, 1, tierConfig.dungeonCooldownMs / 1000);
        await QuestService.trackProgress(userId, interaction.guildId ?? "", "dungeon").catch(() => {});
        await interaction.editReply({ embeds: [embed], components: [] });
    } else {
        await redis.setJson(runKey, runState, RUN_TTL);
        await interaction.editReply({ embeds: [embed], components: rows });
        schedulePendingTimeout(interaction, userId, locale, pending);
    }
}
