"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const discord_js_1 = require("discord.js");
const logger_mixed_1 = require("../util/log/logger.mixed");
// Without an "error" listener, an emitted client error is thrown by EventEmitter and crashes the process.
exports.default = {
    name: discord_js_1.Events.Error,
    once: false,
    execute(error) {
        logger_mixed_1.logger.error(`[client] ${error.stack ?? error.message}`);
    },
};
