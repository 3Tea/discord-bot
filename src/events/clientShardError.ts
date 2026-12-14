import { Events } from "discord.js";
import { logger } from "../util/log/logger.mixed";

// Gateway connection errors — discord.js reconnects on its own; log so outages are visible.
export default {
    name: Events.ShardError,
    once: false,
    execute(error: Error, shardId: number) {
        logger.error(`[shard ${shardId}] ${error.stack ?? error.message}`);
    },
};
