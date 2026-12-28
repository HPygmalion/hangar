
import { SING_BOX_CONFIG, generateRuleSets, generateRules, getOutbounds, PREDEFINED_RULE_SETS, REJECT_ACTION_RULES } from '../config/index.js';
import { normalizeCustomRules } from '../config/customRules.js';
import { getNativeSingboxSource, isNativeSingboxOutbound } from '../parsers/subscription/subscriptionContentParser.js';
import { BaseConfigBuilder } from './BaseConfigBuilder.js';
import { deepCopy } from '../utils.js';
import { addProxyWithDedup } from './helpers/proxyHelpers.js';
import { buildGroupPlan } from './helpers/groupPlan.js';
import { normalizeGroupName } from './helpers/groupNameUtils.js';
import type {
    ClashProxyGroup,
    GeneratedRule,
    GroupPlan,
    MutableConfig,
    NativeSingboxSource,
    ProxyNode,
    RuleSetDefinition,
    SelectedRules,
    SingboxConfig,
    SingboxOutbound,
    TransportConfig
} from '../types/index.js';

const RULE_SET_HTTP_CLIENT_TAG = 'rule-set-download';
const RULE_SET_DIRECT_CLIENT: MutableConfig = { detour: 'DIRECT' };
const ANYTLS_OPTION_KEYS: Record<string, string> = {
    'idle-session-check-interval': 'idle_session_check_interval',
    'idle-session-timeout': 'idle_session_timeout',
    'min-idle-session': 'min_idle_session'
};

// sing-box V2Ray transports and the fields each accepts; sing-box rejects
// unknown types and fields, so one stray value would fail the whole config.
const SINGBOX_TRANSPORT_FIELDS: Record<string, string[]> = {
    http: ['host', 'path', 'method', 'headers', 'idle_timeout', 'ping_timeout'],
    ws: ['path', 'headers', 'max_early_data', 'early_data_header_name'],
    quic: [],
    grpc: ['service_name', 'idle_timeout', 'ping_timeout', 'permit_without_stream'],
    httpupgrade: ['host', 'path', 'headers']
};
const SINGBOX_TRANSPORT_ALIASES: Record<string, string> = { h2: 'http' };

// Returns null when sing-box has no equivalent (xhttp, kcp, ...): dropping
// that node keeps the rest of the config loadable.
function toSingboxTransport(transport: TransportConfig | null | undefined): MutableConfig | null | undefined {
    if (!transport?.type) return undefined;
    const type = SINGBOX_TRANSPORT_ALIASES[transport.type] ?? transport.type;
    const fields = SINGBOX_TRANSPORT_FIELDS[type];
    if (!fields) return null;
    const result: MutableConfig = { type };
    fields.forEach((key: string) => {
        if (transport[key] !== undefined) result[key] = transport[key];
    });
    return result;
}

// sing-box bundles only these SIP003 plugins, keyed by the IR's Clash names.
const SINGBOX_SS_PLUGINS: Record<string, { name: string; keys: Record<string, string> }> = {
    obfs: { name: 'obfs-local', keys: { mode: 'obfs', host: 'obfs-host' } },
    'v2ray-plugin': { name: 'v2ray-plugin', keys: {} }
};

// SIP003 reserves these as separators inside the options string.
const escapeSip003 = (value: unknown): string => String(value).replace(/[\\=;]/g, '\\$&');

// sing-box reads plugin options as a SIP003 string ("obfs=http;obfs-host=a.com")
// where a bare key is a flag, and fails the whole config on an object. Returns
// null when sing-box lacks the plugin, so only that node is dropped.
function toSingboxPlugin(
    plugin: string,
    opts: unknown
): { plugin: string; plugin_opts?: string } | null {
    const spec = SINGBOX_SS_PLUGINS[plugin];
    if (!spec) return null;
    const pluginOptions = opts && typeof opts === 'object' && !Array.isArray(opts)
        ? opts as Record<string, any>
        : {};
    const pluginOpts = Object.entries(pluginOptions).flatMap(([key, value]) => {
        const name = spec.keys[key] ?? key;
        if (value === true) return [name];
        // sing-box enables `tls` by mere presence, but reads `mux` as a
        // count whose absence means 1, so false needs a different spelling.
        if (value === false) return name === 'mux' ? ['mux=0'] : [];
        if (value == null || typeof value === 'object') return [];
        return [`${name}=${escapeSip003(value)}`];
    }).join(';');
    return { plugin: spec.name, ...(pluginOpts ? { plugin_opts: pluginOpts } : {}) };
}

// Mihomo's unitless rates are Mbps. A capital B means bytes, not bits.
// sing-box only accepts whole Mbps; never round a positive rate down to zero
// (zero disables the limit).
function toMbps(value: unknown): number | undefined {
    const match = /^(\d+)\s*(?:([KMGT]?)([Bb])ps)?$/.exec(String(value).trim());
    if (!match) return;
    const [, amount, prefix = 'M', unit] = match;
    const units: Record<string, number> = { '': 1, K: 1e3, M: 1e6, G: 1e9, T: 1e12 };
    const bits = Number(amount) * units[prefix] * (unit === 'B' ? 8 : 1);
    if (!Number.isSafeInteger(bits)) return;
    return bits > 0 ? Math.max(1, Math.floor(bits / 1e6)) : 0;
}

function toPortRange(range: string): string | undefined {
    const match = /^(\d+)\s*(?:[-:]\s*(\d+))?$/.exec(range.trim());
    if (!match) return;
    const start = Number(match[1]);
    const end = Number(match[2] ?? match[1]);
    if (start > 0 && start <= end && end <= 65535) return `${start}:${end}`;
}

function remapRuleSets(rules: unknown, aliases: Map<string, string>): void {
    if (!Array.isArray(rules)) return;
    const rename = (tag: any): any => aliases.get(tag) ?? tag;
    for (const rule of rules) {
        if (Array.isArray(rule?.rule_set)) rule.rule_set = rule.rule_set.map(rename);
        else if (typeof rule?.rule_set === 'string') rule.rule_set = rename(rule.rule_set);
        if (rule?.rules) remapRuleSets(rule.rules, aliases);
    }
}

function findHttpClient(clients: any[], tag: unknown): any {
    return typeof tag === 'string' && tag ? clients.find((client: any) => client?.tag === tag) : undefined;
}

function importedRuleSetClient(set: MutableConfig, clients: any[], defaultTag?: string): any {
    const inline = set.http_client;
    const inlineOptions = inline && typeof inline === 'object' && !Array.isArray(inline);
    if (inlineOptions && Object.keys(inline).length > 0) return inline;
    if (typeof inline === 'string' && inline) return findHttpClient(clients, inline) ?? RULE_SET_DIRECT_CLIENT;
    if (set.download_detour) return { detour: set.download_detour };
    if (defaultTag) return findHttpClient(clients, defaultTag) ?? RULE_SET_DIRECT_CLIENT;
    // A literal empty object follows the source's fallback, never another source's.
    return clients[0] ?? (inlineOptions ? inline : undefined);
}

function isDirectDnsServer(server: any, outbounds: any[] = []): boolean {
    if (!server?.tag || server.type === 'fakeip') return false;
    if (!server.detour) return true;

    // A detour is proxy-independent only when its actual target is direct.
    const target = outbounds.find((outbound: any) => outbound?.tag === server.detour);
    return target?.type === 'direct' && !target.detour;
}

export class SingboxConfigBuilder extends BaseConfigBuilder<SingboxConfig, SingboxConfig> {
    ruleSets: RuleSetDefinition[];
    importedDownloadSettings: WeakMap<object, { client: any; source: NativeSingboxSource | undefined }>;
    enableClashUI: boolean;
    externalController: string | undefined;
    externalUiDownloadUrl: string | undefined;
    singboxVersion: string;
    httpClientSource: NativeSingboxSource | undefined;
    hasImportedHttpClientDefault: boolean;

    constructor(
        inputString: string | null | undefined,
        selectedRules: SelectedRules = [],
        customRules: unknown = [],
        baseConfig: SingboxConfig | null | undefined = null,
        lang = 'zh-CN',
        userAgent?: string | null,
        groupByCountry = false,
        enableClashUI = false,
        externalController?: string | null,
        externalUiDownloadUrl?: string | null,
        singboxVersion = '1.12',
        includeAutoSelect = true
    ) {
        const resolvedBaseConfig = baseConfig ?? SING_BOX_CONFIG;
        super(inputString, resolvedBaseConfig, lang, userAgent, groupByCountry, includeAutoSelect);

        this.selectedRules = selectedRules;
        this.customRules = normalizeCustomRules(customRules);
        const { site_rule_sets, ip_rule_sets } = generateRuleSets(selectedRules, this.customRules);
        this.ruleSets = [...site_rule_sets, ...ip_rule_sets];
        this.importedDownloadSettings = new WeakMap();
        this.enableClashUI = enableClashUI;
        this.externalController = externalController ?? undefined;
        this.externalUiDownloadUrl = externalUiDownloadUrl ?? undefined;
        this.singboxVersion = singboxVersion;  // '1.11', '1.12' or '1.14'
        this.httpClientSource = undefined;
        this.hasImportedHttpClientDefault = false;

        if (this.config?.dns?.servers?.length > 0) {
            this.config.dns!.servers[0].detour = this.t('outboundNames.Node Select');
        }
    }

    applyConfigOverrides(overrides: unknown): void {
        super.applyConfigOverrides(overrides);
        if (!overrides || typeof overrides !== 'object') return;
        const input = overrides as MutableConfig;
        const source = getNativeSingboxSource(input);
        if (Array.isArray(input.http_clients)) this.httpClientSource = source;
        if (source && (Array.isArray(input.http_clients) || input.route?.default_http_client)) {
            this.hasImportedHttpClientDefault = true;
        }
        if (!Array.isArray(input.route?.rule_set)) return;

        // Scope conflicting tags to this subscription. Inherited DNS rules and
        // generated routes must keep referring to the generator's definitions.
        const incoming = this.config.route!.rule_set.filter((set: MutableConfig) => typeof set?.tag === 'string' && set.tag);
        const reserved = new Set<string>(this.ruleSets.map(set => set.tag));
        const used = new Set<string>([...reserved, ...incoming.map((set: MutableConfig) => set.tag)]);
        const aliases = new Map<string, string>();
        const clients = Array.isArray(input.http_clients) ? input.http_clients : [];
        for (const set of incoming) {
            const sourceTag = set.tag;
            if (reserved.has(set.tag)) {
                let suffix = 1;
                while (used.has(`${set.tag}-import-${suffix}`)) suffix++;
                const alias = `${set.tag}-import-${suffix}`;
                aliases.set(set.tag, alias);
                used.add(alias);
                set.tag = alias;
            }
            if (set.type === 'remote') {
                // Legacy clients don't expand templates; modern clients would
                // otherwise expand with our alias, not the original tag.
                if ((this.singboxVersion !== '1.14' || set.tag !== sourceTag) && typeof set.url === 'string') {
                    set.url = set.url.replaceAll('{tag}', () => sourceTag);
                }
                if (set.tag !== sourceTag && typeof set.initial_path === 'string') {
                    set.initial_path = set.initial_path.replaceAll('{tag}', () => sourceTag);
                }
                // Resolve names against the source so another subscription cannot
                // replace a client with the same tag.
                const client = importedRuleSetClient(set, clients, input.route.default_http_client);
                this.importedDownloadSettings.set(set, { client, source: client === RULE_SET_DIRECT_CLIENT ? undefined : source });
            }
            this.ruleSets.push(set);
        }
        if (aliases.size) {
            remapRuleSets(this.config.route!.rules, aliases);
            if (input.dns?.rules) remapRuleSets(this.config.dns!.rules, aliases);
        }
    }

    getProxies(): SingboxOutbound[] {
        return this.config.outbounds!.filter((outbound: SingboxOutbound) => outbound?.server != undefined);
    }

    getProxyName(proxy: SingboxOutbound): string {
        return proxy.tag as string;
    }

    convertProxy(proxy: ProxyNode): SingboxOutbound | null {
        // sing-box has no VLESS encryption option and the server rejects clients
        // without it, so emitting the node would only add a dead outbound.
        if (proxy.type === 'vless' && proxy.encryption) return null;
        // AnyTLS arrived in sing-box 1.12; 1.11 rejects the unknown outbound
        // type and with it the whole config.
        if (proxy.type === 'anytls' && this.singboxVersion === '1.11') return null;

        // Create a shallow copy to avoid mutating the original
        const sanitized: Record<string, any> = { ...proxy };

        // URI and Clash inputs use Mihomo's kebab-case names, while sing-box
        // rejects those keys and requires its native snake_case options.
        if (sanitized.type === 'anytls') {
            Object.entries(ANYTLS_OPTION_KEYS).forEach(([sourceKey, targetKey]) => {
                if (sanitized[sourceKey] !== undefined && sanitized[targetKey] === undefined) {
                    sanitized[targetKey] = sanitized[sourceKey];
                }
                delete sanitized[sourceKey];
            });
            // sing-box types the two idle intervals as Duration strings ("30s"),
            // while share links and Mihomo carry plain seconds
            ['idle_session_check_interval', 'idle_session_timeout'].forEach((key) => {
                if (typeof sanitized[key] === 'number') {
                    sanitized[key] = `${sanitized[key]}s`;
                }
            });
        }

        // Strip Clash-only / mis-typed fields that conflict with sing-box semantics.
        // `udp` is Clash-only. Top-level `network` in sing-box is a TCP/UDP allowlist
        // (NetworkList in option/types.go); a stray "tcp" silently disables UDP for
        // every group that selects this node — including DNS hijack and fakeip.
        delete sanitized.udp;
        const networks = [sanitized.network].flat();
        if (!isNativeSingboxOutbound(proxy) ||
            !networks.every(item => item === 'tcp' || item === 'udp')) {
            delete sanitized.network;
        }

        if (sanitized.plugin) {
            const plugin = toSingboxPlugin(sanitized.plugin, sanitized.plugin_opts);
            if (!plugin) return null;
            delete sanitized.plugin_opts;
            Object.assign(sanitized, plugin);
        }

        const transport = toSingboxTransport(sanitized.transport);
        if (transport === null) return null;
        if (transport) sanitized.transport = transport;
        else delete sanitized.transport;

        // This Mihomo-only Reality option is not part of the sing-box TLS schema.
        if (sanitized.tls?.reality?.support_x25519mlkem768 !== undefined) {
            sanitized.tls = { ...sanitized.tls, reality: { ...sanitized.tls.reality } };
            delete sanitized.tls.reality.support_x25519mlkem768;
        }

        // Remove 'alpn' from root level - it should only exist inside 'tls' object for sing-box
        // For protocols like vless/vmess, alpn belongs inside the tls configuration
        if (sanitized.alpn && sanitized.tls) {
            // Move alpn into tls if tls exists and doesn't have alpn
            if (!sanitized.tls.alpn) {
                sanitized.tls = { ...sanitized.tls, alpn: sanitized.alpn };
            }
            delete sanitized.alpn;
        } else if (sanitized.alpn && !sanitized.tls) {
            // No TLS, remove alpn entirely
            delete sanitized.alpn;
        }

        // Remove packet_encoding for now - it's version-specific in sing-box
        // xudp is default in newer versions
        delete sanitized.packet_encoding;

        if (sanitized.type === 'hysteria2') {
            // sing-box names port-hopping/bandwidth fields differently from the
            // share-link shape, and rejects unknown fields outright
            if (sanitized.ports !== undefined) {
                const ranges = String(sanitized.ports).split(',')
                    .map(toPortRange)
                    .filter(Boolean);
                if (ranges.length > 0) {
                    sanitized.server_ports = ranges;
                }
                delete sanitized.ports;
            }
            if (typeof sanitized.hop_interval === 'number') {
                sanitized.hop_interval = `${sanitized.hop_interval}s`;
            }
            for (const direction of ['up', 'down']) {
                const mbps = toMbps(sanitized[direction]);
                if (mbps !== undefined) sanitized[`${direction}_mbps`] = mbps;
                delete sanitized[direction];
            }
            delete sanitized.auth;
            delete sanitized.recv_window_conn;
            delete sanitized.fast_open;
        }

        return sanitized;
    }

    addProxyToConfig(proxy: SingboxOutbound, original?: ProxyNode): void {
        const outbounds = this.config.outbounds = this.config.outbounds || [];
        const outbound = addProxyWithDedup(outbounds, proxy, {
            getName: (item) => item?.tag,
            setName: (item, name) => {
                if (item) item.tag = name;
            },
            isSame: (existing, incoming) => {
                const { tag: _incomingTag, ...restIncoming } = incoming;
                const { tag: _existingTag, ...restExisting } = existing;
                return JSON.stringify(restIncoming) === JSON.stringify(restExisting);
            }
        });
        if (original && outbound) {
            getNativeSingboxSource(original)?.proxyTags.set(original.tag, outbound.tag);
        }
    }

    hasOutboundTag(tag: unknown): boolean {
        const target = normalizeGroupName(tag);
        return (this.config.outbounds || []).some((outbound: SingboxOutbound) => normalizeGroupName(outbound?.tag) === target);
    }

    hasAutoSelectCandidates(proxyList: string[] = this.getProxyList()): boolean {
        return Array.isArray(proxyList) && proxyList.length > 0;
    }

    createGroupPlan(): GroupPlan {
        const proxyList = this.getProxyList();
        return buildGroupPlan({
            proxyList,
            translator: this.t,
            groupByCountry: this.groupByCountry,
            includeAutoSelect: this.includeAutoSelect && this.hasAutoSelectCandidates(proxyList),
            includeReject: false,
            outbounds: this.getOutboundsList().filter(outbound => !REJECT_ACTION_RULES.has(outbound)),
            customRules: this.customRules,
            countryByName: this.countryByName
        });
    }

    renderGroups(plan: GroupPlan): void {
        const outbounds = this.config.outbounds = this.config.outbounds || [];

        if (plan.autoSelect && !this.hasOutboundTag(plan.autoSelect.name)) {
            outbounds.unshift({
                type: 'urltest',
                tag: plan.autoSelect.name,
                outbounds: deepCopy(plan.autoSelect.members)
            });
        }

        const nodeSelectIndex = outbounds.findIndex(outbound =>
            normalizeGroupName(outbound?.tag) === normalizeGroupName(plan.nodeSelect.name)
        );
        if (nodeSelectIndex < 0) {
            outbounds.unshift({
                type: 'selector',
                tag: plan.nodeSelect.name,
                outbounds: plan.nodeSelect.members
            });
        } else if (this.groupByCountry) {
            const existing = outbounds[nodeSelectIndex];
            if (Array.isArray(existing.outbounds)) {
                existing.outbounds = plan.nodeSelect.members;
            }
        }

        if (this.groupByCountry) {
            if (plan.manualSwitch && !this.hasOutboundTag(plan.manualSwitch.name)) {
                outbounds.push({
                    type: 'selector',
                    tag: plan.manualSwitch.name,
                    outbounds: plan.manualSwitch.members
                });
            }
            for (const country of plan.countryGroups) {
                if (!country.proxies.length || this.hasOutboundTag(country.name)) continue;
                outbounds.push({
                    tag: country.name,
                    type: 'urltest',
                    outbounds: country.proxies
                });
            }
        }

        const pushSelector = (name: string, members: string[]): void => {
            if (this.hasOutboundTag(name)) return;
            outbounds.push({ type: 'selector', tag: name, outbounds: members });
        };
        for (const item of plan.outboundGroups) pushSelector(item.name, item.members);
        for (const item of plan.customRuleGroups) pushSelector(item.name, item.members);
        pushSelector(plan.fallback.name, plan.fallback.members);
    }

    /**
     * Merge user-defined proxy groups (selector/urltest outbounds) with system-generated ones
     * Handles same-tag groups by merging outbound references
     * @param {Array} userGroups - User-defined proxy groups from input config (converted to Clash format)
     */
    mergeUserProxyGroups(userGroups: ClashProxyGroup[]): void {
        if (!Array.isArray(userGroups)) return;

        const proxyList = this.getProxyList();
        const outbounds = this.config.outbounds = this.config.outbounds || [];

        // Build valid reference set (proxy tags, group tags, special names)
        const groupTags = new Set<string>(
            outbounds
                .filter((o: SingboxOutbound) => o.type === 'selector' || o.type === 'urltest')
                .map((o: SingboxOutbound) => normalizeGroupName(o?.tag))
                .filter(Boolean)
        );
        const validRefs = new Set<string>(['DIRECT', 'direct']);
        proxyList.forEach((n: string) => validRefs.add(n));
        groupTags.forEach((n: string) => validRefs.add(n));

        // Resolve forward references without retaining groups backed only by unsupported providers.
        let resolvedGroup = true;
        while (resolvedGroup) {
            resolvedGroup = false;
            userGroups.forEach((group: ClashProxyGroup) => {
                if (group?.name && !validRefs.has(group.name) &&
                    Array.isArray(group.proxies) && group.proxies.some((name: string) => validRefs.has(name))) {
                    validRefs.add(group.name);
                    resolvedGroup = true;
                }
            });
        }

        userGroups.forEach((userGroup: ClashProxyGroup) => {
            if (!userGroup?.name) return;

            const existingIndex = outbounds.findIndex((o: SingboxOutbound) =>
                normalizeGroupName(o?.tag) === normalizeGroupName(userGroup.name)
            );
            const outbound: SingboxOutbound = existingIndex >= 0 ? outbounds[existingIndex] : {
                type: userGroup.type === 'url-test' ? 'urltest' : 'selector',
                tag: userGroup.name,
                outbounds: []
            };

            if (Array.isArray(userGroup.proxies)) {
                const validUserOutbounds = userGroup.proxies.filter((p: string) => validRefs.has(p));
                outbound.outbounds = [...new Set([
                    ...(outbound.outbounds || []),
                    ...validUserOutbounds
                ])];
            }

            if (outbound.type === 'urltest') {
                if (userGroup.url) outbound.url = userGroup.url;
                if (typeof userGroup.interval === 'number') {
                    outbound.interval = `${userGroup.interval}s`;
                }
            }

            if (existingIndex < 0 && outbound.outbounds && outbound.outbounds.length > 0) {
                outbounds.push(outbound);
            }
        });
    }

    /**
     * Validate outbounds before final output
     * Ensures urltest groups have outbounds, fills empty ones with all proxy tags
     */
    validateOutbounds(): void {
        const proxyList = this.getProxyList();
        const invalidTags = new Set<string>();

        (this.config.outbounds || []).forEach((outbound: SingboxOutbound) => {
            if (outbound.type === 'urltest' &&
                (!outbound.outbounds || outbound.outbounds.length === 0)) {
                outbound.outbounds = [...proxyList];
                if (outbound.outbounds.length === 0) {
                    invalidTags.add(normalizeGroupName(outbound.tag));
                }
            }
        });

        if (invalidTags.size > 0) {
            this.config.outbounds = (this.config.outbounds || [])
                .filter((outbound: SingboxOutbound) => !invalidTags.has(normalizeGroupName(outbound?.tag)))
                .map((outbound: SingboxOutbound) => {
                    if (Array.isArray(outbound.outbounds)) {
                        outbound.outbounds = outbound.outbounds.filter((tag: string) =>
                            !invalidTags.has(normalizeGroupName(tag))
                        );
                    }
                    return outbound;
                });
        }
    }

    sanitizeLegacySpecialOutbounds(): void {
        const legacyTags = new Set<string>(
            (this.config.outbounds || [])
                .filter((outbound: SingboxOutbound) => outbound?.type === 'block' || outbound?.type === 'dns')
                .map((outbound: SingboxOutbound) => normalizeGroupName(outbound?.tag))
                .filter(Boolean)
        );
        legacyTags.add(normalizeGroupName('REJECT'));

        this.config.outbounds = (this.config.outbounds || [])
            .filter((outbound: SingboxOutbound) => !legacyTags.has(normalizeGroupName(outbound?.tag)))
            .map((outbound: SingboxOutbound) => {
                if (Array.isArray(outbound.outbounds)) {
                    outbound.outbounds = outbound.outbounds.filter((tag: string) =>
                        !legacyTags.has(normalizeGroupName(tag))
                    );
                }
                return outbound;
            })
            .filter((outbound: SingboxOutbound) => {
                if (outbound?.type !== 'selector' && outbound?.type !== 'urltest') return true;
                return Array.isArray(outbound.outbounds) && outbound.outbounds.length > 0;
            });
    }

    buildRouteTarget(rule: GeneratedRule | any): MutableConfig {
        if (REJECT_ACTION_RULES.has(rule?.outbound) || rule?.outbound === 'REJECT') {
            return { action: 'reject' };
        }
        return { outbound: this.t(`outboundNames.${rule.outbound}`) };
    }

    resolveDownloadDetour(tag?: unknown, source?: NativeSingboxSource): string {
        const outbounds = this.config.outbounds || [];
        const direct = (outbounds.find((o: SingboxOutbound) => o?.tag === 'DIRECT' && o.type === 'direct') ??
            outbounds.find((o: SingboxOutbound) => o?.type === 'direct'))?.tag ?? 'DIRECT';
        // Source direct outbounds are not imported. Don't accidentally use an
        // unrelated proxy that shares the tag of a discarded direct outbound.
        if (source?.directTags.has(tag as string)) return direct;
        const resolved = typeof tag === 'string' && source?.proxyTags.has(tag) ? source.proxyTags.get(tag) : tag;
        return typeof resolved === 'string' && outbounds.some((o: SingboxOutbound) => o?.tag === resolved) ? resolved : direct;
    }

    configureRuleSetDownload(): void {
        const route = this.config.route!;
        const remoteSets = (route.rule_set || []) as MutableConfig[];
        const remoteOnly = remoteSets.filter((set: MutableConfig) => set.type === 'remote');
        if (this.singboxVersion !== '1.14') {
            // Older schemas have no HTTP client options or local bootstrap copy.
            // Carry over the effective detour; unsupported HTTP options are dropped.
            delete route.default_http_client;
            delete this.config.http_clients;
            for (const set of remoteOnly) {
                const imported = this.importedDownloadSettings.get(set);
                set.download_detour = this.resolveDownloadDetour(imported?.client?.detour, imported?.source);
                delete set.http_client;
                delete set.initial_path;
            }
            return;
        }

        // Don't use the deprecated implicit client (issues #401/#408).
        const clients: any[] = Array.isArray(this.config.http_clients) ? this.config.http_clients : [];
        let httpClients: any[] = clients.filter((client: any) => typeof client?.tag === 'string' && client.tag);
        if (httpClients.length === 0) {
            httpClients = [{ tag: RULE_SET_HTTP_CLIENT_TAG, detour: this.resolveDownloadDetour() }];
        }
        this.config.http_clients = httpClients;
        if (!findHttpClient(httpClients, route.default_http_client)) {
            route.default_http_client = httpClients[0].tag;
        }

        for (const client of httpClients) {
            this.normalizeDownloadClient(client, this.httpClientSource);
        }
        for (const set of remoteOnly) {
            const imported = this.importedDownloadSettings.get(set);
            delete set.download_detour;
            // The subscription's proxy or trust settings must not affect the
            // application's generated downloads.
            const source = imported?.client ?? (this.hasImportedHttpClientDefault ? RULE_SET_DIRECT_CLIENT : undefined);
            if (!source) continue;
            const { tag: _tag, ...client } = source;
            // Keep tag-only clients and clients without a source default independent
            // when sing-box strips empty JSON objects.
            if (Object.keys(client).length === 0) client.version = 2;
            this.normalizeDownloadClient(client, imported?.client ? imported.source : undefined);
            set.http_client = client;
        }
    }

    normalizeDownloadClient(client: MutableConfig, source?: NativeSingboxSource): void {
        if (!client.detour) return;
        client.detour = this.resolveDownloadDetour(client.detour, source);
        this.ensureDownloadTargetNotEmptyDirect(client.detour);
    }

    /**
     * sing-box rejects an HTTP client detouring to an empty direct outbound.
     * Mirroring the default domain resolver keeps the detour usable.
     */
    ensureDownloadTargetNotEmptyDirect(detour: unknown): void {
        const target = (this.config.outbounds || []).find((o: SingboxOutbound) => o?.tag === detour);
        if (!target || target.type !== 'direct') return;
        const hasDialFields = Object.keys(target).some((key: string) => key !== 'type' && key !== 'tag');
        if (hasDialFields) return;
        const candidates = (this.config.dns?.servers || []).filter((server: any) =>
            isDirectDnsServer(server, this.config.outbounds)
        );
        const resolver = typeof this.config.route?.default_domain_resolver === 'string'
            ? this.config.route.default_domain_resolver
            : (candidates.find((server: any) => server.type === 'udp') || candidates[0])?.tag;
        if (resolver) {
            target.domain_resolver = resolver;
        }
    }

    renderConfig(): SingboxConfig {
        const rules = generateRules(this.selectedRules, this.customRules);
        const config = this.config;

        // Upstream configs can define route options without supplying any rules.
        const route = config.route ??= {};
        route.rules ??= [];
        const routeRules = route.rules as MutableConfig[];

        // Subscription route overrides must not make node bootstrap depend on proxy DNS.
        if (this.singboxVersion !== '1.11' && !route.default_domain_resolver) {
            const bootstrapResolver = (config.dns?.servers || []).find((server: any) =>
                server?.tag === 'dns_resolver' && isDirectDnsServer(server, config.outbounds)
            );
            if (bootstrapResolver) {
                route.default_domain_resolver = bootstrapResolver.tag;
            }
        }

        route.rule_set = this.ruleSets;
        // Official sing-box rejects provider extensions, including those in custom templates.
        delete config.outbound_providers;
        (config.outbounds || []).forEach((outbound: SingboxOutbound) => {
            delete outbound.providers;
        });

        // Validate outbounds: fill empty urltest groups with all proxies
        this.validateOutbounds();
        this.sanitizeLegacySpecialOutbounds();
        this.configureRuleSetDownload();

        const attachProtocolIfNeeded = (entry: MutableConfig, rule: GeneratedRule): MutableConfig => {
            if (Array.isArray(rule?.protocol) && rule.protocol.length > 0) {
                entry.protocol = rule.protocol;
            }
            return entry;
        };

        const hasMatchValues = (value: unknown): boolean => {
            if (Array.isArray(value)) return value.length > 0;
            if (typeof value === 'string') return value.trim() !== '';
            return false;
        };

        rules.filter(rule => Array.isArray(rule.src_ip_cidr) && rule.src_ip_cidr.length > 0).map(rule => {
            routeRules.push(attachProtocolIfNeeded({
                source_ip_cidr: rule.src_ip_cidr,
                ...this.buildRouteTarget(rule)
            }, rule));
        });

        rules.filter(rule => hasMatchValues(rule.domain_suffix) || hasMatchValues(rule.domain_keyword)).map(rule => {
            const entry: MutableConfig = {
                ...this.buildRouteTarget(rule)
            };

            if (hasMatchValues(rule.domain_suffix)) entry.domain_suffix = rule.domain_suffix;
            if (hasMatchValues(rule.domain_keyword)) entry.domain_keyword = rule.domain_keyword;

            routeRules.push(attachProtocolIfNeeded(entry, rule));
        });

        rules.filter(rule => !!rule.site_rules[0]).map(rule => {
            routeRules.push(attachProtocolIfNeeded({
                rule_set: [
                    ...(rule.site_rules.length > 0 && rule.site_rules[0] !== '' ? rule.site_rules : []),
                ],
                ...this.buildRouteTarget(rule)
            }, rule));
        });

        rules.filter(rule => !!rule.ip_rules[0]).map(rule => {
            routeRules.push(attachProtocolIfNeeded({
                rule_set: [
                    ...(rule.ip_rules
                        .map(ip => ip.trim())
                        .filter(ip => ip !== '')
                        .map(ip => `${ip}-ip`))
                ],
                ...this.buildRouteTarget(rule)
            }, rule));
        });

        rules.filter(rule => hasMatchValues(rule.ip_cidr)).map(rule => {
            routeRules.push(attachProtocolIfNeeded({
                ip_cidr: rule.ip_cidr,
                ...this.buildRouteTarget(rule)
            }, rule));
        });

        // Order matters: sniff first so downstream rules can match on protocol;
        // hijack-dns before clash_mode so DNS never escapes into a selector when
        // the user toggles global mode (selectors only support TCP+UDP if the
        // currently selected node does, which is fragile).
        routeRules.unshift(
            { action: 'sniff' },
            { protocol: 'dns', action: 'hijack-dns' },
            { clash_mode: 'direct', outbound: 'DIRECT' },
            { clash_mode: 'global', outbound: this.t('outboundNames.Node Select') }
        );

        route.auto_detect_interface = true;
        route.final = this.t('outboundNames.Fall Back');
        // 如果启用了 Clash UI，添加配置
        // 如果启用 Clash UI 或传入了自定义参数，添加/覆盖 Clash API 配置
        if (this.enableClashUI || this.externalController || this.externalUiDownloadUrl) {
            const defaultExternalController = "0.0.0.0:9090";
            const defaultExternalUiDownloadUrl = "https://gh-proxy.org/https://github.com/Zephyruso/zashboard/archive/refs/heads/gh-pages.zip";
            const defaultExternalUi = "./ui";
            const defaultSecret = "";
            const defaultDownloadDetour = "DIRECT";
            const defaultClashMode = "rule";

            const experimental = config.experimental = config.experimental || {};
            const existingClashApi: MutableConfig = experimental.clash_api || {};

            const externalController = this.externalController || existingClashApi.external_controller || defaultExternalController;
            const externalUiDownloadUrl = this.externalUiDownloadUrl || existingClashApi.external_ui_download_url || defaultExternalUiDownloadUrl;
            const externalUi = existingClashApi.external_ui || defaultExternalUi;
            const secret = existingClashApi.secret ?? defaultSecret;
            const externalUiDownloadDetour = existingClashApi.external_ui_download_detour || defaultDownloadDetour;
            const clashMode = existingClashApi.default_mode || defaultClashMode;

            experimental.clash_api = {
                ...existingClashApi,
                external_controller: externalController,
                external_ui: externalUi,
                external_ui_download_url: externalUiDownloadUrl,
                external_ui_download_detour: externalUiDownloadDetour,
                secret,
                default_mode: clashMode
            };
        }
        return this.config;
    }
}
