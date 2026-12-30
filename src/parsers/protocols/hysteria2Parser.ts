import { createTlsConfig, parseArray, parseBool, parseMaybeNumber, parseServerInfo, parseUrlParams } from '../../utils.js';
import type { ProxyNode } from '../../types/index.js';

export function parseHysteria2(url: string): ProxyNode {
    const { addressPart, params, name } = parseUrlParams(url);
    let host: string | null; let port: number | null; let password: string | undefined;
    const at = addressPart.lastIndexOf('@');
    if (at >= 0) {
        try { password = decodeURIComponent(addressPart.slice(0, at)); } catch { password = addressPart.slice(0, at); }
        ({ host, port } = parseServerInfo(addressPart.slice(at + 1)));
    } else {
        ({ host, port } = parseServerInfo(addressPart));
        password = params.auth;
    }
    const tls = createTlsConfig(params.security ? params : { ...params, security: 'tls' });
    const obfs = params['obfs-password'] ? { type: params.obfs || 'salamander', password: params['obfs-password'] } : undefined;
    const hop = parseMaybeNumber(params['hop-interval'] ?? params.hop_interval);
    return {
        tag: name, type: 'hysteria2', server: host, server_port: port, password, tls,
        ...(obfs ? { obfs } : {}), auth: params.auth, recv_window_conn: params.recv_window_conn,
        ...(params.up ?? params.upmbps ? { up: params.up ?? parseMaybeNumber(params.upmbps) } : {}),
        ...(params.down ?? params.downmbps ? { down: params.down ?? parseMaybeNumber(params.downmbps) } : {}),
        ...(params.mport || params.ports ? { ports: params.mport || params.ports } : {}),
        ...(hop !== undefined ? { hop_interval: hop } : {}), ...(parseArray(params.alpn) ? { alpn: parseArray(params.alpn) } : {}),
        ...(parseBool(params['fast-open']) !== undefined ? { fast_open: parseBool(params['fast-open']) } : {}),
    };
}
