import { createTransportConfig, createTlsConfig, createUtlsConfig, parseServerInfo, parseUrlParams } from '../../utils.js';
import type { ProxyNode } from '../../types/index.js';

export function parseTrojan(url: string): ProxyNode {
    const { addressPart, params, name } = parseUrlParams(url);
    const at = addressPart.lastIndexOf('@');
    const rawUser = addressPart.slice(0, at);
    let password: string;
    try { password = decodeURIComponent(rawUser); } catch { password = rawUser; }
    const { host, port } = parseServerInfo(addressPart.slice(at + 1));
    const tls = createTlsConfig(params.security ? params : { ...params, security: 'tls' });
    const utls = tls.enabled ? createUtlsConfig(params.fp) : undefined;
    if (utls) tls.utls = utls;
    return {
        type: 'trojan', tag: name, server: host, server_port: port, password, tcp_fast_open: false, tls,
        transport: createTransportConfig(params), flow: params.flow || undefined,
        ...(params.alpn ? { alpn: params.alpn.split(',').map(v => v.trim()).filter(Boolean) } : {}),
    };
}
