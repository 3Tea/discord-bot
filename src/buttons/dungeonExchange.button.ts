import { ButtonInteraction, EmbedBuilder, MessageFlags } from "discord.js";
import redis from "../connector/redis";
import CharacterService from "../services/rpg/character.service";
import EquipmentService from "../services/rpg/equipment.service";
import { RARITY_CONFIG } from "../services/rpg/rpg.config";
import type { MerchantState } from "../services/economy/merchant.service";
import type { DungeonRunState } from "../services/economy/dungeon.service";
import { BUTTON_ID } from "../util/config/button";
import type { SupportedLocale } from "../util/i18n/index";
import { resolveLocale } from "../util/i18n/locale";
import { t } from "../util/i18n/t";
import {
    buildContinueLeaveRow,
    cancelMerchantTimeout,
    isForeignRunMessage,
    replyNotYourRun,
    COMBAT_LOCK_TTL,
    RUN_TTL,
} from "../commands/slash/dungeon";

export default {
    id: BUTTON_ID.DUNGEON_EQUIP_BUY,
    async execute(interaction: ButtonInteraction) {
        const userId = interaction.user.id;
        const merchantKey = `dungeon_merchant:${userId}`;
        const runKey = `dungeon_run:${userId}`;

        if (isForeignRunMessage(interaction)) {
            await replyNotYourRun(interaction);
            return;
        }

        // Per-user lock shared with the other merchant/combat buttons: get + delete of the merchant
        // key is not atomic on its own, so two fast clicks could both buy.
        const lockKey = `dungeon_lock:${userId}`;
        if (!(await redis.setKeyNX(lockKey, "1", COMBAT_LOCK_TTL))) {
            await interaction.deferUpdate().catch(() => {});
            return;
        }

        try {
            await purchase(interaction, userId, merchantKey, runKey);
        } finally {
            await redis.deleteKey(lockKey);
        }
    },
};

async function purchase(
    interaction: ButtonInteraction,
    userId: string,
    merchantKey: string,
    runKey: string
): Promise<void> {
    const merchantState = await redis.getJson<MerchantState>(merchantKey);
    if (!merchantState) {
        const fallbackLocale = await resolveLocale(interaction).catch((): SupportedLocale => "en");
        await interaction.reply({
            content: t(fallbackLocale, "dungeon.merchant.timeout"),
            flags: MessageFlags.Ephemeral,
        });
        return;
    }

    // Validate run state exists and owns this message before spending gold
    const runState = await redis.getJson<DungeonRunState>(runKey);
    if (merchantState.userId !== userId || isForeignRunMessage(interaction, runState)) {
        await replyNotYourRun(interaction);
        return;
    }

    const locale = merchantState.locale as SupportedLocale;
    if (!runState) {
        await interaction.reply({ content: t(locale, "dungeon.run.timeout"), flags: MessageFlags.Ephemeral });
        return;
    }

    // Claim: consume the merchant offer and cancel its idle timer before spending
    await redis.deleteKey(merchantKey);
    cancelMerchantTimeout(userId);

    await interaction.deferUpdate();

    // Deduct gold from character
    try {
        await CharacterService.deductGold(userId, merchantState.equipCost);
    } catch (error) {
        const msg =
            error instanceof Error && error.name === "InsufficientGoldError"
                ? t(locale, "dungeon.merchant.no_gold")
                : t(locale, "common.error");
        await interaction.followUp({ content: msg, flags: MessageFlags.Ephemeral });
        await interaction.editReply({
            embeds: [
                new EmbedBuilder()
                    .setTitle(`🧙 ${t(locale, "dungeon.title")}`)
                    .setDescription(t(locale, "dungeon.merchant.timeout"))
                    .setColor(0x95a5a6),
            ],
            components: [buildContinueLeaveRow(locale, runState.encountersLeft)],
        });
        return;
    }

    // Create equipment drop
    const item = await EquipmentService.createEquipmentDrop(userId, runState.floor, runState.classType);
    runState.drops.push(item._id.toString());

    // Refresh run TTL
    await redis.setJson(runKey, runState, RUN_TTL);

    const rarityEmoji = RARITY_CONFIG[item.rarity].emoji;
    const embed = new EmbedBuilder()
        .setTitle(`🎁 ${t(locale, "dungeon.title")}`)
        .setDescription(
            [
                t(locale, "dungeon.merchant.equip_result", {
                    rarity: rarityEmoji,
                    name: item.name,
                    slot: item.slot,
                }),
                "",
                t(locale, "dungeon.floor", {
                    floor: String(merchantState.floor),
                    checkpoint: String(merchantState.checkpoint),
                }),
            ].join("\n")
        )
        .setColor(RARITY_CONFIG[item.rarity].color);

    await interaction.editReply({
        embeds: [embed],
        components: [buildContinueLeaveRow(locale, runState.encountersLeft)],
    });
}
