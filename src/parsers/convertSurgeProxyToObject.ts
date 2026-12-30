import type { ProxyNode, TlsConfig, TransportConfig } from '../types/index.js';

function truthy(value: unknown): boolean {
    if (value === true || value === 1) return true;
    return typeof value === 'string' && ['true', '1', 'yes'].includes(value.toLowerCase());
}

function alpnOf(params: Record<string, string>): string[] | undefined {
    return params.alpn ? params.alpn.split(',').map(item => item.trim()).filter(Boolean) : undefined;
}

function tlsOf(params: Record<string, string>, required = true): TlsConfig | undefined {
    if (!required && !truthy(params.tls)) return undefined;
    return { enabled: true, server_name: params.sni || params['server-name'] || params.server, insecure: truthy(params['skip-cert-verify']), ...(alpnOf(params) ? { alpn: alpnOf(params) } : {}) };
}

function transportOf(params: Record<string, string>): TransportConfig | undefined {
    const path = params['ws-path'] || params.path;
    if (truthy(params.ws) || path) return { type: 'ws', path, ...(params['ws-headers'] ? { headers: { host: params['ws-headers'] } } : {}) };
    return undefined;
}

export function convertSurgeProxyToObject(line: string | null | undefined): ProxyNode | null {
    if (!line || typeof line !== 'string') return null;
    const text = line.trim();
    if (!text || text.startsWith('#') || text.startsWith(';')) return null;
    const eq = text.indexOf('=');
    if (eq < 0) return null;
    const tag = text.slice(0, eq).trim();
    const parts = text.slice(eq + 1).split(',').map(part => part.trim());
    if (parts.length < 3) return null;
    const type = parts[0].toLowerCase();
    const server = parts[1];
    const port = Number.parseInt(parts[2], 10);
    if (!server || !Number.isFinite(port)) return null;
    const params: Record<string, string> = { server };
    for (const item of parts.slice(3)) {
        const index = item.indexOf('=');
        if (index > 0) params[item.slice(0, index).trim()] = item.slice(index + 1).trim();
    }
    const common = { tag, server, server_port: port, network: 'tcp', tcp_fast_open: truthy(params.tfo || params['tcp-fast-open']) };
    if (type === 'ss' || type === 'shadowsocks') return { ...common, type: 'shadowsocks', method: params['encrypt-method'] || params.method || params.cipher, password: params.password };
    if (type === 'vmess') return { ...common, type: 'vmess', uuid: params.username || params.uuid, alter_id: Number.parseInt(params.alterId || '0', 10) || 0, security: params.cipher || params.security || 'auto', tls: tlsOf(params, false), transport: transportOf(params) };
    if (type === 'trojan') return { ...common, type: 'trojan', password: params.password, tls: tlsOf(params), transport: transportOf(params) };
    if (type === 'tuic') return { ...common, type: 'tuic', uuid: params.uuid, password: params.password, congestion_control: params['congestion-controller'] || params.congestion_control, udp_relay_mode: params['udp-relay-mode'], tls: tlsOf(params) };
    if (type === 'hysteria2' || type === 'hy2') return { ...common, type: 'hysteria2', password: params.password, tls: tlsOf(params), ...(params['obfs-password'] ? { obfs: { type: params.obfs || 'salamander', password: params['obfs-password'] } } : {}) };
    return null;
}
