import { ClashConfigBuilder } from '../builders/ClashConfigBuilder.js';
import { SingboxConfigBuilder } from '../builders/SingboxConfigBuilder.js';
import { SurgeConfigBuilder } from '../builders/SurgeConfigBuilder.js';
import { CLASH_CONFIG, SING_BOX_CONFIG, SURGE_CONFIG, UNIFIED_RULES, parseCustomRules, parseStoredSelectedRules } from '../config/index.js';
import { createTranslator } from '../i18n/index.js';
import { deepCopy, encodeBase64 } from '../utils.js';
import yaml from 'js-yaml';
import { proxyToShareLink } from './v2rayLinks.js';
import type { NormalizedNode, OutputFormat } from './types.js';
import type { ClashConfig, SingboxConfig, SurgeConfig } from '../types/index.js';

export interface RenderTemplate {
    base_preset: string;
    selected_rules_json?: string | null;
    group_by_country: boolean;
    auto_select: boolean;
    custom_rules_json: string;
}

function templateCustomRules(template: RenderTemplate): ReturnType<typeof parseCustomRules> {
    return parseCustomRules(template.custom_rules_json || '[]');
}

/**
 * Explicit per-template rule selection wins over the preset. An empty stored
 * selection is impossible (the API rejects it); corrupt JSON throws so the
 * render fails loudly and last-good cache fallback applies, instead of
 * silently rendering a different rule set.
 */
export function resolveTemplateRules(template: RenderTemplate): string | string[] {
    const stored = template.selected_rules_json;
    if (stored === null || stored === undefined || stored === '') return template.base_preset;
    let parsed: unknown;
    try {
        parsed = JSON.parse(stored);
    } catch {
        throw new Error('Invalid selected_rules_json');
    }
    if (!Array.isArray(parsed)) throw new Error('Invalid selected_rules_json');
    const resolved = parseStoredSelectedRules(stored);
    return resolved ?? template.base_preset;
}

function prepareProxies(nodes: NormalizedNode[]): { proxies: Array<Record<string, unknown>>; countryByName: Record<string, string> } {
    const used = new Set<string>();
    const countryByName: Record<string, string> = {};
    const proxies = nodes.map(node => {
        let tag = node.name;
        if (used.has(tag)) {
            let suffix = 2;
            while (used.has(`${tag} ${suffix}`)) suffix += 1;
            tag = `${tag} ${suffix}`;
        }
        used.add(tag);
        countryByName[tag] = node.country;
        return { ...node.proxy, tag };
    });
    return { proxies, countryByName };
}

export interface RenderStats {
    text: string;
    exported: number;
    exportedNames: string[];
    dropped: Array<{ name: string; proto: string }>;
}

function droppedFrom(
    input: Array<Record<string, unknown>>,
    exportedNames: string[],
    nameOf: (proxy: Record<string, unknown>) => string = proxy => String(proxy.tag ?? ''),
): Array<{ name: string; proto: string }> {
    const kept = new Set(exportedNames);
    return input
        .filter(proxy => !kept.has(nameOf(proxy)))
        .map(proxy => ({ name: String(proxy.tag ?? ''), proto: String(proxy.type ?? '') }));
}

// Types each client format can actually load. Builders pass unknown types
// through (Clash) or keep them in outbounds (Sing-box), which would make
// stats claim success for configs the client rejects wholesale.
const CLASH_SUPPORTED = new Set(['shadowsocks', 'vmess', 'vless', 'trojan', 'hysteria2', 'tuic', 'anytls']);
const SINGBOX_SUPPORTED = new Set(['shadowsocks', 'vmess', 'vless', 'trojan', 'anytls', 'hysteria2', 'tuic', 'socks', 'http']);

function supportedExportedNames(
    input: Array<Record<string, unknown>>,
    exportedNames: string[],
    supported: Set<string>,
): string[] {
    const typeByName = new Map(input.map(p => [String(p.tag ?? ''), String(p.type ?? '')]));
    return exportedNames.filter(name => supported.has(typeByName.get(name) ?? ''));
}

/**
 * The only Hangar render entry. It receives already-normalized nodes and a
 * policy template, then feeds builders directly — deliberately bypassing
 * parseCustomItems()/applyConfigOverrides()/providerUrls so an airport
 * subscription URL can never leak into a rendered client config.
 */
export async function renderWithStats(
    nodes: NormalizedNode[],
    template: RenderTemplate,
    format: OutputFormat
): Promise<RenderStats> {
    const customRules = templateCustomRules(template);
    const selectedRules = resolveTemplateRules(template);
    const groupByCountry = Boolean(template.group_by_country);
    const includeAutoSelect = Boolean(template.auto_select);
    const prepared = prepareProxies(nodes);
    const proxies = prepared.proxies;

    if (format === 'v2ray') {
        const pairs = proxies.map(proxy => ({ proxy, link: proxyToShareLink(proxy as never) }));
        const links = pairs.filter(p => p.link).map(p => p.link as string);
        return {
            text: encodeBase64(links.join('\n')),
            exported: links.length,
            exportedNames: pairs.filter(p => p.link).map(p => String(p.proxy.tag ?? '')),
            dropped: pairs.filter(p => !p.link).map(p => ({ name: String(p.proxy.tag ?? ''), proto: String(p.proxy.type ?? '') })),
        };
    }

    if (format === 'clash') {
        const base = deepCopy(CLASH_CONFIG) as ClashConfig;
        delete base['proxy-providers'];
        base['proxy-groups'] = [];
        base.proxies = [];
        const builder = new ClashConfigBuilder('', selectedRules as never, customRules, base, 'zh-CN', 'Hangar', groupByCountry, false, null, null, includeAutoSelect);
        builder.providerUrls = [];
        const clashProxies = proxies.filter(p => CLASH_SUPPORTED.has(String(p.type ?? '')));
        builder.config.proxies = clashProxies.map(proxy => builder.convertProxy(proxy)).filter(Boolean);
        builder.setCountryByName(prepared.countryByName);
        builder.addSelectors();
        const exportedNames = supportedExportedNames(proxies, (builder.config.proxies as Array<Record<string, unknown>>).map(p => String(p.name ?? p.tag ?? '')), CLASH_SUPPORTED);
        return { text: builder.renderConfig(), exported: exportedNames.length, exportedNames, dropped: droppedFrom(proxies, exportedNames) };
    }

    if (format === 'singbox') {
        const base = deepCopy(SING_BOX_CONFIG) as SingboxConfig;
        delete (base as Record<string, unknown>)['outbound_providers'];
        base.outbounds = (base.outbounds ?? []).filter(outbound => !('providers' in outbound));
        const builder = new SingboxConfigBuilder('', selectedRules as never, customRules, base, 'zh-CN', 'Hangar', groupByCountry, false, null, null, '1.14', includeAutoSelect);
        builder.providerUrls = [];
        const singboxProxies = proxies.filter(p => SINGBOX_SUPPORTED.has(String(p.type ?? '')));
        const converted = singboxProxies.map(proxy => builder.convertProxy(proxy)).filter((outbound): outbound is NonNullable<typeof outbound> => Boolean(outbound));
        builder.config.outbounds = [...(builder.config.outbounds ?? []), ...converted];
        builder.setCountryByName(prepared.countryByName);
        builder.addSelectors();
        const config = builder.renderConfig() as SingboxConfig;
        delete (config as Record<string, unknown>)['outbound_providers'];
        for (const outbound of config.outbounds ?? []) delete (outbound as Record<string, unknown>)['providers'];
        const exportedNames = supportedExportedNames(proxies, converted.map(o => String((o as Record<string, unknown>).tag ?? '')), SINGBOX_SUPPORTED);
        return { text: JSON.stringify(config), exported: exportedNames.length, exportedNames, dropped: droppedFrom(proxies, exportedNames) };
    }

    const base = deepCopy(SURGE_CONFIG) as SurgeConfig;
    const builder = new SurgeConfigBuilder('', selectedRules as never, customRules, base, 'zh-CN', 'Hangar', groupByCountry, includeAutoSelect);
    builder.providerUrls = [];
    builder.config.proxies = proxies.map(proxy => builder.convertProxy({
        ...proxy,
        tag: String(proxy.tag ?? '').replace(/[\r\n,=]/g, ' ').trim(),
    })).filter(Boolean);
    builder.setCountryByName(prepared.countryByName);
    builder.addSelectors();
    // Never echo the request URL (it can carry gates/tokens) into a Hangar
    // render; /sub/:token is the managed refresh URL and belongs in headers.
    builder.setSubscriptionUrl(null);
    const valid = builder.getValidProxies();
    const exportedNames = valid.map(line => line.split('=')[0].trim());
    // Surge branch sanitizes tags (commas/equals become spaces) before
    // conversion, so compare against sanitized input names.
    const surgeName = (proxy: Record<string, unknown>) => String(proxy.tag ?? '').replace(/[\r\n,=]/g, ' ').trim();
    return { text: builder.renderConfig(), exported: exportedNames.length, exportedNames, dropped: droppedFrom(proxies, exportedNames, surgeName) };
}

export async function renderFromNodesAndTemplate(
    nodes: NormalizedNode[],
    template: RenderTemplate,
    format: OutputFormat
): Promise<string> {
    return (await renderWithStats(nodes, template, format)).text;
}

export interface PreviewGroup {
    name: string;
    members: string[];
    type?: string;
    kind?: 'policy' | 'node';
    defaultMember?: string | null;
    isFallback?: boolean;
}

export function parseClashGroups(rendered: string): PreviewGroup[] {
    const config = yaml.load(rendered) as { 'proxy-groups'?: Array<{ name?: unknown; type?: unknown; proxies?: unknown }> } | null;
    return (config?.['proxy-groups'] ?? []).map(group => ({
        name: String(group.name ?? ''),
        members: Array.isArray(group.proxies) ? group.proxies.map(String) : [],
        ...(typeof group.type === 'string' && group.type ? { type: group.type } : {}),
    }));
}

export function parseSingboxGroups(rendered: string): PreviewGroup[] {
    try {
        const config = JSON.parse(rendered) as { outbounds?: Array<{ tag?: unknown; type?: unknown; outbounds?: unknown }> };
        return (config.outbounds ?? [])
            .filter(o => Array.isArray(o.outbounds))
            .map(o => ({
                name: String(o.tag ?? ''),
                members: (o.outbounds as unknown[]).map(String),
                ...(typeof o.type === 'string' && o.type ? { type: o.type } : {}),
            }));
    } catch {
        return [];
    }
}

export function parseSurgeGroups(rendered: string): PreviewGroup[] {
    const groups: PreviewGroup[] = [];
    let inSection = false;
    for (const rawLine of rendered.split('\n')) {
        const line = rawLine.trim();
        if (/^\[.+\]$/.test(line)) {
            inSection = line.toLowerCase() === '[proxy group]';
            continue;
        }
        if (!inSection || !line || line.startsWith('#') || line.startsWith(';')) continue;
        const eq = line.indexOf('=');
        if (eq < 0) continue;
        const name = line.slice(0, eq).trim();
        const rest = line.slice(eq + 1).split(',').map(s => s.trim()).filter(Boolean);
        const type = rest[0] || undefined;
        // Strip Surge key=value options (e.g. url=..., interval=...) from member list.
        const members = rest.slice(1).filter(token => !token.includes('='));
        groups.push({ name, members, ...(type ? { type } : {}) });
    }
    return groups;
}

export function classifyPreviewGroups(groups: PreviewGroup[], template: RenderTemplate): PreviewGroup[] {
    const t = createTranslator('zh-CN');
    const nodeNames = new Set<string>([
        t('outboundNames.Auto Select'),
        t('outboundNames.Manual Switch'),
    ]);
    const policyNames = new Set<string>([
        t('outboundNames.Node Select'),
        t('outboundNames.Fall Back'),
        ...UNIFIED_RULES.map(rule => t(`outboundNames.${rule.name}`)),
    ]);
    const fallbackName = t('outboundNames.Fall Back');
    for (const rule of templateCustomRules(template)) {
        if (rule.name) {
            policyNames.add(rule.name);
            policyNames.add(t(`outboundNames.${rule.name}`));
        }
    }
    return groups.map(group => {
        const isFallback = group.name === fallbackName;
        const isNode = nodeNames.has(group.name) || (!policyNames.has(group.name) && (group.type === 'url-test' || group.type === 'urltest' || group.type === 'load-balance' || !policyNames.has(group.name)));
        const kind: 'policy' | 'node' = policyNames.has(group.name) && !nodeNames.has(group.name) ? 'policy' : (isNode ? 'node' : 'policy');
        const defaultMember = kind === 'policy' ? (group.members[0] ?? null) : null;
        return { ...group, kind, defaultMember, ...(isFallback ? { isFallback: true } : {}) };
    });
}

/** Groups derived from the actual render in the target format — never another format's plan. */
export async function previewGroupPlan(
    nodes: NormalizedNode[],
    template: RenderTemplate,
    format: OutputFormat = 'clash'
): Promise<PreviewGroup[]> {
    if (format === 'v2ray') return [];
    const rendered = await renderFromNodesAndTemplate(nodes, template, format);
    const parsed = format === 'singbox' ? parseSingboxGroups(rendered)
        : format === 'surge' ? parseSurgeGroups(rendered)
        : parseClashGroups(rendered);
    return classifyPreviewGroups(parsed, template);
}
