import { Client } from "discord.js";
import fs from "node:fs";
import path from "node:path";

import { logger } from "../util/log/logger.mixed";

export async function loadEvents(client: Client): Promise<void> {
    const eventsPath = path.join(__dirname, "../events");
    const files = fs.readdirSync(eventsPath);

    for (const file of files) {
        const filePath = path.join(eventsPath, file);
        const event = await import(filePath);
        const { name, once } = event.default as { name: string; once?: boolean };

        // Event handlers are async; a rejection would otherwise surface as an unhandled rejection
        // with no hint of which event produced it.
        const handler = (...args: unknown[]): void => {
            Promise.resolve()
                .then(() => event.default.execute(...args))
                .catch((error: unknown) => {
                    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
                    logger.error(`[event:${name}] ${message}`);
                });
        };

        if (once) {
            client.once(name, handler);
        } else {
            client.on(name, handler);
        }
    }

    console.log(`Loaded ${files.length} events.`);
}
