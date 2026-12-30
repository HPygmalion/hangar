import yaml from 'js-yaml';
import { deepCopy } from '../../utils.js';
import { convertSurgeIniToJson } from '../../utils/surgeConfigParser.js';
import { convertYamlProxyToObject } from '../convertYamlProxyToObject.js';
import { convertSurgeProxyToObject } from '../convertSurgeProxyToObject.js';
import { parsePluginString } from '../protocols/shadowsocksParser.js';
import type { ClashProxyGroup, MutableConfig, NativeSingboxSource, ParsedSubscriptionConfig, ProxyNode, SingboxOutbound } from '../../types/index.js';

const NON_PROXY = new Set(['direct', 'block', 'dns', 'selector', 'urltest']);
const GROUP_TYPES = new Set(['selector', 'urltest']);
const nativeSource = new WeakMap<object, NativeSingboxSource>();

export const getNativeSingboxSource = (value: unknown): NativeSingboxSource | undefined =>
    value && typeof value === 'object' ? nativeSource.get(value) : undefined;
export const isNativeSingboxOutbound = (value: unknown): boolean =>
    !!value && typeof value === 'object' && nativeSource.has(value);

function seconds(value: unknown): number {
    if (typeof value === 'number') return value;
    const raw = String(value ?? '');
    const match = raw.match(/^(\d+)(s|m|h)?$/);
    if (!match) return Number.parseInt(raw, 10) || 300;
    return Number(match[1]) * (match[2] === 'h' ? 3600 : match[2] === 'm' ? 60 : 1);
}

function groupFromSingbox(outbound: SingboxOutbound): ClashProxyGroup | null {
    if (!outbound?.tag || !outbound.type) return null;
    const group: ClashProxyGroup = { name: String(outbound.tag), type: outbound.type === 'selector' ? 'select' : 'url-test', proxies: Array.isArray(outbound.outbounds) ? outbound.outbounds.map(String) : [] };
    if (outbound.type === 'urltest') {
        group.url = outbound.url || 'http://www.gstatic.com/generate_204';
        group.interval = seconds(outbound.interval ?? 300);
    }
    return group;
}

function normalizeOutbound(outbound: SingboxOutbound): SingboxOutbound {
    if (outbound.type !== 'shadowsocks' || !outbound.plugin) return outbound;
    const parsed = parsePluginString(`${outbound.plugin};${outbound.plugin_opts ?? ''}`);
    if (!parsed) return outbound;
    const copy = { ...outbound, plugin: parsed.plugin };
    delete copy.plugin_opts;
    if (parsed.plugin_opts) copy.plugin_opts = parsed.plugin_opts;
    return copy;
}

export function parseSingboxJson(content: string): ParsedSubscriptionConfig | null {
    try {
        const parsed = JSON.parse(content) as MutableConfig;
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.outbounds)) return null;
        const proxies: ProxyNode[] = parsed.outbounds
            .filter((o: SingboxOutbound) => o && typeof o === 'object' && o.server && o.type && !NON_PROXY.has(String(o.type)))
            .map(normalizeOutbound);
        if (!proxies.length) return null;
        const overrides = deepCopy(parsed) as MutableConfig;
        delete overrides.outbounds;
        const source: NativeSingboxSource = {
            directTags: new Set(parsed.outbounds.filter((o: SingboxOutbound) => o?.type === 'direct' && typeof o.tag === 'string').map((o: SingboxOutbound) => String(o.tag))),
            proxyTags: new Map(proxies.map(p => [p.tag, undefined])),
        };
        nativeSource.set(overrides, source);
        for (const proxy of proxies) nativeSource.set(proxy, source);
        const groups = parsed.outbounds.filter((o: SingboxOutbound) => GROUP_TYPES.has(String(o?.type))).map(groupFromSingbox).filter((g: ClashProxyGroup | null): g is ClashProxyGroup => g !== null);
        if (groups.length) overrides['proxy-groups'] = groups;
        return { type: 'singboxConfig', proxies, config: Object.keys(overrides).length ? overrides : null };
    } catch { return null; }
}

export function parseClashYaml(content: string): ParsedSubscriptionConfig | null {
    try {
        const parsed = yaml.load(content) as MutableConfig | null | undefined;
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.proxies)) return null;
        const proxies = parsed.proxies.map((item: Record<string, any>) => convertYamlProxyToObject(item)).filter((p): p is ProxyNode => !!p);
        if (!proxies.length) return null;
        const overrides = deepCopy(parsed) as MutableConfig;
        delete overrides.proxies;
        return { type: 'yamlConfig', proxies, config: Object.keys(overrides).length ? overrides : null };
    } catch { return null; }
}

function surgeGroup(line: unknown): ClashProxyGroup | null {
    if (typeof line !== 'string') return null;
    const match = line.match(/^(.+?)\s*=\s*(\w[\w-]*)(?:,\s*(.*))?$/);
    if (!match) return null;
    const members: string[] = [];
    const extras: Record<string, string> = {};
    for (const part of (match[3] || '').split(/,\s*/).filter(Boolean)) {
        const eq = part.indexOf('=');
        if (eq > 0) extras[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
        else members.push(part.trim());
    }
    return { name: match[1].trim(), type: match[2].toLowerCase() === 'url-test' ? 'url-test' : 'select', proxies: members, ...(extras.url ? { url: extras.url } : {}), ...(extras.interval ? { interval: Number(extras.interval) || 300 } : {}) };
}

export function parseSurgeIni(content: string): ParsedSubscriptionConfig | null {
    if (!/\[Proxy\]/i.test(content) && !(/\[General\]/i.test(content) && /\[Rule\]/i.test(content))) return null;
    try {
        const parsed = convertSurgeIniToJson(content);
        if (!Array.isArray(parsed.proxies) || !parsed.proxies.length) return null;
        const proxies = parsed.proxies.map((line: string) => convertSurgeProxyToObject(line)).filter((p: ProxyNode | null): p is ProxyNode => !!p);
        if (!proxies.length) return null;
        const overrides = deepCopy(parsed) as MutableConfig;
        delete overrides.proxies;
        if (Array.isArray(parsed['proxy-groups'])) {
            const groups = parsed['proxy-groups'].map(surgeGroup).filter((g: ClashProxyGroup | null): g is ClashProxyGroup => !!g);
            if (groups.length) overrides['proxy-groups'] = groups; else delete overrides['proxy-groups'];
        } else delete overrides['proxy-groups'];
        return { type: 'surgeConfig', proxies, config: Object.keys(overrides).length ? overrides : null };
    } catch { return null; }
}

export function parseSubscriptionContent(content: unknown): ParsedSubscriptionConfig | string[] {
    if (typeof content !== 'string' || !content.trim()) return [];
    const text = content.trim();
    return parseSingboxJson(text) ?? parseClashYaml(text) ?? parseSurgeIni(text) ?? text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}
