import yaml from 'js-yaml';
import { CLASH_CONFIG, generateRules, generateClashRuleSets, getOutbounds, PREDEFINED_RULE_SETS } from '../config/index.js';
import { normalizeCustomRules } from '../config/customRules.js';
import { BaseConfigBuilder } from './BaseConfigBuilder.js';
import { deepCopy, buildCountryNameFilter } from '../utils.js';
import { addProxyWithDedup } from './helpers/proxyHelpers.js';
import { uniqueNames } from './helpers/groupBuilder.js';
import { providerUseForGroup } from './helpers/providerPolicy.js';
import { buildGroupPlan } from './helpers/groupPlan.js';
import { emitClashRules, sanitizeClashProxyGroups } from './helpers/clashConfigUtils.js';
import { normalizeGroupName, findGroupIndexByName } from './helpers/groupNameUtils.js';
import { InvalidConfigError } from '../services/errors.js';
import type { ClashConfig, ClashProxy, ClashProxyGroup, GeneratedRule, GroupPlan, MutableConfig, ProxyNode, SelectedRules, SubscriptionFormat } from '../types/index.js';

function wholeSeconds(value: unknown): number | undefined {
    if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
    if (typeof value !== 'string') return undefined;
    if (/^\d+$/.test(value)) return Number(value);
    const factors: Record<string, number> = { ns: 1e-9, us: 1e-6, 'µs': 1e-6, 'μs': 1e-6, ms: 1e-3, s: 1, m: 60, h: 3600 };
    const pieces = [...value.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|s|m|h)/g)];
    if (!pieces.length || pieces.map(piece => piece[0]).join('') !== value) return undefined;
    const total = pieces.reduce((sum, piece) => sum + Number(piece[1]) * factors[piece[2]], 0);
    return Number.isFinite(total) ? Math.trunc(total) : undefined;
}

function mrsSupported(agent?: string): boolean {
    if (!agent) return true;
    const ua = agent.toLowerCase();
    if (/mihomo|meta|clash-verge|stash|verge/.test(ua)) return true;
    if (/merlin|clashforwindows|clashforandroid|clash\//.test(ua)) return false;
    return true;
}

function udpOf(proxy: ProxyNode, fallback = true): boolean {
    return typeof proxy.udp === 'boolean' ? proxy.udp : fallback;
}

function hasCycle(groups: ClashProxyGroup[], member: unknown, target: string, seen = new Set<string>()): boolean {
    if (typeof member !== 'string' || !member) return false;
    if (member === target) return true;
    if (seen.has(member)) return false;
    seen.add(member);
    const group = groups.find(item => item?.name === member);
    return Array.isArray(group?.proxies) && group.proxies.some(next => hasCycle(groups, next, target, seen));
}

export class ClashConfigBuilder extends BaseConfigBuilder<ClashConfig, string> {
    enableClashUI: boolean;
    externalController: string | undefined;
    externalUiDownloadUrl: string | undefined;

    constructor(inputString: string | null | undefined, selectedRules: SelectedRules = [], customRules: unknown = [], baseConfig: ClashConfig | null | undefined = null, lang = 'zh-CN', userAgent?: string | null, groupByCountry = false, enableClashUI = false, externalController?: string | null, externalUiDownloadUrl?: string | null, includeAutoSelect = true) {
        super(inputString, baseConfig ?? CLASH_CONFIG, lang, userAgent, groupByCountry, includeAutoSelect);
        this.selectedRules = selectedRules;
        this.customRules = normalizeCustomRules(customRules);
        this.enableClashUI = enableClashUI;
        this.externalController = externalController ?? undefined;
        this.externalUiDownloadUrl = externalUiDownloadUrl ?? undefined;
    }

    isCompatibleProviderFormat(format: SubscriptionFormat): boolean { return format === 'clash'; }

    getExistingProviderNames(): string[] {
        const providers = this.config['proxy-providers'];
        return providers && typeof providers === 'object' ? Object.keys(providers) : [];
    }

    getProviderNames(): string[] {
        return this.getAutoProviderDescriptors(this.getExistingProviderNames()).map(item => item.name);
    }

    getAllProviderNames(): string[] { return [...new Set([...this.getExistingProviderNames(), ...this.getProviderNames()])]; }

    generateProxyProviders(): Record<string, MutableConfig> {
        const result: Record<string, MutableConfig> = {};
        for (const { name, url } of this.getAutoProviderDescriptors(this.getExistingProviderNames())) {
            result[name] = {
                type: 'http', url, path: `./proxy_providers/${name}.yaml`, interval: 3600,
                'health-check': { enable: true, url: 'https://www.gstatic.com/generate_204', interval: 300, timeout: 5000, lazy: true },
            };
        }
        return result;
    }

    getProxies(): ClashProxy[] { return this.config.proxies ?? []; }
    getProxyName(proxy: ClashProxy): string { return proxy.name; }

    convertProxy(proxy: ProxyNode): any {
        const common = { name: proxy.tag, type: proxy.type, server: proxy.server, port: proxy.server_port };
        switch (proxy.type) {
            case 'shadowsocks': return {
                ...common, type: 'ss', cipher: proxy.method, password: proxy.password, udp: udpOf(proxy),
                ...(proxy.plugin ? { plugin: proxy.plugin } : {}), ...(proxy.plugin_opts ? { 'plugin-opts': proxy.plugin_opts } : {}),
            };
            case 'vmess': return {
                ...common, uuid: proxy.uuid, alterId: proxy.alter_id ?? 0, cipher: proxy.security,
                tls: proxy.tls?.enabled || false, 'client-fingerprint': proxy.tls?.utls?.fingerprint, servername: proxy.tls?.server_name || '',
                'skip-cert-verify': !!proxy.tls?.insecure, network: proxy.transport?.type || proxy.network || 'tcp',
                ...(proxy.transport?.type === 'ws' ? { 'ws-opts': { path: proxy.transport.path, headers: proxy.transport.headers } } : {}),
                ...(proxy.transport?.type === 'http' ? { 'http-opts': { method: proxy.transport.method || 'GET', path: Array.isArray(proxy.transport.path) ? proxy.transport.path : [proxy.transport.path || '/'], ...(proxy.transport.headers ? { headers: proxy.transport.headers } : {}) } } : {}),
                ...(proxy.transport?.type === 'grpc' ? { 'grpc-opts': { 'grpc-service-name': proxy.transport.service_name } } : {}),
                ...(proxy.transport?.type === 'h2' ? { 'h2-opts': { path: proxy.transport.path, host: proxy.transport.host } } : {}),
                udp: udpOf(proxy),
            };
            case 'vless': return {
                ...common, uuid: proxy.uuid, ...(proxy.encryption ? { encryption: proxy.encryption } : {}), cipher: proxy.security,
                tls: proxy.tls?.enabled || false, 'client-fingerprint': proxy.tls?.utls?.fingerprint, servername: proxy.tls?.server_name || '',
                network: proxy.transport?.type || 'tcp',
                ...(proxy.transport?.type === 'ws' ? { 'ws-opts': { path: proxy.transport.path, headers: proxy.transport.headers } } : {}),
                ...(proxy.transport?.type === 'xhttp' ? { 'xhttp-opts': { path: proxy.transport.path, host: proxy.transport.headers?.host, mode: proxy.transport.mode } } : {}),
                ...(proxy.tls?.reality?.enabled ? { 'reality-opts': { 'public-key': proxy.tls.reality.public_key, 'short-id': proxy.tls.reality.short_id, 'support-x25519mlkem768': proxy.tls.reality.support_x25519mlkem768 } } : {}),
                ...(proxy.transport?.type === 'grpc' ? { 'grpc-opts': { 'grpc-service-name': proxy.transport.service_name } } : {}),
                tfo: proxy.tcp_fast_open, 'skip-cert-verify': !!proxy.tls?.insecure, udp: udpOf(proxy),
                ...(proxy.alpn ? { alpn: proxy.alpn } : {}), ...(proxy.packet_encoding ? { 'packet-encoding': proxy.packet_encoding } : {}), flow: proxy.flow ?? undefined,
            };
            case 'hysteria2': return {
                ...common, ...(proxy.ports ? { ports: proxy.ports } : {}), obfs: proxy.obfs?.type, 'obfs-password': proxy.obfs?.password,
                password: proxy.password, auth: proxy.auth, up: proxy.up, down: proxy.down, 'recv-window-conn': proxy.recv_window_conn,
                sni: proxy.tls?.server_name || '', 'skip-cert-verify': !!proxy.tls?.insecure,
                ...(proxy.hop_interval !== undefined ? { 'hop-interval': proxy.hop_interval } : {}), ...(proxy.alpn ? { alpn: proxy.alpn } : {}),
                ...(proxy.fast_open !== undefined ? { 'fast-open': proxy.fast_open } : {}),
            };
            case 'trojan': return {
                ...common, password: proxy.password, cipher: proxy.security, tls: proxy.tls?.enabled || false,
                'client-fingerprint': proxy.tls?.utls?.fingerprint, sni: proxy.tls?.server_name || '', network: proxy.transport?.type || 'tcp',
                ...(proxy.transport?.type === 'ws' ? { 'ws-opts': { path: proxy.transport.path, headers: proxy.transport.headers } } : {}),
                ...(proxy.tls?.reality?.enabled ? { 'reality-opts': { 'public-key': proxy.tls.reality.public_key, 'short-id': proxy.tls.reality.short_id, 'support-x25519mlkem768': proxy.tls.reality.support_x25519mlkem768 } } : {}),
                ...(proxy.transport?.type === 'grpc' ? { 'grpc-opts': { 'grpc-service-name': proxy.transport.service_name } } : {}),
                tfo: proxy.tcp_fast_open, 'skip-cert-verify': !!proxy.tls?.insecure, ...(proxy.alpn ? { alpn: proxy.alpn } : {}), flow: proxy.flow ?? undefined, udp: udpOf(proxy),
            };
            case 'tuic': return {
                ...common, uuid: proxy.uuid, password: proxy.password, 'congestion-controller': proxy.congestion_control,
                'skip-cert-verify': !!proxy.tls?.insecure, ...(proxy.disable_sni !== undefined ? { 'disable-sni': proxy.disable_sni } : {}),
                ...(proxy.tls?.alpn ? { alpn: proxy.tls.alpn } : {}), sni: proxy.tls?.server_name, 'udp-relay-mode': proxy.udp_relay_mode || 'native',
                ...(proxy.zero_rtt !== undefined ? { 'zero-rtt': proxy.zero_rtt } : {}), ...(proxy.reduce_rtt !== undefined ? { 'reduce-rtt': proxy.reduce_rtt } : {}),
                ...(proxy.fast_open !== undefined ? { 'fast-open': proxy.fast_open } : {}),
            };
            case 'anytls': return {
                ...common, type: 'anytls', password: proxy.password, udp: udpOf(proxy),
                ...(proxy.tls?.utls?.fingerprint ? { 'client-fingerprint': proxy.tls.utls.fingerprint } : {}),
                ...(proxy.tls?.server_name ? { sni: proxy.tls.server_name } : {}),
                ...(proxy.tls?.insecure !== undefined ? { 'skip-cert-verify': !!proxy.tls.insecure } : {}),
                ...(proxy.tls?.alpn ? { alpn: proxy.tls.alpn } : {}),
                ...(wholeSeconds(proxy['idle-session-check-interval'] ?? proxy.idle_session_check_interval) !== undefined ? { 'idle-session-check-interval': wholeSeconds(proxy['idle-session-check-interval'] ?? proxy.idle_session_check_interval) } : {}),
                ...(wholeSeconds(proxy['idle-session-timeout'] ?? proxy.idle_session_timeout) !== undefined ? { 'idle-session-timeout': wholeSeconds(proxy['idle-session-timeout'] ?? proxy.idle_session_timeout) } : {}),
                ...((proxy['min-idle-session'] ?? proxy.min_idle_session) !== undefined ? { 'min-idle-session': proxy['min-idle-session'] ?? proxy.min_idle_session } : {}),
            };
            default: return proxy;
        }
    }

    addProxyToConfig(proxy: ClashProxy): void {
        this.config.proxies = this.config.proxies ?? [];
        addProxyWithDedup(this.config.proxies, proxy, {
            getName: item => item?.name,
            setName: (item, name) => { if (item) item.name = name; },
            isSame: (a, b) => { const { name: _a, ...left } = a; const { name: _b, ...right } = b; return JSON.stringify(left) === JSON.stringify(right); },
        });
    }

    hasProxyGroup(name: string): boolean {
        const target = normalizeGroupName(name);
        return (this.config['proxy-groups'] ?? []).some(group => group && normalizeGroupName(group.name) === target);
    }

    shouldIncludeAutoSelectGroup(proxyList: string[] = this.getProxyList()): boolean {
        return this.includeAutoSelect && (uniqueNames(proxyList).length > 0 || this.getAllProviderNames().length > 0);
    }

    createGroupPlan(): GroupPlan {
        const proxyList = this.getProxyList();
        const providers = this.getAllProviderNames();
        return buildGroupPlan({
            proxyList, providerNodeNames: providers.length ? this.providerNodeNames : [], hasProviderSources: providers.length > 0,
            translator: this.t, groupByCountry: this.groupByCountry, includeAutoSelect: this.shouldIncludeAutoSelectGroup(proxyList), includeReject: true,
            outbounds: this.getOutboundsList(), customRules: this.customRules, countryByName: this.countryByName,
        });
    }

    attachProviderUse(group: ClashProxyGroup, kind: string, providers: string[]): void {
        const names = providerUseForGroup({ kind, groupByCountry: this.groupByCountry, providerNames: providers });
        if (names.length) group.use = names;
    }

    renderGroups(plan: GroupPlan): void {
        const groups = this.config['proxy-groups'] = this.config['proxy-groups'] || [];
        const providers = this.getAllProviderNames();
        if (plan.autoSelect) {
            const group: ClashProxyGroup = { name: plan.autoSelect.name, type: 'url-test', proxies: [...plan.autoSelect.members], url: 'https://www.gstatic.com/generate_204', interval: 300, lazy: false };
            this.attachProviderUse(group, 'auto-select', providers);
            if (!this.hasProxyGroup(group.name)) groups.push(group);
        }
        const nodeIndex = findGroupIndexByName(groups, plan.nodeSelect.name);
        const updateNode = nodeIndex < 0 || (this.groupByCountry && Array.isArray(groups[nodeIndex].proxies));
        if (plan.manualSwitch && updateNode) {
            const manual = groups.find(group => normalizeGroupName(group.name) === normalizeGroupName(plan.manualSwitch!.name));
            if (manual && Array.isArray(manual.proxies)) {
                const nodeName = nodeIndex >= 0 ? groups[nodeIndex].name : plan.nodeSelect.name;
                if (manual.proxies.includes(nodeName)) {
                    manual.proxies = uniqueNames([...plan.manualSwitch.members, ...manual.proxies.filter(name => name !== nodeName)]);
                    const use = providerUseForGroup({ kind: 'manual-switch', groupByCountry: true, providerNames: providers });
                    if (use.length) manual.use = uniqueNames([...(Array.isArray(manual.use) ? manual.use : []), ...use]);
                }
            }
        }
        const nodeName = nodeIndex >= 0 ? groups[nodeIndex].name : plan.nodeSelect.name;
        const nodeMembers = plan.nodeSelect.members.filter(member => member !== nodeName && !hasCycle(groups, member, nodeName));
        if (nodeIndex < 0) {
            const group: ClashProxyGroup = { type: 'select', name: plan.nodeSelect.name, proxies: nodeMembers };
            this.attachProviderUse(group, 'node-select', providers);
            groups.unshift(group);
        } else if (this.groupByCountry && Array.isArray(groups[nodeIndex].proxies)) groups[nodeIndex].proxies = nodeMembers;
        if (this.groupByCountry && plan.manualSwitch && !this.hasProxyGroup(plan.manualSwitch.name)) {
            const group: ClashProxyGroup = { name: plan.manualSwitch.name, type: 'select', proxies: [...plan.manualSwitch.members] };
            this.attachProviderUse(group, 'manual-switch', providers);
            groups.push(group);
        }
        if (this.groupByCountry) {
            for (const country of plan.countryGroups) {
                if (this.hasProxyGroup(country.name)) continue;
                const group: ClashProxyGroup = { name: country.name, type: 'url-test', proxies: [...country.proxies], url: 'https://www.gstatic.com/generate_204', interval: 300, lazy: false };
                const use = providerUseForGroup({ kind: 'country', groupByCountry: true, providerNames: providers });
                if (use.length) { group.use = use; const filter = buildCountryNameFilter({ emoji: country.emoji, aliases: country.aliases }); if (filter) group.filter = filter; }
                groups.push(group);
            }
        }
        const addSelector = (name: string, members: string[], kind: string): void => {
            if (this.hasProxyGroup(name)) return;
            const group: ClashProxyGroup = { type: 'select', name, proxies: members };
            this.attachProviderUse(group, kind, providers);
            groups.push(group);
        };
        for (const item of plan.outboundGroups) addSelector(item.name, item.members, 'outbound');
        for (const item of plan.customRuleGroups) addSelector(item.name, item.members, 'custom-rule');
        addSelector(plan.fallback.name, plan.fallback.members, 'fallback');
    }

    mergeUserProxyGroups(userGroups: ClashProxyGroup[]): void {
        if (!Array.isArray(userGroups)) return;
        const groups = this.config['proxy-groups'] = this.config['proxy-groups'] || [];
        const providers = new Set(this.getAllProviderNames());
        const refs = new Set<string>(['DIRECT', 'REJECT', ...this.getProxyList(), ...uniqueNames(groups.map(g => g?.name))]);
        for (const user of userGroups) {
            if (!user?.name) continue;
            const index = findGroupIndexByName(groups, user.name);
            if (index >= 0) {
                const current = groups[index];
                if (Array.isArray(user.use)) current.use = [...new Set([...(current.use ?? []), ...user.use.filter(name => providers.has(name))])];
                if (Array.isArray(user.proxies)) {
                    const had = Array.isArray(current.proxies);
                    const start = had ? current.proxies! : [];
                    const merged = [...new Set([...start, ...user.proxies.filter(name => refs.has(name))])];
                    current.proxies = merged.filter(name => name !== current.name && !hasCycle(groups, name, current.name));
                    if (!had && !current.proxies.length) delete current.proxies;
                }
                if (user.url) current.url = user.url;
                if (typeof user.interval === 'number') current.interval = user.interval;
                if (typeof user.lazy === 'boolean') current.lazy = user.lazy;
            } else {
                const next: ClashProxyGroup = { ...user };
                if (Array.isArray(next.proxies)) next.proxies = next.proxies.filter(name => refs.has(name) && name !== next.name && !hasCycle(groups, name, next.name));
                if (Array.isArray(next.use)) next.use = next.use.filter(name => providers.has(name));
                if (next.proxies?.length || next.use?.length || next.type) groups.push(next);
            }
        }
    }

    validateProxyGroups(): void {
        for (const group of this.config['proxy-groups'] ?? []) {
            if (group?.type !== 'url-test' && group?.type !== 'fallback') continue;
            if (group.proxies?.length || group.use?.length) continue;
            throw new InvalidConfigError(`Invalid proxy group "${group?.name || '(unnamed group)'}": type "${group.type}" requires at least one proxy or provider reference`);
        }
    }

    generateRules(): GeneratedRule[] { return generateRules(this.selectedRules, this.customRules); }

    renderConfig(): string {
        const rules = this.generateRules();
        const useMrs = mrsSupported(this.userAgent);
        const providers = generateClashRuleSets(this.selectedRules, this.customRules, useMrs);
        this.config['rule-providers'] = { ...providers.site_rule_providers, ...providers.ip_rule_providers };
        if (this.providerUrls.length) this.config['proxy-providers'] = { ...this.config['proxy-providers'], ...this.generateProxyProviders() };
        sanitizeClashProxyGroups(this.config);
        this.validateProxyGroups();
        this.config.rules = [...emitClashRules(rules, this.t), `MATCH,${this.t('outboundNames.Fall Back')}`];
        if (this.enableClashUI || this.externalController || this.externalUiDownloadUrl) {
            this.config['external-controller'] = this.externalController || this.config['external-controller'] || '0.0.0.0:9090';
            this.config['external-ui'] = this.config['external-ui'] || './ui';
            this.config['external-ui-name'] = this.config['external-ui-name'] || 'zashboard';
            this.config['external-ui-url'] = this.externalUiDownloadUrl || this.config['external-ui-url'] || 'https://gh-proxy.org/https://github.com/Zephyruso/zashboard/archive/refs/heads/gh-pages.zip';
            this.config.secret = this.config.secret ?? '';
        }
        return yaml.dump(this.config);
    }
}
