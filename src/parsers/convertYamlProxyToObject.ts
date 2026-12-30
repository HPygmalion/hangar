import { parseBool } from '../utils.js';
import type { ProxyNode, TlsConfig, TransportConfig } from '../types/index.js';

const list = (value: unknown): any[] | undefined => value === undefined || value === null ? undefined : (Array.isArray(value) ? value : [value]);
const portOf = (value: unknown): number => Number.parseInt(String(value ?? ''), 10);

function transportFrom(network: unknown, source: Record<string, any>): TransportConfig | undefined {
    const net = String(network || 'tcp');
    if (net === 'ws') {
        const opts = source['ws-opts'] || {};
        return { type: 'ws', path: opts.path, ...(opts.headers ? { headers: opts.headers } : {}) };
    }
    if (net === 'grpc') return { type: 'grpc', service_name: (source['grpc-opts'] || {})['grpc-service-name'] };
    if (net === 'http') {
        const opts = source['http-opts'] || {};
        return { type: 'http', method: opts.method || 'GET', path: opts.path, ...(opts.headers ? { headers: opts.headers } : {}) };
    }
    if (net === 'h2') {
        const opts = source['h2-opts'] || {};
        return { type: 'h2', path: opts.path, host: opts.host };
    }
    if (net === 'xhttp') {
        const opts = source['xhttp-opts'] || {};
        return { type: 'xhttp', path: opts.path, mode: opts.mode, ...(opts.host ? { headers: { host: opts.host } } : {}) };
    }
    return undefined;
}

function tlsFrom(source: Record<string, any>, required = false): TlsConfig {
    const enabled = required || !!source.tls;
    if (!enabled) return { enabled: false };
    const reality = source['reality-opts'];
    const tls: TlsConfig = {
        enabled: true,
        server_name: source.servername || source.sni,
        insecure: !!source['skip-cert-verify'],
        ...(source.alpn ? { alpn: list(source.alpn) } : {}),
    };
    if (reality) {
        const mlkem = parseBool(reality['support-x25519mlkem768']);
        tls.reality = {
            enabled: true,
            public_key: reality['public-key'],
            short_id: reality['short-id'],
            ...(mlkem !== undefined ? { support_x25519mlkem768: mlkem } : {}),
        };
    }
    if (source['client-fingerprint']) tls.utls = { enabled: true, fingerprint: source['client-fingerprint'] };
    return tls;
}

export function convertYamlProxyToObject(source: Record<string, any>): ProxyNode | null {
    if (!source || typeof source !== 'object' || !source.type) return null;
    const kind = String(source.type).toLowerCase();
    const tag = source.name || source.tag || 'proxy';
    const base = { tag, server: source.server, server_port: portOf(source.port) };
    if (kind === 'ss' || kind === 'shadowsocks') {
        return {
            ...base, type: 'shadowsocks', method: source.cipher || source.method, password: source.password,
            network: 'tcp', tcp_fast_open: !!source['fast-open'],
            ...(source.udp !== undefined ? { udp: !!source.udp } : {}),
            ...(source.plugin ? { plugin: source.plugin } : {}), ...(source['plugin-opts'] ? { plugin_opts: source['plugin-opts'] } : {}),
        };
    }
    if (kind === 'vmess') {
        const transport = transportFrom(source.network || source['network-type'], source);
        return {
            ...base, type: 'vmess', uuid: source.uuid, alter_id: source.alterId !== undefined ? Number.parseInt(source.alterId, 10) : 0,
            security: source.cipher || source.security || 'auto', network: transport?.type || source.network || 'tcp',
            tcp_fast_open: source['fast-open'] !== undefined ? !!source['fast-open'] : false,
            tls: tlsFrom(source), transport,
            ...(source.udp !== undefined ? { udp: !!source.udp } : {}),
            ...(source['packet-encoding'] ? { packet_encoding: source['packet-encoding'] } : {}),
            ...(source.alpn !== undefined ? { alpn: list(source.alpn) } : {}),
        };
    }
    if (kind === 'vless') {
        const transport = transportFrom(source.network, source);
        return {
            ...base, type: 'vless', uuid: source.uuid, tcp_fast_open: source['fast-open'] !== undefined ? !!source['fast-open'] : false,
            tls: tlsFrom(source), transport, network: transport?.type || source.network || 'tcp', flow: source.flow ?? undefined,
            ...(source.encryption && source.encryption !== 'none' ? { encryption: source.encryption } : {}),
            ...(source.udp !== undefined ? { udp: !!source.udp } : {}),
            ...(source['packet-encoding'] ? { packet_encoding: source['packet-encoding'] } : {}),
            ...(source.alpn !== undefined ? { alpn: list(source.alpn) } : {}),
        };
    }
    if (kind === 'trojan') {
        const transport = transportFrom(source.network, source);
        return {
            ...base, type: 'trojan', password: source.password, network: transport?.type || source.network || 'tcp',
            tcp_fast_open: source['fast-open'] !== undefined ? !!source['fast-open'] : false,
            tls: tlsFrom(source, true), transport, flow: source.flow ?? undefined,
            ...(source.alpn !== undefined ? { alpn: list(source.alpn) } : {}),
        };
    }
    if (kind === 'hysteria2' || kind === 'hysteria' || kind === 'hy2') {
        const hopRaw = source['hop-interval'];
        const hop = Number(hopRaw);
        return {
            ...base, type: 'hysteria2', password: source.password, tls: tlsFrom(source, true),
            ...(source.obfs || source['obfs-password'] ? { obfs: { type: source.obfs || 'salamander', password: source['obfs-password'] } } : {}),
            auth: source.auth, recv_window_conn: source['recv-window-conn'], up: source.up, down: source.down,
            ...(source.mport || source.ports ? { ports: source.mport || source.ports } : {}),
            ...(hopRaw !== undefined ? { hop_interval: Number.isNaN(hop) ? hopRaw : hop } : {}),
            ...(source.alpn !== undefined ? { alpn: list(source.alpn) } : {}),
            ...(source['fast-open'] !== undefined ? { fast_open: !!source['fast-open'] } : {}),
        };
    }
    if (kind === 'tuic') {
        return {
            ...base, type: 'tuic', uuid: source.uuid, password: source.password,
            congestion_control: source['congestion-controller'] || source.congestion_control,
            tls: { enabled: true, server_name: source.sni, alpn: list(source.alpn), insecure: !!source['skip-cert-verify'] },
            flow: source.flow ?? undefined, udp_relay_mode: source['udp-relay-mode'],
            ...(source['zero-rtt'] !== undefined ? { zero_rtt: !!source['zero-rtt'] } : {}),
            ...(source['reduce-rtt'] !== undefined ? { reduce_rtt: !!source['reduce-rtt'] } : {}),
            ...(source['fast-open'] !== undefined ? { fast_open: !!source['fast-open'] } : {}),
            ...(source['disable-sni'] !== undefined ? { disable_sni: !!source['disable-sni'] } : {}),
        };
    }
    if (kind === 'anytls') {
        return {
            ...base, type: 'anytls', password: source.password, udp: !!source.udp,
            ...(source['idle-session-check-interval'] !== undefined ? { 'idle-session-check-interval': source['idle-session-check-interval'] } : {}),
            ...(source['idle-session-timeout'] !== undefined ? { 'idle-session-timeout': source['idle-session-timeout'] } : {}),
            ...(source['min-idle-session'] !== undefined ? { 'min-idle-session': source['min-idle-session'] } : {}),
            tls: tlsFrom(source, true),
        };
    }
    return null;
}
