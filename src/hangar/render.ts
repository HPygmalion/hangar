import { ClashConfigBuilder } from '../builders/ClashConfigBuilder.js';
import { SingboxConfigBuilder } from '../builders/SingboxConfigBuilder.js';
import { SurgeConfigBuilder } from '../builders/SurgeConfigBuilder.js';
import { CLASH_CONFIG, SING_BOX_CONFIG, SURGE_CONFIG, parseCustomRules } from '../config/index.js';
import { deepCopy, encodeBase64 } from '../utils.js';
import { buildGroupPlan } from '../builders/helpers/groupPlan.js';
import { createTranslator } from '../i18n/index.js';
import { proxyToShareLink } from './v2rayLinks.js';
import type { NormalizedNode, OutputFormat } from './types.js';
import type { ClashConfig, SingboxConfig, SurgeConfig } from '../types/index.js';

export interface RenderTemplate {
    base_preset: string;
    group_by_country: boolean;
    auto_select: boolean;
    custom_rules_json: string;
}

function templateCustomRules(template: RenderTemplate): ReturnType<typeof parseCustomRules> {
    return parseCustomRules(template.custom_rules_json || '[]');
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

/**
 * The only Hangar render entry. It receives already-normalized nodes and a
 * policy template, then feeds builders directly — deliberately bypassing
 * parseCustomItems()/applyConfigOverrides()/providerUrls so an airport
 * subscription URL can never leak into a rendered client config.
 */
export async function renderFromNodesAndTemplate(
    nodes: NormalizedNode[],
    template: RenderTemplate,
    format: OutputFormat
): Promise<string> {
    const customRules = templateCustomRules(template);
    const groupByCountry = Boolean(template.group_by_country);
    const includeAutoSelect = Boolean(template.auto_select);
    const prepared = prepareProxies(nodes);
    const proxies = prepared.proxies;

    if (format === 'v2ray') {
        const links = proxies.map(proxyToShareLink).filter((link): link is string => Boolean(link));
        return encodeBase64(links.join('\n'));
    }

    if (format === 'clash') {
        const base = deepCopy(CLASH_CONFIG) as ClashConfig;
        delete base['proxy-providers'];
        base['proxy-groups'] = [];
        base.proxies = [];
        const builder = new ClashConfigBuilder('', template.base_preset, customRules, base, 'zh-CN', 'Hangar', groupByCountry, false, null, null, includeAutoSelect);
        builder.providerUrls = [];
        builder.config.proxies = proxies.map(proxy => builder.convertProxy(proxy)).filter(Boolean);
        builder.setCountryByName(prepared.countryByName);
        builder.addSelectors();
        return builder.renderConfig();
    }

    if (format === 'singbox') {
        const base = deepCopy(SING_BOX_CONFIG) as SingboxConfig;
        delete (base as Record<string, unknown>)['outbound_providers'];
        base.outbounds = (base.outbounds ?? []).filter(outbound => !('providers' in outbound));
        const builder = new SingboxConfigBuilder('', template.base_preset, customRules, base, 'zh-CN', 'Hangar', groupByCountry, false, null, null, '1.14', includeAutoSelect);
        builder.providerUrls = [];
        const converted = proxies.map(proxy => builder.convertProxy(proxy)).filter((outbound): outbound is NonNullable<typeof outbound> => Boolean(outbound));
        builder.config.outbounds = [...(builder.config.outbounds ?? []), ...converted];
        builder.setCountryByName(prepared.countryByName);
        builder.addSelectors();
        const config = builder.renderConfig() as SingboxConfig;
        delete (config as Record<string, unknown>)['outbound_providers'];
        for (const outbound of config.outbounds ?? []) delete (outbound as Record<string, unknown>)['providers'];
        return JSON.stringify(config);
    }

    const base = deepCopy(SURGE_CONFIG) as SurgeConfig;
    const builder = new SurgeConfigBuilder('', template.base_preset, customRules, base, 'zh-CN', 'Hangar', groupByCountry, includeAutoSelect);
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
    return builder.renderConfig();
}

export function previewGroupPlan(nodes: NormalizedNode[], template: RenderTemplate): Array<{ name: string; members: string[] }> {
    const t = createTranslator('zh-CN');
    const plan = buildGroupPlan({
        proxyList: nodes.map(node => node.name),
        translator: t,
        groupByCountry: Boolean(template.group_by_country),
        includeAutoSelect: Boolean(template.auto_select),
        includeReject: true,
        outbounds: [],
        customRules: templateCustomRules(template),
        countryByName: Object.fromEntries(nodes.map(node => [node.name, node.country])),
    });
    const groups: Array<{ name: string; members: string[] }> = [{ name: plan.nodeSelect.name, members: plan.nodeSelect.members }];
    for (const country of plan.countryGroups) groups.push({ name: country.name, members: country.proxies });
    for (const item of plan.outboundGroups) groups.push({ name: item.name, members: item.members });
    for (const item of plan.customRuleGroups) groups.push({ name: item.name, members: item.members });
    return groups;
}
