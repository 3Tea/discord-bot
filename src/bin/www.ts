// src/bin/www.ts
import dotenv from "dotenv";
import path from "node:path";

const dotEnvConfigs = {
    path: path.resolve(process.cwd(), ".env"),
};
dotenv.config(dotEnvConfigs);

import { validateEnv } from "../util/config/validate";
validateEnv();

import { initI18n } from "../util/i18n/index";
import { logger } from "../util/log/logger.mixed";

const SHUTDOWN_TIMEOUT_MS = 10_000;

function describeError(error: unknown): string {
    if (error instanceof Error) return error.stack ?? error.message;
    return String(error);
}

async function main(): Promise<void> {
    await initI18n();

    // Fail fast if the database is unreachable — running without it leaves every command hanging on
    // buffered queries. Exiting lets the process manager (pm2 / Docker) restart the bot.
    const { connectMongo } = await import("../connector/mongo");
    await connectMongo();

    const { initializeClient } = await import("../client");
    await initializeClient();

    const { login } = await import("../bot");
    await login();

    const { startGuildStatsAggregator } = await import("../util/xp/guildStatsAggregator");
    startGuildStatsAggregator();

    const { startVoiceXPWorker } = await import("../events/voiceStateUpdate");
    startVoiceXPWorker();

    const { startPremiumExpiry } = await import("../services/premium/premiumExpiry");
    startPremiumExpiry();

    const { CommandLogService } = await import("../services/commandLog.service");
    CommandLogService.startFlusher();

    const { startAuditSnapshotJob } = await import("../util/audit/snapshotJob");
    const { default: clientSingleton } = await import("../client");
    startAuditSnapshotJob(clientSingleton);
}

let shuttingDown = false;

// Graceful shutdown — flush pending command logs, disconnect DB, destroy client before exit.
// A hard timeout guarantees the process exits even if a flush or disconnect hangs.
async function shutdown(exitCode = 0): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;

    const forceExit = setTimeout(() => {
        logger.error(`[shutdown] Timed out after ${SHUTDOWN_TIMEOUT_MS}ms — forcing exit`);
        process.exit(exitCode || 1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();

    const step = async (label: string, fn: () => Promise<void> | void): Promise<void> => {
        try {
            await fn();
        } catch (error) {
            logger.error(`[shutdown] ${label} failed: ${describeError(error)}`);
        }
    };

    await step("command log flush", async () => {
        const { CommandLogService } = await import("../services/commandLog.service");
        await CommandLogService.flush();
    });
    await step("audit drain", async () => {
        const { AuditDispatcherService } = await import("../services/audit/auditDispatcher.service");
        await AuditDispatcherService.drain();
    });
    await step("audit snapshot job", async () => {
        const { stopAuditSnapshotJob } = await import("../util/audit/snapshotJob");
        stopAuditSnapshotJob();
    });
    await step("voice XP worker", async () => {
        const { stopVoiceXPWorker } = await import("../events/voiceStateUpdate");
        stopVoiceXPWorker();
    });
    await step("mongo disconnect", async () => {
        const mongoose = await import("mongoose");
        await mongoose.default.disconnect();
    });
    await step("client destroy", async () => {
        const { default: client } = await import("../client");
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
    logger.error(`[unhandledRejection] ${describeError(reason)}`);
});

// After an uncaught exception the process state is unknown — log, clean up, and exit so it restarts.
process.on("uncaughtException", (error) => {
    logger.error(`[uncaughtException] ${describeError(error)}`);
    shutdown(1).catch(() => process.exit(1));
});

main().catch((error: unknown) => {
    logger.error(`[startup] Fatal: ${describeError(error)}`);
    shutdown(1).catch(() => process.exit(1));
});
