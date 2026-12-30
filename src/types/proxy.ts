export interface TlsRealityConfig {
    enabled?: boolean;
    public_key?: string;
    short_id?: string;
    support_x25519mlkem768?: boolean;
    [key: string]: any;
}

export interface TlsUtlsConfig {
    enabled?: boolean;
    fingerprint?: string;
    [key: string]: any;
}

export interface TlsConfig {
    enabled?: boolean;
    server_name?: string;
    insecure?: boolean;
    alpn?: string[];
    disable_sni?: boolean;
    utls?: TlsUtlsConfig;
    reality?: TlsRealityConfig;
    [key: string]: any;
}

export interface TransportConfig {
    type?: string;
    headers?: Record<string, string | string[]>;
    path?: string | string[];
    host?: string | string[];
    service_name?: string;
    mode?: string;
    method?: string;
    [key: string]: any;
}

export interface ProxyNode {
    tag?: string;
    name?: string;
    type?: string;
    server?: string | null;
    server_port?: number | null;
    port?: number | string;
    udp?: boolean;
    tls?: TlsConfig;
    transport?: TransportConfig;
    plugin?: string;
    plugin_opts?: Record<string, any>;
    alpn?: string[];
    [key: string]: any;
}

export interface ClashProxy {
    name: string;
    type?: string;
    server?: string;
    port?: number | string;
    [key: string]: any;
}

export type SurgeProxy = string;
export type SingboxOutbound = ProxyNode;
