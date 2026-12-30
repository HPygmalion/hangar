import { HANGAR_LIMITS } from '../config/hangarLimits.js';

export type SafeFetchErrorKind = 'network' | 'http_status' | 'redirect_blocked' | 'payload_too_large' | 'parse_error' | 'invalid_url';

export class SafeFetchError extends Error {
    kind: SafeFetchErrorKind;
    status?: number;
    constructor(kind: SafeFetchErrorKind, message: string, status?: number) {
        super(message);
        this.kind = kind;
        this.status = status;
    }
}

const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export function assertSafeUrl(raw: string): URL {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new SafeFetchError('invalid_url', 'Invalid subscription URL');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new SafeFetchError('invalid_url', 'Only http and https subscription URLs are allowed');
    }
    if (url.username || url.password) {
        throw new SafeFetchError('invalid_url', 'Subscription URL must not contain credentials');
    }
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.intranet') || host.endsWith('.home') || host.endsWith('.lan') || host === 'metadata.google.internal') {
        throw new SafeFetchError('invalid_url', 'Subscription URL host is not allowed');
    }
    if (IPV4_LITERAL.test(host) || host.startsWith('[') || host.includes(':')) {
        throw new SafeFetchError('invalid_url', 'Subscription URL must use a domain name, not an IP literal');
    }
    if (/^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host)) {
        throw new SafeFetchError('invalid_url', 'Subscription URL host is not allowed');
    }
    return url;
}

export interface SafeFetchResult {
    text: string;
    finalUrl: string;
    status: number;
    subscriptionUserinfo?: string;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export async function safeFetchText(
    rawUrl: string,
    options: { userAgent?: string; maxBytes?: number; fetchFn?: FetchLike; timeoutMs?: number } = {}
): Promise<SafeFetchResult> {
    const fetchFn = options.fetchFn ?? ((input: string, init?: RequestInit) => fetch(input, init));
    const maxBytes = options.maxBytes ?? HANGAR_LIMITS.maxFetchBytes;
    const timeoutMs = options.timeoutMs ?? 15_000;
    let current = assertSafeUrl(rawUrl);
    const visited = new Set<string>();
    let subscriptionUserinfo: string | undefined;
    for (let hop = 0; hop <= 3; hop++) {
        if (visited.has(current.href)) throw new SafeFetchError('redirect_blocked', 'Redirect loop detected');
        visited.add(current.href);
        let response: Response;
        try {
            response = await fetchFn(current.href, {
                method: 'GET',
                redirect: 'manual',
                signal: AbortSignal.timeout(timeoutMs),
                headers: options.userAgent ? { 'User-Agent': options.userAgent } : undefined,
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : 'network error';
            throw new SafeFetchError('network', `Failed to fetch subscription: ${message}`);
        }
        const hopUserinfo = response.headers.get('subscription-userinfo');
        if (hopUserinfo) subscriptionUserinfo = hopUserinfo;
        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get('location');
            if (!location) throw new SafeFetchError('redirect_blocked', 'Redirect without a location');
            if (hop === 3) throw new SafeFetchError('redirect_blocked', 'Too many redirects');
            let next: URL;
            try {
                next = assertSafeUrl(new URL(location, current).href);
            } catch {
                throw new SafeFetchError('redirect_blocked', 'Redirect target is not allowed');
            }
            if (current.protocol === 'https:' && next.protocol !== 'https:') {
                throw new SafeFetchError('redirect_blocked', 'Redirect from https to http is not allowed');
            }
            current = next;
            continue;
        }
        if (!response.ok) throw new SafeFetchError('http_status', `Subscription returned HTTP ${response.status}`, response.status);
        if (!response.body) throw new SafeFetchError('network', 'Subscription response has no body');
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel();
                throw new SafeFetchError('payload_too_large', 'Subscription payload exceeds the size limit');
            }
            chunks.push(value);
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
        return { text: new TextDecoder().decode(merged), finalUrl: current.href, status: response.status, subscriptionUserinfo };
    }
    throw new SafeFetchError('redirect_blocked', 'Too many redirects');
}
