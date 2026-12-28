import type {
    AssetFetcher,
    KeyValueStore,
    NormalizedRuntime,
    RuntimeBindings,
    RuntimeConfig
} from '../types/index.js';

export type {
    AssetFetcher,
    KeyValueStore,
    NormalizedRuntime,
    RuntimeBindings,
    RuntimeConfig
} from '../types/index.js';

const DEFAULTS: Required<Pick<RuntimeConfig, 'configTtlSeconds'>> = {
    configTtlSeconds: 60 * 60 * 24 * 30
};

export function normalizeRuntime(runtime: RuntimeBindings = {}): NormalizedRuntime {
    return {
        kv: runtime.kv ?? null,
        assetFetcher: runtime.assetFetcher ?? null,
        logger: runtime.logger ?? console,
        config: {
            configTtlSeconds: runtime.config?.configTtlSeconds ?? DEFAULTS.configTtlSeconds,
            shortLinkTtlSeconds: runtime.config?.shortLinkTtlSeconds ?? null
        }
    };
}
