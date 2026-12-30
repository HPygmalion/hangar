import { BaseConfigBuilder } from './BaseConfigBuilder.js';
import { SURGE_CONFIG, SURGE_SITE_RULE_SET_BASEURL, SURGE_IP_RULE_SET_BASEURL, generateRules } from '../config/index.js';
import { normalizeCustomRules } from '../config/customRules.js';
import { addProxyWithDedup } from './helpers/proxyHelpers.js';
import { uniqueNames } from './helpers/groupBuilder.js';
import { buildGroupPlan } from './helpers/groupPlan.js';
import type { ClashProxyGroup, GroupPlan, ProxyNode, SelectedRules, SurgeConfig } from '../types/index.js';

export class SurgeConfigBuilder extends BaseConfigBuilder<SurgeConfig, string> {
    subscriptionUrl: string | null = null;

    constructor(inputString: string | null | undefined, selectedRules: SelectedRules = [], customRules: unknown = [], baseConfig: SurgeConfig | null | undefined = null, lang = 'zh-CN', userAgent?: string | null, groupByCountry = false, includeAutoSelect = true) {
        super(inputString, baseConfig ?? SURGE_CONFIG, lang, userAgent, groupByCountry, includeAutoSelect);
        this.selectedRules = selectedRules;
        this.customRules = normalizeCustomRules(customRules);
    }

    setSubscriptionUrl(url: string | null): this { this.subscriptionUrl = url; return this; }
    getProxies(): string[] { return this.config.proxies ?? []; }
    getValidProxies(): string[] { return this.getProxies().filter((line): line is string => typeof line === 'string' && !line.trimStart().startsWith('#')); }
    getProxyList(): string[] { return this.getValidProxies().map(line => this.getProxyName(line)); }
    getProxyName(line: string): string { return line.split('=')[0].trim(); }

    convertProxy(proxy: ProxyNode): string {
        const t = proxy.tag;
        const base = `${t} = ${proxy.type === 'shadowsocks' ? 'ss' : proxy.type}, ${proxy.server}, ${proxy.server_port}`;
        if (proxy.type === 'shadowsocks') return `${base}, encrypt-method=${proxy.method}, password=${proxy.password}`;
        if (proxy.type === 'vmess') {
            let line = `${base}, username=${proxy.uuid}`;
            if (!proxy.alter_id) line += ', vmess-aead=true';
            if (proxy.tls?.enabled) line += this.tlsOptions(proxy, true);
            if (proxy.transport?.type === 'ws') line += this.wsOptions(proxy);
            else if (proxy.transport?.type === 'grpc') line += `, grpc-service-name=${proxy.transport.service_name}`;
            return line;
        }
        if (proxy.type === 'trojan' || proxy.type === 'hysteria2') {
            let line = `${base}, password=${proxy.password}${this.tlsOptions(proxy)}`;
            if (proxy.type === 'trojan') {
                if (proxy.transport?.type === 'ws') line += this.wsOptions(proxy);
                else if (proxy.transport?.type === 'grpc') line += `, grpc-service-name=${proxy.transport.service_name}`;
            }
            return line;
        }
        if (proxy.type === 'tuic') {
            let line = `${base}, password=${proxy.password}, uuid=${proxy.uuid}${this.tlsOptions(proxy)}`;
            if (proxy.congestion_control) line += `, congestion-controller=${proxy.congestion_control}`;
            if (proxy.udp_relay_mode) line += `, udp-relay-mode=${proxy.udp_relay_mode}`;
            return line;
        }
        return `# ${t} - Unsupported proxy type: ${proxy.type}`;
    }

    private tlsOptions(proxy: ProxyNode, includeEnabled = false): string {
        let out = '';
        if (includeEnabled) out += ', tls=true';
        if (proxy.tls?.server_name) out += `, sni=${proxy.tls.server_name}`;
        if (proxy.tls?.insecure) out += ', skip-cert-verify=true';
        if (proxy.tls?.alpn) out += `, alpn=${proxy.tls.alpn.join(',')}`;
        return out;
    }

    private wsOptions(proxy: ProxyNode): string {
        let out = `, ws=true, ws-path=${proxy.transport?.path}`;
        if (proxy.transport?.headers?.host) out += `, ws-headers=Host:${proxy.transport.headers.host}`;
        return out;
    }

    addProxyToConfig(line: string): void {
        this.config.proxies = this.config.proxies ?? [];
        addProxyWithDedup(this.config.proxies, line, {
            getName: item => this.getProxyName(item),
            setName: (item, name) => { const pos = item.indexOf('='); return pos > 0 ? `${name}${item.slice(pos)}` : item; },
            isSame: (a, b) => a.slice(a.indexOf('=')) === b.slice(b.indexOf('=')),
        });
    }

    hasProxyGroup(name: unknown): boolean {
        if (typeof name !== 'string' || !name.trim()) return false;
        return (Array.isArray(this.config['proxy-groups']) ? this.config['proxy-groups'] : []).some(group => {
            if (typeof group === 'string') return this.getProxyName(group).trim() === name.trim();
            return group && typeof group === 'object' && String((group as ClashProxyGroup).name ?? '').trim() === name.trim();
        });
    }

    getGroupName(group: unknown): string | undefined {
        if (typeof group === 'string') return this.getProxyName(group);
        if (group && typeof group === 'object') return (group as ClashProxyGroup).name;
        return undefined;
    }

    convertObjectGroupToSurgeString(group: ClashProxyGroup | null | undefined): string | null {
        if (!group?.name || !group.type) return null;
        const type = group.type === 'url-test' ? 'url-test' : 'select';
        let out = `${group.name} = ${type}`;
        if (Array.isArray(group.proxies) && group.proxies.length) out += `, ${group.proxies.join(', ')}`;
        if (type === 'url-test') out += `, url=${group.url || 'http://www.gstatic.com/generate_204'}, interval=${group.interval || 300}`;
        return out;
    }

    createProxyGroup(name: string, type: string, options: unknown[] = [], extra = ''): string {
        const members = this.sanitizeOptions(options);
        return `${name} = ${type}${members.length ? `, ${members.join(', ')}` : ''}${extra}`;
    }

    sanitizeOptions(options: unknown[] = []): string[] { return uniqueNames(options); }

    createGroupPlan(): GroupPlan {
        return buildGroupPlan({ proxyList: this.getProxyList(), translator: this.t, groupByCountry: this.groupByCountry, includeAutoSelect: this.includeAutoSelect, includeReject: true, outbounds: this.getOutboundsList(), customRules: this.customRules, countryByName: this.countryByName });
    }

    renderGroups(plan: GroupPlan): void {
        const groups = this.config['proxy-groups'] = this.config['proxy-groups'] || [];
        const add = (name: string, line: string): void => { if (!this.hasProxyGroup(name)) groups.push(line); };
        if (plan.autoSelect) add(plan.autoSelect.name, this.createProxyGroup(plan.autoSelect.name, 'url-test', this.sanitizeOptions(plan.autoSelect.members), ', url=http://www.gstatic.com/generate_204, interval=300'));
        if (!this.hasProxyGroup(plan.nodeSelect.name)) add(plan.nodeSelect.name, this.createProxyGroup(plan.nodeSelect.name, 'select', plan.nodeSelect.members));
        else if (this.groupByCountry) {
            const index = groups.findIndex((group: any) => this.getGroupName(group) === plan.nodeSelect.name);
            if (index >= 0) {
                const existing = groups[index];
                if (existing && typeof existing === 'object') (existing as ClashProxyGroup).proxies = [...plan.nodeSelect.members];
                else groups[index] = this.createProxyGroup(plan.nodeSelect.name, 'select', plan.nodeSelect.members);
            }
        }
        if (this.groupByCountry) {
            if (plan.manualSwitch) add(plan.manualSwitch.name, this.createProxyGroup(plan.manualSwitch.name, 'select', plan.manualSwitch.members));
            for (const country of plan.countryGroups) add(country.name, this.createProxyGroup(country.name, 'url-test', country.proxies, ', url=https://www.gstatic.com/generate_204, interval=300'));
        }
        for (const item of plan.outboundGroups) add(item.name, this.createProxyGroup(item.name, 'select', item.members));
        for (const item of plan.customRuleGroups) add(item.name, this.createProxyGroup(item.name, 'select', item.members));
        add(plan.fallback.name, this.createProxyGroup(plan.fallback.name, 'select', plan.fallback.members));
    }

    renderConfig(): string {
        const rules = generateRules(this.selectedRules, this.customRules);
        const lines: string[] = [];
        if (this.subscriptionUrl) { lines.push(`#!MANAGED-CONFIG ${this.subscriptionUrl} interval=43200 strict=false`, ''); }
        lines.push('[General]');
        for (const [key, value] of Object.entries(this.config.general ?? {})) lines.push(`${key} = ${value}`);
        if (this.config.replica) {
            lines.push('\n[Replica]');
            for (const [key, value] of Object.entries(this.config.replica)) lines.push(`${key} = ${value}`);
        }
        lines.push('\n[Proxy]', 'DIRECT = direct', ...(this.config.proxies ?? []));
        lines.push('\n[Proxy Group]');
        const groups = (this.config['proxy-groups'] ?? []).map((group: any) => typeof group === 'string' ? group : this.convertObjectGroupToSurgeString(group)).filter((group: any): group is string => !!group);
        lines.push(...groups, '\n[Rule]');
        const target = (outbound: string) => this.t(`outboundNames.${outbound}`);
        for (const rule of rules) {
            for (const cidr of rule.src_ip_cidr ?? []) {
                const safe = cidr.trim();
                if (!safe) continue;
                if (safe.endsWith('/32')) lines.push(`SRC-IP,${safe.slice(0, -3)},${target(rule.outbound)}`);
                else if (!safe.includes('/')) lines.push(`SRC-IP,${safe},${target(rule.outbound)}`);
                else lines.push(`# SRC-IP-CIDR not supported by Surge, skipped: ${safe}`);
            }
            for (const suffix of rule.domain_suffix ?? []) lines.push(`DOMAIN-SUFFIX,${suffix},${target(rule.outbound)}`);
            for (const keyword of rule.domain_keyword ?? []) lines.push(`DOMAIN-KEYWORD,${keyword},${target(rule.outbound)}`);
            if (rule.site_rules[0]) for (const site of rule.site_rules) lines.push(`RULE-SET,${SURGE_SITE_RULE_SET_BASEURL}${site}.conf,${target(rule.outbound)}`);
            if (rule.ip_rules[0]) for (const ip of rule.ip_rules) lines.push(`RULE-SET,${SURGE_IP_RULE_SET_BASEURL}${ip}.txt,${target(rule.outbound)},no-resolve`);
            for (const cidr of rule.ip_cidr ?? []) lines.push(`IP-CIDR,${cidr},${target(rule.outbound)},no-resolve`);
        }
        lines.push(`FINAL,${target('Fall Back')}`);
        return lines.join('\n');
    }

    getCurrentUrl(): string | null {
        try { return typeof self !== 'undefined' && self.location ? self.location.href : null; } catch { return null; }
    }
}
