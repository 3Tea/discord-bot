import { Events } from "discord.js";
import { logger } from "../util/log/logger.mixed";

// Without an "error" listener, an emitted client error is thrown by EventEmitter and crashes the process.
export default {
    name: Events.Error,
    once: false,
    execute(error: Error) {
        logger.error(`[client] ${error.stack ?? error.message}`);
    },
};
