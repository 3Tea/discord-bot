import { Events } from "discord.js";
import { logger } from "../util/log/logger.mixed";

export default {
    name: Events.Warn,
    once: false,
    execute(message: string) {
        logger.warn(`[client] ${message}`);
    },
};
