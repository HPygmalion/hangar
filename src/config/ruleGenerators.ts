import { PREDEFINED_RULE_SETS, UNIFIED_RULES } from './rules.js';
import { CLASH_IP_RULE_SET_BASE_URL, CLASH_SITE_RULE_SET_BASE_URL, IP_RULE_SET_BASE_URL, SITE_RULE_SET_BASE_URL } from './ruleUrls.js';
import { normalizeCustomRules } from './customRules.js';
import type { ClashRuleProvider, GeneratedRule, RuleSetDefinition, SelectedRules } from '../types/index.js';

function selectedNames(selected: SelectedRules): string[] {
    if (typeof selected === 'string' && PREDEFINED_RULE_SETS[selected]) return PREDEFINED_RULE_SETS[selected];
    if (Array.isArray(selected) && selected.length) return selected;
    return PREDEFINED_RULE_SETS.minimal;
}

export function getOutbounds(selected: unknown): string[] {
    if (!Array.isArray(selected)) return [];
    return UNIFIED_RULES.filter(rule => selected.includes(rule.name)).map(rule => rule.name);
}

export function generateRules(selected: SelectedRules = [], custom: unknown = []): GeneratedRule[] {
    const names = new Set(selectedNames(selected));
    const builtin: GeneratedRule[] = UNIFIED_RULES.filter(rule => names.has(rule.name)).map(rule => ({
        site_rules: [...rule.site_rules], ip_rules: [...rule.ip_rules], outbound: rule.name,
    }));
    const own = normalizeCustomRules(custom).filter(rule => rule.name).map(rule => ({
        site_rules: [...rule.site], ip_rules: [...rule.ip],
        domain_suffix: [...rule.domain_suffix], domain_keyword: [...rule.domain_keyword], ip_cidr: [...rule.ip_cidr],
        src_ip_cidr: [...rule.src_ip_cidr], protocol: [...rule.protocol],
        outbound: rule.name,
    }));
    return [...own, ...builtin];
}

export function generateRuleSets(selected: SelectedRules = [], custom: unknown = []) {
    const names = new Set(selectedNames(selected));
    const site = new Set<string>();
    const ip = new Set<string>();
    for (const rule of UNIFIED_RULES) if (names.has(rule.name)) { rule.site_rules.forEach(v => site.add(v)); rule.ip_rules.forEach(v => ip.add(v)); }
    for (const rule of ['geolocation-cn', 'cn', 'geolocation-!cn']) site.add(rule);
    for (const rule of normalizeCustomRules(custom)) { rule.site.forEach(v => site.add(v)); rule.ip.forEach(v => ip.add(v)); }
    const site_rule_sets: RuleSetDefinition[] = [...site].map(tag => ({ tag, type: 'remote', format: 'binary', url: `${SITE_RULE_SET_BASE_URL}${tag}.srs` }));
    const ip_rule_sets: RuleSetDefinition[] = [...ip].map(tag => ({ tag: `${tag}-ip`, type: 'remote', format: 'binary', url: `${IP_RULE_SET_BASE_URL}${tag}.srs` }));
    return { site_rule_sets, ip_rule_sets };
}

export function generateClashRuleSets(selected: SelectedRules = [], custom: unknown = [], useMrs = true) {
    const names = new Set(selectedNames(selected));
    const format = useMrs ? 'mrs' : 'yaml';
    const ext = useMrs ? '.mrs' : '.yaml';
    const siteSet = new Set<string>();
    const ipSet = new Set<string>();
    for (const rule of UNIFIED_RULES) if (names.has(rule.name)) { rule.site_rules.forEach(v => siteSet.add(v)); rule.ip_rules.forEach(v => ipSet.add(v)); }
    const customRules = normalizeCustomRules(custom);
    for (const rule of customRules) { rule.site.forEach(v => siteSet.add(v)); rule.ip.forEach(v => ipSet.add(v)); }
    const site_rule_providers: Record<string, ClashRuleProvider> = {};
    const ip_rule_providers: Record<string, ClashRuleProvider> = {};
    const provider = (behavior: 'domain' | 'ipcidr', base: string, key: string, file: string): ClashRuleProvider => ({
        type: 'http', format, behavior, url: `${base}${file}${ext}`, path: `./ruleset/${file}${ext}`, interval: 86400,
    });
    for (const site of siteSet) site_rule_providers[site] = provider('domain', CLASH_SITE_RULE_SET_BASE_URL, site, site);
    for (const ip of ipSet) ip_rule_providers[`${ip}-ip`] = provider('ipcidr', CLASH_IP_RULE_SET_BASE_URL, `${ip}-ip`, `${ip}-ip`);
    if (!site_rule_providers['geolocation-!cn']) site_rule_providers['geolocation-!cn'] = provider('domain', CLASH_SITE_RULE_SET_BASE_URL, 'geolocation-!cn', 'geolocation-!cn');
    return { site_rule_providers, ip_rule_providers };
}
