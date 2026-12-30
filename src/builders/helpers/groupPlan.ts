import { COUNTRY_DATA, groupProxiesByCountry } from '../../utils.js';
import { OTHER_COUNTRY, countryDisplay } from '../../hangar/country.js';
import { buildCustomRuleMembers, buildNodeSelectMembers, buildSelectorMembers, outboundDefaultMember, uniqueNames, withDefaultMember } from './groupBuilder.js';
import type { CountryGroupPlan, CustomRuleGroupPlan, GroupCustomRule, GroupPlan, OutboundGroupPlan, Translator } from '../../types/index.js';

export function buildGroupPlan(args: {
    proxyList?: unknown[];
    providerNodeNames?: string[];
    translator?: Translator;
    groupByCountry?: boolean;
    includeAutoSelect?: boolean;
    includeReject?: boolean;
    outbounds?: string[];
    customRules?: GroupCustomRule[];
    hasProviderSources?: boolean;
    countryByName?: Record<string, string>;
} = {}): GroupPlan {
    if (!args.translator) throw new Error('buildGroupPlan requires a translator function');
    const t = args.translator;
    const names = uniqueNames(args.proxyList ?? []);
    const groupedCountry = args.groupByCountry === true;
    const manualName = groupedCountry && (names.length > 0 || args.hasProviderSources === true) ? t('outboundNames.Manual Switch') : null;
    const countryGroups: CountryGroupPlan[] = [];
    const countryGroupNames: string[] = [];
    if (groupedCountry) {
        const buckets = new Map<string, { name: string; emoji: string; aliases: string[]; proxies: string[] }>();
        const explicit = names.some(name => Object.prototype.hasOwnProperty.call(args.countryByName ?? {}, name));
        if (explicit) {
            for (const name of names) {
                const code = (args.countryByName ?? {})[name] ?? OTHER_COUNTRY;
                const shown = countryDisplay(code);
                const bucket = buckets.get(shown.name) ?? { name: shown.name, emoji: shown.emoji, aliases: [...(COUNTRY_DATA[code]?.aliases ?? [])], proxies: [] };
                bucket.proxies.push(name);
                buckets.set(shown.name, bucket);
            }
        } else {
            const byName = groupProxiesByCountry(names, { getName: name => name, preserveReferences: true });
            for (const [name, info] of Object.entries(byName)) buckets.set(name, { name, emoji: info.emoji, aliases: [...info.aliases], proxies: [...info.proxies] });
        }
        const providerNames = args.providerNodeNames ?? [];
        if (providerNames.length) {
            const found = groupProxiesByCountry(providerNames, { getName: name => name });
            for (const [name, info] of Object.entries(found)) {
                if (!buckets.has(name)) buckets.set(name, { name, emoji: info.emoji, aliases: [...info.aliases], proxies: [] });
            }
        }
        for (const key of [...buckets.keys()].sort((a, b) => a.localeCompare(b))) {
            const bucket = buckets.get(key)!;
            const name = `${bucket.emoji} ${bucket.name}`;
            countryGroupNames.push(name);
            countryGroups.push({ name, emoji: bucket.emoji, countryName: bucket.name, aliases: bucket.aliases, proxies: bucket.proxies });
        }
    }
    const baseArgs = { proxyList: names, translator: t, groupByCountry: groupedCountry, manualGroupName: manualName, countryGroupNames, includeAutoSelect: args.includeAutoSelect ?? true, includeReject: args.includeReject ?? true };
    const outboundGroups: OutboundGroupPlan[] = (args.outbounds ?? []).map(outbound => {
        const preferred = outboundDefaultMember(outbound);
        let members = buildSelectorMembers(baseArgs);
        if (preferred) members = withDefaultMember(members, preferred);
        return { outbound, name: t(`outboundNames.${outbound}`), members, preferred };
    });
    const customRuleGroups: CustomRuleGroupPlan[] = (args.customRules ?? []).filter(rule => rule?.name).map(rule => ({
        rule,
        name: t(`outboundNames.${rule.name}`),
        members: buildCustomRuleMembers({ ...baseArgs, defaultMember: rule.default }),
    }));
    return {
        proxyList: [...names],
        autoSelect: (args.includeAutoSelect ?? true) ? { name: t('outboundNames.Auto Select'), members: [...names] } : null,
        nodeSelect: { name: t('outboundNames.Node Select'), members: buildNodeSelectMembers(baseArgs) },
        manualSwitch: manualName ? { name: manualName, members: [...names] } : null,
        countryGroups,
        countryGroupNames,
        outboundGroups,
        customRuleGroups,
        fallback: { name: t('outboundNames.Fall Back'), members: buildSelectorMembers(baseArgs) },
    };
}
