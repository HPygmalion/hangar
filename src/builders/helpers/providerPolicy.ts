const ALWAYS_KINDS = new Set<string>(['auto-select', 'manual-switch', 'country']);

// One place decides whether a group references proxy-providers.
// Auto/manual/country groups always do: provider nodes are ordinary nodes
// there. Selector-style groups reach provider nodes through those groups in
// country mode, and attach providers directly only in flat mode.
export function providerUseForGroup({
    kind,
    groupByCountry = false,
    providerNames = []
}: {
    kind?: string;
    groupByCountry?: boolean;
    providerNames?: unknown[];
} = {}): string[] {
    const names = [...new Set((providerNames || []).filter((name): name is string =>
        typeof name === 'string' && name.trim().length > 0
    ))];
    if (names.length === 0) return [];
    if (typeof kind === 'string' && ALWAYS_KINDS.has(kind)) return names;
    return groupByCountry ? [] : names;
}
