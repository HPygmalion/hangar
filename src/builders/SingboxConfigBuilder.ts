import { SING_BOX_CONFIG, generateRuleSets, generateRules, getOutbounds, PREDEFINED_RULE_SETS, REJECT_ACTION_RULES } from '../config/index.js';
import { normalizeCustomRules } from '../config/customRules.js';
import { getNativeSingboxSource, isNativeSingboxOutbound } from '../parsers/subscription/subscriptionContentParser.js';
import { BaseConfigBuilder } from './BaseConfigBuilder.js';
import { deepCopy } from '../utils.js';
import { addProxyWithDedup } from './helpers/proxyHelpers.js';
import { buildGroupPlan } from './helpers/groupPlan.js';
import { normalizeGroupName } from './helpers/groupNameUtils.js';
import type { ClashProxyGroup, GeneratedRule, GroupPlan, MutableConfig, NativeSingboxSource, ProxyNode, RuleSetDefinition, SelectedRules, SingboxConfig, SingboxOutbound, TransportConfig } from '../types/index.js';

const DOWNLOAD_CLIENT_TAG = 'rule-set-download';
const DIRECT_CLIENT = { detour: 'DIRECT' };
const ANYTLS_NAMES: Record<string, string> = { 'idle-session-check-interval': 'idle_session_check_interval', 'idle-session-timeout': 'idle_session_timeout', 'min-idle-session': 'min_idle_session' };
const TRANSPORT_FIELDS: Record<string, string[]> = {
    http: ['host', 'path', 'method', 'headers', 'idle_timeout', 'ping_timeout'], ws: ['path', 'headers', 'max_early_data', 'early_data_header_name'],
    quic: [], grpc: ['service_name', 'idle_timeout', 'ping_timeout', 'permit_without_stream'], httpupgrade: ['host', 'path', 'headers'],
};
const PLUGINS: Record<string, { name: string; names: Record<string, string> }> = { obfs: { name: 'obfs-local', names: { mode: 'obfs', host: 'obfs-host' } }, 'v2ray-plugin': { name: 'v2ray-plugin', names: {} } };

function cleanTransport(input?: TransportConfig | null): MutableConfig | null | undefined {
    if (!input?.type) return undefined;
    const type = input.type === 'h2' ? 'http' : input.type;
    const allowed = TRANSPORT_FIELDS[type];
    if (!allowed) return null;
    const result: MutableConfig = { type };
    for (const key of allowed) if (input[key] !== undefined) result[key] = input[key];
    return result;
}

function pluginOptions(plugin: string, raw: unknown): { plugin: string; plugin_opts?: string } | null {
    const kind = PLUGINS[plugin];
    if (!kind) return null;
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, any> : {};
    const esc = (value: unknown) => String(value).replace(/[\\=;]/g, '\\$&');
    const fields: string[] = [];
    for (const [key, value] of Object.entries(source)) {
        const name = kind.names[key] ?? key;
        if (value === true) fields.push(name);
        else if (value === false) { if (name === 'mux') fields.push('mux=0'); }
        else if (value != null && typeof value !== 'object') fields.push(`${name}=${esc(value)}`);
    }
    return { plugin: kind.name, ...(fields.length ? { plugin_opts: fields.join(';') } : {}) };
}

function rateMbps(value: unknown): number | undefined {
    const match = /^(\d+)\s*(?:([KMGT]?)([Bb])ps)?$/.exec(String(value).trim());
    if (!match) return undefined;
    const factor: Record<string, number> = { '': 1, K: 1e3, M: 1e6, G: 1e9, T: 1e12 };
    const bits = Number(match[1]) * factor[match[2] ?? 'M'] * (match[3] === 'B' ? 8 : 1);
    if (!Number.isSafeInteger(bits)) return undefined;
    return bits > 0 ? Math.max(1, Math.floor(bits / 1e6)) : 0;
}

function portRange(value: string): string | undefined {
    const match = /^(\d+)\s*(?:[-:]\s*(\d+))?$/.exec(value.trim());
    if (!match) return undefined;
    const start = Number(match[1]); const end = Number(match[2] ?? match[1]);
    return start > 0 && start <= end && end <= 65535 ? `${start}:${end}` : undefined;
}

function remapRuleSet(value: unknown, aliases: Map<string, string>): void {
    if (!Array.isArray(value)) return;
    for (const rule of value) {
        if (Array.isArray(rule?.rule_set)) rule.rule_set = rule.rule_set.map((tag: string) => aliases.get(tag) ?? tag);
        else if (typeof rule?.rule_set === 'string') rule.rule_set = aliases.get(rule.rule_set) ?? rule.rule_set;
        if (rule?.rules) remapRuleSet(rule.rules, aliases);
    }
}

function clientByTag(clients: any[], tag: unknown): any {
    return typeof tag === 'string' && tag ? clients.find(client => client?.tag === tag) : undefined;
}

function importedClient(set: MutableConfig, clients: any[], fallback?: string): any {
    const inline = set.http_client;
    const objectInline = inline && typeof inline === 'object' && !Array.isArray(inline);
    if (objectInline && Object.keys(inline).length) return inline;
    if (typeof inline === 'string' && inline) return clientByTag(clients, inline) ?? DIRECT_CLIENT;
    if (set.download_detour) return { detour: set.download_detour };
    if (fallback) return clientByTag(clients, fallback) ?? DIRECT_CLIENT;
    return clients[0] ?? (objectInline ? inline : undefined);
}

function directDnsServer(server: any, outbounds: any[] = []): boolean {
    if (!server?.tag || server.type === 'fakeip') return false;
    if (!server.detour) return true;
    const target = outbounds.find(outbound => outbound?.tag === server.detour);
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

    constructor(inputString: string | null | undefined, selectedRules: SelectedRules = [], customRules: unknown = [], baseConfig: SingboxConfig | null | undefined = null, lang = 'zh-CN', userAgent?: string | null, groupByCountry = false, enableClashUI = false, externalController?: string | null, externalUiDownloadUrl?: string | null, singboxVersion = '1.12', includeAutoSelect = true) {
        super(inputString, baseConfig ?? SING_BOX_CONFIG, lang, userAgent, groupByCountry, includeAutoSelect);
        this.selectedRules = selectedRules;
        this.customRules = normalizeCustomRules(customRules);
        const sets = generateRuleSets(selectedRules, this.customRules);
        this.ruleSets = [...sets.site_rule_sets, ...sets.ip_rule_sets];
        this.importedDownloadSettings = new WeakMap();
        this.enableClashUI = enableClashUI;
        this.externalController = externalController ?? undefined;
        this.externalUiDownloadUrl = externalUiDownloadUrl ?? undefined;
        this.singboxVersion = singboxVersion;
        this.httpClientSource = undefined;
        this.hasImportedHttpClientDefault = false;
        if (this.config.dns?.servers?.length) this.config.dns.servers[0].detour = this.t('outboundNames.Node Select');
    }

    applyConfigOverrides(overrides: unknown): void {
        super.applyConfigOverrides(overrides);
        if (!overrides || typeof overrides !== 'object') return;
        const input = overrides as MutableConfig;
        const source = getNativeSingboxSource(input);
        if (Array.isArray(input.http_clients)) this.httpClientSource = source;
        if (source && (Array.isArray(input.http_clients) || input.route?.default_http_client)) this.hasImportedHttpClientDefault = true;
        if (!Array.isArray(input.route?.rule_set)) return;
        const incoming = (this.config.route?.rule_set ?? []).filter((set: MutableConfig) => typeof set?.tag === 'string' && set.tag);
        const reserved = new Set(this.ruleSets.map(set => set.tag));
        const used = new Set<string>([...reserved, ...incoming.map((set: MutableConfig) => set.tag)]);
        const aliases = new Map<string, string>();
        const clients = Array.isArray(input.http_clients) ? input.http_clients : [];
        for (const set of incoming) {
            const originalTag = set.tag;
            if (reserved.has(set.tag)) {
                let n = 1; let alias = `${set.tag}-import-${n}`;
                while (used.has(alias)) alias = `${set.tag}-import-${++n}`;
                aliases.set(set.tag, alias); used.add(alias); set.tag = alias;
            }
            if (set.type === 'remote') {
                if ((this.singboxVersion !== '1.14' || set.tag !== originalTag) && typeof set.url === 'string') set.url = set.url.replaceAll('{tag}', () => originalTag);
                if (set.tag !== originalTag && typeof set.initial_path === 'string') set.initial_path = set.initial_path.replaceAll('{tag}', () => originalTag);
                const client = importedClient(set, clients, input.route.default_http_client);
                this.importedDownloadSettings.set(set, { client, source: client === DIRECT_CLIENT ? undefined : source });
            }
            this.ruleSets.push(set);
        }
        if (aliases.size) {
            remapRuleSet(this.config.route?.rules, aliases);
            if (input.dns?.rules) remapRuleSet(this.config.dns?.rules, aliases);
        }
    }

    getProxies(): SingboxOutbound[] { return (this.config.outbounds ?? []).filter(outbound => outbound?.server != null); }
    getProxyName(proxy: SingboxOutbound): string { return String(proxy.tag); }

    convertProxy(proxy: ProxyNode): SingboxOutbound | null {
        if (proxy.type === 'vless' && proxy.encryption && proxy.encryption !== 'none') return null;
        if (proxy.type === 'anytls' && this.singboxVersion === '1.11') return null;
        const out: Record<string, any> = { ...proxy };
        if (out.encryption === 'none') delete out.encryption;
        if (out.type === 'anytls') {
            for (const [from, to] of Object.entries(ANYTLS_NAMES)) {
                if (out[from] !== undefined && out[to] === undefined) out[to] = out[from];
                delete out[from];
            }
            for (const key of ['idle_session_check_interval', 'idle_session_timeout']) if (typeof out[key] === 'number') out[key] = `${out[key]}s`;
        }
        delete out.udp;
        const networks = [out.network].flat();
        if (!isNativeSingboxOutbound(proxy) || !networks.every(item => item === 'tcp' || item === 'udp')) delete out.network;
        if (out.plugin) {
            const plugin = pluginOptions(out.plugin, out.plugin_opts);
            if (!plugin) return null;
            delete out.plugin_opts; Object.assign(out, plugin);
        }
        const transport = cleanTransport(out.transport);
        if (transport === null) return null;
        if (transport) out.transport = transport; else delete out.transport;
        if (out.tls?.reality?.support_x25519mlkem768 !== undefined) {
            out.tls = { ...out.tls, reality: { ...out.tls.reality } };
            delete out.tls.reality.support_x25519mlkem768;
        }
        if (out.alpn && out.tls) { if (!out.tls.alpn) out.tls = { ...out.tls, alpn: out.alpn }; delete out.alpn; }
        else if (out.alpn) delete out.alpn;
        delete out.packet_encoding;
        if (out.type === 'hysteria2') {
            if (out.ports !== undefined) {
                const ranges = String(out.ports).split(',').map(portRange).filter(Boolean);
                if (ranges.length) out.server_ports = ranges;
                delete out.ports;
            }
            if (typeof out.hop_interval === 'number') out.hop_interval = `${out.hop_interval}s`;
            for (const dir of ['up', 'down']) { const value = rateMbps(out[dir]); if (value !== undefined) out[`${dir}_mbps`] = value; delete out[dir]; }
            delete out.auth; delete out.recv_window_conn; delete out.fast_open;
        }
        return out;
    }

    addProxyToConfig(proxy: SingboxOutbound, original?: ProxyNode): void {
        const outbounds = this.config.outbounds = this.config.outbounds ?? [];
        const saved = addProxyWithDedup(outbounds, proxy, {
            getName: item => item?.tag,
            setName: (item, name) => { if (item) item.tag = name; },
            isSame: (a, b) => { const { tag: _a, ...left } = a; const { tag: _b, ...right } = b; return JSON.stringify(left) === JSON.stringify(right); },
        });
        if (original && saved) getNativeSingboxSource(original)?.proxyTags.set(original.tag, saved.tag);
    }

    hasOutboundTag(tag: unknown): boolean {
        const wanted = normalizeGroupName(tag);
        return (this.config.outbounds ?? []).some(outbound => normalizeGroupName(outbound?.tag) === wanted);
    }

    hasAutoSelectCandidates(proxyList: string[] = this.getProxyList()): boolean { return proxyList.length > 0; }

    createGroupPlan(): GroupPlan {
        const proxyList = this.getProxyList();
        return buildGroupPlan({
            proxyList, translator: this.t, groupByCountry: this.groupByCountry,
            includeAutoSelect: this.includeAutoSelect && this.hasAutoSelectCandidates(proxyList), includeReject: false,
            outbounds: this.getOutboundsList().filter(name => !REJECT_ACTION_RULES.has(name)), customRules: this.customRules, countryByName: this.countryByName,
        });
    }

    renderGroups(plan: GroupPlan): void {
        const outbounds = this.config.outbounds = this.config.outbounds ?? [];
        if (plan.autoSelect && !this.hasOutboundTag(plan.autoSelect.name)) outbounds.unshift({ type: 'urltest', tag: plan.autoSelect.name, outbounds: [...plan.autoSelect.members] });
        const index = outbounds.findIndex(item => normalizeGroupName(item?.tag) === normalizeGroupName(plan.nodeSelect.name));
        if (index < 0) outbounds.unshift({ type: 'selector', tag: plan.nodeSelect.name, outbounds: [...plan.nodeSelect.members] });
        else if (this.groupByCountry && Array.isArray(outbounds[index].outbounds)) outbounds[index].outbounds = [...plan.nodeSelect.members];
        if (this.groupByCountry) {
            if (plan.manualSwitch && !this.hasOutboundTag(plan.manualSwitch.name)) outbounds.push({ type: 'selector', tag: plan.manualSwitch.name, outbounds: [...plan.manualSwitch.members] });
            for (const country of plan.countryGroups) if (country.proxies.length && !this.hasOutboundTag(country.name)) outbounds.push({ tag: country.name, type: 'urltest', outbounds: [...country.proxies] });
        }
        const add = (name: string, members: string[]): void => { if (!this.hasOutboundTag(name)) outbounds.push({ type: 'selector', tag: name, outbounds: members }); };
        for (const item of plan.outboundGroups) add(item.name, item.members);
        for (const item of plan.customRuleGroups) add(item.name, item.members);
        add(plan.fallback.name, plan.fallback.members);
    }

    mergeUserProxyGroups(userGroups: ClashProxyGroup[]): void {
        if (!Array.isArray(userGroups)) return;
        const outbounds = this.config.outbounds = this.config.outbounds ?? [];
        const refs = new Set<string>(['DIRECT', 'direct', ...this.getProxyList()]);
        for (const outbound of outbounds) if (outbound.type === 'selector' || outbound.type === 'urltest') { const tag = normalizeGroupName(outbound?.tag); if (tag) refs.add(tag); }
        let progress = true;
        while (progress) {
            progress = false;
            for (const group of userGroups) if (group?.name && !refs.has(group.name) && Array.isArray(group.proxies) && group.proxies.some(name => refs.has(name))) { refs.add(group.name); progress = true; }
        }
        for (const group of userGroups) {
            if (!group?.name) continue;
            const index = outbounds.findIndex(outbound => normalizeGroupName(outbound?.tag) === normalizeGroupName(group.name));
            const outbound: SingboxOutbound = index >= 0 ? outbounds[index] : { type: group.type === 'url-test' ? 'urltest' : 'selector', tag: group.name, outbounds: [] };
            if (Array.isArray(group.proxies)) outbound.outbounds = [...new Set([...(outbound.outbounds ?? []), ...group.proxies.filter(name => refs.has(name))])];
            if (outbound.type === 'urltest') {
                if (group.url) outbound.url = group.url;
                if (typeof group.interval === 'number') outbound.interval = `${group.interval}s`;
            }
            if (index < 0 && outbound.outbounds?.length) outbounds.push(outbound);
        }
    }

    validateOutbounds(): void {
        const proxies = this.getProxyList();
        const dead = new Set<string>();
        for (const outbound of this.config.outbounds ?? []) {
            if (outbound.type !== 'urltest' || outbound.outbounds?.length) continue;
            outbound.outbounds = [...proxies];
            if (!outbound.outbounds.length) { const key = normalizeGroupName(outbound.tag); if (key) dead.add(key); }
        }
        if (!dead.size) return;
        this.config.outbounds = (this.config.outbounds ?? []).filter(outbound => !dead.has(normalizeGroupName(outbound?.tag))).map(outbound => {
            if (Array.isArray(outbound.outbounds)) outbound.outbounds = outbound.outbounds.filter(tag => !dead.has(normalizeGroupName(tag)));
            return outbound;
        });
    }

    sanitizeLegacySpecialOutbounds(): void {
        const dead = new Set<string>(['REJECT']);
        for (const outbound of this.config.outbounds ?? []) if (outbound?.type === 'block' || outbound?.type === 'dns') { const key = normalizeGroupName(outbound?.tag); if (key) dead.add(key); }
        this.config.outbounds = (this.config.outbounds ?? []).filter(outbound => !dead.has(normalizeGroupName(outbound?.tag))).map(outbound => {
            if (Array.isArray(outbound.outbounds)) outbound.outbounds = outbound.outbounds.filter(tag => !dead.has(normalizeGroupName(tag)));
            return outbound;
        }).filter(outbound => {
            if (outbound?.type !== 'selector' && outbound?.type !== 'urltest') return true;
            return Array.isArray(outbound.outbounds) && outbound.outbounds.length > 0;
        });
    }

    buildRouteTarget(rule: GeneratedRule | any): MutableConfig {
        if (REJECT_ACTION_RULES.has(rule?.outbound) || rule?.outbound === 'REJECT') return { action: 'reject' };
        return { outbound: this.t(`outboundNames.${rule.outbound}`) };
    }

    resolveDownloadDetour(tag?: unknown, source?: NativeSingboxSource): string {
        const outbounds = this.config.outbounds ?? [];
        const direct = (outbounds.find(o => o?.tag === 'DIRECT' && o.type === 'direct') ?? outbounds.find(o => o?.type === 'direct'))?.tag ?? 'DIRECT';
        if (source?.directTags.has(tag as string)) return direct;
        const resolved = typeof tag === 'string' && source?.proxyTags.has(tag) ? source.proxyTags.get(tag) : tag;
        return typeof resolved === 'string' && outbounds.some(o => o?.tag === resolved) ? resolved : direct;
    }

    normalizeDownloadClient(client: MutableConfig, source?: NativeSingboxSource): void {
        if (!client.detour) return;
        client.detour = this.resolveDownloadDetour(client.detour, source);
        this.ensureDownloadTargetNotEmptyDirect(client.detour);
    }

    ensureDownloadTargetNotEmptyDirect(detour: unknown): void {
        const target = (this.config.outbounds ?? []).find(o => o?.tag === detour);
        if (!target || target.type !== 'direct') return;
        if (Object.keys(target).some(key => key !== 'type' && key !== 'tag')) return;
        const candidates = (this.config.dns?.servers ?? []).filter((server: any) => directDnsServer(server, this.config.outbounds));
        const resolver = typeof this.config.route?.default_domain_resolver === 'string' ? this.config.route.default_domain_resolver : (candidates.find((server: any) => server.type === 'udp') ?? candidates[0])?.tag;
        if (resolver) target.domain_resolver = resolver;
    }

    configureRuleSetDownload(): void {
        const route = this.config.route!;
        const remote = (route.rule_set ?? []).filter((set: MutableConfig) => set.type === 'remote');
        if (this.singboxVersion !== '1.14') {
            delete route.default_http_client; delete this.config.http_clients;
            for (const set of remote) {
                const imported = this.importedDownloadSettings.get(set);
                set.download_detour = this.resolveDownloadDetour(imported?.client?.detour, imported?.source);
                delete set.http_client; delete set.initial_path;
            }
            return;
        }
        const initial = Array.isArray(this.config.http_clients) ? this.config.http_clients : [];
        let clients: any[] = initial.filter(client => typeof client?.tag === 'string' && client.tag);
        if (!clients.length) clients = [{ tag: DOWNLOAD_CLIENT_TAG, detour: this.resolveDownloadDetour() }];
        this.config.http_clients = clients;
        if (!clientByTag(clients, route.default_http_client)) route.default_http_client = clients[0].tag;
        for (const client of clients) this.normalizeDownloadClient(client, this.httpClientSource);
        for (const set of remote) {
            const imported = this.importedDownloadSettings.get(set);
            delete set.download_detour;
            const source = imported?.client ?? (this.hasImportedHttpClientDefault ? DIRECT_CLIENT : undefined);
            if (!source) continue;
            const { tag: _tag, ...client } = source;
            if (!Object.keys(client).length) client.version = 2;
            this.normalizeDownloadClient(client, imported?.client ? imported.source : undefined);
            set.http_client = client;
        }
    }

    renderConfig(): SingboxConfig {
        const rules = generateRules(this.selectedRules, this.customRules);
        const config = this.config;
        const route = config.route = config.route ?? {};
        route.rules = Array.isArray(route.rules) ? route.rules : [];
        if (this.singboxVersion !== '1.11' && !route.default_domain_resolver) {
            const resolver = (config.dns?.servers ?? []).find((server: any) => server?.tag === 'dns_resolver' && directDnsServer(server, config.outbounds));
            if (resolver) route.default_domain_resolver = resolver.tag;
        }
        route.rule_set = this.ruleSets;
        delete config.outbound_providers;
        for (const outbound of config.outbounds ?? []) delete (outbound as any).providers;
        this.validateOutbounds();
        this.sanitizeLegacySpecialOutbounds();
        this.configureRuleSetDownload();
        const withProtocol = (entry: MutableConfig, rule: GeneratedRule): MutableConfig => { if (Array.isArray(rule.protocol) && rule.protocol.length) entry.protocol = rule.protocol; return entry; };
        const routeRules = route.rules as MutableConfig[];
        for (const rule of rules) if (Array.isArray(rule.src_ip_cidr) && rule.src_ip_cidr.length) routeRules.push(withProtocol({ source_ip_cidr: rule.src_ip_cidr, ...this.buildRouteTarget(rule) }, rule));
        for (const rule of rules) if ((Array.isArray(rule.domain_suffix) && rule.domain_suffix.length) || (Array.isArray(rule.domain_keyword) && rule.domain_keyword.length)) {
            const entry: MutableConfig = { ...this.buildRouteTarget(rule) };
            if (rule.domain_suffix?.length) entry.domain_suffix = rule.domain_suffix;
            if (rule.domain_keyword?.length) entry.domain_keyword = rule.domain_keyword;
            routeRules.push(withProtocol(entry, rule));
        }
        for (const rule of rules) if (rule.site_rules?.[0]) routeRules.push(withProtocol({ rule_set: rule.site_rules.filter(Boolean), ...this.buildRouteTarget(rule) }, rule));
        for (const rule of rules) if (rule.ip_rules?.[0]) routeRules.push(withProtocol({ rule_set: rule.ip_rules.map(ip => ip.trim()).filter(Boolean).map(ip => `${ip}-ip`), ...this.buildRouteTarget(rule) }, rule));
        for (const rule of rules) if (Array.isArray(rule.ip_cidr) && rule.ip_cidr.length) routeRules.push(withProtocol({ ip_cidr: rule.ip_cidr, ...this.buildRouteTarget(rule) }, rule));
        routeRules.unshift({ action: 'sniff' }, { protocol: 'dns', action: 'hijack-dns' }, { clash_mode: 'direct', outbound: 'DIRECT' }, { clash_mode: 'global', outbound: this.t('outboundNames.Node Select') });
        route.auto_detect_interface = true;
        route.final = this.t('outboundNames.Fall Back');
        if (this.enableClashUI || this.externalController || this.externalUiDownloadUrl) {
            const experimental = config.experimental = config.experimental ?? {};
            const prior: MutableConfig = experimental.clash_api ?? {};
            experimental.clash_api = {
                ...prior,
                external_controller: this.externalController || prior.external_controller || '0.0.0.0:9090',
                external_ui: prior.external_ui || './ui',
                external_ui_download_url: this.externalUiDownloadUrl || prior.external_ui_download_url || 'https://gh-proxy.org/https://github.com/Zephyruso/zashboard/archive/refs/heads/gh-pages.zip',
                external_ui_download_detour: prior.external_ui_download_detour || 'DIRECT',
                secret: prior.secret ?? '',
                default_mode: prior.default_mode || 'rule',
            };
        }
        return config;
    }
}
