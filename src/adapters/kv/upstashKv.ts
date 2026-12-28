import type { KeyValueStore, KvPutOptions } from '../../types/index.js';

interface UpstashResponse {
    error?: unknown;
    result?: unknown;
}

export class UpstashKVAdapter implements KeyValueStore {
    url: string;
    token: string;

    constructor({ url, token }: { url?: string; token?: string }) {
        if (!url || !token) {
            throw new Error('Upstash KV adapter requires KV_REST_API_URL and KV_REST_API_TOKEN');
        }
        this.url = url.replace(/\/$/, '');
        this.token = token;
    }

    async get(key: string) {
        const result = await this.execute(['GET', key]) as string | null | undefined;
        return result ?? null;
    }

    async put(key: string, value: string, options: KvPutOptions = {}) {
        const command = ['SET', key, value];
        if (options.expirationTtl) {
            command.push('EX', String(Math.floor(options.expirationTtl)));
        }
        await this.execute(command);
    }

    async delete(key: string) {
        await this.execute(['DEL', key]);
    }

    async execute(command: string[]) {
        const response = await fetch(this.url, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${this.token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(command)
        });

        if (!response.ok) {
            throw new Error(`Upstash request failed with status ${response.status}`);
        }

        const payload = await response.json() as UpstashResponse;
        if (payload.error) {
            throw new Error(`Upstash error: ${payload.error}`);
        }
        return payload.result;
    }
}
