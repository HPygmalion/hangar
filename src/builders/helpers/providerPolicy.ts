const DIRECT_PROVIDER_KINDS = new Set(['auto-select', 'manual-switch', 'country']);

export function providerUseForGroup(args: { kind?: string; groupByCountry?: boolean; providerNames?: unknown[] } = {}): string[] {
    const names = [...new Set((args.providerNames ?? []).filter((name): name is string => typeof name === 'string' && name.trim().length > 0))];
    if (!names.length) return [];
    if (args.kind && DIRECT_PROVIDER_KINDS.has(args.kind)) return names;
    return args.groupByCountry ? [] : names;
}
