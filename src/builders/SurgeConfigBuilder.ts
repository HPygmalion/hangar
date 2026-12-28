import { BaseConfigBuilder } from './BaseConfigBuilder.js';
import { SURGE_CONFIG, SURGE_SITE_RULE_SET_BASEURL, SURGE_IP_RULE_SET_BASEURL, generateRules, getOutbounds, PREDEFINED_RULE_SETS } from '../config/index.js';
import { normalizeCustomRules } from '../config/customRules.js';
import { addProxyWithDedup } from './helpers/proxyHelpers.js';
import { uniqueNames } from './helpers/groupBuilder.js';
import { buildGroupPlan } from './helpers/groupPlan.js';
import type {
    ClashProxyGroup,
    GroupPlan,
    ProxyNode,
    SelectedRules,
    SurgeConfig
} from '../types/index.js';

export class SurgeConfigBuilder extends BaseConfigBuilder<SurgeConfig, string> {
    subscriptionUrl: string | null;

    constructor(
        inputString: string | null | undefined,
        selectedRules: SelectedRules = [],
        customRules: unknown = [],
        baseConfig: SurgeConfig | null | undefined = null,
        lang = 'zh-CN',
        userAgent?: string | null,
        groupByCountry = false,
        includeAutoSelect = true
    ) {
        const resolvedBaseConfig = baseConfig ?? SURGE_CONFIG;
        super(inputString, resolvedBaseConfig, lang, userAgent, groupByCountry, includeAutoSelect);
        this.selectedRules = selectedRules;
        this.customRules = normalizeCustomRules(customRules);
        this.subscriptionUrl = null;
    }

    setSubscriptionUrl(url: string | null): this {
        this.subscriptionUrl = url;
        return this;
    }

    getProxies(): string[] {
        return this.config.proxies || [];
    }

    /**
     * Get only valid proxies (filter out comment lines for unsupported types)
     * @returns {string[]} Array of valid proxy strings (excluding comments)
     */
    getValidProxies(): string[] {
        return this.getProxies().filter((proxy: unknown): proxy is string =>
            typeof proxy === 'string' && !proxy.trimStart().startsWith('#')
        );
    }

    /**
     * Override getProxyList to exclude unsupported proxy comments from groups
     * Fixes issue #299: comment strings were incorrectly added to proxy groups
     */
    getProxyList(): string[] {
        return this.getValidProxies().map((proxy: string) => this.getProxyName(proxy));
    }

    getProxyName(proxy: string): string {
        return proxy.split('=')[0].trim();
    }

    convertProxy(proxy: ProxyNode): string {
        let surgeProxy: string;
        switch (proxy.type) {
            case 'shadowsocks':
                surgeProxy = `${proxy.tag} = ss, ${proxy.server}, ${proxy.server_port}, encrypt-method=${proxy.method}, password=${proxy.password}`;
                break;
            case 'vmess':
                surgeProxy = `${proxy.tag} = vmess, ${proxy.server}, ${proxy.server_port}, username=${proxy.uuid}`;
                if (proxy.alter_id == 0) {
                    surgeProxy += ', vmess-aead=true';
                }
                if (proxy.tls?.enabled) {
                    surgeProxy += ', tls=true';
                    if (proxy.tls.server_name) {
                        surgeProxy += `, sni=${proxy.tls.server_name}`;
                    }
                    if (proxy.tls.insecure) {
                        surgeProxy += ', skip-cert-verify=true';
                    }
                    if (proxy.tls.alpn) {
                        surgeProxy += `, alpn=${proxy.tls.alpn.join(',')}`;
                    }
                }
                if (proxy.transport?.type === 'ws') {
                    surgeProxy += `, ws=true, ws-path=${proxy.transport.path}`;
                    if (proxy.transport.headers) {
                        surgeProxy += `, ws-headers=Host:${proxy.transport.headers.host}`;
                    }
                } else if (proxy.transport?.type === 'grpc') {
                    surgeProxy += `, grpc-service-name=${proxy.transport.service_name}`;
                }
                break;
            case 'trojan':
                surgeProxy = `${proxy.tag} = trojan, ${proxy.server}, ${proxy.server_port}, password=${proxy.password}`;
                if (proxy.tls?.server_name) {
                    surgeProxy += `, sni=${proxy.tls.server_name}`;
                }
                if (proxy.tls?.insecure) {
                    surgeProxy += ', skip-cert-verify=true';
                }
                if (proxy.tls?.alpn) {
                    surgeProxy += `, alpn=${proxy.tls.alpn.join(',')}`;
                }
                if (proxy.transport?.type === 'ws') {
                    surgeProxy += `, ws=true, ws-path=${proxy.transport.path}`;
                    if (proxy.transport.headers) {
                        surgeProxy += `, ws-headers=Host:${proxy.transport.headers.host}`;
                    }
                } else if (proxy.transport?.type === 'grpc') {
                    surgeProxy += `, grpc-service-name=${proxy.transport.service_name}`;
                }
                break;
            case 'hysteria2':
                surgeProxy = `${proxy.tag} = hysteria2, ${proxy.server}, ${proxy.server_port}, password=${proxy.password}`;
                if (proxy.tls?.server_name) {
                    surgeProxy += `, sni=${proxy.tls.server_name}`;
                }
                if (proxy.tls?.insecure) {
                    surgeProxy += ', skip-cert-verify=true';
                }
                if (proxy.tls?.alpn) {
                    surgeProxy += `, alpn=${proxy.tls.alpn.join(',')}`;
                }
                break;
            case 'tuic':
                surgeProxy = `${proxy.tag} = tuic, ${proxy.server}, ${proxy.server_port}, password=${proxy.password}, uuid=${proxy.uuid}`;
                if (proxy.tls?.server_name) {
                    surgeProxy += `, sni=${proxy.tls.server_name}`;
                }
                if (proxy.tls?.alpn) {
                    surgeProxy += `, alpn=${proxy.tls.alpn.join(',')}`;
                }
                if (proxy.tls?.insecure) {
                    surgeProxy += ', skip-cert-verify=true';
                }
                if (proxy.congestion_control) {
                    surgeProxy += `, congestion-controller=${proxy.congestion_control}`;
                }
                if (proxy.udp_relay_mode) {
                    surgeProxy += `, udp-relay-mode=${proxy.udp_relay_mode}`;
                }
                break;
            default:
                surgeProxy = `# ${proxy.tag} - Unsupported proxy type: ${proxy.type}`;
        }
        return surgeProxy;
    }

    addProxyToConfig(proxy: string): void {
        this.config.proxies = this.config.proxies || [];
        addProxyWithDedup(this.config.proxies, proxy, {
            getName: (item) => this.getProxyName(item),
            setName: (value, name) => {
                const equalsPos = typeof value === 'string' ? value.indexOf('=') : -1;
                if (equalsPos > 0) {
                    return `${name}${value.substring(equalsPos)}`;
                }
                return value;
            },
            isSame: (existing, incoming) => {
                if (typeof existing !== 'string' || typeof incoming !== 'string') return false;
                const existingSuffix = existing.substring(existing.indexOf('='));
                const incomingSuffix = incoming.substring(incoming.indexOf('='));
                return existingSuffix === incomingSuffix;
            }
        });
    }

    hasProxyGroup(name: unknown): boolean {
        const target = typeof name === 'string' ? name.trim() : name;
        if (!target) return false;
        const groups = Array.isArray(this.config['proxy-groups']) ? this.config['proxy-groups'] as unknown[] : [];
        return groups.some((group: unknown) => {
            // Handle both Surge string format and Clash object format
            let existing: string | undefined;
            if (typeof group === 'string') {
                existing = this.getProxyName(group)?.trim();
            } else if (group && typeof group === 'object') {
                existing = ((group as { name?: string }).name || '').trim();
            }
            return existing === target;
        });
    }

    /**
     * Get group name from either string or object format
     * @param {string|object} group - Surge string or Clash object format group
     * @returns {string|undefined}
     */
    getGroupName(group: unknown): string | undefined {
        if (typeof group === 'string') {
            return this.getProxyName(group);
        } else if (group && typeof group === 'object') {
            return (group as { name?: string }).name;
        }
        return undefined;
    }

    /**
     * Convert Clash object-format proxy-group to Surge string format
     * @param {object} group - Clash format group {name, type, proxies, url?, interval?}
     * @returns {string} - Surge format string like "Name = type, proxy1, proxy2, url=..., interval=..."
     */
    convertObjectGroupToSurgeString(group: ClashProxyGroup | null | undefined): string | null {
        if (!group || !group.name || !group.type) {
            return null;
        }

        const name = group.name;
        const type = group.type === 'url-test' ? 'url-test' : 'select';
        const proxies = Array.isArray(group.proxies) ? group.proxies : [];

        let result = `${name} = ${type}`;
        if (proxies.length > 0) {
            result += `, ${proxies.join(', ')}`;
        }

        // Add url-test specific fields
        if (type === 'url-test') {
            if (group.url) {
                result += `, url=${group.url}`;
            } else {
                result += ', url=http://www.gstatic.com/generate_204';
            }
            if (group.interval) {
                result += `, interval=${group.interval}`;
            } else {
                result += ', interval=300';
            }
        }

        return result;
    }

    createProxyGroup(name: string, type: string, options: unknown[] = [], extraConfig = ''): string {
        const sanitized = this.sanitizeOptions(options);
        const optionsPart = sanitized.length > 0 ? `, ${sanitized.join(', ')}` : '';
        return `${name} = ${type}${optionsPart}${extraConfig}`;
    }

    sanitizeOptions(options: unknown[] = []): string[] {
        return uniqueNames(options);
    }

    createGroupPlan(): GroupPlan {
        return buildGroupPlan({
            proxyList: this.getProxyList(),
            translator: this.t,
            groupByCountry: this.groupByCountry,
            includeAutoSelect: this.includeAutoSelect,
            includeReject: true,
            outbounds: this.getOutboundsList(),
            customRules: this.customRules,
            countryByName: this.countryByName
        });
    }

    renderGroups(plan: GroupPlan): void {
        this.config['proxy-groups'] = this.config['proxy-groups'] || [];
        const groups = this.config['proxy-groups'] as any[];
        const push = (name: string, group: string): void => {
            if (!this.hasProxyGroup(name)) groups.push(group);
        };

        if (plan.autoSelect) {
            push(plan.autoSelect.name, this.createProxyGroup(
                plan.autoSelect.name,
                'url-test',
                this.sanitizeOptions(plan.autoSelect.members),
                ', url=http://www.gstatic.com/generate_204, interval=300'
            ));
        }
        if (!this.hasProxyGroup(plan.nodeSelect.name)) {
            push(plan.nodeSelect.name, this.createProxyGroup(plan.nodeSelect.name, 'select', plan.nodeSelect.members));
        } else if (this.groupByCountry) {
            const nodeSelectIndex = groups.findIndex(group =>
                this.getGroupName(group) === plan.nodeSelect.name
            );
            if (nodeSelectIndex >= 0) {
                const existing = groups[nodeSelectIndex];
                if (existing && typeof existing === 'object') {
                    (existing as ClashProxyGroup).proxies = plan.nodeSelect.members;
                } else {
                    groups[nodeSelectIndex] = this.createProxyGroup(
                        plan.nodeSelect.name,
                        'select',
                        plan.nodeSelect.members
                    );
                }
            }
        }

        if (this.groupByCountry) {
            if (plan.manualSwitch) {
                push(plan.manualSwitch.name, this.createProxyGroup(
                    plan.manualSwitch.name,
                    'select',
                    this.sanitizeOptions(plan.manualSwitch.members)
                ));
            }
            for (const country of plan.countryGroups) {
                push(country.name, this.createProxyGroup(
                    country.name,
                    'url-test',
                    country.proxies,
                    ', url=https://www.gstatic.com/generate_204, interval=300'
                ));
            }
        }

        for (const item of plan.outboundGroups) {
            push(item.name, this.createProxyGroup(item.name, 'select', item.members));
        }
        for (const item of plan.customRuleGroups) {
            push(item.name, this.createProxyGroup(item.name, 'select', item.members));
        }
        push(plan.fallback.name, this.createProxyGroup(plan.fallback.name, 'select', plan.fallback.members));
    }

    renderConfig(): string {
        const rules = generateRules(this.selectedRules, this.customRules);
        const finalConfig: string[] = [];

        if (this.subscriptionUrl) {
            finalConfig.push(`#!MANAGED-CONFIG ${this.subscriptionUrl} interval=43200 strict=false`);
            finalConfig.push('');  // 添加一个空行
        }

        finalConfig.push('[General]');
        if (this.config.general) {
            Object.entries(this.config.general).forEach(([key, value]) => {
                finalConfig.push(`${key} = ${value}`);
            });
        }

        if (this.config.replica) {
            finalConfig.push('\n[Replica]');
            Object.entries(this.config.replica).forEach(([key, value]) => {
                finalConfig.push(`${key} = ${value}`);
            });
        }

        finalConfig.push('\n[Proxy]');
        finalConfig.push('DIRECT = direct');
        if (this.config.proxies) {
            finalConfig.push(...this.config.proxies);
        }

        finalConfig.push('\n[Proxy Group]');
        if (this.config['proxy-groups']) {
            // Convert object-format groups to Surge string format
            const groupStrings = (this.config['proxy-groups'] as unknown[]).map((group: unknown) => {
                if (typeof group === 'string') {
                    return group;
                } else if (group && typeof group === 'object') {
                    return this.convertObjectGroupToSurgeString(group as ClashProxyGroup);
                }
                return null;
            }).filter((g): g is string => g != null);
            finalConfig.push(...groupStrings);
        }

        finalConfig.push('\n[Rule]');

        // Rule-Set & Domain Rules & IP Rules:  To reduce DNS leaks and unnecessary DNS queries,
        // domain & non-IP rules must precede IP rules

        rules.filter(rule => Array.isArray(rule.src_ip_cidr) && rule.src_ip_cidr.length > 0).map(rule => {
            rule.src_ip_cidr!.forEach(cidr => {
                const value = typeof cidr === 'string' ? cidr.trim() : cidr;
                if (!value) return;

                const safeValue = typeof value === 'string' ? value.replace(/[\r\n]+/g, '').trim() : value;
                if (!safeValue) return;

                // Surge supports SRC-IP (single IP). Best-effort: downgrade /32 CIDR to SRC-IP.
                if (typeof safeValue === 'string' && safeValue.endsWith('/32')) {
                    finalConfig.push(`SRC-IP,${safeValue.slice(0, -3)},${this.t('outboundNames.' + rule.outbound)}`);
                } else if (typeof safeValue === 'string' && !safeValue.includes('/')) {
                    finalConfig.push(`SRC-IP,${safeValue},${this.t('outboundNames.' + rule.outbound)}`);
                } else if (typeof safeValue === 'string' && safeValue.includes('/')) {
                    finalConfig.push(`# SRC-IP-CIDR not supported by Surge, skipped: ${safeValue}`);
                }
            });
        });

        rules.filter(rule => !!rule.domain_suffix).map(rule => {
            rule.domain_suffix!.forEach(suffix => {
                finalConfig.push(`DOMAIN-SUFFIX,${suffix},${this.t('outboundNames.' + rule.outbound)}`);
            });
        });

        rules.filter(rule => !!rule.domain_keyword).map(rule => {
            rule.domain_keyword!.forEach(keyword => {
                finalConfig.push(`DOMAIN-KEYWORD,${keyword},${this.t('outboundNames.' + rule.outbound)}`);
            });
        });

        rules.filter(rule => rule.site_rules[0] !== '').map(rule => {
            rule.site_rules.forEach(site => {
                finalConfig.push(`RULE-SET,${SURGE_SITE_RULE_SET_BASEURL}${site}.conf,${this.t('outboundNames.' + rule.outbound)}`);
            });
        });

        rules.filter(rule => rule.ip_rules[0] !== '').map(rule => {
            rule.ip_rules.forEach(ip => {
                finalConfig.push(`RULE-SET,${SURGE_IP_RULE_SET_BASEURL}${ip}.txt,${this.t('outboundNames.' + rule.outbound)},no-resolve`);
            });
        });

        rules.filter(rule => !!rule.ip_cidr).map(rule => {
            rule.ip_cidr!.forEach(cidr => {
                finalConfig.push(`IP-CIDR,${cidr},${this.t('outboundNames.' + rule.outbound)},no-resolve`);
            });
        });

        finalConfig.push('FINAL,' + this.t('outboundNames.Fall Back'));

        return finalConfig.join('\n');
    }

    getCurrentUrl(): string | null {
        try {
            if (typeof self !== 'undefined' && self.location) {
                return self.location.href;
            }
            return null;
        } catch (error) {
            console.error('Error getting current URL:', error);
            return null;
        }
    }
}
