import { createTransportConfig, createTlsConfig, createUtlsConfig, parseBool, parseServerInfo, parseUrlParams } from '../../utils.js';
import type { ProxyNode } from '../../types/index.js';

export function parseVless(url: string): ProxyNode {
    const { addressPart, params, name } = parseUrlParams(url);
    const at = addressPart.lastIndexOf('@');
    const uuid = decodeURIComponent(addressPart.slice(0, at));
    const { host, port } = parseServerInfo(addressPart.slice(at + 1));
    const tls = createTlsConfig(params);
    if (tls.enabled) {
        const fp = params.fp || (tls.reality ? 'chrome' : undefined);
        const utls = createUtlsConfig(fp);
        if (utls) tls.utls = utls;
    }
    const transport = createTransportConfig(params);
    const encryption = params.encryption && params.encryption !== 'none' ? params.encryption : undefined;
    return {
        type: 'vless', tag: name, server: host, server_port: port, uuid, tcp_fast_open: false, tls, transport,
        flow: params.flow || undefined, ...(encryption ? { encryption } : {}),
        ...(params.udp !== undefined ? { udp: parseBool(params.udp) } : {}),
        ...(params.alpn ? { alpn: params.alpn.split(',').map(v => v.trim()).filter(Boolean) } : {}),
    };
}
