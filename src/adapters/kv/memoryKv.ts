import type { KeyValueStore, KvPutOptions } from '../../types/index.js';

// setTimeout delays above 2^31-1 ms overflow and fire immediately,
// so long TTLs (e.g. the 30-day config default) must re-arm instead.
const MAX_TIMEOUT_MS = 0x7fffffff;

interface ExpirationEntry {
    timeoutId: ReturnType<typeof setTimeout>;
    expireAt: number;
}

export class MemoryKVAdapter implements KeyValueStore {
    store: Map<string, string>;
    expirations: Map<string, ExpirationEntry>;

    constructor() {
        this.store = new Map();
        this.expirations = new Map();
    }

    async get(key: string) {
        if (this.isExpired(key)) {
            this.store.delete(key);
            this.clearExpiration(key);
            return null;
        }
        return this.store.get(key) ?? null;
    }

    async put(key: string, value: string, options: KvPutOptions = {}) {
        this.store.set(key, value);
        if (options.expirationTtl) {
            this.scheduleExpiration(key, options.expirationTtl);
        } else {
            this.clearExpiration(key);
        }
    }

    async delete(key: string) {
        this.store.delete(key);
        this.clearExpiration(key);
    }

    scheduleExpiration(key: string, ttlSeconds: number) {
        this.clearExpiration(key);
        const expireAt = Date.now() + ttlSeconds * 1000;
        const arm = () => {
            const remaining = expireAt - Date.now();
            if (remaining <= 0) {
                this.store.delete(key);
                this.expirations.delete(key);
                return;
            }
            this.expirations.set(key, { timeoutId: setTimeout(arm, Math.min(remaining, MAX_TIMEOUT_MS)), expireAt });
        };
        arm();
    }

    clearExpiration(key: string) {
        const entry = this.expirations.get(key);
        if (entry) {
            clearTimeout(entry.timeoutId);
            this.expirations.delete(key);
        }
    }

    isExpired(key: string) {
        const entry = this.expirations.get(key);
        return entry ? Date.now() >= entry.expireAt : false;
    }
}
