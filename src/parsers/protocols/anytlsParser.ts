import { parseArray, parseBool, parseMaybeNumber } from '../../utils.js';
import type { ProxyNode, TlsConfig } from '../../types/index.js';

function pick(params: URLSearchParams, keys: string[]): string | null | undefined {
    for (const key of keys) if (params.has(key)) return params.get(key);
    return undefined;
}
function num(value: unknown): number | undefined {
    if (value == null || String(value).trim() === '') return undefined;
    const parsed = parseMaybeNumber(value); return Number.isFinite(parsed) ? parsed : undefined;
}
function decode(value: string): string { try { return decodeURIComponent(value); } catch { return value; } }

export function parseAnytls(url: string): ProxyNode | undefined {
    const parsed = new URL(url);
    if (parsed.protocol.toLowerCase() !== 'anytls:') return undefined;
    const server = parsed.hostname.replace(/^\[|\]$/g, '');
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : 443;
    const password = decode(parsed.username);
    const fragment = decode(parsed.hash.slice(1));
    const params = parsed.searchParams;
    const tls: TlsConfig = { enabled: true, insecure: parseBool(pick(params, ['insecure', 'skip-cert-verify', 'allowInsecure', 'allow_insecure']), false) };
    const sni = pick(params, ['sni', 'servername', 'host']); if (sni) tls.server_name = sni;
    const alpn = parseArray(pick(params, ['alpn'])); if (alpn) tls.alpn = alpn;
    const fp = pick(params, ['fp', 'fingerprint', 'client-fingerprint']); if (fp) tls.utls = { enabled: true, fingerprint: fp };
    const udp = parseBool(pick(params, ['udp']));
    const idle = num(pick(params, ['idle-session-check-interval', 'idle_session_check_interval']));
    const timeout = num(pick(params, ['idle-session-timeout', 'idle_session_timeout']));
    const minIdle = num(pick(params, ['min-idle-session', 'min_idle_session']));
    const defaultName = `AnyTLS ${server.includes(':') ? `[${server}]` : server}:${port}`;
    return {
        tag: fragment || defaultName, type: 'anytls', server, server_port: port, password,
        ...(udp !== undefined ? { udp } : {}), ...(idle !== undefined ? { 'idle-session-check-interval': idle } : {}),
        ...(timeout !== undefined ? { 'idle-session-timeout': timeout } : {}), ...(minIdle !== undefined ? { 'min-idle-session': minIdle } : {}), tls,
    };
}
