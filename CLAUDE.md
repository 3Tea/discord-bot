# CLAUDE.md — 3AT Discord Bot

## Project Overview

Discord bot "3AT - Endless Paradox" (v5.11.0) built with TypeScript, Discord.js v14, Mongoose, ioredis.
Runs on Node.js >= 24 via Gateway (WebSocket). Uses slash commands exclusively.

## Quick Reference

```bash
npm run start:dev    # Dev with hot reload (ts-node + nodemon)
npm run build        # Compile TypeScript to dist/
npm run build:start  # Clean build + run
npm start            # Run compiled dist/bin/www.js
npm run typecheck    # tsc --noEmit
npm run lint         # ESLint (flat config: eslint.config.mjs)
npm run format       # Prettier write (format:check in CI)
npm run check:locales # Validate all 15 locale files against en.json
```

CI (`.github/workflows/ci.yml`) runs typecheck, lint, format:check, check:locales and build on every PR to `main`/`develop`.

```bash
docker build -t 3at-discord-bot .
docker run -d --env-file .env 3at-discord-bot
```

## Architecture

```
src/
  bin/www.ts              # Entry point: loads .env → initI18n() → imports bot + mongo
  bot.ts                  # client.login()
  client.ts               # Creates Client, runs loaders, deploys commands
  loaders/                # Auto-discovery loaders
    commands.ts           # Scans commands/slash/ → client.commands Collection
    events.ts             # Scans events/ → client.on/once
    buttons.ts            # Scans buttons/ → client.buttons Collection
    deploy.ts             # PUT commands to Discord API (guild or global)
  commands/slash/         # One file per slash command (auto-loaded)
    adventure.ts           # /adventure create/profile/equip/inventory/unequip/craft/crate/shop/advance
    guild.ts               # /guild register/profile/board/quests/ranking/branch/event
    guild-admin.ts         # /guild-admin setup/config/disband (admin only)
    pvp.ts                 # /pvp challenge/stats
  events/                 # One file per event (auto-loaded)
  buttons/                # One file per button handler (auto-loaded)
    dungeonSkill1.button.ts  # Class skill 1 in combat
    dungeonSkill2.button.ts  # Class skill 2 in combat
    dungeonUltimate.button.ts # Ultimate skill in combat (advanced classes)
  models/                 # Mongoose schemas
    guild.model.ts        # Guild metadata + locale
    user.model.ts         # Global user data + totalPoint
    memberXP.model.ts     # Per-member, per-guild XP tracking
    guildXPConfig.model.ts # Server-specific XP settings
    xpSnapshot.model.ts   # Period-based XP snapshots (daily/weekly/monthly/yearly)
    guildStats.model.ts   # Server-wide XP aggregation
    guildStatsSnapshot.model.ts # Server period stats
    userEconomy.model.ts  # Per-guild currency (coin, gem, streak)
    shopItem.model.ts     # Server shop inventory
    transaction.model.ts  # Economy transaction history
    userWallet.model.ts   # Global star wallet + premium subscription fields
    globalShopItem.model.ts # Global shop item catalog
    globalInventory.model.ts # Per-user global shop inventory
    userQuest.model.ts    # Daily quest progress + streak
    commandLog.model.ts   # Dev-only command usage analytics
    confession.model.ts   # Anonymous confession posts (text + optional image or audio)
    confessionVote.model.ts # Confession up/down votes
    confessionReply.model.ts # Anonymous confession replies
    confessionBan.model.ts # Confession-banned users
    guildConfessionConfig.model.ts # Per-guild confession settings
    guildNotificationConfig.model.ts # Welcome/goodbye/boost config
    guildEconomyRewardConfig.model.ts # XP→coin reward settings
    guildGamblingConfig.model.ts # Per-guild gambling settings
    guildSocialConfig.model.ts # Social command toggles
    guildWorkConfig.model.ts # Work command settings
    economyFreeze.model.ts  # Economy freeze records (frozen users)
    economyLogConfig.model.ts # Per-guild economy log channel config
    economySnapshot.model.ts # Economy snapshots for reset rollback
    userAchievement.model.ts # Per-user per-guild achievement unlocks
    character.model.ts     # RPG character (class, level, stats, equipment, gold)
    equipment.model.ts     # Equipment items (slot, rarity, stats)
    guildMember.model.ts   # Adventurer Guild membership (rank, GP, quests)
    branchGuild.model.ts   # Per-server branch guild
    auditConfig.model.ts   # Singleton: critical/commands channel IDs + snapshot toggle
    guildAudit.model.ts    # Per-guild lifecycle (join/leave, memberCount)
    guildSnapshot.model.ts # Daily member count snapshot for trend analysis
    blocklistEntry.model.ts # Dev-only global blocklist (users + guilds)
  services/
    economy/              # Currency, pray/curse, shop, gambling, work services
      currency.service.ts # Coin/gem balance operations
      dungeon.service.ts  # Dungeon encounter/combat logic
      merchant.service.ts # NPC merchant shop in dungeon
      mine.service.ts     # Mining depth/mineral logic
      pray.service.ts     # Pray/curse daily actions
      shop.service.ts     # Per-guild shop buy/sell
      gambling.service.ts # Gambling games
      work.service.ts     # Work command rewards
      social.service.ts   # Social command toggles
      wallet.service.ts   # Global star wallet operations
      globalShop.service.ts # Global shop purchase flow
      economyAdmin.service.ts # Dashboard, freeze, reset/rollback, audit, reverse
      economyBulk.service.ts  # Bulk distribute/tax operations
      economyLog.service.ts   # Economy log channel service
    premium/              # Subscription tier system
      premium.config.ts   # Tier definitions (free/star/galaxy) and benefit values
      premium.service.ts  # CRUD, status lookup, Redis caching (5min TTL)
      premiumExpiry.ts    # Background job: expires stale subscriptions every 10min
    quest/                # Daily quest system
      quest.config.ts     # Quest pool (18 templates), rewards, deterministic generation
      quest.service.ts    # trackProgress, claim, streak logic
    confession/           # Confession system service
      confession.service.ts # Submit, vote, reply logic
    notification/         # Welcome/goodbye/boost notifications
      notificationService.ts  # Config lookup + send logic
      notificationEmbeds.ts   # Embed builders for notification types
    achievement/          # Achievement system
      achievement.config.ts # 50 achievement definitions, categories, rewards
      achievement.service.ts # Check, unlock, stats, caching
    rpg/                   # RPG game system services
      rpg.config.ts        # Classes, stats, skills, equipment, rarities, monsters
      guild.config.ts      # Adventurer ranks, quest templates, reward scaling
      branch.config.ts     # Branch guild weekly/monthly event config
      character.service.ts # Character CRUD, stats, leveling, Gold currency
      equipment.service.ts # Equipment generation, equip/unequip, crafting, crates
      combat.service.ts    # Stat-based combat engine, skills, status effects
      guild.service.ts     # Guild registration, rank up, GP management
      guildQuest.service.ts # Quest generation, progress tracking, claim
      branch.service.ts    # Branch guild CRUD, weekly quests, monthly events
      pvp.service.ts       # PvP match state, simultaneous turns, rating
      teamDungeon.service.ts # Team dungeon party management, scaled combat
    audit/                 # Dev-only audit pipeline
      audit.service.ts     # Orchestrator: guildCreate/Delete/ready/commands/snapshots/errors
      auditConfig.service.ts # Config CRUD + Redis cache
      auditDispatcher.service.ts # Buffered Discord channel dispatcher
      auditEmbeds.ts       # Embed builders (English, dev-facing)
      botOutputAudit.service.ts # Capture layer: prototype patches + record() helper for outputs audit
    blocklist/             # Dev-only global blocklist
      blocklist.service.ts # Block/unblock users + guilds, Redis-cached hot-path checks
    commandLog.service.ts # Buffered command usage analytics
  connector/
    mongo/index.ts        # MongoDB connection
    redis/index.ts        # RedisService singleton class
  locales/                # i18n translation files (15 languages)
    en.json               # English (fallback)
    vi.json               # Vietnamese
    id.json               # Indonesian
    es.json               # Spanish
    ja.json               # Japanese
    zh.json               # Chinese
    ko.json               # Korean
    pt-BR.json            # Portuguese (Brazil)
    fr.json               # French
    de.json               # German
    ru.json               # Russian
    tr.json               # Turkish
    it.json               # Italian
    pl.json               # Polish
    nl.json               # Dutch
  util/
    config/index.ts       # All env vars as typed constants
    config/button.ts      # Button ID constants (BUTTON_ID)
    decorator/reply.ts    # Reply utility (auto-adds footer to embeds)
    i18n/index.ts         # i18next initialization
    i18n/t.ts             # t(locale, key, options) translation helper
    i18n/locale.ts        # resolveLocale() — locale resolution chain
    log/logger.mixed.ts   # Winston (file) + Tracer (console) logging
    date/day.ts           # getNumberOfDays() helper
    xp/                   # XP system utilities
      calculator.ts       # levelFromXP(), progressToNextLevel(), xpForLevel()
      antiSpam.ts         # Message deduplication via hash
      globalXP.ts         # Aggregates guild XP to global rank
      snapshotSync.ts     # Syncs XP changes to period snapshots
      periodKey.ts        # ISO 8601 period key generation
      guildStatsAggregator.ts # Cron: aggregates GuildStats every 10 min
      rankCard.ts         # Embed builders for rank/leaderboard
      canvasRankCard.ts   # Canvas-based rank card image
      canvasServerRankCard.ts # Canvas-based server rank card image
      canvasHelpers.ts    # Shared canvas text rendering helpers
    manga/              # Manga command handler, sources, reader
      handler.ts        # mangaCommand() shared handler with star charge gate
      sources.ts        # MangaSource interface + MANGA_SOURCES config
      reader.ts         # Thread-based manga page reader
    help/               # Help command utilities
      commandCategories.ts # Command → help category mapping
    economy/            # Economy utilities
      starDrop.ts       # Star drop chance with premium multiplier
      activityReward.ts # XP→coin activity rewards
    voice/              # Voice system utilities
      helpers.ts        # Voice channel helper functions
      kick.ts           # Voice kick logic
    profile/            # Profile card utilities
      profileEmbed.ts   # Embed builder for free tier
      canvasProfile.ts  # Canvas renderer for Star/Galaxy tier
    premium/            # Premium utilities
      upgradeButton.ts  # Shared ⭐ Upgrade Premium link button
  types/common/discord.d.ts  # Client type augmentation (commands, buttons)
```

## Adding New Features

### New Slash Command

Create `src/commands/slash/{name}.ts` — auto-discovered by loader, no registration needed:

```typescript
import { ChatInputCommandInteraction, EmbedBuilder, SlashCommandBuilder } from "discord.js";
import Reply from "../../util/decorator/reply";
import { descriptionLocales } from "../../util/i18n/commandLocales";
import { resolveLocale } from "../../util/i18n/locale";
import { t } from "../../util/i18n/t";

export default {
    data: new SlashCommandBuilder()
        .setName("command-name")
        .setDescription("What it does in English")
        .setDescriptionLocalizations(descriptionLocales("cmd.command-name.desc")),
    async execute(interaction: ChatInputCommandInteraction) {
        const locale = await resolveLocale(interaction);
        const embed = new EmbedBuilder()
            .setColor("Random")
            .setTitle(t(locale, "command.title"))
            .setTimestamp();
        // logic — use t(locale, "key", { interpolation }) for all user-facing strings
        return Reply.embed(interaction, embed);
    },
};
```

### New Button Handler

Create `src/buttons/{name}.button.ts`:

```typescript
import { ButtonInteraction } from "discord.js";
import { BUTTON_ID } from "../util/config/button";
import { resolveLocale } from "../util/i18n/locale";
import { t } from "../util/i18n/t";

export default {
    id: BUTTON_ID.myButton,
    async execute(interaction: ButtonInteraction) {
        const locale = await resolveLocale(interaction);
        // use t(locale, "key") for all user-facing strings
    },
};
```

Add the button ID to `src/util/config/button.ts`.

### New Event

Create `src/events/{name}.ts`:

```typescript
import { Events } from "discord.js";

export default {
    name: Events.EventName,
    once: false,
    execute(...args: unknown[]) {
        // logic
    },
};
```

## Discord.js v14 Rules

### Interactions — MUST follow

- **3-second rule**: Call `reply()` or `deferReply()` within 3 seconds, or Discord shows error to user
- **After `deferReply()`**: Use `editReply()` only — never `reply()` again
- **Always `await`** all interaction methods: `reply()`, `deferReply()`, `editReply()`, `followUp()`
- **Error responses**: Check `interaction.replied || interaction.deferred` before choosing `reply()` vs `editReply()`
- **Ephemeral**: Set on first response — cannot change after. Use `{ flags: MessageFlags.Ephemeral }` for error messages
- **Subcommand groups**: Use `interaction.options.getSubcommandGroup(true)` + `getSubcommand(true)` when command uses groups (see `/economy`). Flat commands use only `getSubcommand(true)`

### Types — MUST use

- `ChatInputCommandInteraction` for slash commands (not generic `CommandInteraction`)
- `ButtonInteraction` for buttons
- `ActionRowBuilder<ButtonBuilder>` for button rows (always specify generic)
- `TextChannel` cast for `.nsfw` access: `(interaction.channel as TextChannel)?.nsfw`
- `GuildMember` cast for `.voice` access: `(interaction.member as GuildMember).voice`
- `Events` enum for event names (not string literals)

### Embeds — Limits

| Field | Max chars |
|-------|-----------|
| Title | 256 |
| Description | 4096 |
| Field name | 256 |
| Field value | 1024 |
| Footer | 2048 |
| Fields per embed | 25 |
| Total chars | 6000 |

### Intents

Current: `Guilds`, `GuildMessages`, `GuildVoiceStates`, `GuildMessageReactions`. Add intents in `src/client.ts` if needed. Privileged intents (`MessageContent`, `GuildMembers`, `GuildPresences`) require Developer Portal approval.

- `GuildMembers` is opt-in via `ENABLE_GUILD_MEMBERS_INTENT=true` (`GUILD_MEMBERS_INTENT` in config). Only enable it after turning on "Server Members Intent" in the Developer Portal, or login fails with "Used disallowed intents". Without it: welcome/goodbye/boost/milestone notifications never fire (`/settings` shows a warning), `/economy bulk` targets users with a `UserEconomy` record (role filter refused), and `/guild ranking` "server" mode uses MemberXP/UserEconomy user IDs. Never call `guild.members.fetch()` (full list) unless the flag is on — it hangs 120s without the intent.

### Mentions

The client defaults to `allowedMentions: { parse: ["users"] }`: bot output never pings `@everyone`/`@here` or roles unless a call site opts in (the audit alert role does). For replies that echo user-controlled text (voice names, confessions) pass `allowedMentions: { parse: [] }`.

## TypeScript v5 Rules

### Strict Mode (enabled)

- No implicit `any` — every variable, parameter, return type must be known
- Strict null checks — handle `null`/`undefined` explicitly, no assumptions
- Strict function types — parameter types must match exactly

### Types & Assertions

- **Never** use `| any` union — cast specifically: `as GuildMember`, `as TextChannel`
- **Prefer** `unknown` over `any` for untyped data, then narrow with type guards
- **Non-null assertion** (`!`) only when value is guaranteed (e.g., required command options)
- **Type narrowing** over casting — use `if`, `in`, `instanceof` before accessing properties
- **`satisfies`** for validating object literals match a type without widening:
  ```typescript
  const config = { port: 4263, host: "localhost" } satisfies ServerConfig;
  ```

### Imports & Modules

- Use `node:` prefix for Node.js built-ins: `import fs from "node:fs"`
- Use `import type { X }` for type-only imports (not included in runtime bundle):
  ```typescript
  import type { Document } from "mongoose";
  import { model, Schema } from "mongoose";
  ```
- No `require()` — use ES `import` syntax only
- Barrel exports (`index.ts`) only for `util/config/` — avoid elsewhere

### Functions & Parameters

- Use explicit return types on exported functions
- Use `const` assertions for literal types: `as const`
- Prefer **optional parameters** (`param?: Type`) over `param: Type | undefined`
- Use **default parameters** over manual defaults: `function f(x = 10)` not `x ?? 10`
- Use **rest parameters** with tuple types for variadic functions:
  ```typescript
  function log(...args: [message: string, level?: TLog]): void
  ```

### Error Handling

- Catch blocks: type as `unknown`, then narrow:
  ```typescript
  catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
  }
  ```
- Never `catch (error: any)` — use `catch (error)` (defaults to `unknown` in strict)

### Linting

- ESLint 10 flat config (`eslint.config.mjs`, typescript-eslint recommended + quality rules). Formatting is Prettier's job — don't add stylistic ESLint rules. `npm run lint` must report 0 errors (CI).
- SonarQube rule `S3776`: max cognitive complexity 15 per function. Extract helpers to reduce branching.

### Enums & Constants

- Prefer `as const` objects over `enum` for new code:
  ```typescript
  const Direction = { Up: "UP", Down: "DOWN" } as const;
  type Direction = typeof Direction[keyof typeof Direction];
  ```
- Existing enums (Discord.js `Events`, `GatewayIntentBits`, etc.) — use as-is

## Project Conventions

### Naming

| Type | Convention | Example |
|------|-----------|---------|
| Command files | kebab-case | `voice.ts`, `3hentai.ts` |
| Button files | camelCase + `.button.ts` | `nhentai.button.ts` |
| Model files | camelCase + `.model.ts` | `guild.model.ts` |
| Constants | SCREAMING_SNAKE_CASE | `BUTTON_ID`, `APPLICATION_ID` |
| Interfaces | PascalCase, `I` prefix for models | `IGuild`, `IUser` |

### Patterns

- **One export per file**: Commands, buttons, events each export one `default`
- **Reply utility**: Use `Reply.embed()` / `Reply.embedButtons()` / `Reply.embedEdit()` — auto-adds footer
- **Config**: All env vars in `src/util/config/index.ts` — never read `process.env` directly in commands
- **Redis caching**: Use `redis.setJson(key, value, ttlSeconds)` / `redis.getJson(key)` — default TTL 120s
- **Rate limiting / cooldowns**: Claim the cooldown atomically BEFORE paying out: `if (!(await redis.setKeyNX(cdKey, "1", ttl))) { const remaining = await redis.ttlKey(cdKey); ... }`. Release it with `redis.deleteKey(cdKey)` only if the command aborts before any payout. Never check `ttlKey` and set the cooldown after the reward — concurrent invocations all pass the check
- **One-time claims (rewards, quests, reversals)**: Make the guarded write the gate — `findOneAndUpdate({ ..., claimed: false }, { $set: { claimed: true } })` / conditional `$pull` / `$gte`-guarded `$inc` — and pay only when it matched (`modifiedCount === 1` or a returned doc). Never read a flag, pay, then write the flag
- **Logging**: Use `logger` from `src/util/log/logger.mixed.ts` for structured logging
- **i18n**: All user-facing strings must use `t(locale, "key")` — see i18n section below
- **Freeze check**: New economy commands must call `EconomyAdminService.isFrozen(userId, guildId)` after `resolveLocale()` — return early with `t(locale, "common.frozen")` if frozen
- **Economy log**: Use fire-and-forget `EconomyLogService.shouldLog(...).then(...).catch(() => {})` — never await, never block user response
- **Inline confirmations**: Use `reply.awaitMessageComponent({ filter, time: 30_000 })` for one-time confirm/cancel flows — do not create separate button handler files for these. Keep the wait's try/catch (timeout message) separate from the operation's (real error), and `deferUpdate()` the confirm click before DB work
- **Component errors**: After `deferUpdate()`, report errors with `followUp({ flags: MessageFlags.Ephemeral })` — `editReply()` would overwrite the public message. The dispatcher answers an unregistered button ID with an ephemeral "interaction expired" only when its message has had no activity for 10 minutes (collectors run ≤ 2 min); clicks on live messages are left to their collector, which must still acknowledge within 3s
- **Blocklist in collectors**: The dispatchers enforce the blocklist, but collectors still receive clicks — check `isUserBlockedQuick(userId)` (`src/util/blocklist/enforce.ts`) before letting a user join/accept via a collector
- **Admin commands**: Re-check permissions inside `execute` (`interaction.memberPermissions?.has(...)`) — `setDefaultMemberPermissions` is only a default that server admins can override
- **Config-driven features**: Define features as typed arrays with condition functions (see `achievement.config.ts`). Service iterates config, no command changes needed to add entries

### Do NOT

- Access `.env` files directly (use `.env.example` for documentation)
- Add `require()` calls — use ES `import` syntax
- Use `CommandInteraction` — always use `ChatInputCommandInteraction`
- Register commands manually — loader handles auto-discovery
- Attempt to run tests — no test framework is configured (no jest/vitest/mocha)
- Use `nanoid` — not installed. For random IDs use `import { randomBytes } from "node:crypto"`
- Use `insertMany` for idempotent operations — use `bulkWrite` with `updateOne` + `$setOnInsert` + `upsert: true` to avoid duplicates and check `upsertedIds` for actually-new documents

## Command Deployment

- **Development** (`NODE_ENV=development`): Deploys to `GUILD_ID` — instant update
- **Production**: Deploys globally — takes up to 1 hour for Discord cache
- Deploy is skipped when the sha256 of the command payload matches the Redis key `deploy:commands:{appId}:{global|guild:id}`. Set `FORCE_DEPLOY_COMMANDS=true` to force a PUT

## i18n (Internationalization)

Uses [i18next](https://www.i18next.com/) with `i18next-fs-backend`. Supported languages: English (`en`, fallback), Vietnamese (`vi`), Indonesian (`id`), Spanish (`es`), Japanese (`ja`), Chinese (`zh`), Korean (`ko`), Portuguese Brazil (`pt-BR`), French (`fr`), German (`de`), Russian (`ru`), Turkish (`tr`), Italian (`it`), Polish (`pl`), Dutch (`nl`).

### Locale Resolution Priority

1. **Per-user preference** — Redis `locale:user:{userId}` / User model `locale` field
2. **Per-guild preference** — Redis `locale:guild:{guildId}` / Guild model `locale` field
3. **Auto-detect** — `interaction.locale` from Discord client settings
4. **Fallback** — `"en"`

### How to Use

```typescript
// In slash commands and button handlers:
import { resolveLocale } from "../../util/i18n/locale";
import { t } from "../../util/i18n/t";

const locale = await resolveLocale(interaction);
const text = t(locale, "balance.title", { username: user.username });

// In events (no interaction available):
import { resolveGuildLocale } from "../util/i18n/locale";

const locale = await resolveGuildLocale(guildId);
```

### Translation Key Convention

```
{command/feature}.{context}.{detail}
```

| Prefix | Usage | Example |
|--------|-------|---------|
| `common.*` | Shared strings | `common.error`, `common.no_permission` |
| `{command}.*` | Command-specific | `balance.title`, `pray.cooldown` |
| `voice.*` | Voice system | `voice.locked`, `voice.panel.title` |
| `rank.*` / `leaderboard.*` | XP system | `rank.level_up`, `leaderboard.empty` |
| `btn.*` | Shared button labels | `btn.homepage`, `btn.report_bug` |
| `premium.*` | Premium system | `premium.status.title`, `premium.compare.yes` |

### Rules — MUST follow

- **Never hardcode user-facing strings** — always use `t(locale, "key")`
- **English is the primary description** in `setDescription()`, localizations via `setDescriptionLocalizations(descriptionLocales("cmd.{command}.desc"))` — add `cmd.*` keys to all 15 locale files
- **Add keys to ALL 15 locale files** (`en.json`, `vi.json`, `id.json`, `es.json`, `ja.json`, `zh.json`, `ko.json`, `pt-BR.json`, `fr.json`, `de.json`, `ru.json`, `tr.json`, `it.json`, `pl.json`, `nl.json`) when adding new strings
- **Non-English locales must have native translations** — never commit English placeholder text in non-EN files
- **Use interpolation** for dynamic values: `t(locale, "key", { name: value })` with `{{name}}` in JSON
- **Never use `count` as an interpolation key** — i18next reserves it for pluralization (`TOptions` types it as `number`). Use `total`, `amount`, or another name for formatted strings
- **Error catch blocks**: resolve locale with fallback: `await resolveLocale(interaction).catch(() => "en" as const)`
- **Event handlers**: use `resolveGuildLocale(guildId)` since there's no interaction
- **Internal logging stays in English** — only translate user-facing strings
- **Command/option names stay in English** — only descriptions are localized
- **Build step**: `npm run build` copies `src/locales/` to `dist/locales/` automatically

### Adding a New Translation Key

1. Add the key to `src/locales/en.json` (English — primary)
2. Add the same key with native translations to all other 14 locale files
3. Use `t(locale, "your.new.key")` in code
4. Keys must exist in all files — mismatches will show raw keys to users

### Redis Caching

| Key | Value | TTL |
|-----|-------|-----|
| `locale:user:{userId}` | `"vi"` / `"en"` / `"none"` | 30 days |
| `locale:guild:{guildId}` | `"vi"` / `"en"` / `"none"` | 30 days |

`"none"` = negative cache (user/guild has no preference set). Managed via `/settings language` and `/settings server-language` commands.

## XP & Leveling System

### How It Works

- **Message XP**: Awards XP per message (default 20) with anti-spam (60s cooldown, message hash dedup, 3-char min length)
- **Voice XP**: Awards XP per minute in voice (default 5), tracked via `voiceStateUpdate` event
- **Reaction XP**: Awards XP per reaction (default 3) with 30s cooldown per user per channel
- **Level-up**: Detected after each XP change, notification sent to channel
- **Global XP**: Aggregated from all guilds to `User.totalPoint`

### Period Snapshots

XP changes sync to `XPSnapshot` for time-filtered leaderboards (daily/weekly/monthly/yearly). Period keys use ISO 8601 format (e.g., `2026-W14` for weeks, `2026-04-06` for daily).

### Server Stats

`GuildStats` aggregated every 10 minutes by cron (`guildStatsAggregator`). Tracks totalXP, totalMessages, totalVoiceMinutes, totalReactions, activeMembers. `GuildStatsSnapshot` stores period-based server stats for the servers leaderboard.

### Configuration

Per-server via `GuildXPConfig`: xpPerMessage (20), xpPerVoiceMinute (5), xpPerReaction (3), messageCooldown (60s), minMessageLength (3), blacklistedChannels[], enabled flag.

### Canvas Rendering

Rank cards and server rank cards rendered as images via `@napi-rs/canvas` with embed fallback if canvas fails.

## Economy System

### Currency

Two currencies per guild: **coin** and **gem**. Tracked in `UserEconomy` model per (userId, guildId).

### Pray & Curse

- Daily actions (24h cooldown, UTC-based)
- **Targeted pray**: 100-200 coin, 5% gem chance
- **Self pray**: 50-150 coin
- **Streak tracking**: Consecutive daily prays with milestone bonuses at 3/7/14/30 days
- Curse mirrors pray mechanics

### Shop

Server-configurable shop items (`ShopItem` model) with types: role assignment, cosmetic, currency exchange. Transactions logged in `Transaction` model.

### Global Shop (Cross-Server)

Global wallet uses `guildId: "global"` in `Transaction` model, reusing `coinDelta` for star amounts.
Purchase flow order: stock decrement → star deduction → inventory upsert (avoids refund noise on race).
Redis `setKeyNX` for atomic idempotency; `setKey` for cooldowns. Both keys cleaned up on validation failure.

### Admin Commands

`/economy` uses 4 subcommand groups (requires Administrator):
- **`/economy balance`** — `set-coin`, `add-coin`, `set-gem`, `add-gem`
- **`/economy config`** — `reward-*`, `gambling-*`, `work-*`, `social-*` (view/toggle/set)
- **`/economy admin`** — `dashboard`, `history`, `reverse`, `freeze`, `unfreeze`, `reset`, `rollback`, `log-setup`, `log-config`
- **`/economy bulk`** — `distribute`, `tax`

## RPG Adventure System

### Character & Classes
6 base classes (Swordsman, Tank, Mage, Archer, Assassin, Healer) with 12 advanced classes (2 paths each). Stats: HP, STR, DEF, MAG, MAG_DEF, SPD. Equipment: 6 slots x 6 rarities. Global Gold currency. Class advancement at level 20 with ultimate skills.

### Dungeon (Reworked)
Stat-based combat with 5 actions (Attack/Skill1/Skill2/Defend/Run) + Ultimate for advanced classes. Gold + EXP + material + equipment + crate rewards. Boss every 5 floors. MP system (50 + level*5). Team dungeon supports 2-4 players with simultaneous turns.

### Adventurer Guild
10 ranks (F->Legendary). Daily board quests (3 shared) + personal quests (2 per user). 12 quest action types. Branch guilds per server with weekly co-op quests. Monthly competitive events (server vs server). PvP with simultaneous turns and Elo rating.

## Premium Subscription System

Two paid tiers (**Star**, **Galaxy**) on `UserWallet` model. `PremiumService.getConfig(userId)` returns a `TierConfig` with benefit values (cooldowns, limits, multipliers, flags). All premium-dependent code reads from this config — falls back to free-tier defaults for non-subscribers. Background job expires stale subscriptions every 10min. See [docs/steering/premium-system.md](docs/steering/premium-system.md) for full details.

### Background Jobs

- **Premium expiry**: `startPremiumExpiry()` in `src/bin/www.ts` — runs every 10min, clears expired subscriptions, DMs users, logs `premium_expire` transaction
- **Guild stats aggregator**: `startGuildStatsAggregator()` — runs every 10min, aggregates GuildStats
- **Command log flusher**: `CommandLogService` — flushes buffered writes every 10s or at 50-entry threshold

## Manga System

Shared handler pattern: `mangaCommand(source)` in `src/util/manga/handler.ts` generates slash commands from `MangaSource` config in `src/util/manga/sources.ts`. Each source file in `commands/slash/` is a one-liner: `export default mangaCommand(MANGA_SOURCES.key)`. Sources with `supportsRandom: false` only get the `read` subcommand. Star charge gate (free uses/day from premium tier config, then 1 star via `WalletService.deductStar`) with refund on error is built into the handler. Max pages also tier-dependent.

## Database

### MongoDB (Mongoose v9)

- Connection: `src/connector/mongo/index.ts`
- Models export a plain `I<Name>` interface (no `extends Document`) plus a `<Name>Doc = HydratedDocument<I<Name>>` type alias — use `I<Name>` for plain objects/filters, use `<Name>Doc` when a function returns/accepts a document that needs `.save()` / `.populate()` / `._id`
- Schemas typed as `new Schema<IInterface>(...)`; models as `model<IInterface>("Name", schema)`
- `findOneAndUpdate` options: use `returnDocument: "after"` (not deprecated `new: true`)
- Dynamic filters/updates annotated with `QueryFilter<IModel>` / `UpdateQuery<IModel>` from mongoose; trivial inline filters rely on TS inference
- Error handler checks `MongoServerError` (not `MongoError`)
- Timestamps auto-managed (`createdAt`, `updatedAt`)
- Key indexes: `MemberXP(guildId, xp DESC)`, `XPSnapshot(userId, guildId, period, periodKey)`
- **Transaction model two-place edit**: Adding a `TransactionType` requires updating BOTH the TypeScript union (line ~3) AND the schema `enum` array (line ~44) in `transaction.model.ts` — missing either causes runtime errors TypeScript won't catch. Current premium types: `premium_activate`, `premium_extend`, `premium_upgrade`, `premium_downgrade`, `premium_expire`, `premium_revoke`

### Redis (ioredis)

- Singleton: `import redis from "../connector/redis"`
- Methods: `setJson`, `getJson`, `setKey`, `getKey`, `deleteKey`, `ttlKey`, `flushdb`
- `setKeyNX(key, value, ttl)` — atomic set-if-not-exists (uses `SET NX EX`), returns `boolean`. Fails closed (returns `false`) if Redis is connected but the call errors; uses the in-memory fallback only when Redis is not connected
- Counters: `incrKey(key, ttl?)` (INCR) and `incrByKey(key, amount, ttl)` (INCRBY) — atomic; don't use `getJson`/`setJson` read-modify-write for counters
- Reconnects forever with capped backoff (max 5s); while disconnected every method falls back to the in-memory `NodeCache`. On reconnect, deletes made during the outage are replayed and live fallback keys are copied to Redis with `SET NX` + remaining TTL (cooldowns/locks survive, stale caches don't resurface)
- Used for: image cache (10min TTL), voice channel ownership (12hr TTL), rate limiting (120s default), locale preferences (30-day TTL), XP anti-spam cooldowns, manga free-use counter (UTC-midnight TTL), premium status cache (5min TTL)

## Environment

All variables documented in `.env.example`. Critical ones:

| Variable | Required | Purpose |
|----------|----------|---------|
| `DISCORD_TOKEN` | Yes | Bot authentication |
| `APPLICATION_ID` | Yes | Slash command registration |
| `GUILD_ID` | Dev only | Guild-scoped command deployment |
| `NODE_ENV` | Yes | `development` or `production` |
| `DB_URL` | Yes | MongoDB connection string |
| `REDIS_URL` | No | Redis connection string (fallback: in-memory cache) |
| `DEV_USER_ID` | Dev tools | Owner of dev-only commands (`/audit`, `/blocklist`, `/commandlog`, `/adventure dev-reset`) |
| `ENABLE_GUILD_MEMBERS_INTENT` | No | `true` only after enabling "Server Members Intent" in the Developer Portal (default `false`) |
| `FORCE_DEPLOY_COMMANDS` | No | `true` re-deploys slash commands even if the payload hash is unchanged |

Startup awaits MongoDB (`connectMongo()`) before login and exits 1 if it can't connect (pm2 restarts). `unhandledRejection` is logged; `uncaughtException` triggers graceful shutdown + exit 1. Shutdown force-exits after 10s.

## Feature Documentation

| Document | Contents |
|----------|----------|
| [docs/steering/commands.md](docs/steering/commands.md) | Full command inventory, button handlers, events, i18n, and business rules |
| [docs/steering/xp-system.md](docs/steering/xp-system.md) | XP earning, leveling formula, snapshots, server stats, leaderboards, canvas rendering |
| [docs/steering/economy-system.md](docs/steering/economy-system.md) | Coins, gems, pray/curse, streaks, shop, transactions, admin tools, dashboard, freeze, reset/rollback, bulk ops, audit, log channel |
| [docs/steering/changelog-ci.md](docs/steering/changelog-ci.md) | Root `CHANGELOG.md` + `package.json` version; CI posts the matching `## [x.y.z]` section to Discord |
| [docs/steering/landing-page.md](docs/steering/landing-page.md) | Astro 7 landing site: routes, components, i18n, content collections, design system, deployment |
| [docs/steering/confession-system.md](docs/steering/confession-system.md) | Anonymous confessions: submit flows, voting, replies, moderation, economy integration |
| [docs/steering/i18n-system.md](docs/steering/i18n-system.md) | i18next: 15 languages, resolution chain, caching, settings, translation keys |
| [docs/steering/canvas-rendering.md](docs/steering/canvas-rendering.md) | @napi-rs/canvas rank cards: anime theme, layout, helpers, embed fallback |
| [docs/steering/moderation.md](docs/steering/moderation.md) | Timeout, ban, kick, unban: hierarchy enforcement, permissions, response styling |
| [docs/steering/notification-system.md](docs/steering/notification-system.md) | Welcome, goodbye, boost, milestone: per-guild config, embeds, Redis caching |
| [docs/steering/voice-system.md](docs/steering/voice-system.md) | Temporary voice channels: join-to-create, control panel, states, Redis ownership |
| [docs/steering/global-wallet.md](docs/steering/global-wallet.md) | Global star currency: daily claims, streaks, milestones, cross-server |
| [docs/steering/mine-system.md](docs/steering/mine-system.md) | Mining mini-game: minerals, depth progression, checkpoints, collapse risk, star drops |
| [docs/steering/dungeon-system.md](docs/steering/dungeon-system.md) | Dungeon mini-game: multi-encounter runs, combat, NPC merchant, buffs, traps, floor progression |
| [docs/steering/quest-system.md](docs/steering/quest-system.md) | Daily quests: 18 templates, deterministic generation, rewards, streaks, 14 command integrations |
| [docs/steering/achievement-system.md](docs/steering/achievement-system.md) | Achievement system: 50 achievements across 10 categories, on-demand tracking, tiered rewards, profile integration |
| [docs/steering/command-logging.md](docs/steering/command-logging.md) | Dev-only analytics: command stats, user/command history, buffered writes |
| [docs/steering/premium-system.md](docs/steering/premium-system.md) | Premium tiers (Star/Galaxy): benefits, integration points, caching, expiry, admin commands |
| [docs/steering/rpg-system.md](docs/steering/rpg-system.md) | RPG adventure: characters, classes, combat, dungeons, equipment, guilds, PvP, team dungeon |
| [docs/steering/audit-system.md](docs/steering/audit-system.md) | Dev-only audit: dual-channel dispatcher, guild lifecycle, daily snapshots, `/audit` command |

## Blocklist System

Dev-only global blocklist. `/blocklist add-user` / `add-guild` prevents a user/guild from using the bot across every server. Blocked guilds auto-leave on block and again on any future rejoin (via `guildCreate`). Blocked users get one ephemeral "you are blocked" reply per 10-minute window, then silent-cached. All mutations push an embed to the critical audit channel. Entries cached in Redis (`block:user:{id}`/`block:guild:{id}`, 1h TTL, negative caching on the hot path). `DEV_USER_ID` + `GUILD_ID` guard the command. Cannot block the home guild (self-lockout guard).

## Changelog & release notes

- **`package.json` `version`** is the shipped semver (also shown by **`/info bot`**). In **`CHANGELOG.md`**, use **`## [Unreleased]`** for drafts and a **`## [x.y.z] - date`** block for each release where **`[x.y.z]`** matches `package.json`. CI sends **that release section** to Discord (not `[Unreleased]`) after a successful `main` build when `CHANGELOG.md` changes, if `DISCORD_CHANGELOG_WEBHOOK_URL` is set. See [docs/steering/changelog-ci.md](docs/steering/changelog-ci.md).

## Docker

Multi-stage Dockerfile: build stage compiles TS, production stage runs compiled JS as non-root `node` user. Needs `--env-file .env` and external MongoDB/Redis access.
