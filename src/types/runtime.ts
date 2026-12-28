export interface KvPutOptions {
    expirationTtl?: number;
}

export interface KeyValueStore {
    get(key: string): Promise<string | null>;
    put(key: string, value: string, options?: KvPutOptions): Promise<unknown>;
    delete(key: string): Promise<unknown>;
}

export type AssetFetcher = (request: Request) => Promise<Response>;
export interface RuntimeLogger {
    info(...args: unknown[]): void;
    warn(...args: unknown[]): void;
    error(...args: unknown[]): void;
    log?(...args: unknown[]): void;
}

export interface RuntimeConfig {
    configTtlSeconds?: number;
    shortLinkTtlSeconds?: number | null;
}

export interface RuntimeBindings {
    kv?: KeyValueStore | null;
    assetFetcher?: AssetFetcher | null;
    logger?: RuntimeLogger;
    config?: RuntimeConfig;
}

export interface NormalizedRuntimeConfig {
    configTtlSeconds: number;
    shortLinkTtlSeconds: number | null;
}

export interface NormalizedRuntime {
    kv: KeyValueStore | null;
    assetFetcher: AssetFetcher | null;
    logger: RuntimeLogger;
    config: NormalizedRuntimeConfig;
}

export type RuntimeEnv = Record<string, string | undefined>;

export interface CloudflareKVNamespace {
    get(key: string): Promise<string | null>;
    put(key: string, value: string, options?: KvPutOptions): Promise<unknown>;
    delete(key: string): Promise<unknown>;
}

export interface CloudflareAssets {
    fetch(request: Request): Promise<Response>;
}

export interface CloudflareBindings {
    SUBLINK_KV?: CloudflareKVNamespace;
    ASSETS?: CloudflareAssets;
    DB?: unknown;
    ADMIN_PASSWORD?: string;
    SESSION_SECRET?: string;
    ENCRYPTION_KEY?: string;
    ENCRYPTION_KEY_PREV?: string;
}
