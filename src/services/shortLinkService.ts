import { generateWebPath } from '../utils.js';
import { MissingDependencyError } from './errors.js';
import type { KeyValueStore } from '../types/index.js';

export class ShortLinkService {
    kv: KeyValueStore | null;
    options: { shortLinkTtlSeconds?: number | null };

    constructor(kv: KeyValueStore | null, options: { shortLinkTtlSeconds?: number | null } = {}) {
        this.kv = kv;
        this.options = options;
    }

    ensureKv(): KeyValueStore {
        if (!this.kv) {
            throw new MissingDependencyError('Short link service requires a KV store');
        }
        return this.kv;
    }

    async createShortLink(queryString: string, providedCode?: string | null) {
        const kv = this.ensureKv();
        const shortCode = providedCode || generateWebPath();
        const ttl = this.options.shortLinkTtlSeconds;
        const putOptions = ttl ? { expirationTtl: ttl } : undefined;
        await kv.put(shortCode, queryString, putOptions);
        return shortCode;
    }

    async resolveShortCode(code: string) {
        const kv = this.ensureKv();
        return kv.get(code);
    }
}
