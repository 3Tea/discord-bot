import Redis from "ioredis";
import NodeCache from "node-cache";

import { REDIS } from "../../util/config/index";
import { logger } from "../../util/log/logger.mixed";

interface Options {
    monitor: boolean;
}

export class RedisService {
    private readonly client: Redis;
    private readonly fallback: NodeCache;
    private readonly ttl: number; // second
    private connected: boolean;
    private errorLogged: boolean;
    protected options: Options;
    /** Keys deleted while Redis was unreachable — replayed on reconnect so stale entries don't resurface. */
    private readonly pendingDeletes = new Set<string>();
    /** Fallback keys holding raw strings (setKey/setKeyNX) rather than JSON values (setJson). */
    private readonly rawFallbackKeys = new Set<string>();

    constructor(options?: Options) {
        this.options = options ?? { monitor: false };
        this.ttl = 120;
        this.connected = false;
        this.errorLogged = false;
        this.fallback = new NodeCache({ stdTTL: this.ttl, checkperiod: 60 });
        this.fallback.on("expired", (key: string) => this.rawFallbackKeys.delete(key));
        this.fallback.on("del", (key: string) => this.rawFallbackKeys.delete(key));

        this.client = new Redis(REDIS.REDIS_URL, {
            // Keep reconnecting forever with capped backoff — never give up (returning null would
            // strand the process on the in-memory fallback until restart, dropping every cooldown).
            retryStrategy(times) {
                return Math.min(times * 200, 5000);
            },
            maxRetriesPerRequest: 3,
            enableOfflineQueue: false,
            lazyConnect: false,
        });

        this.client.on("error", (err: Error) => {
            if (!this.errorLogged) {
                logger.warn(`Redis unavailable: ${err.message} — fallback to in-memory cache`);
                this.errorLogged = true;
            }
            this.connected = false;
        });
        this.client.on("end", () => {
            this.connected = false;
        });
        this.client.on("connect", () => {
            this.errorLogged = false;
            logger.info(`Redis connected: ${this.client.options.host}:${this.client.options.port}`);
        });
        this.client.on("ready", () => {
            this.connected = true;
            logger.info("Redis ready — using Redis as cache backend");
            this.reconcileAfterOutage().catch((error: unknown) => {
                logger.warn(`Redis reconcile failed: ${error instanceof Error ? error.message : String(error)}`);
            });

            if (this.options?.monitor) {
                this.client
                    .monitor()
                    .then((monitor) => {
                        monitor.on("monitor", (time: number, args: string[], source: string, database: string) => {
                            logger.debug(time, args, source, database);
                        });
                    })
                    .catch(() => {
                        // silently ignore — monitor is optional
                    });
            }
        });
    }

    /**
     * After Redis comes back, carry over what happened on the in-memory fallback during the outage:
     * replay deletes (so invalidated caches/blocks don't resurface) and copy still-live keys with
     * SET NX + remaining TTL (so cooldowns, locks and claim markers survive). NX never overwrites a
     * newer value written to Redis since reconnecting. The fallback is cleared afterwards.
     */
    private async reconcileAfterOutage(): Promise<void> {
        const deletes = [...this.pendingDeletes];
        const keys = this.fallback.keys();
        if (deletes.length === 0 && keys.length === 0) return;

        const pipeline = this.client.pipeline();
        if (deletes.length > 0) pipeline.del(...deletes);
        let migrated = 0;
        for (const key of keys) {
            if (this.queueFallbackEntry(pipeline, key)) migrated++;
        }
        await pipeline.exec();

        this.pendingDeletes.clear();
        this.fallback.flushAll();
        this.rawFallbackKeys.clear();
        logger.info(
            `Redis reconciled after outage: ${deletes.length} delete(s) replayed, ${migrated} key(s) carried over`
        );
    }

    /** Queue one live fallback entry for Redis. Returns false when it expired or can't be carried over. */
    private queueFallbackEntry(pipeline: ReturnType<Redis["pipeline"]>, key: string): boolean {
        const value: unknown = this.fallback.get(key);
        const expiresAt = this.fallback.getTtl(key); // epoch ms, 0 = no expiry
        if (value === undefined || expiresAt === undefined) return false;
        const ttl = expiresAt === 0 ? 0 : Math.ceil((expiresAt - Date.now()) / 1000);
        if (expiresAt !== 0 && ttl <= 0) return false;

        if (value instanceof Set) {
            const members = [...(value as Set<string>)];
            if (members.length > 0) pipeline.sadd(key, ...members);
            return members.length > 0;
        }
        const serialized = this.rawFallbackKeys.has(key) && typeof value === "string" ? value : JSON.stringify(value);
        if (ttl > 0) pipeline.set(key, serialized, "EX", ttl, "NX");
        else pipeline.set(key, serialized, "NX");
        return true;
    }

    async setJson(key: string, value: unknown, time?: number): Promise<string | null> {
        const ttl = time || this.ttl;

        if (this.connected) {
            try {
                const serialized = JSON.stringify(value);
                return await this.client.set(key, serialized, "EX", ttl);
            } catch {
                // fall through to in-memory
            }
        }

        this.rawFallbackKeys.delete(key);
        this.fallback.set(key, value, ttl);
        return "OK";
    }

    async getJson<T = unknown>(key: string): Promise<T | null> {
        if (this.connected) {
            try {
                const data = await this.client.get(key);
                if (data) return JSON.parse(data) as T;
                return null;
            } catch {
                // fall through to in-memory
            }
        }

        return (this.fallback.get(key) as T | undefined) ?? null;
    }

    async deleteKey(key: string): Promise<number> {
        if (this.connected) {
            try {
                return await this.client.del(key);
            } catch {
                // fall through to in-memory
            }
        }

        this.pendingDeletes.add(key);
        return this.fallback.del(key);
    }

    async flushdb(): Promise<string | null> {
        if (this.connected) {
            try {
                return await this.client.flushdb();
            } catch {
                // fall through to in-memory
            }
        }

        this.fallback.flushAll();
        return "OK";
    }

    async ttlKey(key: string): Promise<number> {
        if (this.connected) {
            try {
                return await this.client.ttl(key);
            } catch {
                // fall through to in-memory
            }
        }

        const expireTs = this.fallback.getTtl(key);
        if (!expireTs) return -2;
        return Math.max(0, Math.round((expireTs - Date.now()) / 1000));
    }

    async setKey(key: string, value: string, ttl?: number): Promise<string | null> {
        if (this.connected) {
            try {
                if (ttl) {
                    return await this.client.set(key, value, "EX", ttl);
                }
                return await this.client.set(key, value);
            } catch {
                // fall through to in-memory
            }
        }

        this.rawFallbackKeys.add(key);
        this.fallback.set(key, value, ttl || 0);
        return "OK";
    }

    /**
     * Set key only if it does not already exist (atomic check-and-set).
     * Returns true if the key was set, false if it already existed.
     */
    async setKeyNX(key: string, value: string, ttl: number): Promise<boolean> {
        if (this.connected) {
            try {
                const result = await this.client.set(key, value, "EX", ttl, "NX");
                return result === "OK";
            } catch {
                // Fail closed: while Redis is the source of truth, a transient error must not
                // grant a lock/cooldown from the (empty) in-memory cache.
                return false;
            }
        }

        if (this.fallback.has(key)) {
            return false;
        }
        this.rawFallbackKeys.add(key);
        this.fallback.set(key, value, ttl);
        return true;
    }

    async incrKey(key: string, ttl?: number): Promise<number> {
        if (this.connected) {
            try {
                const val = await this.client.incr(key);
                if (ttl && val === 1) {
                    try {
                        await this.client.expire(key, ttl);
                    } catch {
                        await this.client.del(key).catch(() => {});
                    }
                }
                return val;
            } catch {
                // fall through to in-memory
            }
        }
        const current = (this.fallback.get<number>(key) ?? 0) + 1;
        this.fallback.set(key, current, ttl ?? this.ttl);
        return current;
    }

    /** Atomically add `amount` to an integer counter, refreshing its TTL. Returns the new value. */
    async incrByKey(key: string, amount: number, ttl?: number): Promise<number> {
        if (this.connected) {
            try {
                const val = await this.client.incrby(key, amount);
                if (ttl) await this.client.expire(key, ttl).catch(() => 0);
                return val;
            } catch {
                // fall through to in-memory
            }
        }
        const current = (this.fallback.get<number>(key) ?? 0) + amount;
        this.fallback.set(key, current, ttl ?? this.ttl);
        return current;
    }

    async getKey(key: string): Promise<string | null> {
        if (this.connected) {
            try {
                return await this.client.get(key);
            } catch {
                // fall through to in-memory
            }
        }

        return (this.fallback.get(key) as string) ?? null;
    }

    async addToSet(key: string, ...members: string[]): Promise<number> {
        if (this.connected) {
            try {
                return await this.client.sadd(key, ...members);
            } catch {
                // fall through to in-memory
            }
        }

        const existing: Set<string> = this.fallback.get(key) || new Set();
        members.forEach((m) => existing.add(m));
        this.fallback.set(key, existing, 0);
        return members.length;
    }

    async removeFromSet(key: string, ...members: string[]): Promise<number> {
        if (this.connected) {
            try {
                return await this.client.srem(key, ...members);
            } catch {
                // fall through to in-memory
            }
        }

        const existing: Set<string> = this.fallback.get(key) || new Set();
        members.forEach((m) => existing.delete(m));
        this.fallback.set(key, existing, 0);
        return members.length;
    }

    async getSetMembers(key: string): Promise<string[]> {
        if (this.connected) {
            try {
                return await this.client.smembers(key);
            } catch {
                // fall through to in-memory
            }
        }

        const existing: Set<string> = this.fallback.get(key) || new Set();
        return [...existing];
    }
}

export default new RedisService({ monitor: process.env.NODE_ENV === "development" });
