import { DIRECT_DEFAULT_RULES, REJECT_ACTION_RULES } from '../../config/rules.js';

const normalize = (value) => typeof value === 'string' ? value.trim() : value;

export function uniqueNames(names = []) {
    const seen = new Set();
    const result = [];
    names.forEach(name => {
        if (typeof name !== 'string') return;
        const normalized = normalize(name);
        if (!normalized || seen.has(normalized)) return;
        seen.add(normalized);
        result.push(normalized);
    });
    return result;
}

export function withDirectReject(options = [], { includeReject = true } = {}) {
    return uniqueNames([
        ...options,
        'DIRECT',
        ...(includeReject ? ['REJECT'] : [])
    ]);
}

export function buildNodeSelectMembers({ proxyList = [], translator, groupByCountry = false, manualGroupName, countryGroupNames = [], includeAutoSelect = true, includeReject = true }) {
    if (!translator) {
        throw new Error('buildNodeSelectMembers requires a translator function');
    }
    const autoName = translator('outboundNames.Auto Select');
    const base = groupByCountry
        ? [
            ...(includeAutoSelect ? [autoName] : []),
            ...(manualGroupName ? [manualGroupName] : []),
            ...countryGroupNames
        ]
        : [
            ...(includeAutoSelect ? [autoName] : []),
            ...proxyList
        ];
    return withDirectReject(base, { includeReject });
}

export function buildSelectorMembers({ proxyList = [], translator, groupByCountry = false, manualGroupName, countryGroupNames = [], includeAutoSelect = true, includeReject = true }) {
    if (!translator) {
        throw new Error('buildSelectorMembers requires a translator function');
    }
    const base = groupByCountry
        ? [
            translator('outboundNames.Node Select'),
            ...(includeAutoSelect ? [translator('outboundNames.Auto Select')] : []),
            ...(manualGroupName ? [manualGroupName] : []),
            ...countryGroupNames
        ]
        : [
            translator('outboundNames.Node Select'),
            ...proxyList
        ];
    return withDirectReject(base, { includeReject });
}

export function buildCustomRuleMembers({ proxyList = [], translator, manualGroupName, countryGroupNames = [], groupByCountry = false, defaultMember = null, includeAutoSelect = true, includeReject = true }) {
    if (!translator) {
        throw new Error('buildCustomRuleMembers requires a translator function');
    }
    const useCountryGroups = groupByCountry && countryGroupNames.length > 0;
    const members = withDirectReject([
        translator('outboundNames.Node Select'),
        ...(includeAutoSelect ? [translator('outboundNames.Auto Select')] : []),
        ...(manualGroupName ? [manualGroupName] : []),
        ...(useCountryGroups ? countryGroupNames : proxyList)
    ], { includeReject });
    return withDefaultMember(members, defaultMember);
}

// The single place that maps a built-in outbound to its default member.
// Adapters differ only in how they render REJECT (Sing-box routes to a
// reject action instead of a selector), not in this policy.
export function outboundDefaultMember(outbound) {
    if (REJECT_ACTION_RULES.has(outbound)) return 'REJECT';
    if (DIRECT_DEFAULT_RULES.has(outbound)) return 'DIRECT';
    return null;
}

// Move the preferred member to the front. A custom rule may carry its own
// default (e.g. "DIRECT") in customRules; honour it instead of hardcoding
// group names in the builders.
export function withDefaultMember(members, defaultMember) {
    const wanted = typeof defaultMember === 'string' ? defaultMember.trim() : '';
    if (!wanted) return members;
    const upper = wanted.toUpperCase();
    const target = upper === 'DIRECT' ? 'DIRECT' : upper === 'REJECT' ? 'REJECT' : wanted;
    const index = members.indexOf(target);
    if (index <= 0) return members;
    return [target, ...members.filter((_, i) => i !== index)];
}
