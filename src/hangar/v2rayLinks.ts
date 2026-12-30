import { encodeBase64 } from '../utils.js';
import type { ProxyNode } from '../types/index.js';

function hostOf(node: ProxyNode): string {
    return String(node.server ?? '');
}

/** URI authority host: bare IPv6 literals (parsers strip brackets) need them back. */
function authorityHost(node: ProxyNode): string {
    const host = hostOf(node);
    return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function portOf(node: ProxyNode): number {
    return Number(node.server_port ?? node.port ?? 443);
}

function nameOf(node: ProxyNode): string {
    return encodeURIComponent(String(node.tag ?? node.name ?? ''));
}

function firstValue(value: string | string[] | undefined): string | undefined {
    if (Array.isArray(value)) return value[0];
    return value;
}

function query(params: Array<[string, string | undefined]>): string {
    const search = new URLSearchParams();
    for (const [key, value] of params) if (value !== undefined && value !== '') search.set(key, value);
    const text = search.toString();
    return text ? `?${text}` : '';
}

type AnyNode = ProxyNode & Record<string, any>;

function fpOf(node: AnyNode): string | undefined {
    return node.tls?.utls?.fingerprint;
}

function alpnOf(node: AnyNode): string | undefined {
    const alpn = node.tls?.alpn ?? node.alpn;
    if (Array.isArray(alpn) && alpn.length > 0) return alpn.join(',');
    return typeof alpn === 'string' && alpn ? alpn : undefined;
}

function insecureOf(node: AnyNode): boolean {
    return node.tls?.insecure === true || node.insecure === true;
}

function sniOf(node: AnyNode): string | undefined {
    // server_name only — reality public keys are not SNI values.
    return node.tls?.server_name ?? node.server_name;
}

function b64url(text: string): string {
    return encodeBase64(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// SIP003 reserves these as separators inside the options string.
function escapeSip003(value: unknown): string {
    return String(value).replace(/[\\=;]/g, '\\$&');
}

function pluginParam(node: AnyNode): string | undefined {
    const plugin = typeof node.plugin === 'string' ? node.plugin : '';
    if (!plugin) return undefined;
    const raw = node.plugin_opts && typeof node.plugin_opts === 'object' && !Array.isArray(node.plugin_opts)
        ? node.plugin_opts as Record<string, unknown> : {};
    const entries = Object.entries(raw).filter(([, v]) => v !== undefined && v !== null && v !== '');
    // Parsers normalize simple-obfs/obfs-local to Clash name `obfs` with opts
    // {mode, host, path}; SIP002 clients expect the SIP003 spelling back.
    if (plugin === 'obfs' || plugin === 'obfs-local' || plugin === 'simple-obfs') {
        const parts = ['obfs-local'];
        const mode = raw.mode ?? raw.obfs;
        const host = raw.host ?? raw['obfs-host'];
        const uri = raw.path ?? raw['obfs-uri'];
        if (mode) parts.push(`obfs=${escapeSip003(mode)}`);
        if (host) parts.push(`obfs-host=${escapeSip003(host)}`);
        if (uri) parts.push(`obfs-uri=${escapeSip003(uri)}`);
        return parts.join(';');
    }
    // Boolean false omits the flag generally, except mux: sing-box treats
    // an omitted mux as mux=1 (on), so false must be spelled mux=0.
    const opts = entries
        .filter(([k, v]) => !(v === false && k !== 'mux'))
        .map(([k, v]) => (k === 'mux' && v === false ? 'mux=0' : v === true ? k : `${k}=${escapeSip003(v)}`))
        .join(';');
    return opts ? `${plugin};${opts}` : plugin;
}

export function proxyToShareLink(node: ProxyNode): string | null {
    const n = node as AnyNode;
    const server = authorityHost(n);
    const port = portOf(n);
    const name = `#${nameOf(n)}`;
    const sni = sniOf(n);
    const fp = fpOf(n);
    const alpn = alpnOf(n);
    switch (n.type) {
        case 'shadowsocks': {
            const method = String(n.method ?? 'aes-128-gcm');
            const password = String(n.password ?? '');
            const userinfo = b64url(`${method}:${password}`);
            const plugin = pluginParam(n);
            return `ss://${userinfo}@${server}:${port}${query([['plugin', plugin]])}${name}`;
        }
        case 'vmess': {
            const payload: Record<string, string> = {
                v: '2', ps: String(n.tag ?? ''), add: hostOf(n), port: String(port),
                id: String(n.uuid ?? ''), aid: String(n.alter_id ?? 0),
                scy: String(n.security ?? 'auto'), net: n.transport?.type ?? n.network ?? 'tcp',
                type: 'none',
                host: firstValue(n.transport?.headers?.host) ?? '',
                path: Array.isArray(n.transport?.path) ? n.transport.path[0] ?? '' : n.transport?.path ?? '',
                tls: n.tls?.enabled ? 'tls' : '',
                sni: sni ?? '',
            };
            if (alpn) payload.alpn = alpn;
            if (fp) payload.fp = fp;
            if (insecureOf(n)) payload.allowInsecure = 'true';
            const serviceName = n.transport?.service_name;
            if (serviceName) payload.serviceName = String(serviceName);
            return `vmess://${encodeBase64(JSON.stringify(payload))}`;
        }
        case 'vless': {
            const params = query([
                ['encryption', String(n.encryption ?? 'none')],
                ['security', n.tls?.reality?.public_key ? 'reality' : n.tls?.enabled ? 'tls' : 'none'],
                ['pbk', n.tls?.reality?.public_key],
                ['sid', n.tls?.reality?.short_id],
                ['spx', n.tls?.reality?.spx],
                ['sni', sni],
                ['fp', fp],
                ['alpn', alpn],
                ['allowInsecure', insecureOf(n) ? '1' : undefined],
                ['type', n.transport?.type ?? 'tcp'],
                ['host', firstValue(n.transport?.headers?.host)],
                ['path', Array.isArray(n.transport?.path) ? n.transport?.path[0] : n.transport?.path],
                ['serviceName', n.transport?.service_name],
                ['headerType', n.transport?.header_type],
                ['flow', n.flow],
            ]);
            return `vless://${n.uuid ?? ''}@${server}:${port}${params}${name}`;
        }
        case 'trojan': {
            const params = query([
                ['security', n.tls?.reality?.public_key ? 'reality' : n.tls?.enabled ? 'tls' : undefined],
                ['pbk', n.tls?.reality?.public_key],
                ['sid', n.tls?.reality?.short_id],
                ['sni', sni],
                ['fp', fp],
                ['alpn', alpn],
                ['allowInsecure', insecureOf(n) ? '1' : undefined],
                ['type', n.transport?.type ?? 'tcp'],
                ['host', firstValue(n.transport?.headers?.host)],
                ['path', Array.isArray(n.transport?.path) ? n.transport?.path[0] : n.transport?.path],
                ['serviceName', n.transport?.service_name],
            ]);
            return `trojan://${encodeURIComponent(String(n.password ?? ''))}@${server}:${port}${params}${name}`;
        }
        case 'hysteria2': {
            const params = query([
                ['sni', sni],
                ['fp', fp],
                ['alpn', alpn],
                ['insecure', insecureOf(n) ? '1' : undefined],
                ['obfs', n.obfs?.type],
                ['obfs-password', String(n.obfs?.password ?? '') || undefined],
                ['up', n.up !== undefined && n.up !== null && n.up !== '' ? String(n.up) : undefined],
                ['down', n.down !== undefined && n.down !== null && n.down !== '' ? String(n.down) : undefined],
                ['ports', n.ports ? String(n.ports) : undefined],
                ['hop-interval', n.hop_interval !== undefined && n.hop_interval !== null ? String(n.hop_interval) : undefined],
            ]);
            return `hysteria2://${encodeURIComponent(String(n.password ?? n.auth ?? ''))}@${server}:${port}${params}${name}`;
        }
        case 'tuic': {
            const params = query([
                ['sni', sni],
                ['fp', fp],
                ['alpn', alpn],
                ['insecure', insecureOf(n) ? '1' : undefined],
                ['disable-sni', n.tls?.disable_sni ? '1' : undefined],
                ['udp_relay_mode', n.udp_relay_mode],
                ['congestion_control', n.congestion_control],
            ]);
            return `tuic://${encodeURIComponent(String(n.uuid ?? ''))}:${encodeURIComponent(String(n.password ?? ''))}@${server}:${port}${params}${name}`;
        }
        case 'anytls': {
            const params = query([
                ['sni', sni],
                ['fp', fp],
                ['alpn', alpn],
                ['insecure', insecureOf(n) ? '1' : undefined],
            ]);
            return `anytls://${encodeURIComponent(String(n.password ?? ''))}@${server}:${port}${params}${name}`;
        }
        default:
            return null;
    }
}
