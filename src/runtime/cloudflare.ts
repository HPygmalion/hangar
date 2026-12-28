import { CloudflareKVAdapter } from '../adapters/kv/cloudflareKv.js';
import type { CloudflareBindings, RuntimeBindings } from '../types/index.js';

export function createCloudflareRuntime(env: CloudflareBindings = {}): RuntimeBindings {
    return {
        kv: env?.SUBLINK_KV ? new CloudflareKVAdapter(env.SUBLINK_KV) : null,
        assetFetcher: env?.ASSETS ? (request: Request) => env.ASSETS!.fetch(request) : null,
        logger: console,
        config: {}
    };
}
