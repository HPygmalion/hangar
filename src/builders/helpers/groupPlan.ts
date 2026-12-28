import { groupProxiesByCountry } from '../../utils.js';
import {
    buildNodeSelectMembers,
    buildSelectorMembers,
    buildCustomRuleMembers,
    outboundDefaultMember,
    withDefaultMember,
    uniqueNames
} from './groupBuilder.js';
import type {
    CountryGroupInfo,
    CountryGroupPlan,
    CustomRuleGroupPlan,
    GroupCustomRule,
    GroupPlan,
    OutboundGroupPlan,
    Translator
} from '../../types/index.js';

// Compute the complete system group plan in one pass so adapters never have
// to build a group, discover country names later, and rewrite it.
export function buildGroupPlan({
    proxyList = [],
    providerNodeNames = [],
    translator,
    groupByCountry = false,
    includeAutoSelect = true,
    includeReject = true,
    outbounds = [],
    customRules = [],
    hasProviderSources = false
}: {
    proxyList?: unknown[];
    providerNodeNames?: string[];
    translator?: Translator;
    groupByCountry?: boolean;
    includeAutoSelect?: boolean;
    includeReject?: boolean;
    outbounds?: string[];
    customRules?: GroupCustomRule[];
    hasProviderSources?: boolean;
} = {}): GroupPlan {
    if (!translator) {
        throw new Error('buildGroupPlan requires a translator function');
    }

    const names = uniqueNames(proxyList);
    // Manual Switch is a country-mode group; flat mode never creates it.
    const manualGroupName = groupByCountry && (names.length > 0 || hasProviderSources)
        ? translator('outboundNames.Manual Switch')
        : null;

    let countryGroups: CountryGroupPlan[] = [];
    const countryGroupNames: string[] = [];

    if (groupByCountry) {
        const grouped = groupProxiesByCountry(names, {
            getName: name => name,
            preserveReferences: true
        });
        if (providerNodeNames.length > 0) {
            const providerGrouped = groupProxiesByCountry(providerNodeNames, { getName: (name: string) => name });
            Object.keys(providerGrouped).forEach(country => {
                if (!grouped[country]) {
                    grouped[country] = { ...providerGrouped[country], proxies: [] };
                }
            });
        }
        countryGroups = Object.keys(grouped).sort((a, b) => a.localeCompare(b)).map(country => {
            const { emoji, name, aliases, proxies } = grouped[country];
            const groupName = `${emoji} ${name}`;
            countryGroupNames.push(groupName);
            return { name: groupName, emoji, countryName: name, aliases, proxies };
        });
    }

    const selectorMembers = () => buildSelectorMembers({
        proxyList: names,
        translator,
        groupByCountry,
        manualGroupName,
        countryGroupNames,
        includeAutoSelect,
        includeReject
    });

    const outboundGroups: OutboundGroupPlan[] = (outbounds || []).map(outbound => {
        let members = selectorMembers();
        const preferred = outboundDefaultMember(outbound);
        if (preferred) members = withDefaultMember(members, preferred);
        return { outbound, name: translator(`outboundNames.${outbound}`), members, preferred };
    });

    const customRuleGroups: CustomRuleGroupPlan[] = (customRules || [])
        .filter(rule => rule && rule.name)
        .map(rule => ({
            rule,
            name: translator(`outboundNames.${rule.name}`),
            members: buildCustomRuleMembers({
                proxyList: names,
                translator,
                manualGroupName,
                countryGroupNames,
                groupByCountry,
                defaultMember: rule.default,
                includeAutoSelect,
                includeReject
            })
        }));

    return {
        proxyList: names,
        autoSelect: includeAutoSelect ? { name: translator('outboundNames.Auto Select'), members: names } : null,
        nodeSelect: {
            name: translator('outboundNames.Node Select'),
            members: buildNodeSelectMembers({
                proxyList: names,
                translator,
                groupByCountry,
                manualGroupName,
                countryGroupNames,
                includeAutoSelect,
                includeReject
            })
        },
        manualSwitch: manualGroupName ? { name: manualGroupName, members: names } : null,
        countryGroups,
        countryGroupNames,
        outboundGroups,
        customRuleGroups,
        fallback: { name: translator('outboundNames.Fall Back'), members: selectorMembers() }
    };
}
