const ALWAYS_KINDS = new Set(['auto-select', 'manual-switch', 'country']);

// One place decides whether a group references proxy-providers.
// Auto/manual/country groups always do: provider nodes are ordinary nodes
// there. Selector-style groups reach provider nodes through those groups in
// country mode, and attach providers directly only in flat mode.
export function providerUseForGroup({ kind, groupByCountry = false, providerNames = [] } = {}) {
    const names = [...new Set((providerNames || []).filter(name => typeof name === 'string' && name.trim()))];
    if (names.length === 0) return [];
    if (ALWAYS_KINDS.has(kind)) return names;
    return groupByCountry ? [] : names;
}
