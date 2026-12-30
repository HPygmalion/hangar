import { parseArray, parseBool, parseInsecureParam, parseServerInfo, parseUrlParams } from '../../utils.js';
import type { ProxyNode } from '../../types/index.js';

export function parseTuic(url: string): ProxyNode {
    const { addressPart, params, name } = parseUrlParams(url);
    const at = addressPart.lastIndexOf('@');
    let auth = addressPart.slice(0, at);
    try { auth = decodeURIComponent(auth); } catch { /* keep */ }
    const { host, port } = parseServerInfo(addressPart.slice(at + 1));
    const colon = auth.indexOf(':');
    const uuid = colon >= 0 ? auth.slice(0, colon) : auth;
    const password = colon >= 0 ? auth.slice(colon + 1) : undefined;
    return {
        tag: name, type: 'tuic', server: host, server_port: port, uuid, password,
        congestion_control: params.congestion_control,
        tls: { enabled: true, server_name: params.sni, alpn: parseArray(params.alpn), insecure: parseInsecureParam(params) },
        flow: params.flow || undefined, udp_relay_mode: params['udp-relay-mode'] || params.udp_relay_mode,
        zero_rtt: parseBool(params['zero-rtt'], undefined), reduce_rtt: parseBool(params['reduce-rtt'], undefined),
        fast_open: parseBool(params['fast-open'], undefined), disable_sni: parseBool(params['disable-sni'], undefined),
    };
}
