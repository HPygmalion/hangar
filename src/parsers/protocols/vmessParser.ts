import { createUtlsConfig } from '../../utils.js';
import { decodeEscapedBase64 } from './decodeEscapedBase64.js';
import type { ProxyNode, TlsConfig, TransportConfig } from '../../types/index.js';

function asList(value: unknown): string[] | undefined {
    if (value == null) return undefined;
    return (Array.isArray(value) ? value : [value]).map(item => String(item));
}

export function parseVmess(url: string): ProxyNode {
    const body = url.replace(/^vmess:\/\//i, '');
    const hash = body.indexOf('#');
    let fragment: string | undefined;
    if (hash >= 0) { try { fragment = decodeURIComponent(body.slice(hash + 1)); } catch { fragment = body.slice(hash + 1); } }
    const payload = (hash >= 0 ? body.slice(0, hash) : body).split('?')[0];
    const raw = decodeEscapedBase64(payload);
    const data = JSON.parse(new TextDecoder().decode(Uint8Array.from(raw, c => c.charCodeAt(0)))) as Record<string, any>;
    const net = String(data.net || 'tcp');
    const headerType = String(data.type || net);
    const secured = !!data.tls && data.tls !== 'none';
    let tls: TlsConfig | undefined;
    if (secured) {
        tls = { enabled: true, server_name: data.sni || data.servername, insecure: !!(data['skip-cert-verify'] || data.allowInsecure), ...(data.alpn ? { alpn: asList(data.alpn) } : {}) };
        if (data.fp) tls.utls = createUtlsConfig(String(data.fp));
    }
    let transport: TransportConfig | undefined;
    if (net === 'ws') {
        transport = { type: 'ws', path: data.path, headers: { host: data.host || data.sni || '' } };
    } else if (net === 'grpc') {
        transport = { type: 'grpc', service_name: data.path || data.serviceName };
    } else if (net === 'h2') {
        const host = asList(data.host || data.sni);
        transport = { type: 'h2', path: data.path, ...(host ? { host } : {}) };
    } else if (net === 'http' || (net === 'tcp' && headerType === 'http')) {
        const path = data.path || '/';
        transport = { type: 'http', method: data.method || 'GET', path: Array.isArray(path) ? path : [path], ...(data.headers ? { headers: data.headers } : data.host || data.sni ? { headers: { host: asList(data.host || data.sni)! } } : {}) };
    }
    return {
        tag: fragment || data.ps, type: 'vmess', server: data.add, server_port: Number.parseInt(data.port, 10), uuid: data.id,
        alter_id: Number.parseInt(data.aid, 10) || 0, security: data.scy || 'auto', tcp_fast_open: false, transport,
        ...(tls ? { tls } : {}),
    };
}
