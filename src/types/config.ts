import type { ClashProxy, ProxyNode, SingboxOutbound } from './proxy.js';

export type MutableConfig = Record<string, any>;

export interface ClashProxyGroup {
    name: string;
    type?: string;
    proxies?: string[];
    use?: string[];
    filter?: string;
    url?: string;
    interval?: number;
    lazy?: boolean;
    [key: string]: any;
}

export interface ClashRuleProvider {
    type: string;
    format: string;
    behavior: string;
    url: string;
    path: string;
    interval: number;
    [key: string]: any;
}

export interface ClashConfig extends MutableConfig {
    proxies?: ClashProxy[];
    'proxy-groups'?: ClashProxyGroup[];
    'proxy-providers'?: Record<string, MutableConfig>;
    'rule-providers'?: Record<string, ClashRuleProvider>;
    rules?: string[];
}

export interface SingboxConfig extends MutableConfig {
    outbounds?: SingboxOutbound[];
    route?: MutableConfig;
    dns?: MutableConfig;
    experimental?: MutableConfig;
}

export type SurgeConfig = MutableConfig;
export type SubscriptionFormat = 'clash' | 'singbox' | 'surge' | 'unknown';
export type ParsedConfigType = 'yamlConfig' | 'singboxConfig' | 'surgeConfig';

export interface ParsedSubscriptionConfig {
    type: ParsedConfigType;
    proxies: ProxyNode[];
    config: MutableConfig | null;
}

export type ParsedSubscriptionContent = ParsedSubscriptionConfig | string[] | null;

export interface ProviderDescriptor {
    name: string;
    url: string;
}

export interface FetchSubscriptionResult {
    content: string;
    format: SubscriptionFormat;
    url: string;
    subscriptionUserinfo?: string;
}

export interface NativeSingboxSource {
    directTags: Set<string>;
    proxyTags: Map<string | undefined, string | undefined>;
}
