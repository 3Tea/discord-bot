"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.initializeClient = initializeClient;
// Kept as a triple-slash reference so ts-node (start:dev), which only follows imports, sees the
// Client augmentation (commands/buttons collections).
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./types/common/discord.d.ts" />
const discord_js_1 = require("discord.js");
const commands_1 = require("./loaders/commands");
const events_1 = require("./loaders/events");
const buttons_1 = require("./loaders/buttons");
const selectMenus_1 = require("./loaders/selectMenus");
const deploy_1 = require("./loaders/deploy");
const index_1 = require("./util/config/index");
const intents = [
    discord_js_1.GatewayIntentBits.Guilds,
    discord_js_1.GatewayIntentBits.GuildMessages,
    discord_js_1.GatewayIntentBits.GuildVoiceStates,
    discord_js_1.GatewayIntentBits.GuildMessageReactions,
    // TODO: Add GatewayIntentBits.MessageContent after Discord approves privileged intents
];
// Privileged intent — opt-in via ENABLE_GUILD_MEMBERS_INTENT=true once enabled in the Developer Portal.
// Powers welcome/goodbye/boost/milestone notifications and full member-list fetches.
if (index_1.GUILD_MEMBERS_INTENT) {
    intents.push(discord_js_1.GatewayIntentBits.GuildMembers);
}
const client = new discord_js_1.Client({
    intents,
    // Never ping @everyone/@here or roles from bot output unless a call site opts in explicitly
    // (e.g. the audit alert role). User mentions still notify. Prevents user-supplied text
    // (voice names, confessions, replies) from mass-pinging a server.
    allowedMentions: { parse: ["users"] },
});
async function initializeClient() {
    const commands = await (0, commands_1.loadCommands)(client);
    await (0, events_1.loadEvents)(client);
    await (0, buttons_1.loadButtons)(client);
    await (0, selectMenus_1.loadSelectMenus)(client);
    (0, deploy_1.deployCommands)(commands).catch(console.error);
}
exports.default = client;
