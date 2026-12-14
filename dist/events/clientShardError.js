"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const discord_js_1 = require("discord.js");
const logger_mixed_1 = require("../util/log/logger.mixed");
// Gateway connection errors — discord.js reconnects on its own; log so outages are visible.
exports.default = {
    name: discord_js_1.Events.ShardError,
    once: false,
    execute(error, shardId) {
        logger_mixed_1.logger.error(`[shard ${shardId}] ${error.stack ?? error.message}`);
    },
};
