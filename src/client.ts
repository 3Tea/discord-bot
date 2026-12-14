// Kept as a triple-slash reference so ts-node (start:dev), which only follows imports, sees the
// Client augmentation (commands/buttons collections).
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./types/common/discord.d.ts" />
import { Client, GatewayIntentBits } from "discord.js";

import { loadCommands } from "./loaders/commands";
import { loadEvents } from "./loaders/events";
import { loadButtons } from "./loaders/buttons";
import { loadSelectMenus } from "./loaders/selectMenus";
import { deployCommands } from "./loaders/deploy";
import { GUILD_MEMBERS_INTENT } from "./util/config/index";

const intents: GatewayIntentBits[] = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessageReactions,
    // TODO: Add GatewayIntentBits.MessageContent after Discord approves privileged intents
];

// Privileged intent — opt-in via ENABLE_GUILD_MEMBERS_INTENT=true once enabled in the Developer Portal.
// Powers welcome/goodbye/boost/milestone notifications and full member-list fetches.
if (GUILD_MEMBERS_INTENT) {
    intents.push(GatewayIntentBits.GuildMembers);
}

const client = new Client({
    intents,
    // Never ping @everyone/@here or roles from bot output unless a call site opts in explicitly
    // (e.g. the audit alert role). User mentions still notify. Prevents user-supplied text
    // (voice names, confessions, replies) from mass-pinging a server.
    allowedMentions: { parse: ["users"] },
});

export async function initializeClient(): Promise<void> {
    const commands = await loadCommands(client);
    await loadEvents(client);
    await loadButtons(client);
    await loadSelectMenus(client);

    deployCommands(commands).catch(console.error);
}

export default client;
