import type { ProxyNode } from '../types/index.js';

export interface NormalizedNode {
    name: string;
    country: string;
    nodeKey: string;
    matchIndex: string;
    proxy: ProxyNode;
}

export interface HangarSourceOperator {
    op: 'filter_exclude' | 'filter_include' | 'regex_replace' | 'region_badge' | 'rename_template' | 'sort' | 'dedupe' | 'remove_flag';
    enabled?: boolean;
    pattern?: string;
    replacement?: string;
    template?: string;
    field?: string;
    order?: 'asc' | 'desc';
    value?: string;
}

export interface PolicyTemplateRecord {
    id: number;
    name: string;
    desc: string | null;
    is_default: number;
    base_preset: string;
    selected_rules_json: string | null;
    group_by_country: number;
    auto_select: number;
    custom_rules_json: string;
    version: number;
    updated_at: number;
}

export interface AppSettings {
    default_format: OutputFormat;
    default_refresh_minutes: number;
    default_template_id: number | null;
}

export interface PolicyTemplateInput {
    name: string;
    desc?: string | null;
    is_default?: boolean;
    base_preset?: string;
    selected_rules_json?: string | null;
    group_by_country?: boolean;
    auto_select?: boolean;
    custom_rules_json?: string;
    version?: number;
}

export type OutputFormat = 'clash' | 'singbox' | 'surge' | 'v2ray';

export interface HangarEnv {
    DB?: D1DatabaseLike;
    ASSETS?: { fetch(request: Request): Promise<Response> };
    ADMIN_PASSWORD?: string;
    SESSION_SECRET?: string;
    ENCRYPTION_KEY?: string;
    ENCRYPTION_KEY_PREV?: string;
    CRON_BATCH_LIMIT?: string;
    [key: string]: unknown;
}

export interface D1Result<T = Record<string, unknown>> {
    results: T[];
    success: boolean;
    meta?: Record<string, unknown>;
}

export interface D1PreparedStatement {
    bind(...values: unknown[]): D1PreparedStatement;
    first<T = Record<string, unknown>>(): Promise<T | null>;
    all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
    run(): Promise<D1Result>;
}

export interface D1DatabaseLike {
    prepare(query: string): D1PreparedStatement;
    batch(statements: D1PreparedStatement[]): Promise<D1Result[]>;
}

export interface TrafficInfo {
    upload?: number;
    download?: number;
    total?: number;
    expire?: number;
    raw?: string;
}
