import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonInteraction,
    ButtonStyle,
    ChatInputCommandInteraction,
    ComponentType,
    EmbedBuilder,
    MessageFlags,
    SlashCommandBuilder,
    type MessageActionRowComponentBuilder,
} from "discord.js";
import redis from "../../connector/redis";
import DungeonService from "../../services/economy/dungeon.service";
import type { DungeonRunState } from "../../services/economy/dungeon.service";
import MerchantService from "../../services/economy/merchant.service";
import type { MerchantState } from "../../services/economy/merchant.service";
import CharacterService from "../../services/rpg/character.service";
import CombatService from "../../services/rpg/combat.service";
import type { RpgCombatState } from "../../services/rpg/combat.service";
import {
    getMonsterStats,
    getBossStats,
    RARITY_CONFIG,
    MATERIALS,
    SKILL1_MP_COST,
    SKILL2_MP_COST,
    ULTIMATE_MP_COST,
    ADVANCED_CLASS_CONFIG,
    ENCOUNTERS_PER_RUN,
    type ClassType,
    type Rarity,
    type AdvancedClassType,
} from "../../services/rpg/rpg.config";
import PremiumService from "../../services/premium/premium.service";
import { buildPremiumButton } from "../../util/premium/upgradeButton";
import { TIER_CONFIG } from "../../services/premium/premium.config";
import { formatCooldown } from "../../util/date/format";
import Reply from "../../util/decorator/reply";
import { BUTTON_ID } from "../../util/config/button";
import { descriptionLocales } from "../../util/i18n/commandLocales";
import { resolveLocale } from "../../util/i18n/locale";
import { t } from "../../util/i18n/t";
import type { SupportedLocale } from "../../util/i18n/index";
import { logger } from "../../util/log/logger.mixed";
import QuestService from "../../services/quest/quest.service";
import TeamDungeonService from "../../services/rpg/teamDungeon.service";
import type { TeamPartyState } from "../../services/rpg/teamDungeon.service";
import { BlocklistService } from "../../services/blocklist/blocklist.service";

export const RUN_TTL = 900;
export const COMBAT_TIMEOUT_MS = 60_000;
export const MERCHANT_TIMEOUT_MS = 60_000;
// Redis state must outlive the idle timers: timers are scheduled only after the Discord edit
// returns, so an equal TTL let the key expire first and the timeout handler silently no-op'd,
// leaving the run stuck on dead combat buttons until RUN_TTL.
export const COMBAT_TTL = COMBAT_TIMEOUT_MS / 1000 + 30;
export const MERCHANT_TTL = MERCHANT_TIMEOUT_MS / 1000 + 30;
export const COMBAT_LOCK_TTL = 3; // seconds — shorter than Discord 3s ack so dead handlers auto-release
const SOLO_START_LOCK_TTL = 10; // seconds — guards concurrent /dungeon solo starts for one user

const combatTimers = new Map<string, NodeJS.Timeout>();
const merchantTimers = new Map<string, NodeJS.Timeout>();

// --- Solo run ownership ---

/**
 * Solo dungeon buttons share fixed custom IDs and load state by the clicker's ID, so without this
 * check a click on another player's run message would advance the clicker's own run on that
 * message. A click is foreign when the message was created by someone else's /dungeon command, or
 * when it is not the message the clicker's current run is rendered on (a stale message).
 */
export function isForeignRunMessage(
    interaction: ButtonInteraction,
    runState?: Pick<DungeonRunState, "messageId"> | null
): boolean {
    const ownerId = interaction.message.interactionMetadata?.user.id;
    if (ownerId && ownerId !== interaction.user.id) return true;
    const runMessageId = runState?.messageId;
    return Boolean(runMessageId) && runMessageId !== interaction.message.id;
}

/** Ephemeral "not your run" reply for foreign clicks. Never mutates state. */
export async function replyNotYourRun(interaction: ButtonInteraction): Promise<void> {
    const locale = await resolveLocale(interaction).catch((): SupportedLocale => "en");
    await interaction.reply({ content: t(locale, "dungeon.not_your_run"), flags: MessageFlags.Ephemeral });
}

// --- Embed builders (exported for button handlers) ---

export function buildCombatRow(
    locale: SupportedLocale,
    classType: ClassType,
    currentMp: number,
    advancedClass?: AdvancedClassType | null,
    ultimateUsed?: boolean
): ActionRowBuilder<ButtonBuilder>[] {
    const [skill1, skill2] = CombatService.getSkillLabels(classType);

    const attackBtn = new ButtonBuilder()
        .setCustomId(BUTTON_ID.DUNGEON_ATTACK)
        .setLabel(t(locale, "dungeon.btn.attack"))
        .setEmoji("⚔️")
        .setStyle(ButtonStyle.Danger);
    const skill1Btn = new ButtonBuilder()
        .setCustomId(BUTTON_ID.DUNGEON_SKILL1)
        .setLabel(t(locale, `rpg.skill.${skill1.key}`))
        .setEmoji(skill1.emoji)
        .setStyle(ButtonStyle.Primary)
        .setDisabled(currentMp < SKILL1_MP_COST);
    const skill2Btn = new ButtonBuilder()
        .setCustomId(BUTTON_ID.DUNGEON_SKILL2)
        .setLabel(t(locale, `rpg.skill.${skill2.key}`))
        .setEmoji(skill2.emoji)
        .setStyle(ButtonStyle.Primary)
        .setDisabled(currentMp < SKILL2_MP_COST);
    const defendBtn = new ButtonBuilder()
        .setCustomId(BUTTON_ID.DUNGEON_DEFEND)
        .setLabel(t(locale, "dungeon.btn.defend"))
        .setEmoji("🛡️")
        .setStyle(ButtonStyle.Secondary);
    const runBtn = new ButtonBuilder()
        .setCustomId(BUTTON_ID.DUNGEON_RUN)
        .setLabel(t(locale, "dungeon.btn.run"))
        .setEmoji("🏃")
        .setStyle(ButtonStyle.Secondary);

    if (advancedClass) {
        const advConfig = ADVANCED_CLASS_CONFIG[advancedClass];
        if (advConfig) {
            const ultimateLabel = t(locale, `rpg.skill.${advConfig.ultimate.key}`);
            const ultimateBtn = new ButtonBuilder()
                .setCustomId(BUTTON_ID.DUNGEON_ULTIMATE)
                .setLabel(ultimateLabel)
                .setEmoji(advConfig.ultimate.emoji)
                .setStyle(ButtonStyle.Danger)
                .setDisabled(!!ultimateUsed || currentMp < ULTIMATE_MP_COST);

            // 2 rows: Row 1 = Attack + Skill1 + Skill2 + Ultimate, Row 2 = Defend + Run
            const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
                attackBtn,
                skill1Btn,
                skill2Btn,
                ultimateBtn
            );
            const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(defendBtn, runBtn);
            return [row1, row2];
        }
    }

    // Base class: single row with 5 buttons
    return [new ActionRowBuilder<ButtonBuilder>().addComponents(attackBtn, skill1Btn, skill2Btn, defendBtn, runBtn)];
}

export function buildContinueLeaveText(locale: SupportedLocale, encountersLeft: number): string {
    return t(locale, "dungeon.run.continue", { left: String(encountersLeft) });
}

export function buildContinueLeaveRow(
    locale: SupportedLocale,
    encountersLeft: number
): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(BUTTON_ID.DUNGEON_CONTINUE)
            .setLabel(t(locale, "dungeon.btn.continue"))
            .setEmoji("⬇️")
            .setStyle(ButtonStyle.Success)
            .setDisabled(encountersLeft <= 0),
        new ButtonBuilder()
            .setCustomId(BUTTON_ID.DUNGEON_LEAVE)
            .setLabel(t(locale, "dungeon.btn.leave"))
            .setEmoji("🚪")
            .setStyle(ButtonStyle.Secondary)
    );
}

export function buildMerchantRow(
    locale: SupportedLocale,
    merchantState: MerchantState,
    userGold: number
): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(BUTTON_ID.DUNGEON_HEAL)
            .setLabel(t(locale, "dungeon.btn.heal"))
            .setEmoji("🧪")
            .setStyle(ButtonStyle.Success)
            .setDisabled(merchantState.currentHp >= merchantState.maxHp || userGold < merchantState.healCost),
        new ButtonBuilder()
            .setCustomId(BUTTON_ID.DUNGEON_BUFF)
            .setLabel(t(locale, "dungeon.btn.buff"))
            .setEmoji("✨")
            .setStyle(ButtonStyle.Primary)
            .setDisabled(userGold < merchantState.buffCost),
        new ButtonBuilder()
            .setCustomId(BUTTON_ID.DUNGEON_EQUIP_BUY)
            .setLabel(t(locale, "dungeon.btn.exchange"))
            .setEmoji("🎁")
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(userGold < merchantState.equipCost)
    );
}

export function buildMerchantEmbed(
    locale: SupportedLocale,
    merchantState: MerchantState,
    userGold: number
): EmbedBuilder {
    const buffLabel = t(locale, `dungeon.buff.${merchantState.buffType}`);
    return new EmbedBuilder()
        .setTitle(`🏪 ${t(locale, "dungeon.title")}`)
        .setDescription(
            [
                t(locale, "dungeon.merchant.title", { floor: String(merchantState.floor) }),
                t(locale, "dungeon.merchant.greeting"),
                "",
                `🧪 ${t(locale, "dungeon.merchant.heal_option", { amount: String(merchantState.healAmount), cost: String(merchantState.healCost) })}`,
                `✨ ${t(locale, "dungeon.merchant.buff_option", { buffType: buffLabel, cost: String(merchantState.buffCost) })}`,
                `🎁 ${t(locale, "dungeon.merchant.equip_option", { cost: String(merchantState.equipCost) })}`,
                "",
                `HP: **${merchantState.currentHp}**/${merchantState.maxHp} | Gold: **${userGold}** 🪙`,
                t(locale, "dungeon.floor", {
                    floor: String(merchantState.floor),
                    checkpoint: String(merchantState.checkpoint),
                }),
            ].join("\n")
        )
        .setColor(0x9b59b6);
}

export interface TreasureEmbedOptions {
    floor: number;
    checkpoint: number;
    goldReward: number;
    expReward: number;
    starReward: boolean;
    equipDrop: { name: string; rarity: string; slot: string } | null;
    materialDrops: { key: string; qty: number }[];
    newFloor: number;
    checkpointReached: boolean;
    leveled: boolean;
    oldLevel: number;
    newLevel: number;
}

export function buildTreasureEmbed(locale: SupportedLocale, opts: TreasureEmbedOptions): EmbedBuilder {
    const {
        floor,
        checkpoint,
        goldReward,
        expReward,
        starReward,
        equipDrop,
        materialDrops,
        newFloor,
        checkpointReached,
        leveled,
        oldLevel,
        newLevel,
    } = opts;
    const descLines = [
        t(locale, "dungeon.encounter.treasure", { floor: String(floor) }),
        t(locale, "dungeon.reward.gold", { amount: String(goldReward) }),
        t(locale, "dungeon.reward.exp", { amount: String(expReward) }),
        ...(equipDrop
            ? [
                  t(locale, "dungeon.reward.equip_drop", {
                      rarity: RARITY_CONFIG[equipDrop.rarity as Rarity].emoji,
                      name: equipDrop.name,
                  }),
              ]
            : []),
        ...(materialDrops.length > 0 ? formatMaterialDrops(locale, materialDrops) : []),
        "",
        t(locale, "dungeon.floor", { floor: String(newFloor), checkpoint: String(checkpoint) }),
        ...(checkpointReached ? ["🔖 " + t(locale, "dungeon.checkpoint_reached", { floor: String(newFloor) })] : []),
        ...(starReward ? ["\n⭐ " + t(locale, "star_drop.found")] : []),
        ...(leveled ? [t(locale, "dungeon.levelup", { old: String(oldLevel), new: String(newLevel) })] : []),
    ];
    return new EmbedBuilder()
        .setTitle(`🎁 ${t(locale, "dungeon.title")}`)
        .setDescription(descLines.join("\n"))
        .setColor(0xf1c40f);
}

export interface TrapEmbedOptions {
    floor: number;
    checkpoint: number;
    hpLost: number;
    goldLost: number;
    collapsed: boolean;
    currentHp: number;
    maxHp: number;
}

export function buildTrapEmbed(locale: SupportedLocale, opts: TrapEmbedOptions): EmbedBuilder {
    const { floor, checkpoint, hpLost, goldLost, collapsed, currentHp, maxHp } = opts;
    const descLines = [
        t(locale, "dungeon.encounter.trap", { floor: String(floor) }),
        t(locale, "dungeon.trap.damage", { hp: String(hpLost), gold: String(goldLost) }),
        ...(collapsed ? ["", t(locale, "dungeon.collapse", { checkpoint: String(checkpoint) })] : []),
        "",
        `HP: **${currentHp}**/${maxHp}`,
        t(locale, "dungeon.floor", { floor: String(collapsed ? checkpoint : floor), checkpoint: String(checkpoint) }),
    ];
    return new EmbedBuilder()
        .setTitle(`🪤 ${t(locale, "dungeon.title")}`)
        .setDescription(descLines.join("\n"))
        .setColor(collapsed ? 0xed4245 : 0xe67e22);
}

export function formatMaterialDrops(locale: SupportedLocale, materialDrops: { key: string; qty: number }[]): string[] {
    return materialDrops.map((drop) => {
        const mat = MATERIALS.find((m) => m.key === drop.key);
        const emoji = mat?.emoji ?? "⬜";
        const name = t(locale, `rpg.material.${drop.key}`);
        return `${emoji} ${name} ×${drop.qty}`;
    });
}

export function buildRpgCombatEmbed(locale: SupportedLocale, state: RpgCombatState, checkpoint: number): EmbedBuilder {
    const titlePrefix = state.isBoss ? "👑" : state.monsterEmoji;
    const monsterLabel = state.isBoss
        ? t(locale, "dungeon.combat.boss_appear", { monster: state.monsterName, floor: String(checkpoint) })
        : t(locale, "dungeon.encounter.monster", { monster: state.monsterName, floor: String(checkpoint) });

    const embed = new EmbedBuilder()
        .setTitle(`${titlePrefix} ${monsterLabel}`)
        .setDescription(
            [
                t(locale, "dungeon.combat.hp", {
                    userHp: String(state.user.hp),
                    maxHp: String(state.user.maxHp),
                    monster: state.monsterName,
                    monsterHp: String(state.monster.hp),
                    maxMonsterHp: String(state.monster.maxHp),
                }),
                t(locale, "dungeon.combat.mp", { mp: String(state.user.mp), maxMp: String(state.user.maxMp) }),
                "",
                t(locale, "dungeon.floor", { floor: String(checkpoint), checkpoint: String(checkpoint) }),
            ].join("\n")
        )
        .setColor(state.isBoss ? 0xe74c3c : 0xe67e22);

    if (state.monsterImage) {
        if (state.isBoss) embed.setImage(state.monsterImage);
        else embed.setThumbnail(state.monsterImage);
    }
    return embed;
}

// --- Encounter processing for a run ---

/** An encounter that waits for player input and needs an idle timeout scheduled. */
export interface PendingEncounter {
    kind: "combat" | "merchant";
    encounterId: string;
}

export async function processEncounter(runState: DungeonRunState): Promise<{
    embed: EmbedBuilder;
    rows: ActionRowBuilder<ButtonBuilder>[];
    runEnded: boolean;
    pending: PendingEncounter | null;
}> {
    const locale = runState.locale as SupportedLocale;
    const { userId, floor, checkpoint, classType } = runState;
    const encounterType = DungeonService.rollEncounterForRun(runState);

    // Tick buff (decrement encounters left)
    DungeonService.tickBuff(runState);

    if (encounterType === "monster") {
        const isBoss = DungeonService.isBossFloor(floor);
        const monster = DungeonService.rollMonster(floor);

        // Load character stats for combat
        const char = await CharacterService.requireCharacter(userId);
        const stats = await CharacterService.getEffectiveStats(userId);
        const monsterStats = isBoss ? getBossStats(floor, char.level) : getMonsterStats(floor, char.level);

        const advancedClass = (char.advancedClass as AdvancedClassType) ?? null;
        const combatState = CombatService.initCombat({
            userId,
            classType,
            advancedClass,
            userStats: stats,
            userHp: runState.hp,
            maxHp: runState.maxHp,
            userMp: runState.mp,
            maxMp: runState.maxMp,
            monster: { name: monster.name, emoji: monster.emoji, image: monster.image, stats: monsterStats },
            isBoss,
        });

        const combatKey = `dungeon_combat:${userId}`;
        await redis.setJson(combatKey, combatState, COMBAT_TTL);
        const currentMp = runState.mp ?? runState.maxMp ?? 55;

        return {
            embed: buildRpgCombatEmbed(locale, combatState, checkpoint),
            rows: buildCombatRow(locale, classType, currentMp, advancedClass),
            runEnded: false,
            pending: { kind: "combat", encounterId: combatState.encounterId },
        };
    }

    if (encounterType === "treasure") {
        const result = await DungeonService.resolveTreasure(userId, floor, classType);

        runState.floor = result.newFloor;
        runState.checkpoint = result.checkpoint;
        runState.accumulatedGold += result.goldReward;
        runState.accumulatedExp += result.expReward;
        if (result.equipDrop) runState.drops.push(result.equipDrop.id);

        const embed = buildTreasureEmbed(locale, {
            floor,
            checkpoint: result.checkpoint,
            goldReward: result.goldReward,
            expReward: result.expReward,
            starReward: result.starReward,
            equipDrop: result.equipDrop,
            materialDrops: result.materialDrops,
            newFloor: result.newFloor,
            checkpointReached: result.checkpointReached,
            leveled: result.leveled,
            oldLevel: result.oldLevel,
            newLevel: result.newLevel,
        });
        embed.setFooter({ text: buildContinueLeaveText(locale, runState.encountersLeft) });

        return {
            embed,
            rows: [buildContinueLeaveRow(locale, runState.encountersLeft)],
            runEnded: false,
            pending: null,
        };
    }

    if (encounterType === "trap") {
        const trapResult = await DungeonService.resolveTrap(userId, floor, runState.hp);

        runState.hp = Math.max(0, runState.hp - trapResult.hpLost);

        if (trapResult.collapsed && trapResult.collapseResult) {
            runState.floor = trapResult.collapseResult.checkpoint;

            const embed = buildTrapEmbed(locale, {
                floor,
                checkpoint: trapResult.collapseResult.checkpoint,
                hpLost: trapResult.hpLost,
                goldLost: trapResult.goldLost + trapResult.collapseResult.goldLost,
                collapsed: true,
                currentHp: 0,
                maxHp: runState.maxHp,
            });
            return { embed, rows: [], runEnded: true, pending: null };
        }

        const embed = buildTrapEmbed(locale, {
            floor,
            checkpoint,
            hpLost: trapResult.hpLost,
            goldLost: trapResult.goldLost,
            collapsed: false,
            currentHp: runState.hp,
            maxHp: runState.maxHp,
        });
        embed.setFooter({ text: buildContinueLeaveText(locale, runState.encountersLeft) });
        return {
            embed,
            rows: [buildContinueLeaveRow(locale, runState.encountersLeft)],
            runEnded: false,
            pending: null,
        };
    }

    // NPC Merchant encounter
    const char = await CharacterService.requireCharacter(userId);
    const merchantState = MerchantService.buildMerchantState(
        userId,
        runState.locale,
        floor,
        checkpoint,
        runState.hp,
        runState.maxHp
    );
    const merchantKey = `dungeon_merchant:${userId}`;
    await redis.setJson(merchantKey, merchantState, MERCHANT_TTL);

    return {
        embed: buildMerchantEmbed(locale, merchantState, char.gold),
        rows: [
            buildMerchantRow(locale, merchantState, char.gold),
            buildContinueLeaveRow(locale, runState.encountersLeft),
        ],
        runEnded: false,
        pending: { kind: "merchant", encounterId: merchantState.encounterId },
    };
}

/** Schedule the idle timeout for an encounter that waits for input (combat or merchant). */
export function schedulePendingTimeout(
    interaction: { editReply: ChatInputCommandInteraction["editReply"] },
    userId: string,
    locale: SupportedLocale,
    pending: PendingEncounter | null
): void {
    if (pending?.kind === "combat") {
        scheduleCombatTimeout(interaction, userId, locale, pending.encounterId);
    } else if (pending?.kind === "merchant") {
        scheduleMerchantTimeout(interaction, userId, locale, pending.encounterId);
    }
}

/**
 * Schedule combat/merchant auto-timeouts that update the Discord message.
 * Must be called after processEncounter when the encounter type is monster or npc.
 * Accepts any interaction with editReply (ChatInputCommandInteraction or ButtonInteraction).
 */
export function scheduleCombatTimeout(
    interaction: { editReply: ChatInputCommandInteraction["editReply"] },
    userId: string,
    locale: SupportedLocale,
    encounterId: string
): void {
    const existing = combatTimers.get(userId);
    if (existing) clearTimeout(existing);

    const combatKey = `dungeon_combat:${userId}`;
    const runKey = `dungeon_run:${userId}`;

    const handle = setTimeout(async () => {
        combatTimers.delete(userId);
        try {
            const active = await redis.getJson<RpgCombatState>(combatKey);
            // The key outlives this timer (TTL = timeout + 30s), so a missing key means an action already
            // consumed the encounter and a different encounterId means a newer turn superseded it: either
            // way that handler owns the message, so don't overwrite it with a timeout.
            if (!active || active.encounterId !== encounterId) return;
            await redis.deleteKey(combatKey);

            const runState = await redis.getJson<DungeonRunState>(runKey);
            const timeoutEmbed = new EmbedBuilder()
                .setTitle(`🏃 ${t(locale, "dungeon.title")}`)
                .setDescription(t(locale, "dungeon.combat.timeout"))
                .setColor(0x95a5a6);

            if (runState) {
                await interaction.editReply({
                    embeds: [timeoutEmbed],
                    components: [buildContinueLeaveRow(locale, runState.encountersLeft)],
                });
            } else {
                await interaction.editReply({ embeds: [timeoutEmbed], components: [] });
            }
        } catch (error) {
            logger.debug("dungeon combat timeout handler failed", error);
        }
    }, COMBAT_TIMEOUT_MS);

    combatTimers.set(userId, handle);
}

export function cancelCombatTimeout(userId: string): void {
    const existing = combatTimers.get(userId);
    if (existing) {
        clearTimeout(existing);
        combatTimers.delete(userId);
    }
}

export function scheduleMerchantTimeout(
    interaction: { editReply: ChatInputCommandInteraction["editReply"] },
    userId: string,
    locale: SupportedLocale,
    encounterId: string
): void {
    const existing = merchantTimers.get(userId);
    if (existing) clearTimeout(existing);

    const merchantKey = `dungeon_merchant:${userId}`;
    const runKey = `dungeon_run:${userId}`;

    const handle = setTimeout(async () => {
        merchantTimers.delete(userId);
        try {
            const active = await redis.getJson<MerchantState>(merchantKey);
            // Purchases/leaving delete the merchant key (which outlives this timer): a missing or newer
            // state means another handler already resolved the encounter.
            if (!active || active.encounterId !== encounterId) return;
            await redis.deleteKey(merchantKey);

            const runState = await redis.getJson<DungeonRunState>(runKey);
            const timeoutEmbed = new EmbedBuilder()
                .setTitle(`🧙 ${t(locale, "dungeon.title")}`)
                .setDescription(t(locale, "dungeon.merchant.timeout"))
                .setColor(0x95a5a6);

            if (runState) {
                await interaction.editReply({
                    embeds: [timeoutEmbed],
                    components: [buildContinueLeaveRow(locale, runState.encountersLeft)],
                });
            } else {
                await interaction.editReply({ embeds: [timeoutEmbed], components: [] });
            }
        } catch (error) {
            logger.debug("dungeon merchant timeout handler failed", error);
        }
    }, MERCHANT_TIMEOUT_MS);

    merchantTimers.set(userId, handle);
}

export function cancelMerchantTimeout(userId: string): void {
    const existing = merchantTimers.get(userId);
    if (existing) {
        clearTimeout(existing);
        merchantTimers.delete(userId);
    }
}

// --- Team dungeon: build lobby embed ---

function buildLobbyEmbed(locale: SupportedLocale, party: TeamPartyState): EmbedBuilder {
    const lines: string[] = [];

    if (party.members.length === 1) {
        const leader = party.members[0];
        const cls = TeamDungeonService.getClassLabel(leader.classType, leader.advancedClass);
        lines.push(
            t(locale, "dungeon.team.leader", {
                user: leader.userId,
                class: `${cls.name} ${cls.emoji}`,
                level: String(leader.level),
            })
        );
        lines.push(`\n${t(locale, "dungeon.team.members", { current: "1" })}`);
    } else {
        lines.push(t(locale, "dungeon.team.members", { current: String(party.members.length) }));
        for (let i = 0; i < party.members.length; i++) {
            const m = party.members[i];
            const cls = TeamDungeonService.getClassLabel(m.classType, m.advancedClass);
            const suffix = m.userId === party.leaderId ? ` ${t(locale, "dungeon.team.leader_tag")}` : "";
            lines.push(
                t(locale, "dungeon.team.member", {
                    index: String(i + 1),
                    user: m.userId,
                    class: `${cls.name} ${cls.emoji}`,
                    level: String(m.level),
                }) + suffix
            );
        }
    }

    return new EmbedBuilder()
        .setTitle(`${t(locale, "dungeon.team.title")} — ${t(locale, "dungeon.team.lobby")}`)
        .setDescription(lines.join("\n"))
        .setColor(0x9b59b6);
}

function buildLobbyRow(locale: SupportedLocale, memberCount: number): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId("team_dungeon_join")
            .setLabel(t(locale, "dungeon.team.join"))
            .setEmoji("🎮")
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId("team_dungeon_start")
            .setLabel(t(locale, "dungeon.team.start"))
            .setEmoji("▶️")
            .setStyle(ButtonStyle.Primary)
            .setDisabled(memberCount < 2)
    );
}

// --- Team dungeon: build team combat embed ---

function buildTeamCombatEmbed(locale: SupportedLocale, party: TeamPartyState): EmbedBuilder {
    if (!party.monster) {
        return new EmbedBuilder().setDescription(t(locale, "common.error")).setColor(0x95a5a6);
    }

    const monster = party.monster;
    const titlePrefix = monster.isBoss ? "👑" : monster.emoji;
    const monsterLabel = monster.isBoss
        ? t(locale, "dungeon.combat.boss_appear", { monster: monster.name, floor: String(party.floor) })
        : t(locale, "dungeon.encounter.monster", { monster: monster.name, floor: String(party.floor) });

    const partyLines = party.members
        .map((m) => {
            const cls = TeamDungeonService.getClassLabel(m.classType, m.advancedClass);
            const status = m.alive
                ? `HP: **${m.hp}**/${m.maxHp} | MP: **${m.mp}**/${m.maxMp}`
                : t(locale, "dungeon.team.downed_status");
            return `${cls.emoji} <@${m.userId}> (${cls.name}) — ${status}`;
        })
        .join("\n");

    const embed = new EmbedBuilder()
        .setTitle(`${titlePrefix} ${monsterLabel}`)
        .setDescription(
            [
                `${monster.emoji} ${monster.name} HP: **${monster.hp}**/${monster.maxHp}`,
                "",
                partyLines,
                "",
                t(locale, "dungeon.team.turn", { turn: String(party.turn), max: String(party.maxTurns) }),
            ].join("\n")
        )
        .setColor(monster.isBoss ? 0xe74c3c : 0xe67e22);

    if (monster.image) {
        if (monster.isBoss) embed.setImage(monster.image);
        else embed.setThumbnail(monster.image);
    }
    return embed;
}

function buildTeamCombatRow(
    locale: SupportedLocale,
    partyId: string,
    hasAdvanced: boolean
): ActionRowBuilder<ButtonBuilder>[] {
    const attackBtn = new ButtonBuilder()
        .setCustomId(`td_attack:${partyId}`)
        .setLabel(t(locale, "dungeon.btn.attack"))
        .setEmoji("⚔️")
        .setStyle(ButtonStyle.Danger);
    const skill1Btn = new ButtonBuilder()
        .setCustomId(`td_skill1:${partyId}`)
        .setLabel(t(locale, "dungeon.btn.skill1_generic"))
        .setEmoji("✨")
        .setStyle(ButtonStyle.Primary);
    const skill2Btn = new ButtonBuilder()
        .setCustomId(`td_skill2:${partyId}`)
        .setLabel(t(locale, "dungeon.btn.skill2_generic"))
        .setEmoji("🔥")
        .setStyle(ButtonStyle.Primary);
    const defendBtn = new ButtonBuilder()
        .setCustomId(`td_defend:${partyId}`)
        .setLabel(t(locale, "dungeon.btn.defend"))
        .setEmoji("🛡️")
        .setStyle(ButtonStyle.Secondary);

    if (hasAdvanced) {
        const ultimateBtn = new ButtonBuilder()
            .setCustomId(`td_ultimate:${partyId}`)
            .setLabel(t(locale, "dungeon.btn.ultimate"))
            .setEmoji("💥")
            .setStyle(ButtonStyle.Danger);

        return [
            new ActionRowBuilder<ButtonBuilder>().addComponents(attackBtn, skill1Btn, skill2Btn, ultimateBtn),
            new ActionRowBuilder<ButtonBuilder>().addComponents(defendBtn),
        ];
    }

    return [new ActionRowBuilder<ButtonBuilder>().addComponents(attackBtn, skill1Btn, skill2Btn, defendBtn)];
}

// --- Team dungeon: reveal embed builder ---

type TeamTurnResultType = import("../../services/rpg/teamDungeon.service").TeamTurnResult;
type MemberActionType = TeamTurnResultType["memberActions"][number];

function formatMemberActionLine(locale: SupportedLocale, ma: MemberActionType, party: TeamPartyState): string {
    const member = party.members.find((m) => m.userId === ma.userId);
    if (!member) return "";
    const cls = TeamDungeonService.getClassLabel(member.classType, member.advancedClass);
    const prefix = `${cls.emoji} <@${ma.userId}>`;
    if (ma.action === "defend") {
        return `${prefix} ${t(locale, "dungeon.team.action.defend", { amount: String(ma.healed) })}`;
    }
    if (ma.damage > 0) return `${prefix} ${t(locale, "dungeon.team.action.damage", { amount: String(ma.damage) })}`;
    if (ma.healed > 0) return `${prefix} ${t(locale, "dungeon.team.action.heal", { amount: String(ma.healed) })}`;
    return `${prefix} ${t(locale, "dungeon.team.action.other", { action: ma.action })}`;
}

function formatPartyStatusLines(locale: SupportedLocale, party: TeamPartyState): string[] {
    return party.members.map((m) => {
        const cls = TeamDungeonService.getClassLabel(m.classType, m.advancedClass);
        const status = m.alive
            ? `HP: **${m.hp}**/${m.maxHp} | MP: **${m.mp}**/${m.maxMp}`
            : t(locale, "dungeon.team.downed_status");
        return `${cls.emoji} <@${m.userId}> — ${status}`;
    });
}

function buildRevealLines(locale: SupportedLocale, party: TeamPartyState, result: TeamTurnResultType): string[] {
    const lines = result.memberActions.map((ma) => formatMemberActionLine(locale, ma, party)).filter(Boolean);

    if (result.revivedThisTurn) {
        lines.push(
            t(locale, "dungeon.team.revived", {
                user: result.revivedThisTurn.userId,
                healer: result.revivedThisTurn.healerId,
            })
        );
    }

    if (result.monsterDamagePerTarget > 0 && !result.monsterDefeated) {
        lines.push(
            t(locale, "dungeon.team.monster_attack", {
                monster: party.monster?.name ?? t(locale, "dungeon.team.monster_label"),
                damage: String(result.monsterDamagePerTarget),
            })
        );
    }

    lines.push(...result.downedThisTurn.map((id) => t(locale, "dungeon.team.downed", { user: id })));

    if (party.monster && !result.monsterDefeated) {
        lines.push(
            "",
            `${party.monster.emoji} ${party.monster.name} HP: **${party.monster.hp}**/${party.monster.maxHp}`
        );
    }

    lines.push("", ...formatPartyStatusLines(locale, party));
    return lines;
}

function revealColor(result: import("../../services/rpg/teamDungeon.service").TeamTurnResult): number {
    if (result.monsterDefeated) return 0x2ecc71;
    if (result.teamWiped) return 0xed4245;
    return 0x3498db;
}

// --- Team dungeon: collector safety ---

/** Report a failed collector click to the clicker without touching the shared party message. */
async function replyCollectorError(btnInteraction: ButtonInteraction, locale: SupportedLocale): Promise<void> {
    const payload = { content: t(locale, "common.error"), flags: MessageFlags.Ephemeral } as const;
    if (btnInteraction.replied || btnInteraction.deferred) {
        await btnInteraction.followUp(payload).catch(() => {});
    } else {
        await btnInteraction.reply(payload).catch(() => {});
    }
}

// --- Team dungeon: action collector for one turn ---

async function collectTeamActions(
    interaction: ChatInputCommandInteraction,
    locale: SupportedLocale,
    partyId: string,
    party: TeamPartyState
): Promise<Set<string>> {
    const combatEmbed = buildTeamCombatEmbed(locale, party);
    const hasAdvanced = party.members.some((m) => m.advancedClass !== null);
    const combatRows = buildTeamCombatRow(locale, partyId, hasAdvanced);

    const msg = await interaction.editReply({ embeds: [combatEmbed], components: combatRows });

    const submitted = new Set<string>();
    const aliveIds = new Set(party.members.filter((m) => m.alive).map((m) => m.userId));

    try {
        const collector = msg.createMessageComponentCollector({ componentType: ComponentType.Button, time: 30_000 });

        await new Promise<void>((resolve) => {
            collector.on("collect", async (btnInteraction) => {
                const userId = btnInteraction.user.id;

                try {
                    if (!aliveIds.has(userId) || submitted.has(userId)) {
                        await btnInteraction.reply({
                            content: t(
                                locale,
                                submitted.has(userId) ? "dungeon.team.already_in" : "dungeon.team.waiting"
                            ),
                            flags: MessageFlags.Ephemeral,
                        });
                        return;
                    }

                    // Mark before awaiting so a double-click can't submit twice
                    submitted.add(userId);
                    const actionPart = btnInteraction.customId.split(":")[0].replace("td_", "");
                    const stored = await TeamDungeonService.submitAction(partyId, userId, actionPart).catch(
                        (error: unknown) => {
                            submitted.delete(userId); // let auto-defend cover this member
                            throw error;
                        }
                    );
                    if (!stored) submitted.delete(userId);

                    await btnInteraction.reply({
                        content: t(locale, "dungeon.team.joined"),
                        flags: MessageFlags.Ephemeral,
                    });

                    const freshParty = await TeamDungeonService.getParty(partyId);
                    if (freshParty && (await TeamDungeonService.allAliveSubmitted(freshParty))) {
                        collector.stop("all_submitted");
                    }
                } catch (error) {
                    logger.error(
                        `[dungeon:team] action click failed: ${error instanceof Error ? error.message : "Unknown error"}`
                    );
                    await replyCollectorError(btnInteraction, locale);
                }
            });

            collector.on("end", () => resolve());
        });
    } catch {
        // Collector error — auto-defend for missing
    }

    return submitted;
}

// --- Team dungeon: auto-defend missing members ---

async function autoDefendMissing(
    partyId: string,
    members: TeamPartyState["members"],
    submitted: Set<string>
): Promise<void> {
    for (const m of members) {
        if (m.alive && !submitted.has(m.userId)) {
            await TeamDungeonService.submitAction(partyId, m.userId, "defend");
        }
    }
}

// --- Team dungeon: single combat turn ---

async function resolveTeamTurnAndShow(
    interaction: ChatInputCommandInteraction,
    locale: SupportedLocale,
    partyId: string
): Promise<TeamTurnResultType | null> {
    const resolveParty = await TeamDungeonService.getParty(partyId);
    if (!resolveParty) return null;

    const result = await TeamDungeonService.resolveTurn(resolveParty);
    await TeamDungeonService.saveParty(resolveParty);

    const revealEmbed = new EmbedBuilder()
        .setTitle(
            `${t(locale, "dungeon.team.title")} — ${t(locale, "dungeon.team.turn_result", { turn: String(resolveParty.turn - 1) })}`
        )
        .setDescription(buildRevealLines(locale, resolveParty, result).join("\n"))
        .setColor(revealColor(result));
    await interaction.editReply({ embeds: [revealEmbed], components: [] });

    return result;
}

// --- Team dungeon: combat turn loop ---

async function runTeamCombatLoop(
    interaction: ChatInputCommandInteraction,
    locale: SupportedLocale,
    partyId: string
): Promise<{ monsterDefeated: boolean; teamWiped: boolean }> {
    for (let turnIdx = 0; turnIdx < 7; turnIdx++) {
        const party = await TeamDungeonService.getParty(partyId);
        if (!party?.monster) return { monsterDefeated: false, teamWiped: true };

        const submitted = await collectTeamActions(interaction, locale, partyId, party);
        await autoDefendMissing(partyId, party.members, submitted);

        const result = await resolveTeamTurnAndShow(interaction, locale, partyId);
        if (!result) return { monsterDefeated: false, teamWiped: true };

        if (result.monsterDefeated) return { monsterDefeated: true, teamWiped: false };
        if (result.teamWiped) return { monsterDefeated: false, teamWiped: true };

        const fresh = await TeamDungeonService.getParty(partyId);
        if (fresh && fresh.turn > fresh.maxTurns) return { monsterDefeated: false, teamWiped: false };

        await new Promise((r) => setTimeout(r, 2000));
    }

    return { monsterDefeated: false, teamWiped: false };
}

// --- Team dungeon: join error message resolver ---

function resolveJoinError(locale: SupportedLocale, reason?: string): string {
    const errorMap: Record<string, string> = {
        full: "dungeon.team.full",
        already_in: "dungeon.team.already_in",
        no_character: "dungeon.team.no_character",
        cooldown: "dungeon.team.cooldown",
        in_party: "dungeon.team.in_party",
    };
    const key = reason && errorMap[reason] ? errorMap[reason] : "common.error";
    return t(locale, key);
}

// --- Team dungeon: lobby phase ---

async function handleLobbyJoin(
    btnInteraction: ButtonInteraction,
    locale: SupportedLocale,
    partyId: string
): Promise<void> {
    // Blocked users are notified by the global button dispatcher; never let them join a party.
    const { blocked } = await BlocklistService.isUserBlocked(btnInteraction.user.id).catch(() => ({
        blocked: false,
    }));
    if (blocked) return;

    const joinResult = await TeamDungeonService.joinParty(partyId, btnInteraction.user.id);
    if (!joinResult.success) {
        await btnInteraction.reply({
            content: resolveJoinError(locale, joinResult.reason),
            flags: MessageFlags.Ephemeral,
        });
        return;
    }

    const updatedParty = await TeamDungeonService.getParty(partyId);
    if (updatedParty) {
        await btnInteraction.update({
            embeds: [buildLobbyEmbed(locale, updatedParty)],
            components: [buildLobbyRow(locale, updatedParty.members.length)],
        });
    } else {
        await btnInteraction.deferUpdate();
    }
}

/** Returns true when the run started. */
async function handleLobbyStart(
    btnInteraction: ButtonInteraction,
    locale: SupportedLocale,
    party: TeamPartyState
): Promise<boolean> {
    const currentParty = await TeamDungeonService.getParty(party.partyId);
    if (btnInteraction.user.id !== party.leaderId || !currentParty || currentParty.members.length < 2) {
        await btnInteraction.reply({
            content: t(locale, "dungeon.team.need_more"),
            flags: MessageFlags.Ephemeral,
        });
        return false;
    }

    const startedParty = await TeamDungeonService.startRun(party.partyId);
    if (!startedParty) {
        await btnInteraction.reply({ content: t(locale, "common.error"), flags: MessageFlags.Ephemeral });
        return false;
    }

    const startEmbed = new EmbedBuilder()
        .setTitle(t(locale, "dungeon.team.title"))
        .setDescription(t(locale, "dungeon.team.started", { size: String(startedParty.members.length) }))
        .setColor(0x2ecc71);
    await btnInteraction.update({ embeds: [startEmbed], components: [] });
    return true;
}

async function runTeamLobby(
    interaction: ChatInputCommandInteraction,
    locale: SupportedLocale,
    party: TeamPartyState
): Promise<boolean> {
    const msg = await interaction.editReply({
        embeds: [buildLobbyEmbed(locale, party)],
        components: [buildLobbyRow(locale, party.members.length)],
    });
    party.messageId = msg.id;
    await TeamDungeonService.saveParty(party);

    let started = false;

    try {
        const collector = msg.createMessageComponentCollector({ componentType: ComponentType.Button, time: 120_000 });

        await new Promise<void>((resolve) => {
            collector.on("collect", async (btnInteraction) => {
                try {
                    if (btnInteraction.customId === "team_dungeon_join") {
                        await handleLobbyJoin(btnInteraction, locale, party.partyId);
                        return;
                    }
                    if (btnInteraction.customId !== "team_dungeon_start") return;

                    if (await handleLobbyStart(btnInteraction, locale, party)) {
                        started = true;
                        collector.stop("started");
                    }
                } catch (error) {
                    logger.error(
                        `[dungeon:team] lobby click failed: ${error instanceof Error ? error.message : "Unknown error"}`
                    );
                    await replyCollectorError(btnInteraction, locale);
                }
            });

            collector.on("end", () => resolve());
        });
    } catch {
        // Collector error
    }

    return started;
}

// --- Team dungeon: encounter handlers ---

async function handleTeamMonsterEncounter(
    interaction: ChatInputCommandInteraction,
    locale: SupportedLocale,
    party: TeamPartyState,
    guildId: string
): Promise<"defeated" | "wiped" | "fled"> {
    TeamDungeonService.initTeamMonster(party);
    await TeamDungeonService.saveParty(party);

    const { monsterDefeated, teamWiped } = await runTeamCombatLoop(interaction, locale, party.partyId);

    if (monsterDefeated) {
        const afterCombat = await TeamDungeonService.getParty(party.partyId);
        if (!afterCombat) return "wiped";

        const isBoss = afterCombat.monster?.isBoss ?? false;
        const monsterName = afterCombat.monster?.name ?? t(locale, "dungeon.team.monster_label");
        const rewards = await TeamDungeonService.distributeRewards(afterCombat, isBoss ? "boss" : "monster");
        const { checkpointReached } = await TeamDungeonService.advanceFloor(afterCombat);
        afterCombat.monster = null;
        await TeamDungeonService.saveParty(afterCombat);

        const rewardLines = [
            t(locale, "dungeon.team.reward_split", {
                gold: String(rewards.goldPerMember),
                exp: String(rewards.expPerMember),
            }),
            ...rewards.memberRewards.flatMap((mr) => {
                const lines: string[] = [];
                if (mr.equipDrop) {
                    lines.push(
                        `<@${mr.userId}>: ${RARITY_CONFIG[mr.equipDrop.rarity as Rarity].emoji} **${mr.equipDrop.name}**`
                    );
                }
                if (mr.leveled) {
                    lines.push(t(locale, "dungeon.levelup", { old: String(mr.oldLevel), new: String(mr.newLevel) }));
                }
                if (mr.starReward) lines.push(`<@${mr.userId}>: ${t(locale, "star_drop.found")}`);
                return lines;
            }),
            ...(checkpointReached
                ? ["🔖 " + t(locale, "dungeon.checkpoint_reached", { floor: String(afterCombat.floor) })]
                : []),
        ];

        const rewardEmbed = new EmbedBuilder()
            .setTitle(
                `${t(locale, "dungeon.team.title")} — ${t(locale, "dungeon.combat.win", { monster: monsterName })}`
            )
            .setDescription(rewardLines.join("\n"))
            .setColor(0x2ecc71);

        if (afterCombat.encountersLeft > 0) {
            rewardEmbed.setFooter({ text: buildContinueLeaveText(locale, afterCombat.encountersLeft) });
        }
        await interaction.editReply({ embeds: [rewardEmbed], components: [] });

        for (const m of afterCombat.members) {
            QuestService.trackProgress(m.userId, guildId, "dungeon").catch(() => {});
        }
        return "defeated";
    }

    if (teamWiped) {
        const wipeEmbed = new EmbedBuilder()
            .setTitle(t(locale, "dungeon.team.title"))
            .setDescription(t(locale, "dungeon.team.wipe"))
            .setColor(0xed4245);
        await interaction.editReply({ embeds: [wipeEmbed], components: [] });
        return "wiped";
    }

    const fleeEmbed = new EmbedBuilder()
        .setTitle(t(locale, "dungeon.team.title"))
        .setDescription(t(locale, "dungeon.combat.turns_up"))
        .setColor(0x95a5a6);
    await interaction.editReply({ embeds: [fleeEmbed], components: [] });
    return "fled";
}

function buildTeamTreasureLines(
    locale: SupportedLocale,
    rewards: import("../../services/rpg/teamDungeon.service").TeamTreasureResult,
    floor: number,
    checkpointReached: boolean,
    newFloor: number
): string[] {
    return [
        t(locale, "dungeon.encounter.treasure", { floor: String(floor) }),
        t(locale, "dungeon.team.reward_split", {
            gold: String(rewards.goldPerMember),
            exp: String(rewards.expPerMember),
        }),
        ...rewards.memberRewards.flatMap((mr) => {
            const lines: string[] = [];
            if (mr.equipDrop) {
                lines.push(
                    `<@${mr.userId}>: ${RARITY_CONFIG[mr.equipDrop.rarity as Rarity].emoji} **${mr.equipDrop.name}**`
                );
            }
            if (mr.starReward) lines.push(`<@${mr.userId}>: ${t(locale, "star_drop.found")}`);
            return lines;
        }),
        ...(checkpointReached ? ["🔖 " + t(locale, "dungeon.checkpoint_reached", { floor: String(newFloor) })] : []),
    ];
}

async function handleTeamTreasureEncounter(
    interaction: ChatInputCommandInteraction,
    locale: SupportedLocale,
    party: TeamPartyState
): Promise<void> {
    const floor = party.floor;
    const rewards = await TeamDungeonService.distributeTreasureRewards(party);
    const { checkpointReached } = await TeamDungeonService.advanceFloor(party);
    await TeamDungeonService.saveParty(party);

    const embed = new EmbedBuilder()
        .setTitle(`🎁 ${t(locale, "dungeon.team.title")}`)
        .setDescription(buildTeamTreasureLines(locale, rewards, floor, checkpointReached, party.floor).join("\n"))
        .setColor(0xf1c40f);
    await interaction.editReply({ embeds: [embed], components: [] });
}

async function handleTeamTrapEncounter(
    interaction: ChatInputCommandInteraction,
    locale: SupportedLocale,
    party: TeamPartyState
): Promise<boolean> {
    const trapResult = await TeamDungeonService.resolveTeamTrap(party);
    await TeamDungeonService.saveParty(party);

    const title = `🪤 ${t(locale, "dungeon.team.title")}`;

    if (trapResult.collapsed) {
        const embed = new EmbedBuilder()
            .setTitle(title)
            .setDescription(
                `${t(locale, "dungeon.encounter.trap", { floor: String(party.floor) })}\n${t(locale, "dungeon.team.wipe")}`
            )
            .setColor(0xed4245);
        await interaction.editReply({ embeds: [embed], components: [] });
        return true;
    }

    const embed = new EmbedBuilder()
        .setTitle(title)
        .setDescription(
            `${t(locale, "dungeon.encounter.trap", { floor: String(party.floor) })}\n${t(locale, "dungeon.trap.damage", { hp: String(trapResult.hpLost), gold: String(trapResult.goldLost) })}`
        )
        .setColor(0xe67e22);
    await interaction.editReply({ embeds: [embed], components: [] });
    return false;
}

async function handleTeamNpcEncounter(
    interaction: ChatInputCommandInteraction,
    locale: SupportedLocale,
    partyId: string
): Promise<void> {
    const npcParty = await TeamDungeonService.getParty(partyId);
    if (!npcParty) return;

    const rewards = await TeamDungeonService.distributeTreasureRewards(npcParty);
    await TeamDungeonService.advanceFloor(npcParty);
    await TeamDungeonService.saveParty(npcParty);

    const embed = new EmbedBuilder()
        .setTitle(`🏪 ${t(locale, "dungeon.team.title")}`)
        .setDescription(
            `${t(locale, "dungeon.encounter.npc")}\n${t(locale, "dungeon.team.reward_split", { gold: String(rewards.goldPerMember), exp: String(rewards.expPerMember) })}`
        )
        .setColor(0x9b59b6);
    await interaction.editReply({ embeds: [embed], components: [] });
}

// --- Team dungeon: encounter loop ---

async function processTeamEncounter(
    interaction: ChatInputCommandInteraction,
    locale: SupportedLocale,
    party: TeamPartyState,
    guildId: string
): Promise<boolean> {
    const encounterType = TeamDungeonService.rollEncounterForTeam(party.floor);

    if (encounterType === "monster") {
        const outcome = await handleTeamMonsterEncounter(interaction, locale, party, guildId);
        return outcome === "wiped";
    }
    if (encounterType === "treasure") {
        await handleTeamTreasureEncounter(interaction, locale, party);
        return false;
    }
    if (encounterType === "trap") {
        return handleTeamTrapEncounter(interaction, locale, party);
    }
    await handleTeamNpcEncounter(interaction, locale, party.partyId);
    return false;
}

async function runTeamEncounterLoop(
    interaction: ChatInputCommandInteraction,
    locale: SupportedLocale,
    partyId: string,
    guildId: string
): Promise<void> {
    for (let enc = 0; enc < ENCOUNTERS_PER_RUN; enc++) {
        const currentParty = await TeamDungeonService.getParty(partyId);
        if (!currentParty || currentParty.members.every((m) => !m.alive)) break;

        currentParty.encountersLeft = ENCOUNTERS_PER_RUN - enc - 1;
        const shouldBreak = await processTeamEncounter(interaction, locale, currentParty, guildId);
        if (shouldBreak || currentParty.encountersLeft <= 0) break;

        await new Promise((r) => setTimeout(r, 2500));
    }
}

// --- Team dungeon: main handler ---

/** Returns an error embed when the leader cannot open a team lobby right now, otherwise null. */
async function checkTeamBlockers(userId: string, locale: SupportedLocale): Promise<EmbedBuilder | null> {
    const char = await CharacterService.getCharacter(userId);
    if (!char) return new EmbedBuilder().setDescription(t(locale, "dungeon.require_character")).setColor(0xed4245);

    const remaining = await redis.ttlKey(`dungeon_cd:${userId}`);
    if (remaining > 0) {
        return new EmbedBuilder()
            .setDescription(`${t(locale, "dungeon.team.cooldown")} (${formatCooldown(remaining)})`)
            .setColor(0xed4245);
    }

    if (await TeamDungeonService.isInParty(userId)) {
        return new EmbedBuilder().setDescription(t(locale, "dungeon.team.in_party")).setColor(0xed4245);
    }
    return null;
}

/**
 * Always runs after a team lobby, whatever happened: applies run cooldowns (only when the run
 * actually started) and releases every member's active-party key so nobody stays locked out.
 */
async function finalizeTeamRun(lobbyParty: TeamPartyState, started: boolean): Promise<void> {
    const finalParty = (await TeamDungeonService.getParty(lobbyParty.partyId).catch(() => null)) ?? lobbyParty;
    try {
        if (started) {
            await Promise.allSettled(
                finalParty.members.map(async (member) => {
                    const memberTierConfig = await PremiumService.getConfig(member.userId);
                    await redis.setJson(`dungeon_cd:${member.userId}`, 1, memberTierConfig.dungeonCooldownMs / 1000);
                })
            );
        }
    } finally {
        await TeamDungeonService.cleanupParty(finalParty);
    }
}

async function runStartedTeam(
    interaction: ChatInputCommandInteraction,
    locale: SupportedLocale,
    partyId: string
): Promise<void> {
    await new Promise((r) => setTimeout(r, 1500));

    await runTeamEncounterLoop(interaction, locale, partyId, interaction.guildId ?? "");

    const finalParty = await TeamDungeonService.getParty(partyId);
    if (finalParty) {
        const resultEmbed = new EmbedBuilder()
            .setTitle(t(locale, "dungeon.team.title"))
            .setDescription(t(locale, "dungeon.team.result", { floor: String(finalParty.floor) }))
            .setColor(0x2ecc71);
        await interaction.editReply({ embeds: [resultEmbed], components: [] });
    }
}

async function handleTeam(interaction: ChatInputCommandInteraction, locale: SupportedLocale): Promise<void> {
    await interaction.deferReply();
    const userId = interaction.user.id;

    const blocker = await checkTeamBlockers(userId, locale);
    if (blocker) return void (await Reply.embedEdit(interaction, blocker));

    const party = await TeamDungeonService.createParty(userId, interaction.channelId, locale);
    if (!party) {
        const embed = new EmbedBuilder().setDescription(t(locale, "dungeon.team.in_party")).setColor(0xed4245);
        return void (await Reply.embedEdit(interaction, embed));
    }

    let started = false;
    try {
        started = await runTeamLobby(interaction, locale, party);
        if (!started) {
            const timeoutEmbed = new EmbedBuilder()
                .setDescription(t(locale, "dungeon.team.lobby_timeout"))
                .setColor(0x95a5a6);
            await interaction.editReply({ embeds: [timeoutEmbed], components: [] });
            return;
        }
        await runStartedTeam(interaction, locale, party.partyId);
    } finally {
        await finalizeTeamRun(party, started);
    }
}

// --- Solo dungeon handler ---

/** Returns an error embed when the user cannot start a solo run right now, otherwise null. */
async function checkSoloBlockers(
    userId: string,
    locale: SupportedLocale
): Promise<{ embed: EmbedBuilder; premiumHint: boolean } | null> {
    const tierConfig = await PremiumService.getConfig(userId);

    // Check cooldown (global, not per-guild)
    const remaining = await redis.ttlKey(`dungeon_cd:${userId}`);
    if (remaining > 0) {
        let description = t(locale, "dungeon.cooldown", { time: formatCooldown(remaining) });
        const isFreeTier = tierConfig.dungeonCooldownMs === TIER_CONFIG.free.dungeonCooldownMs;
        if (isFreeTier) {
            const reduced = formatCooldown(TIER_CONFIG.star.dungeonCooldownMs / 1000);
            description += `\n${t(locale, "premium.cooldown_hint", { reduced })}`;
        }
        return { embed: new EmbedBuilder().setDescription(description).setColor(0xed4245), premiumHint: isFreeTier };
    }

    if (await redis.getJson(`dungeon_run:${userId}`)) {
        const embed = new EmbedBuilder().setDescription(t(locale, "dungeon.run.in_progress")).setColor(0xed4245);
        return { embed, premiumHint: false };
    }

    if (await redis.getJson(`dungeon_combat:${userId}`)) {
        const embed = new EmbedBuilder().setDescription(t(locale, "dungeon.in_combat")).setColor(0xed4245);
        return { embed, premiumHint: false };
    }

    return null;
}

async function startSoloRun(interaction: ChatInputCommandInteraction, locale: SupportedLocale): Promise<void> {
    const userId = interaction.user.id;
    const runState = await DungeonService.startRun(userId, locale);
    runState.encountersLeft -= 1;

    // Process first encounter
    const { embed, rows, runEnded, pending } = await processEncounter(runState);

    // Save run state — messageId anchors button ownership for the rest of the run
    const reply = await interaction.editReply({ embeds: [embed], components: runEnded ? [] : rows });
    runState.messageId = reply.id;

    if (runEnded) {
        const tierConfig = await PremiumService.getConfig(userId);
        await redis.setJson(`dungeon_cd:${userId}`, 1, tierConfig.dungeonCooldownMs / 1000);
        await QuestService.trackProgress(userId, interaction.guildId ?? "", "dungeon").catch(() => {});
        return;
    }

    await redis.setJson(`dungeon_run:${userId}`, runState, RUN_TTL);
    schedulePendingTimeout(interaction, userId, locale, pending);
}

async function handleSolo(interaction: ChatInputCommandInteraction, locale: SupportedLocale): Promise<void> {
    const userId = interaction.user.id;

    // Character gate
    const char = await CharacterService.getCharacter(userId);
    if (!char) {
        const embed = new EmbedBuilder().setDescription(t(locale, "dungeon.require_character")).setColor(0xed4245);
        return void (await Reply.embedEdit(interaction, embed));
    }

    // Serialize concurrent starts: the run key is only written after the first encounter resolves,
    // so two simultaneous /dungeon solo calls could otherwise both pass the "run in progress" check.
    const startLockKey = `dungeon_start_lock:${userId}`;
    if (!(await redis.setKeyNX(startLockKey, "1", SOLO_START_LOCK_TTL))) {
        const embed = new EmbedBuilder().setDescription(t(locale, "dungeon.run.in_progress")).setColor(0xed4245);
        return void (await Reply.embedEdit(interaction, embed));
    }

    try {
        const blocker = await checkSoloBlockers(userId, locale);
        if (blocker?.premiumHint) {
            const row = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
                buildPremiumButton(locale)
            );
            return void (await Reply.embedEditComponents(interaction, blocker.embed, [row]));
        }
        if (blocker) return void (await Reply.embedEdit(interaction, blocker.embed));

        await startSoloRun(interaction, locale);
    } finally {
        await redis.deleteKey(startLockKey);
    }
}

// --- Main command ---

export default {
    data: new SlashCommandBuilder()
        .setName("dungeon")
        .setDescription("Explore the dungeon — fight monsters, find treasure")
        .setDescriptionLocalizations(descriptionLocales("cmd.dungeon.desc"))
        .addSubcommand((sub) =>
            sub
                .setName("solo")
                .setDescription("Explore the dungeon solo")
                .setDescriptionLocalizations(descriptionLocales("cmd.dungeon.desc"))
        )
        .addSubcommand((sub) =>
            sub
                .setName("team")
                .setDescription("Start a team dungeon run (2-4 players)")
                .setDescriptionLocalizations(descriptionLocales("cmd.dungeon.team.desc"))
        ),

    async execute(interaction: ChatInputCommandInteraction) {
        const locale = await resolveLocale(interaction).catch((): SupportedLocale => "en");
        const subcommand = interaction.options.getSubcommand(true);

        try {
            if (subcommand === "team") {
                await handleTeam(interaction, locale);
            } else {
                await interaction.deferReply();
                await handleSolo(interaction, locale);
            }
        } catch {
            const errLocale = await resolveLocale(interaction).catch((): SupportedLocale => "en");
            const embed = new EmbedBuilder().setDescription(t(errLocale, "common.error")).setColor(0xed4245);
            if (interaction.replied || interaction.deferred) {
                await interaction.editReply({ embeds: [embed], components: [] }).catch(() => {});
            } else {
                await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral }).catch(() => {});
            }
        }
    },
};
