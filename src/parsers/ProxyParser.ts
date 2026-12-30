import { parseShadowsocks } from './protocols/shadowsocksParser.js';
import { parseVmess } from './protocols/vmessParser.js';
import { parseVless } from './protocols/vlessParser.js';
import { parseHysteria2 } from './protocols/hysteria2Parser.js';
import { parseTrojan } from './protocols/trojanParser.js';
import { parseTuic } from './protocols/tuicParser.js';
import { parseAnytls } from './protocols/anytlsParser.js';
import { fetchSubscription } from './subscription/httpSubscriptionFetcher.js';
import type { ParsedSubscriptionConfig, ProxyNode } from '../types/index.js';

type Result = ProxyNode | ParsedSubscriptionConfig | string[] | null | undefined;
const routes: Record<string, (url: string, ua?: string) => Result | Promise<Result>> = {
    ss: parseShadowsocks, vmess: parseVmess, vless: parseVless,
    hysteria: parseHysteria2, hysteria2: parseHysteria2, hy2: parseHysteria2,
    trojan: parseTrojan, tuic: parseTuic, anytls: parseAnytls,
    http: fetchSubscription, https: fetchSubscription,
};

export class ProxyParser {
    static async parse(input: unknown, userAgent?: string): Promise<Result> {
        if (typeof input !== 'string' || !input.trim()) return undefined;
        const url = input.trim();
        const scheme = url.slice(0, url.indexOf('://')).toLowerCase();
        const handler = routes[scheme];
        if (!handler) return undefined;
        try { return await handler(url, userAgent); }
        catch (error) {
            console.warn(`Skipping malformed ${scheme} link:`, error instanceof Error ? error.message : error);
            return undefined;
        }
    }
}
