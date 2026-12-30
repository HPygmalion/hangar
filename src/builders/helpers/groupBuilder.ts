import { DIRECT_DEFAULT_RULES, REJECT_ACTION_RULES } from '../../config/rules.js';
import type { Translator } from '../../types/index.js';

export function uniqueNames(names: unknown[] = []): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const name of names) {
        if (typeof name !== 'string' || !name.trim() || seen.has(name)) continue;
        seen.add(name);
        out.push(name);
    }
    return out;
}

export function withDirectReject(options: unknown[] = [], { includeReject = true }: { includeReject?: boolean } = {}): string[] {
    return uniqueNames([...options, 'DIRECT', ...(includeReject ? ['REJECT'] : [])]);
}

type SelectorArgs = {
    proxyList?: string[];
    translator?: Translator;
    groupByCountry?: boolean;
    manualGroupName?: string | null;
    countryGroupNames?: string[];
    includeAutoSelect?: boolean;
    includeReject?: boolean;
};

function requireTranslator(t: Translator | undefined): Translator {
    if (!t) throw new Error('Translator is required');
    return t;
}

export function buildNodeSelectMembers(args: SelectorArgs = {}): string[] {
    const t = requireTranslator(args.translator);
    const auto = t('outboundNames.Auto Select');
    const items = args.groupByCountry
        ? [...(args.includeAutoSelect === false ? [] : [auto]), ...(args.manualGroupName ? [args.manualGroupName] : []), ...(args.countryGroupNames ?? [])]
        : [...(args.includeAutoSelect === false ? [] : [auto]), ...(args.proxyList ?? [])];
    return withDirectReject(items, { includeReject: args.includeReject ?? true });
}

export function buildSelectorMembers(args: SelectorArgs = {}): string[] {
    const t = requireTranslator(args.translator);
    const items = args.groupByCountry
        ? [t('outboundNames.Node Select'), ...(args.includeAutoSelect === false ? [] : [t('outboundNames.Auto Select')]), ...(args.manualGroupName ? [args.manualGroupName] : []), ...(args.countryGroupNames ?? [])]
        : [t('outboundNames.Node Select'), ...(args.proxyList ?? [])];
    return withDirectReject(items, { includeReject: args.includeReject ?? true });
}

export function buildCustomRuleMembers(args: SelectorArgs & { defaultMember?: string | null } = {}): string[] {
    const t = requireTranslator(args.translator);
    const routed = args.groupByCountry && (args.countryGroupNames?.length ?? 0) > 0;
    const members = withDirectReject([
        t('outboundNames.Node Select'),
        ...(args.includeAutoSelect === false ? [] : [t('outboundNames.Auto Select')]),
        ...(args.manualGroupName ? [args.manualGroupName] : []),
        ...(routed ? args.countryGroupNames! : (args.proxyList ?? [])),
    ], { includeReject: args.includeReject ?? true });
    return withDefaultMember(members, args.defaultMember);
}

export function outboundDefaultMember(outbound: unknown): string | null {
    if (typeof outbound !== 'string') return null;
    if (REJECT_ACTION_RULES.has(outbound)) return 'REJECT';
    return DIRECT_DEFAULT_RULES.has(outbound) ? 'DIRECT' : null;
}

export function withDefaultMember(members: string[], preferred: unknown): string[] {
    if (typeof preferred !== 'string' || !preferred.trim()) return [...members];
    const wanted = preferred.trim();
    const upper = wanted.toUpperCase();
    const target = upper === 'DIRECT' ? 'DIRECT' : upper === 'REJECT' ? 'REJECT' : wanted;
    const index = members.indexOf(target);
    if (index <= 0) return [...members];
    return [target, ...members.filter((_, i) => i !== index)];
}
