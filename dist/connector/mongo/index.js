"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.connectMongo = connectMongo;
const mongoose_1 = __importDefault(require("mongoose"));
const index_1 = require("../../util/config/index");
const logger_mixed_1 = require("../../util/log/logger.mixed");
const maskedUrl = index_1.MONGO.DB_URL.replace(/:\/\/[^@]+@/, "://*****@");
let listenersAttached = false;
function attachConnectionListeners() {
    if (listenersAttached)
        return;
    listenersAttached = true;
    mongoose_1.default.connection.on("disconnected", () => {
        logger_mixed_1.logger.warn(`[ Database =>] Disconnected from ${maskedUrl} — driver will retry`);
    });
    mongoose_1.default.connection.on("reconnected", () => {
        logger_mixed_1.logger.info(`[ Database =>] Reconnected to ${maskedUrl}`);
    });
    mongoose_1.default.connection.on("error", (err) => {
        logger_mixed_1.logger.error(`[ Database =>] Connection error: ${err.message}`);
    });
}
/**
 * Connect to MongoDB and resolve only once the initial connection succeeds.
 * Throws on failure so the caller can exit and let the process manager restart the bot,
 * instead of running with every query buffered until it times out.
 */
async function connectMongo() {
    attachConnectionListeners();
    try {
        await mongoose_1.default.connect(index_1.MONGO.DB_URL, {
            autoCreate: true,
            autoIndex: true,
            connectTimeoutMS: 7 * 1000,
            serverSelectionTimeoutMS: 15 * 1000,
            socketTimeoutMS: 90000,
            maxPoolSize: 15,
        });
        logger_mixed_1.logger.debug(`[ Database =>] Connection to the database successful. ${maskedUrl}`);
    }
    catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error";
        logger_mixed_1.logger.error(`[ Database =>] The connection to the database failed: ${message}. = ${maskedUrl}`);
        throw error;
    }
}
