import { createHash } from "node:crypto";
import { REST, Routes } from "discord.js";

import redis from "../connector/redis";
import { APPLICATION_ID, DISCORD_TOKEN, GUILD_ID } from "../util/config/index";

// Give the Redis client a moment to finish connecting at startup so the stored hash is read from Redis
// rather than the empty in-memory fallback. Deployment is fire-and-forget, so this never delays login.
const REDIS_SETTLE_MS = 3_000;

function hashCommands(commands: object[]): string {
    return createHash("sha256").update(JSON.stringify(commands)).digest("hex");
}

export async function deployCommands(commands: object[]): Promise<void> {
    if (!DISCORD_TOKEN) {
        throw new Error("DISCORD_TOKEN environment variable is required");
    }

    if (!APPLICATION_ID) {
        console.warn("[WARNING] APPLICATION_ID is not set — skipping command deployment.");
        return;
    }

    const isDev = process.env.NODE_ENV === "development";

    if (isDev && !GUILD_ID) {
        console.warn("[WARNING] GUILD_ID is not set in development mode — skipping command deployment.");
        return;
    }

    // Command registration is rate-limited by Discord: only PUT when the payload actually changed.
    const scope = isDev ? `guild:${GUILD_ID}` : "global";
    const hashKey = `deploy:commands:${APPLICATION_ID}:${scope}`;
    const hash = hashCommands(commands);
    const force = process.env.FORCE_DEPLOY_COMMANDS === "true";

    if (!force) {
        await new Promise((resolve) => setTimeout(resolve, REDIS_SETTLE_MS));
        const storedHash = await redis.getKey(hashKey);
        if (storedHash === hash) {
            console.log(`Commands unchanged (${commands.length}, ${scope}) — skipping deployment.`);
            return;
        }
    }

    const rest = new REST().setToken(DISCORD_TOKEN);

    console.log(`Deploying ${commands.length} commands (${isDev ? "guild" : "global"})...`);

    const route = isDev
        ? Routes.applicationGuildCommands(APPLICATION_ID, GUILD_ID)
        : Routes.applicationCommands(APPLICATION_ID);

    const data = (await rest.put(route, { body: commands })) as unknown[];

    await redis.setKey(hashKey, hash);

    console.log(`Successfully deployed ${data.length} commands.`);
}
