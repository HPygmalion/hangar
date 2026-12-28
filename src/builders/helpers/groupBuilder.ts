import { DIRECT_DEFAULT_RULES, REJECT_ACTION_RULES } from '../../config/rules.js';
import type { Translator } from '../../types/index.js';

// Group members are client identifiers: keep the original value so a reference
// still matches a node whose name has leading or trailing whitespace. Country
// detection normalizes names separately.
export function uniqueNames(names: unknown[] = []): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    names.forEach(name => {
        if (typeof name !== 'string' || name.trim() === '') return;
        if (seen.has(name)) return;
        seen.add(name);
        result.push(name);
    });
    return result;
}

export function withDirectReject(
    options: unknown[] = [],
    { includeReject = true }: { includeReject?: boolean } = {}
): string[] {
    return uniqueNames([
        ...options,
        'DIRECT',
        ...(includeReject ? ['REJECT'] : [])
    ]);
}

export function buildNodeSelectMembers({
    proxyList = [],
    translator,
    groupByCountry = false,
    manualGroupName,
    countryGroupNames = [],
    includeAutoSelect = true,
    includeReject = true
}: {
    proxyList?: string[];
    translator?: Translator;
    groupByCountry?: boolean;
    manualGroupName?: string | null;
    countryGroupNames?: string[];
    includeAutoSelect?: boolean;
    includeReject?: boolean;
}): string[] {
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

export function buildSelectorMembers({
    proxyList = [],
    translator,
    groupByCountry = false,
    manualGroupName,
    countryGroupNames = [],
    includeAutoSelect = true,
    includeReject = true
}: {
    proxyList?: string[];
    translator?: Translator;
    groupByCountry?: boolean;
    manualGroupName?: string | null;
    countryGroupNames?: string[];
    includeAutoSelect?: boolean;
    includeReject?: boolean;
}): string[] {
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

export function buildCustomRuleMembers({
    proxyList = [],
    translator,
    manualGroupName,
    countryGroupNames = [],
    groupByCountry = false,
    defaultMember = null,
    includeAutoSelect = true,
    includeReject = true
}: {
    proxyList?: string[];
    translator?: Translator;
    manualGroupName?: string | null;
    countryGroupNames?: string[];
    groupByCountry?: boolean;
    defaultMember?: string | null;
    includeAutoSelect?: boolean;
    includeReject?: boolean;
}): string[] {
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
export function outboundDefaultMember(outbound: unknown): string | null {
    if (REJECT_ACTION_RULES.has(outbound as string)) return 'REJECT';
    if (DIRECT_DEFAULT_RULES.has(outbound as string)) return 'DIRECT';
    return null;
}

// Move the preferred member to the front. A custom rule may carry its own
// default (e.g. "DIRECT") in customRules; honour it instead of hardcoding
// group names in the builders.
export function withDefaultMember(members: string[], defaultMember: unknown): string[] {
    const wanted = typeof defaultMember === 'string' ? defaultMember.trim() : '';
    if (!wanted) return members;
    const upper = wanted.toUpperCase();
    const target = upper === 'DIRECT' ? 'DIRECT' : upper === 'REJECT' ? 'REJECT' : wanted;
    const index = members.indexOf(target);
    if (index <= 0) return members;
    return [target, ...members.filter((_, i) => i !== index)];
}
