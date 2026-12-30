// Hangar save-time hard limits for the Cloudflare Workers Free tier.
// Phase 0 benchmark (scripts/bench-hangar-phase0.ts, 384 combos): at 1000
// synthetic nodes the largest nodes_json was ~460 KB and the largest
// rendered cache ~663 KB, so byte caps are not the binding constraint.
// Local workerd (Miniflare) render timings for the heaviest Clash combo:
// 100 nodes 4 ms, 300 nodes 7 ms, 500 nodes 11 ms, 1000 nodes 21 ms.
// Applying the Phase 0 5 ms CPU gate selects the 100-node tier. Byte caps
// keep every D1 row safely below the 2,000,000-byte single-row limit.
// Real production CPU time on the Free tier is still unverified and is
// mitigated by lazy rendering + output_cache_prev last-good fallback.
export const HANGAR_LIMITS = {
    maxSourceNodes: 100,
    maxSourceNodesJsonBytes: 1_500_000,
    maxSourceRowBytes: 1_500_000,
    maxOutputNodes: 100,
    maxRenderedCacheBytes: 1_500_000,
    maxFetchBytes: 5_000_000,
    maxPendingNodesJsonBytes: 1_500_000,
    cronHeartbeatMinutes: 5,
    cronDailyRuns: 288,
} as const;

export type HangarLimits = typeof HANGAR_LIMITS;
