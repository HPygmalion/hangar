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
    // A custom rule may carry its own default (e.g. "DIRECT") in customRules;
    // honour it instead of hardcoding group names in the builders.
    const wanted = typeof defaultMember === 'string' ? defaultMember.trim() : '';
    if (!wanted) return members;
    const upper = wanted.toUpperCase();
    const target = upper === 'DIRECT' ? 'DIRECT' : upper === 'REJECT' ? 'REJECT' : wanted;
    const index = members.indexOf(target);
    if (index <= 0) return members;
    return [target, ...members.filter((_, i) => i !== index)];
}
