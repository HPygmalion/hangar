import type { CountryGroupInfo, CountryInfo, ProxyNode, TlsConfig, TransportConfig } from './types/index.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

export function checkStartsWith(value: unknown, prefix: unknown): boolean {
    if (value == null || prefix == null) return false;
    return String(value).slice(0, String(prefix).length) === String(prefix);
}

function toBinary(bytes: Uint8Array): string {
    let out = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return out;
}

export function base64FromBinary(bin: string): string {
    return btoa(bin);
}

export function base64ToBinary(input: string): string {
    const normalized = input.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
    return atob(padded);
}

export function encodeBase64(text: string): string {
    return base64FromBinary(toBinary(enc.encode(text)));
}

export function decodeBase64(input: string): string {
    const bin = base64ToBinary(input);
    const bytes = Uint8Array.from(bin, ch => ch.charCodeAt(0));
    return dec.decode(bytes);
}

export function tryDecodeSubscriptionLines(
    input: unknown,
    options: { decodeUriComponent?: boolean } = {}
): unknown {
    if (typeof input !== 'string') return input;
    const original = input.trim();
    if (!original) return original;
    const splitLines = (text: string): string | string[] => {
        const normalized = text.replace(/\r\n?/g, '\n');
        const rows = normalized.split('\n').map(row => row.trim()).filter(Boolean);
        return rows.length > 1 && rows.some(row => row.includes('://')) ? rows : normalized.trim();
    };
    const hasScheme = (text: string) => text.includes('://');
    if (hasScheme(original)) return splitLines(original);
    try {
        let text = decodeBase64(original);
        if (options.decodeUriComponent && text.includes('%') && !hasScheme(text)) {
            try { text = decodeURIComponent(text); } catch { /* keep decoded text */ }
        }
        const result = splitLines(text);
        if (Array.isArray(result) ? result.some(hasScheme) : hasScheme(result)) return result;
    } catch { /* not Base64 */ }
    return original;
}

export function deepCopy<T>(value: T): T {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(item => deepCopy(item)) as T;
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
        const next = (value as Record<string, unknown>)[key];
        if (next !== undefined) copy[key] = deepCopy(next);
    }
    return copy as T;
}

export function createStableProviderName(url: unknown): string {
    if (typeof url !== 'string' || !url.trim()) throw new Error('Provider URL must be a non-empty string');
    let hash = 0x811c9dc5;
    for (let i = 0; i < url.trim().length; i++) {
        hash ^= url.trim().charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return `_auto_provider_${(hash >>> 0).toString(36)}`;
}

export function generateWebPath(length = 7): string {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let result = '';
    for (let i = 0; i < length; i++) result += alphabet[Math.floor(Math.random() * alphabet.length)];
    return result;
}

export function parseServerInfo(serverInfo: unknown): { host: string | null; port: number | null } {
    if (typeof serverInfo !== 'string' || !serverInfo) return { host: null, port: null };
    if (serverInfo.startsWith('[')) {
        const end = serverInfo.indexOf(']');
        if (end < 0) return { host: null, port: null };
        return { host: serverInfo.slice(1, end), port: Number.parseInt(serverInfo.slice(end + 2), 10) };
    }
    const colon = serverInfo.lastIndexOf(':');
    if (colon < 0) return { host: serverInfo, port: null };
    return { host: serverInfo.slice(0, colon), port: Number.parseInt(serverInfo.slice(colon + 1), 10) };
}

export function parseUrlParams(url: string): { addressPart: string; params: Record<string, string>; name: string } {
    const schemeAt = url.indexOf('://');
    const rest = schemeAt >= 0 ? url.slice(schemeAt + 3) : url;
    const hashAt = rest.indexOf('#');
    const beforeHash = hashAt >= 0 ? rest.slice(0, hashAt) : rest;
    let rawName = hashAt >= 0 ? rest.slice(hashAt + 1) : '';
    try { rawName = decodeURIComponent(rawName); } catch { /* keep original */ }
    const queryAt = beforeHash.indexOf('?');
    const addressPart = queryAt >= 0 ? beforeHash.slice(0, queryAt) : beforeHash;
    const params = Object.fromEntries(new URLSearchParams(queryAt >= 0 ? beforeHash.slice(queryAt + 1) : ''));
    return { addressPart, params, name: rawName };
}

const insecureNames = ['insecure', 'allowInsecure', 'allow_insecure', 'skip-cert-verify'];
export function parseInsecureParam(params: Record<string, unknown> = {}): boolean {
    return insecureNames.some(key => parseBool(params[key]) === true);
}

export function createTlsConfig(params: Record<string, string | undefined>): TlsConfig {
    if (!params.security || params.security === 'none') return { enabled: false };
    const tls: TlsConfig = { enabled: true, server_name: params.sni || params.host, insecure: parseInsecureParam(params) };
    if (params.security === 'reality') {
        const support = parseBool(params['support-x25519mlkem768']);
        tls.reality = {
            enabled: true,
            public_key: params.pbk,
            short_id: params.sid,
            ...(support !== undefined ? { support_x25519mlkem768: support } : {}),
        };
    }
    return tls;
}

const transportAliases: Record<string, string> = { splithttp: 'xhttp' };
export function createTransportConfig(params: Record<string, string | undefined>): TransportConfig | undefined {
    if (params.type == null || params.type === '' || params.type === 'tcp' || params.type === 'raw') return undefined;
    const type = transportAliases[params.type] || params.type;
    return {
        type,
        path: params.path,
        ...(params.host ? { headers: { host: params.host } } : {}),
        ...(type === 'xhttp' && params.mode ? { mode: params.mode } : {}),
        ...(type === 'grpc' && params.serviceName ? { service_name: params.serviceName } : {}),
    };
}

export function createUtlsConfig(fingerprint?: string): { enabled: true; fingerprint: string } | undefined {
    return fingerprint ? { enabled: true, fingerprint } : undefined;
}

export function parseBool(value: unknown, fallback?: boolean): boolean | undefined {
    if (value == null) return fallback;
    if (typeof value === 'boolean') return value;
    const text = String(value).trim().toLowerCase();
    if (text === 'true' || text === '1') return true;
    if (text === 'false' || text === '0') return false;
    return fallback;
}

export function parseMaybeNumber(value: unknown): number | undefined {
    if (value == null || value === '') return undefined;
    const number = Number(value);
    return Number.isNaN(number) ? undefined : number;
}

export function parseArray<T = string>(value: unknown): T[] | undefined {
    if (!value) return undefined;
    if (Array.isArray(value)) return value as T[];
    const items = String(value).split(',').map(part => part.trim()).filter(Boolean);
    return items.length ? items as T[] : undefined;
}

export const COUNTRY_DATA: Record<string, Omit<CountryInfo, 'code'>> = {
    HK: { name: 'Hong Kong', emoji: '🇭🇰', aliases: ['香港', 'Hong Kong', 'HK'] },
    TW: { name: 'Taiwan', emoji: '🇹🇼', aliases: ['台湾', 'Taiwan', 'TW'] },
    JP: { name: 'Japan', emoji: '🇯🇵', aliases: ['日本', 'Japan', 'JP'] },
    KR: { name: 'Korea', emoji: '🇰🇷', aliases: ['韩国', 'Korea', 'KR'] },
    SG: { name: 'Singapore', emoji: '🇸🇬', aliases: ['新加坡', 'Singapore', 'SG'] },
    US: { name: 'United States', emoji: '🇺🇸', aliases: ['美国', 'United States', 'US'] },
    GB: { name: 'United Kingdom', emoji: '🇬🇧', aliases: ['英国', 'United Kingdom', 'UK', 'GB'] },
    DE: { name: 'Germany', emoji: '🇩🇪', aliases: ['德国', 'Germany', 'DE'] },
    FR: { name: 'France', emoji: '🇫🇷', aliases: ['法国', 'France', 'FR'] },
    RU: { name: 'Russia', emoji: '🇷🇺', aliases: ['俄罗斯', 'Russia', 'RU'] },
    CA: { name: 'Canada', emoji: '🇨🇦', aliases: ['加拿大', 'Canada', 'CA'] },
    AU: { name: 'Australia', emoji: '🇦🇺', aliases: ['澳大利亚', 'Australia', 'AU'] },
    IN: { name: 'India', emoji: '🇮🇳', aliases: ['印度', 'India', 'IN'] },
    BR: { name: 'Brazil', emoji: '🇧🇷', aliases: ['巴西', 'Brazil', 'BR'] },
    ZA: { name: 'South Africa', emoji: '🇿🇦', aliases: ['南非', 'South Africa', 'ZA'] },
    AR: { name: 'Argentina', emoji: '🇦🇷', aliases: ['阿根廷', 'Argentina', 'AR'] },
    TR: { name: 'Turkey', emoji: '🇹🇷', aliases: ['土耳其', 'Turkey', 'TR'] },
    NL: { name: 'Netherlands', emoji: '🇳🇱', aliases: ['荷兰', 'Netherlands', 'NL'] },
    CH: { name: 'Switzerland', emoji: '🇨🇭', aliases: ['瑞士', 'Switzerland', 'CH'] },
    SE: { name: 'Sweden', emoji: '🇸🇪', aliases: ['瑞典', 'Sweden', 'SE'] },
    IT: { name: 'Italy', emoji: '🇮🇹', aliases: ['意大利', 'Italy', 'IT'] },
    ES: { name: 'Spain', emoji: '🇪🇸', aliases: ['西班牙', 'Spain', 'ES'] },
    IE: { name: 'Ireland', emoji: '🇮🇪', aliases: ['爱尔兰', 'Ireland', 'IE'] },
    MY: { name: 'Malaysia', emoji: '🇲🇾', aliases: ['马来西亚', 'Malaysia', 'MY'] },
    TH: { name: 'Thailand', emoji: '🇹🇭', aliases: ['泰国', 'Thailand', 'TH'] },
    VN: { name: 'Vietnam', emoji: '🇻🇳', aliases: ['越南', 'Vietnam', 'VN'] },
    PH: { name: 'Philippines', emoji: '🇵🇭', aliases: ['菲律宾', 'Philippines', 'PH'] },
    ID: { name: 'Indonesia', emoji: '🇮🇩', aliases: ['印度尼西亚', 'Indonesia', 'ID'] },
    NZ: { name: 'New Zealand', emoji: '🇳🇿', aliases: ['新西兰', 'New Zealand', 'NZ'] },
    AE: { name: 'United Arab Emirates', emoji: '🇦🇪', aliases: ['阿联酋', 'United Arab Emirates', 'AE'] },
};

const aliases: Array<{ text: string; code: string; short: boolean }> = [];
for (const [code, info] of Object.entries(COUNTRY_DATA)) {
    for (const alias of [...info.aliases, info.emoji]) {
        aliases.push({ text: alias.toLowerCase(), code, short: /^[a-z]{1,3}$/i.test(alias) });
    }
}
aliases.sort((a, b) => b.text.length - a.text.length);

function isWordCodeChar(ch: string | undefined): boolean {
    return !!ch && /[a-z0-9_]/i.test(ch);
}

export function parseCountryFromNodeName(nodeName: string): CountryInfo | null {
    const lower = String(nodeName ?? '').toLowerCase();
    for (const entry of aliases) {
        let from = 0;
        while (true) {
            const pos = lower.indexOf(entry.text, from);
            if (pos < 0) break;
            const end = pos + entry.text.length;
            if (!entry.short || (!isWordCodeChar(lower[pos - 1]) && !isWordCodeChar(lower[end]))) {
                return { code: entry.code, ...COUNTRY_DATA[entry.code] };
            }
            from = pos + 1;
        }
    }
    return null;
}

export function groupProxiesByCountry(
    proxies: unknown,
    options: { getName?: (proxy: any) => unknown; preserveReferences?: boolean } = {}
): Record<string, CountryGroupInfo> {
    const result: Record<string, CountryGroupInfo> = {};
    if (!Array.isArray(proxies)) return result;
    const nameOf = options.getName ?? ((item: any) => {
        if (typeof item === 'string') return item.split('=')[0].trim();
        if (item && typeof item === 'object') return item.name ?? item.tag ?? item.ps;
        return undefined;
    });
    for (const proxy of proxies) {
        const raw = nameOf(proxy);
        if (typeof raw !== 'string') continue;
        const eq = raw.indexOf('=');
        const clean = (eq > 0 ? raw.slice(0, eq) : raw).trim();
        if (!clean) continue;
        const info = parseCountryFromNodeName(clean);
        if (!info) continue;
        const bucket = result[info.name] ??= { name: info.name, emoji: info.emoji, aliases: [...info.aliases], proxies: [] };
        bucket.proxies.push(options.preserveReferences ? raw : clean);
    }
    return result;
}

function escapeRegex(text: string): string {
    return text.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
}

function countryPattern(values: string[]): string {
    const words: string[] = [];
    const codes: string[] = [];
    for (const value of values) {
        if (!value) continue;
        if (/^[a-z]{1,3}$/i.test(value)) codes.push(value);
        else words.push(escapeRegex(value));
    }
    words.sort((a, b) => b.length - a.length);
    if (codes.length) words.push(`(?:^|[^a-zA-Z0-9_])(?:${codes.join('|')})(?:$|[^a-zA-Z0-9_])`);
    return words.join('|');
}

export function buildCountryNameFilter({ emoji, aliases = [] }: { emoji?: string; aliases?: string[] } = {}): string | null {
    const pattern = countryPattern([...aliases, ...(emoji ? [emoji] : [])]);
    return pattern ? `(?i)${pattern}` : null;
}
