import type { ClashConfig, RuleInput, Translator } from '../../types/index.js';

export function emitClashRules(rules: RuleInput[] = [], translator?: Translator): string[] {
    if (!translator) throw new Error('emitClashRules requires a translator function');
    const out: string[] = [];
    const target = (rule: RuleInput) => translator(`outboundNames.${rule.outbound}`);
    for (const rule of rules) {
        for (const cidr of rule.src_ip_cidr ?? []) if (cidr) out.push(`SRC-IP-CIDR,${cidr},${target(rule)}`);
        for (const suffix of rule.domain_suffix ?? []) if (suffix) out.push(`DOMAIN-SUFFIX,${suffix},${target(rule)}`);
        for (const keyword of rule.domain_keyword ?? []) if (keyword) out.push(`DOMAIN-KEYWORD,${keyword},${target(rule)}`);
        if (rule.site_rules?.[0]) for (const site of rule.site_rules) out.push(`RULE-SET,${site},${target(rule)}`);
        if (rule.ip_rules?.[0]) for (const ip of rule.ip_rules) out.push(`RULE-SET,${ip}-ip,${target(rule)},no-resolve`);
        for (const cidr of rule.ip_cidr ?? []) if (cidr) out.push(`IP-CIDR,${cidr},${target(rule)},no-resolve`);
    }
    return out;
}

export function sanitizeClashProxyGroups(config: ClashConfig): void {
    const groups = config['proxy-groups'];
    if (!Array.isArray(groups) || !groups.length) return;
    const isName = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
    const valid = new Set<string>(['DIRECT', 'REJECT']);
    for (const proxy of config.proxies ?? []) if (isName(proxy.name)) valid.add(proxy.name);
    for (const group of groups) if (isName(group.name)) valid.add(group.name);
    config['proxy-groups'] = groups.map(group => {
        if (!group || !Array.isArray(group.proxies)) return group;
        const deduped = [...new Set(group.proxies.filter(isName))];
        return { ...group, proxies: Array.isArray(group.use) && group.use.length ? deduped : deduped.filter(name => valid.has(name)) };
    });
}
