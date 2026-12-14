"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
// src/bin/www.ts
const dotenv_1 = __importDefault(require("dotenv"));
const node_path_1 = __importDefault(require("node:path"));
const dotEnvConfigs = {
    path: node_path_1.default.resolve(process.cwd(), ".env"),
};
dotenv_1.default.config(dotEnvConfigs);
const validate_1 = require("../util/config/validate");
(0, validate_1.validateEnv)();
const index_1 = require("../util/i18n/index");
const logger_mixed_1 = require("../util/log/logger.mixed");
const SHUTDOWN_TIMEOUT_MS = 10_000;
function describeError(error) {
    if (error instanceof Error)
        return error.stack ?? error.message;
    return String(error);
}
async function main() {
    await (0, index_1.initI18n)();
    // Fail fast if the database is unreachable — running without it leaves every command hanging on
    // buffered queries. Exiting lets the process manager (pm2 / Docker) restart the bot.
    const { connectMongo } = await Promise.resolve().then(() => __importStar(require("../connector/mongo")));
    await connectMongo();
    const { initializeClient } = await Promise.resolve().then(() => __importStar(require("../client")));
    await initializeClient();
    const { login } = await Promise.resolve().then(() => __importStar(require("../bot")));
    await login();
    const { startGuildStatsAggregator } = await Promise.resolve().then(() => __importStar(require("../util/xp/guildStatsAggregator")));
    startGuildStatsAggregator();
    const { startVoiceXPWorker } = await Promise.resolve().then(() => __importStar(require("../events/voiceStateUpdate")));
    startVoiceXPWorker();
    const { startPremiumExpiry } = await Promise.resolve().then(() => __importStar(require("../services/premium/premiumExpiry")));
    startPremiumExpiry();
    const { CommandLogService } = await Promise.resolve().then(() => __importStar(require("../services/commandLog.service")));
    CommandLogService.startFlusher();
    const { startAuditSnapshotJob } = await Promise.resolve().then(() => __importStar(require("../util/audit/snapshotJob")));
    const { default: clientSingleton } = await Promise.resolve().then(() => __importStar(require("../client")));
    startAuditSnapshotJob(clientSingleton);
}
let shuttingDown = false;
// Graceful shutdown — flush pending command logs, disconnect DB, destroy client before exit.
// A hard timeout guarantees the process exits even if a flush or disconnect hangs.
async function shutdown(exitCode = 0) {
    if (shuttingDown)
        return;
    shuttingDown = true;
    const forceExit = setTimeout(() => {
        logger_mixed_1.logger.error(`[shutdown] Timed out after ${SHUTDOWN_TIMEOUT_MS}ms — forcing exit`);
        process.exit(exitCode || 1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();
    const step = async (label, fn) => {
        try {
            await fn();
        }
        catch (error) {
            logger_mixed_1.logger.error(`[shutdown] ${label} failed: ${describeError(error)}`);
        }
    };
    await step("command log flush", async () => {
        const { CommandLogService } = await Promise.resolve().then(() => __importStar(require("../services/commandLog.service")));
        await CommandLogService.flush();
    });
    await step("audit drain", async () => {
        const { AuditDispatcherService } = await Promise.resolve().then(() => __importStar(require("../services/audit/auditDispatcher.service")));
        await AuditDispatcherService.drain();
    });
    await step("audit snapshot job", async () => {
        const { stopAuditSnapshotJob } = await Promise.resolve().then(() => __importStar(require("../util/audit/snapshotJob")));
        stopAuditSnapshotJob();
    });
    await step("voice XP worker", async () => {
        const { stopVoiceXPWorker } = await Promise.resolve().then(() => __importStar(require("../events/voiceStateUpdate")));
        stopVoiceXPWorker();
    });
    await step("mongo disconnect", async () => {
        const mongoose = await Promise.resolve().then(() => __importStar(require("mongoose")));
        await mongoose.default.disconnect();
    });
    await step("client destroy", async () => {
        const { default: client } = await Promise.resolve().then(() => __importStar(require("../client")));
        await client.destroy();
    });
    clearTimeout(forceExit);
    process.exit(exitCode);
}
process.on("SIGINT", () => {
    shutdown(0).catch(() => process.exit(1));
});
process.on("SIGTERM", () => {
    shutdown(0).catch(() => process.exit(1));
});
// A stray rejected promise (e.g. a fire-and-forget Discord call) must not take the bot down.
process.on("unhandledRejection", (reason) => {
    logger_mixed_1.logger.error(`[unhandledRejection] ${describeError(reason)}`);
});
// After an uncaught exception the process state is unknown — log, clean up, and exit so it restarts.
process.on("uncaughtException", (error) => {
    logger_mixed_1.logger.error(`[uncaughtException] ${describeError(error)}`);
    shutdown(1).catch(() => process.exit(1));
});
main().catch((error) => {
    logger_mixed_1.logger.error(`[startup] Fatal: ${describeError(error)}`);
    shutdown(1).catch(() => process.exit(1));
});
