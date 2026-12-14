import mongoose from "mongoose";

import { MONGO } from "../../util/config/index";
import { logger } from "../../util/log/logger.mixed";

const maskedUrl = MONGO.DB_URL.replace(/:\/\/[^@]+@/, "://*****@");

let listenersAttached = false;

function attachConnectionListeners(): void {
    if (listenersAttached) return;
    listenersAttached = true;

    mongoose.connection.on("disconnected", () => {
        logger.warn(`[ Database =>] Disconnected from ${maskedUrl} — driver will retry`);
    });
    mongoose.connection.on("reconnected", () => {
        logger.info(`[ Database =>] Reconnected to ${maskedUrl}`);
    });
    mongoose.connection.on("error", (err: Error) => {
        logger.error(`[ Database =>] Connection error: ${err.message}`);
    });
}

/**
 * Connect to MongoDB and resolve only once the initial connection succeeds.
 * Throws on failure so the caller can exit and let the process manager restart the bot,
 * instead of running with every query buffered until it times out.
 */
export async function connectMongo(): Promise<void> {
    attachConnectionListeners();
    try {
        await mongoose.connect(MONGO.DB_URL, {
            autoCreate: true,
            autoIndex: true,
            connectTimeoutMS: 7 * 1000,
            serverSelectionTimeoutMS: 15 * 1000,
            socketTimeoutMS: 90000,
            maxPoolSize: 15,
        });
        logger.debug(`[ Database =>] Connection to the database successful. ${maskedUrl}`);
    } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error";
        logger.error(`[ Database =>] The connection to the database failed: ${message}. = ${maskedUrl}`);
        throw error;
    }
}
