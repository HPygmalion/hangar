import { encodeBase64 } from '../utils.js';
import type { ProxyNode } from '../types/index.js';

function hostOf(node: ProxyNode): string {
    return String(node.server ?? '');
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

export function proxyToShareLink(node: ProxyNode): string | null {
    const server = hostOf(node);
    const port = portOf(node);
    const name = `#${nameOf(node)}`;
    const sni = node.tls?.server_name ?? node.tls?.reality?.public_key ?? undefined;
    switch (node.type) {
        case 'shadowsocks': {
            const method = String(node.method ?? 'aes-128-gcm');
            const password = String(node.password ?? '');
            const userinfo = encodeBase64(`${method}:${password}`).replace(/=+$/, '');
            return `ss://${userinfo}@${server}:${port}${name}`;
        }
        case 'vmess': {
            const payload = {
                v: '2', ps: String(node.tag ?? ''), add: server, port: String(port),
                id: String(node.uuid ?? ''), aid: String(node.alter_id ?? 0),
                scy: String(node.security ?? 'auto'), net: node.transport?.type ?? node.network ?? 'tcp',
                type: 'none',
                host: node.transport?.headers?.host ?? '',
                path: Array.isArray(node.transport?.path) ? node.transport.path[0] ?? '' : node.transport?.path ?? '',
                tls: node.tls?.enabled ? 'tls' : '',
                sni: node.tls?.server_name ?? '',
            };
            return `vmess://${encodeBase64(JSON.stringify(payload))}`;
        }
        case 'vless': {
            const params = query([
                ['encryption', String(node.encryption ?? 'none')],
                ['security', node.tls?.reality?.public_key ? 'reality' : node.tls?.enabled ? 'tls' : 'none'],
                ['pbk', node.tls?.reality?.public_key],
                ['sid', node.tls?.reality?.short_id],
                ['sni', node.tls?.server_name],
                ['type', node.transport?.type ?? 'tcp'],
                ['host', firstValue(node.transport?.headers?.host)],
                ['path', Array.isArray(node.transport?.path) ? node.transport?.path[0] : node.transport?.path],
                ['serviceName', node.transport?.service_name],
                ['flow', node.flow],
            ]);
            return `vless://${node.uuid ?? ''}@${server}:${port}${params}${name}`;
        }
        case 'trojan': {
            const params = query([
                ['sni', node.tls?.server_name ?? sni],
                ['type', node.transport?.type ?? 'tcp'],
                ['host', firstValue(node.transport?.headers?.host)],
                ['path', Array.isArray(node.transport?.path) ? node.transport?.path[0] : node.transport?.path],
                ['serviceName', node.transport?.service_name],
            ]);
            return `trojan://${encodeURIComponent(String(node.password ?? ''))}@${server}:${port}${params}${name}`;
        }
        case 'hysteria2': {
            const params = query([
                ['sni', node.tls?.server_name ?? node.server_name],
                ['insecure', node.tls?.insecure ? '1' : undefined],
                ['obfs', node.obfs?.type],
                ['obfs-password', String(node.obfs?.password ?? '') || undefined],
            ]);
            return `hysteria2://${encodeURIComponent(String(node.password ?? node.auth ?? ''))}@${server}:${port}${params}${name}`;
        }
        case 'tuic': {
            const params = query([
                ['sni', node.tls?.server_name],
                ['alpn', node.tls?.alpn?.join(',')],
                ['congestion_control', node.congestion_control],
            ]);
            return `tuic://${encodeURIComponent(String(node.uuid ?? ''))}:${encodeURIComponent(String(node.password ?? ''))}@${server}:${port}${params}${name}`;
        }
        case 'anytls': {
            const params = query([['sni', node.tls?.server_name], ['insecure', node.tls?.insecure ? '1' : undefined]]);
            return `anytls://${encodeURIComponent(String(node.password ?? ''))}@${server}:${port}${params}${name}`;
        }
        default:
            return null;
    }
}
