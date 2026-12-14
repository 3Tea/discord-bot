"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const discord_js_1 = require("discord.js");
const logger_mixed_1 = require("../util/log/logger.mixed");
exports.default = {
    name: discord_js_1.Events.Warn,
    once: false,
    execute(message) {
        logger_mixed_1.logger.warn(`[client] ${message}`);
    },
};
