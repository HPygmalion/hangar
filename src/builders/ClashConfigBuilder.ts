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
import type {
    ClashConfig,
    ClashProxy,
    ClashProxyGroup,
    GeneratedRule,
    GroupPlan,
    MutableConfig,
    ProxyNode,
    SelectedRules,
    SubscriptionFormat
} from '../types/index.js';

// Mihomo expects whole seconds while sing-box uses Go duration strings.
function toClashSeconds(value: unknown): number | undefined {
    if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
    if (typeof value !== 'string') return undefined;
    const units: Record<string, number> = { ns: 1e-9, us: 1e-6, 'µs': 1e-6, 'μs': 1e-6, ms: 1e-3, s: 1, m: 60, h: 3600 };
    if (/^\d+$/.test(value)) return Number(value);
    const parts = [...value.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|s|m|h)/g)];
    if (!parts.length || parts.map(part => part[0]).join('') !== value) return undefined;
    const seconds = parts.reduce((total, part) => total + Number(part[1]) * units[part[2]], 0);
    return Number.isFinite(seconds) ? Math.trunc(seconds) : undefined;
}

/**
 * Check if the client supports MRS (Meta Rule Set) format
 * MRS is a binary format supported by Clash Meta/mihomo
 * Legacy Clash clients need YAML format instead
 * @param {string} userAgent - Client User-Agent string
 * @returns {boolean} - True if client supports MRS format
 */
function supportsMrsFormat(userAgent?: string): boolean {
    if (!userAgent) return true; // Default to mrs for unknown clients
    const ua = userAgent.toLowerCase();
    
    // Clients confirmed to support MRS format (Clash Meta/mihomo based)
    if (ua.includes('mihomo') || 
        ua.includes('meta') ||           // clash.meta, clashx meta, meta-for-android, etc.
        ua.includes('clash-verge') ||
        ua.includes('stash') ||
        ua.includes('verge')) {
        return true;
    }
    
    // Legacy clients that don't support MRS format
    if (ua.includes('merlin') ||
        ua.includes('clashforwindows') ||
        ua.includes('clashforandroid') ||
        ua.includes('clash/')) {         // 老版本Clash核心 (Clash/v1.x.x)
        return false;
    }
    
    // Default: use mrs for unknown clients (most modern clients support it)
    return true;
}

function getClashUdpValue(proxy: ProxyNode, defaultEnabled = true): boolean {
    if (typeof proxy?.udp !== 'undefined') {
        return proxy.udp;
    }
    return defaultEnabled;
}

function createsGroupCycle(groups: ClashProxyGroup[], memberName: unknown, targetName: string, visited = new Set<string>()): boolean {
    const normalizedMember = normalizeGroupName(memberName);
    const normalizedTarget = normalizeGroupName(targetName);
    if (!normalizedMember || visited.has(normalizedMember)) return false;
    if (normalizedMember === normalizedTarget) return true;
    visited.add(normalizedMember);
    const group = groups.find(candidate => normalizeGroupName(candidate?.name) === normalizedMember);
    if (!group || !Array.isArray(group.proxies)) return false;
    return group.proxies.some(proxy => createsGroupCycle(groups, proxy, targetName, visited));
}

export class ClashConfigBuilder extends BaseConfigBuilder<ClashConfig, string> {
    enableClashUI: boolean;
    externalController: string | undefined;
    externalUiDownloadUrl: string | undefined;

    constructor(
        inputString: string | null | undefined,
        selectedRules: SelectedRules = [],
        customRules: unknown = [],
        baseConfig: ClashConfig | null | undefined = null,
        lang = 'zh-CN',
        userAgent?: string | null,
        groupByCountry = false,
        enableClashUI = false,
        externalController?: string | null,
        externalUiDownloadUrl?: string | null,
        includeAutoSelect = true
    ) {
        if (!baseConfig) {
            baseConfig = CLASH_CONFIG;
        }
        super(inputString, baseConfig, lang, userAgent, groupByCountry, includeAutoSelect);
        this.selectedRules = selectedRules;
        this.customRules = normalizeCustomRules(customRules);
        this.enableClashUI = enableClashUI;
        this.externalController = externalController ?? undefined;
        this.externalUiDownloadUrl = externalUiDownloadUrl ?? undefined;
    }

    /**
     * Check if subscription format is compatible for use as Clash proxy-provider
     * @param {'clash'|'singbox'|'unknown'} format - Detected subscription format
     * @returns {boolean} - True if format is Clash YAML
     */
    isCompatibleProviderFormat(format: SubscriptionFormat): boolean {
        return format === 'clash';
    }

    /**
     * Generate proxy-providers configuration from collected URLs
     * @returns {object} - proxy-providers object
     */
    generateProxyProviders(): Record<string, MutableConfig> {
        const providers: Record<string, MutableConfig> = {};
        const existingProviders = this.getExistingProviderNames();
        this.getAutoProviderDescriptors(existingProviders).forEach(({ name, url }) => {
            providers[name] = {
                type: 'http',
                url: url,
                path: `./proxy_providers/${name}.yaml`,
                interval: 3600,
                'health-check': {
                    enable: true,
                    url: 'https://www.gstatic.com/generate_204',
                    interval: 300,
                    timeout: 5000,
                    lazy: true
                }
            };
        });
        return providers;
    }

    /**
     * Get list of provider names
     * @returns {string[]} - Array of provider names
     */
    getProviderNames(): string[] {
        return this.getAutoProviderDescriptors(this.getExistingProviderNames()).map(provider => provider.name);
    }

    getExistingProviderNames(): string[] {
        return this.config?.['proxy-providers'] && typeof this.config['proxy-providers'] === 'object'
            ? Object.keys(this.config['proxy-providers'])
            : [];
    }

    /**
     * Get all provider names (user-defined + auto-generated)
     * @returns {string[]} - Array of provider names
     */
    getAllProviderNames(): string[] {
        const existingProviders = this.getExistingProviderNames();
        const autoProviders = this.getProviderNames();
        return [...new Set([...existingProviders, ...autoProviders])];
    }

    getProxies(): ClashProxy[] {
        return this.config.proxies || [];
    }

    getProxyName(proxy: ClashProxy): string {
        return proxy.name;
    }

    convertProxy(proxy: ProxyNode): any {
        switch (proxy.type) {
            case 'shadowsocks':
                return {
                    name: proxy.tag,
                    type: 'ss',
                    server: proxy.server,
                    port: proxy.server_port,
                    cipher: proxy.method,
                    password: proxy.password,
                    udp: getClashUdpValue(proxy),
                    ...(proxy.plugin ? { plugin: proxy.plugin } : {}),
                    ...(proxy.plugin_opts ? { 'plugin-opts': proxy.plugin_opts } : {})
                };
            case 'vmess':
                return {
                    name: proxy.tag,
                    type: proxy.type,
                    server: proxy.server,
                    port: proxy.server_port,
                    uuid: proxy.uuid,
                    alterId: proxy.alter_id ?? 0,
                    cipher: proxy.security,
                    tls: proxy.tls?.enabled || false,
                    'client-fingerprint': proxy.tls?.utls?.fingerprint,
                    servername: proxy.tls?.server_name || '',
                    'skip-cert-verify': !!proxy.tls?.insecure,
                    network: proxy.transport?.type || proxy.network || 'tcp',
                    'ws-opts': proxy.transport?.type === 'ws'
                        ? {
                            path: proxy.transport.path,
                            headers: proxy.transport.headers
                        }
                        : undefined,
                    'http-opts': proxy.transport?.type === 'http'
                        ? (() => {
                            const opts: Record<string, any> = {
                                method: proxy.transport.method || 'GET',
                                path: Array.isArray(proxy.transport.path) ? proxy.transport.path : [proxy.transport.path || '/'],
                            };
                            if (proxy.transport.headers && Object.keys(proxy.transport.headers).length > 0) {
                                opts.headers = proxy.transport.headers;
                            }
                            return opts;
                        })()
                        : undefined,
                    'grpc-opts': proxy.transport?.type === 'grpc'
                        ? {
                            'grpc-service-name': proxy.transport.service_name
                        }
                        : undefined,
                    'h2-opts': proxy.transport?.type === 'h2'
                        ? {
                            path: proxy.transport.path,
                            host: proxy.transport.host
                        }
                        : undefined,
                    udp: getClashUdpValue(proxy)
                };
            case 'vless':
                return {
                    name: proxy.tag,
                    type: proxy.type,
                    server: proxy.server,
                    port: proxy.server_port,
                    uuid: proxy.uuid,
                    ...(proxy.encryption ? { encryption: proxy.encryption } : {}),
                    cipher: proxy.security,
                    tls: proxy.tls?.enabled || false,
                    'client-fingerprint': proxy.tls?.utls?.fingerprint,
                    servername: proxy.tls?.server_name || '',
                    network: proxy.transport?.type || 'tcp',
                    'ws-opts': proxy.transport?.type === 'ws' ? {
                        path: proxy.transport.path,
                        headers: proxy.transport.headers
                    } : undefined,
                    'xhttp-opts': proxy.transport?.type === 'xhttp' ? {
                        path: proxy.transport.path,
                        host: proxy.transport.headers?.host,
                        mode: proxy.transport.mode
                    } : undefined,
                    'reality-opts': proxy.tls?.reality?.enabled ? {
                        'public-key': proxy.tls.reality.public_key,
                        'short-id': proxy.tls.reality.short_id,
                        'support-x25519mlkem768': proxy.tls.reality.support_x25519mlkem768,
                    } : undefined,
                    'grpc-opts': proxy.transport?.type === 'grpc' ? {
                        'grpc-service-name': proxy.transport.service_name,
                    } : undefined,
                    tfo: proxy.tcp_fast_open,
                    'skip-cert-verify': !!proxy.tls?.insecure,
                    udp: getClashUdpValue(proxy),
                    ...(proxy.alpn ? { alpn: proxy.alpn } : {}),
                    ...(proxy.packet_encoding ? { 'packet-encoding': proxy.packet_encoding } : {}),
                    'flow': proxy.flow ?? undefined,
                };
            case 'hysteria2':
                return {
                    name: proxy.tag,
                    type: proxy.type,
                    server: proxy.server,
                    port: proxy.server_port,
                    ...(proxy.ports ? { ports: proxy.ports } : {}),
                    obfs: proxy.obfs?.type,
                    'obfs-password': proxy.obfs?.password,
                    password: proxy.password,
                    auth: proxy.auth,
                    up: proxy.up,
                    down: proxy.down,
                    'recv-window-conn': proxy.recv_window_conn,
                    sni: proxy.tls?.server_name || '',
                    'skip-cert-verify': !!proxy.tls?.insecure,
                    ...(proxy.hop_interval !== undefined ? { 'hop-interval': proxy.hop_interval } : {}),
                    ...(proxy.alpn ? { alpn: proxy.alpn } : {}),
                    ...(proxy.fast_open !== undefined ? { 'fast-open': proxy.fast_open } : {}),
                };
            case 'trojan':
                return {
                    name: proxy.tag,
                    type: proxy.type,
                    server: proxy.server,
                    port: proxy.server_port,
                    password: proxy.password,
                    cipher: proxy.security,
                    tls: proxy.tls?.enabled || false,
                    'client-fingerprint': proxy.tls?.utls?.fingerprint,
                    sni: proxy.tls?.server_name || '',
                    network: proxy.transport?.type || 'tcp',
                    'ws-opts': proxy.transport?.type === 'ws' ? {
                        path: proxy.transport.path,
                        headers: proxy.transport.headers
                    } : undefined,
                    'reality-opts': proxy.tls?.reality?.enabled ? {
                        'public-key': proxy.tls.reality.public_key,
                        'short-id': proxy.tls.reality.short_id,
                        'support-x25519mlkem768': proxy.tls.reality.support_x25519mlkem768,
                    } : undefined,
                    'grpc-opts': proxy.transport?.type === 'grpc' ? {
                        'grpc-service-name': proxy.transport.service_name,
                    } : undefined,
                    tfo: proxy.tcp_fast_open,
                    'skip-cert-verify': !!proxy.tls?.insecure,
                    ...(proxy.alpn ? { alpn: proxy.alpn } : {}),
                    'flow': proxy.flow ?? undefined,
                    udp: getClashUdpValue(proxy),
                };
            case 'tuic':
                return {
                    name: proxy.tag,
                    type: proxy.type,
                    server: proxy.server,
                    port: proxy.server_port,
                    uuid: proxy.uuid,
                    password: proxy.password,
                    'congestion-controller': proxy.congestion_control,
                    'skip-cert-verify': !!proxy.tls?.insecure,
                    ...(proxy.disable_sni !== undefined ? { 'disable-sni': proxy.disable_sni } : {}),
                    ...(proxy.tls?.alpn ? { alpn: proxy.tls.alpn } : {}),
                    'sni': proxy.tls?.server_name,
                    'udp-relay-mode': proxy.udp_relay_mode || 'native',
                    ...(proxy.zero_rtt !== undefined ? { 'zero-rtt': proxy.zero_rtt } : {}),
                    ...(proxy.reduce_rtt !== undefined ? { 'reduce-rtt': proxy.reduce_rtt } : {}),
                    ...(proxy.fast_open !== undefined ? { 'fast-open': proxy.fast_open } : {}),
                };
            case 'anytls': {
                const idleSessionCheckInterval = toClashSeconds(proxy['idle-session-check-interval'] ?? proxy.idle_session_check_interval);
                const idleSessionTimeout = toClashSeconds(proxy['idle-session-timeout'] ?? proxy.idle_session_timeout);
                const minIdleSession = proxy['min-idle-session'] ?? proxy.min_idle_session;
                return {
                    name: proxy.tag,
                    type: 'anytls',
                    server: proxy.server,
                    port: proxy.server_port,
                    password: proxy.password,
                    udp: getClashUdpValue(proxy),
                    ...(proxy.tls?.utls?.fingerprint ? { 'client-fingerprint': proxy.tls.utls.fingerprint } : {}),
                    ...(proxy.tls?.server_name ? { sni: proxy.tls.server_name } : {}),
                    ...(proxy.tls?.insecure !== undefined ? { 'skip-cert-verify': !!proxy.tls.insecure } : {}),
                    ...(proxy.tls?.alpn ? { alpn: proxy.tls.alpn } : {}),
                    ...(idleSessionCheckInterval !== undefined ? { 'idle-session-check-interval': idleSessionCheckInterval } : {}),
                    ...(idleSessionTimeout !== undefined ? { 'idle-session-timeout': idleSessionTimeout } : {}),
                    ...(minIdleSession !== undefined ? { 'min-idle-session': minIdleSession } : {}),
                };
            }
            default:
                return proxy; // Return as-is if no specific conversion is defined
        }
    }

    addProxyToConfig(proxy: ClashProxy): void {
        this.config.proxies = this.config.proxies || [];
        addProxyWithDedup(this.config.proxies, proxy, {
            getName: (item) => item?.name,
            setName: (item, name) => {
                if (item) item.name = name;
            },
            isSame: (a, b) => {
                const { name: _name, ...restOfProxy } = b;
                const { name: __name, ...restOfExisting } = a;
                return JSON.stringify(restOfProxy) === JSON.stringify(restOfExisting);
            }
        });
    }

    hasProxyGroup(name: string): boolean {
        const target = normalizeGroupName(name);
        return (this.config['proxy-groups'] || []).some(group => group && normalizeGroupName(group.name) === target);
    }

    shouldIncludeAutoSelectGroup(proxyList: string[] = this.getProxyList()): boolean {
        const hasInline = uniqueNames(proxyList).length > 0;
        return this.includeAutoSelect && (hasInline || this.getAllProviderNames().length > 0);
    }

    createGroupPlan(): GroupPlan {
        const proxyList = this.getProxyList();
        const providerNames = this.getAllProviderNames();
        return buildGroupPlan({
            proxyList,
            providerNodeNames: providerNames.length > 0 ? this.providerNodeNames : [],
            hasProviderSources: providerNames.length > 0,
            translator: this.t,
            groupByCountry: this.groupByCountry,
            includeAutoSelect: this.shouldIncludeAutoSelectGroup(proxyList),
            includeReject: true,
            outbounds: this.getOutboundsList(),
            customRules: this.customRules
        });
    }

    attachProviderUse(group: ClashProxyGroup, kind: string, providerNames: string[]): void {
        const use = providerUseForGroup({ kind, groupByCountry: this.groupByCountry, providerNames });
        if (use.length > 0) group.use = use;
    }

    renderGroups(plan: GroupPlan): void {
        const groups = this.config['proxy-groups'] = this.config['proxy-groups'] || [];
        const providerNames = this.getAllProviderNames();

        if (plan.autoSelect) {
            const group = {
                name: plan.autoSelect.name,
                type: 'url-test',
                proxies: deepCopy(plan.autoSelect.members),
                url: 'https://www.gstatic.com/generate_204',
                interval: 300,
                lazy: false
            };
            this.attachProviderUse(group, 'auto-select', providerNames);
            if (!this.hasProxyGroup(group.name)) groups.push(group);
        }

        const nodeSelectIndex = findGroupIndexByName(groups, plan.nodeSelect.name);
        const shouldUpdateNodeSelect = nodeSelectIndex < 0 ||
            (this.groupByCountry && Array.isArray(groups[nodeSelectIndex].proxies));

        if (plan.manualSwitch && shouldUpdateNodeSelect) {
            const manualIndex = findGroupIndexByName(groups, plan.manualSwitch.name);
            if (manualIndex >= 0) {
                const manualGroup = groups[manualIndex];
                if (Array.isArray(manualGroup.proxies)) {
                    const nodeSelectName = normalizeGroupName(plan.nodeSelect.name);
                    const referencesNodeSelect = manualGroup.proxies.some(proxy =>
                        normalizeGroupName(proxy) === nodeSelectName
                    );
                    if (referencesNodeSelect) {
                        manualGroup.proxies = uniqueNames([
                            ...plan.manualSwitch.members,
                            ...manualGroup.proxies.filter(proxy =>
                                normalizeGroupName(proxy) !== nodeSelectName
                            )
                        ]);
                        const use = providerUseForGroup({
                            kind: 'manual-switch',
                            groupByCountry: true,
                            providerNames
                        });
                        if (use.length > 0) {
                            const existingUse = Array.isArray(manualGroup.use) ? manualGroup.use : [];
                            manualGroup.use = uniqueNames([...existingUse, ...use]);
                        }
                    }
                }
            }
        }

        const nodeSelectMembers = plan.nodeSelect.members.filter(member =>
            normalizeGroupName(member) !== normalizeGroupName(plan.nodeSelect.name) &&
            !createsGroupCycle(groups, member, plan.nodeSelect.name)
        );
        if (nodeSelectIndex < 0) {
            const group = {
                type: 'select',
                name: plan.nodeSelect.name,
                proxies: nodeSelectMembers
            };
            this.attachProviderUse(group, 'node-select', providerNames);
            groups.unshift(group);
        } else if (this.groupByCountry) {
            const existing = groups[nodeSelectIndex];
            if (Array.isArray(existing.proxies)) {
                existing.proxies = nodeSelectMembers;
            }
        }

        if (this.groupByCountry && plan.manualSwitch && !this.hasProxyGroup(plan.manualSwitch.name)) {
            const group = {
                name: plan.manualSwitch.name,
                type: 'select',
                proxies: plan.manualSwitch.members
            };
            this.attachProviderUse(group, 'manual-switch', providerNames);
            groups.push(group);
        }

        if (this.groupByCountry) {
            for (const country of plan.countryGroups) {
                if (this.hasProxyGroup(country.name)) continue;
                const group: ClashProxyGroup = {
                    name: country.name,
                    type: 'url-test',
                    proxies: country.proxies,
                    url: 'https://www.gstatic.com/generate_204',
                    interval: 300,
                    lazy: false
                };
                const use = providerUseForGroup({ kind: 'country', groupByCountry: true, providerNames });
                if (use.length > 0) {
                    group.use = use;
                    const filter = buildCountryNameFilter({ emoji: country.emoji, aliases: country.aliases });
                    if (filter) group.filter = filter;
                }
                groups.push(group);
            }
        }

        const pushSelector = (name: string, members: string[], kind: string): void => {
            if (this.hasProxyGroup(name)) return;
            const group = { type: 'select', name, proxies: members };
            this.attachProviderUse(group, kind, providerNames);
            groups.push(group);
        };

        for (const item of plan.outboundGroups) pushSelector(item.name, item.members, 'outbound');
        for (const item of plan.customRuleGroups) pushSelector(item.name, item.members, 'custom-rule');
        pushSelector(plan.fallback.name, plan.fallback.members, 'fallback');
    }

    /**
     * Merge user-defined proxy groups with system-generated ones
     * Handles same-name groups by merging proxies/use fields and preserving user settings
     * @param {Array} userGroups - User-defined proxy groups from input config
     */
    mergeUserProxyGroups(userGroups: ClashProxyGroup[]): void {
        if (!Array.isArray(userGroups)) return;
        const groups = this.config['proxy-groups'] = this.config['proxy-groups'] || [];

        const proxyList = this.getProxyList();
        const allProviderNames = new Set<string>(this.getAllProviderNames());

        // Build valid reference set (proxies, groups, special names)
        const groupNames = new Set<string>(
            groups
                .map((g: ClashProxyGroup) => normalizeGroupName(g?.name))
                .filter(Boolean)
        );
        const validRefs = new Set<string>(['DIRECT', 'REJECT']);
        proxyList.forEach((n: string) => validRefs.add(n));
        groupNames.forEach((n: string) => validRefs.add(n));

        userGroups.forEach(userGroup => {
            if (!userGroup?.name) return;

            const existingIndex = findGroupIndexByName(
                groups,
                userGroup.name
            );

            if (existingIndex >= 0) {
                // Merge with existing system group
                const existing = groups[existingIndex];

                // Merge 'use' field (provider references)
                if (Array.isArray(userGroup.use) && userGroup.use.length > 0) {
                    const validUserProviders = userGroup.use.filter((p: string) => allProviderNames.has(p));
                    existing.use = [...new Set([
                        ...(existing.use || []),
                        ...validUserProviders
                    ])];
                }

                // Merge 'proxies' field - validate references first
                if (Array.isArray(userGroup.proxies)) {
                    const validUserProxies = userGroup.proxies.filter((p: string) => validRefs.has(p));
                    const hadProxies = Array.isArray(existing.proxies);
                    const startingProxies = Array.isArray(existing.proxies) ? existing.proxies : [];
                    const safeProxies = [...new Set([...startingProxies, ...validUserProxies])];
                    existing.proxies = [];
                    for (const proxy of safeProxies) {
                        if (normalizeGroupName(proxy) === normalizeGroupName(existing.name)) continue;
                        if (createsGroupCycle(groups, proxy, existing.name)) continue;
                        existing.proxies.push(proxy);
                    }
                    if (!hadProxies && existing.proxies.length === 0) {
                        delete existing.proxies;
                    }
                }

                // Preserve user's custom settings (url, interval)
                if (userGroup.url) existing.url = userGroup.url;
                if (typeof userGroup.interval === 'number') existing.interval = userGroup.interval;
                if (typeof userGroup.lazy === 'boolean') existing.lazy = userGroup.lazy;
            } else {
                // New user-defined group - validate and add
                const newGroup: ClashProxyGroup = { ...userGroup };

                // Validate proxies references
                if (Array.isArray(newGroup.proxies)) {
                    newGroup.proxies = newGroup.proxies.filter((p: string) =>
                        validRefs.has(p) &&
                        normalizeGroupName(p) !== normalizeGroupName(newGroup.name) &&
                        !createsGroupCycle(groups, p, newGroup.name)
                    );
                }

                // Validate use (provider) references
                if (Array.isArray(newGroup.use)) {
                    newGroup.use = newGroup.use.filter((p: string) => allProviderNames.has(p));
                }

                if ((newGroup.proxies && newGroup.proxies.length > 0) ||
                    (newGroup.use && newGroup.use.length > 0) ||
                    newGroup.type) {
                    groups.push(newGroup);
                }
            }
        });
    }

    /**
     * Reject invalid proxy groups before final output.
     * Why: empty groups make Clash reject the whole config, so we should fail fast
     * instead of masking the upstream merge/parsing problem.
     */
    validateProxyGroups(): void {
        (this.config['proxy-groups'] || []).forEach((group: ClashProxyGroup) => {
            const requiresMembers = group?.type === 'url-test' || group?.type === 'fallback';
            if (!requiresMembers) {
                return;
            }

            const hasProxyRefs = Array.isArray(group.proxies) && group.proxies.length > 0;
            const hasProviderRefs = Array.isArray(group.use) && group.use.length > 0;
            if (hasProxyRefs || hasProviderRefs) {
                return;
            }

            const groupName = group?.name || '(unnamed group)';
            throw new InvalidConfigError(
                `Invalid proxy group "${groupName}": type "${group.type}" requires at least one proxy or provider reference`
            );
        });
    }

    // 生成规则
    generateRules(): GeneratedRule[] {
        return generateRules(this.selectedRules, this.customRules);
    }

    renderConfig(): string {
        const rules = this.generateRules();
        const useMrs = supportsMrsFormat(this.userAgent);
        const { site_rule_providers, ip_rule_providers } = generateClashRuleSets(this.selectedRules, this.customRules, useMrs);
        this.config['rule-providers'] = {
            ...site_rule_providers,
            ...ip_rule_providers
        };
        const ruleResults = emitClashRules(rules, this.t);

        // Add proxy-providers if we have any
        if (this.providerUrls.length > 0) {
            this.config['proxy-providers'] = {
                ...this.config['proxy-providers'],
                ...this.generateProxyProviders()
            };
        }

        sanitizeClashProxyGroups(this.config);
        this.validateProxyGroups();

        this.config.rules = [
            ...ruleResults,
            `MATCH,${this.t('outboundNames.Fall Back')}`
        ];

        // Enable Clash UI (external controller/dashboard) when requested or when custom UI params are provided
        if (this.enableClashUI || this.externalController || this.externalUiDownloadUrl) {
            const defaultController = '0.0.0.0:9090';
            const defaultUiPath = './ui';
            const defaultUiName = 'zashboard';
            const defaultUiUrl = 'https://gh-proxy.org/https://github.com/Zephyruso/zashboard/archive/refs/heads/gh-pages.zip';
            const defaultSecret = '';

            const controller = this.externalController || this.config['external-controller'] || defaultController;
            const uiPath = this.config['external-ui'] || defaultUiPath;
            const uiName = this.config['external-ui-name'] || defaultUiName;
            const uiUrl = this.externalUiDownloadUrl || this.config['external-ui-url'] || defaultUiUrl;
            const secret = this.config['secret'] ?? defaultSecret;

            this.config['external-controller'] = controller;
            this.config['external-ui'] = uiPath;
            this.config['external-ui-name'] = uiName;
            this.config['external-ui-url'] = uiUrl;
            this.config['secret'] = secret;
        }

        return yaml.dump(this.config);
    }
}
