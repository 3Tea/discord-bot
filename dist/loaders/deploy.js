"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.deployCommands = deployCommands;
const node_crypto_1 = require("node:crypto");
const discord_js_1 = require("discord.js");
const redis_1 = __importDefault(require("../connector/redis"));
const index_1 = require("../util/config/index");
// Give the Redis client a moment to finish connecting at startup so the stored hash is read from Redis
// rather than the empty in-memory fallback. Deployment is fire-and-forget, so this never delays login.
const REDIS_SETTLE_MS = 3_000;
function hashCommands(commands) {
    return (0, node_crypto_1.createHash)("sha256").update(JSON.stringify(commands)).digest("hex");
}
async function deployCommands(commands) {
    if (!index_1.DISCORD_TOKEN) {
        throw new Error("DISCORD_TOKEN environment variable is required");
    }
    if (!index_1.APPLICATION_ID) {
        console.warn("[WARNING] APPLICATION_ID is not set — skipping command deployment.");
        return;
    }
    const isDev = process.env.NODE_ENV === "development";
    if (isDev && !index_1.GUILD_ID) {
        console.warn("[WARNING] GUILD_ID is not set in development mode — skipping command deployment.");
        return;
    }
    // Command registration is rate-limited by Discord: only PUT when the payload actually changed.
    const scope = isDev ? `guild:${index_1.GUILD_ID}` : "global";
    const hashKey = `deploy:commands:${index_1.APPLICATION_ID}:${scope}`;
    const hash = hashCommands(commands);
    const force = process.env.FORCE_DEPLOY_COMMANDS === "true";
    if (!force) {
        await new Promise((resolve) => setTimeout(resolve, REDIS_SETTLE_MS));
        const storedHash = await redis_1.default.getKey(hashKey);
        if (storedHash === hash) {
            console.log(`Commands unchanged (${commands.length}, ${scope}) — skipping deployment.`);
            return;
        }
    }
    const rest = new discord_js_1.REST().setToken(index_1.DISCORD_TOKEN);
    console.log(`Deploying ${commands.length} commands (${isDev ? "guild" : "global"})...`);
    const route = isDev
        ? discord_js_1.Routes.applicationGuildCommands(index_1.APPLICATION_ID, index_1.GUILD_ID)
        : discord_js_1.Routes.applicationCommands(index_1.APPLICATION_ID);
    const data = (await rest.put(route, { body: commands }));
    await redis_1.default.setKey(hashKey, hash);
    console.log(`Successfully deployed ${data.length} commands.`);
}
