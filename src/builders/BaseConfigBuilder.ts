import { ProxyParser } from '../parsers/index.js';
import { createStableProviderName, deepCopy, tryDecodeSubscriptionLines, decodeBase64 } from '../utils.js';
import { createTranslator } from '../i18n/index.js';
import { generateRules, getOutbounds, PREDEFINED_RULE_SETS } from '../config/index.js';
import type {
    ClashProxyGroup,
    CustomRule,
    GeneratedRule,
    GroupPlan,
    MutableConfig,
    ParsedSubscriptionConfig,
    ProviderDescriptor,
    ProxyNode,
    SelectedRules,
    SubscriptionFormat,
    Translator
} from '../types/index.js';

function isParsedSubscriptionConfig(value: unknown): value is ParsedSubscriptionConfig {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const type = (value as { type?: unknown }).type;
    return type === 'yamlConfig' || type === 'singboxConfig' || type === 'surgeConfig';
}

function isProxyNode(value: unknown): value is ProxyNode {
    return !!value && typeof value === 'object' && !Array.isArray(value) &&
        Boolean((value as { tag?: unknown }).tag);
}

export class BaseConfigBuilder<TConfig extends MutableConfig = MutableConfig, TOutput = unknown> {
    inputString: string | null | undefined;
    config: TConfig;
    customRules: CustomRule[];
    selectedRules: SelectedRules;
    t: Translator;
    userAgent: string | undefined;
    appliedOverrideKeys: Set<string>;
    groupByCountry: boolean;
    includeAutoSelect: boolean;
    providerUrls: string[];
    providerNodeNames: string[];
    autoProviderDescriptors: ProviderDescriptor[] | undefined;
    subscriptionUserinfo: string | undefined;
    _builtOutput: TOutput | undefined;
    pendingUserProxyGroups: ClashProxyGroup[] | undefined;
    groupPlan: GroupPlan | undefined;
    countryByName: Record<string, string> = {};

    setCountryByName(countryByName: Record<string, string>): this {
        this.countryByName = countryByName;
        return this;
    }

    constructor(
        inputString: string | null | undefined,
        baseConfig: TConfig,
        lang = 'zh-CN',
        userAgent?: string | null,
        groupByCountry = false,
        includeAutoSelect = true
    ) {
        this.inputString = inputString;
        this.config = deepCopy(baseConfig);
        this.customRules = [];
        this.selectedRules = [];
        this.t = createTranslator(lang);
        this.userAgent = userAgent ?? undefined;
        this.appliedOverrideKeys = new Set();
        this.groupByCountry = groupByCountry;
        this.includeAutoSelect = includeAutoSelect;
        this.providerUrls = [];  // URLs to use as providers (auto-sync)
        this.providerNodeNames = [];  // node names from provider subscriptions, for country enumeration only
        this.autoProviderDescriptors = undefined;
        this.subscriptionUserinfo = undefined;
        this._builtOutput = undefined;
        this.pendingUserProxyGroups = undefined;
        this.groupPlan = undefined;
    }

    // The single public exit: builds once, renders once, and stays idempotent
    // when callers ask again. Output shape follows the target format
    // (YAML/text string for Clash/Surge, config object for Sing-box).
    async build(): Promise<TOutput> {
        if (this._builtOutput !== undefined) return this._builtOutput;
        const customItems = await this.parseCustomItems();
        this.addCustomItems(customItems);
        this.addSelectors();
        this._builtOutput = this.renderConfig();
        return this._builtOutput;
    }

    async parseCustomItems(): Promise<ProxyNode[]> {
        const input = this.inputString || '';
        const parsedItems: ProxyNode[] = [];

        // Import the content parser for direct input parsing
        const { parseSubscriptionContent } = await import('../parsers/subscription/subscriptionContentParser.js');

        // Try to parse the entire input as a config format (Sing-Box JSON or Clash YAML)
        const directResult = parseSubscriptionContent(input);
        if (isParsedSubscriptionConfig(directResult)) {
            // It's a parsed config (singboxConfig or yamlConfig)
            if (directResult.config) {
                this.applyConfigOverrides(directResult.config);
            }
            if (Array.isArray(directResult.proxies)) {
                for (const proxy of directResult.proxies) {
                    if (isProxyNode(proxy)) {
                        parsedItems.push(proxy);
                    }
                }
                if (parsedItems.length > 0) return parsedItems;
            }
        }

        // If direct parsing didn't work, check for Base64 encoded content
        const isBase64Like = /^[A-Za-z0-9+/=\r\n]+$/.test(input) && input.replace(/[\r\n]/g, '').length % 4 === 0;
        if (isBase64Like) {
            try {
                const sanitized = input.replace(/\s+/g, '');
                const decodedWhole = decodeBase64(sanitized);
                if (typeof decodedWhole === 'string') {
                    const decodedResult = parseSubscriptionContent(decodedWhole);
                    if (isParsedSubscriptionConfig(decodedResult)) {
                        if (decodedResult.config) {
                            this.applyConfigOverrides(decodedResult.config);
                        }
                        if (Array.isArray(decodedResult.proxies)) {
                            for (const proxy of decodedResult.proxies) {
                                if (isProxyNode(proxy)) {
                                    parsedItems.push(proxy);
                                }
                            }
                            if (parsedItems.length > 0) return parsedItems;
                        }
                    }
                }
            } catch (_) { }
        }

        // Otherwise, line-by-line processing (URLs, subscription content, remote lists, etc.)
        const urls = input.split('\n').filter((url: string) => url.trim() !== '');
        for (const url of urls) {
            let processedUrls = tryDecodeSubscriptionLines(url);
            if (!Array.isArray(processedUrls)) {
                processedUrls = [processedUrls];
            }

            for (const processedUrl of processedUrls as string[]) {
                const trimmedUrl = typeof processedUrl === 'string' ? processedUrl.trim() : '';

                // Check if it's an HTTP(S) URL - may use as provider if format matches
                if (trimmedUrl.startsWith('http://') || trimmedUrl.startsWith('https://')) {
                    const { fetchSubscriptionWithFormat } = await import('../parsers/subscription/httpSubscriptionFetcher.js');

                    try {
                        const fetchResult = await fetchSubscriptionWithFormat(trimmedUrl, this.userAgent);
                        if (fetchResult) {
                            const { content, format, url: originalUrl, subscriptionUserinfo } = fetchResult;

                            if (subscriptionUserinfo && !this.subscriptionUserinfo) {
                                this.subscriptionUserinfo = subscriptionUserinfo;
                            }

                            // If format is compatible with target client, use as provider
                            if (this.isCompatibleProviderFormat(format)) {
                                this.providerUrls.push(originalUrl);
                                // Content is already fetched; keep node names so country
                                // groups can be built over provider members later.
                                await this.collectProviderNodeNames(content);
                                continue;  // Skip parsing, will be used as provider
                            }

                            // Otherwise parse the content as usual
                            const result = parseSubscriptionContent(content);
                            if (isParsedSubscriptionConfig(result)) {
                                if (result.config) {
                                    this.applyConfigOverrides(result.config);
                                }
                                if (Array.isArray(result.proxies)) {
                                    result.proxies.forEach((proxy: ProxyNode) => {
                                        if (isProxyNode(proxy)) {
                                            parsedItems.push(proxy);
                                        }
                                    });
                                }
                                continue;
                            }
                            // Handle array of URIs or other formats
                            if (Array.isArray(result)) {
                                for (const item of result) {
                                    if (isProxyNode(item)) {
                                        parsedItems.push(item);
                                    } else if (typeof item === 'string') {
                                        const subResult = await ProxyParser.parse(item, this.userAgent);
                                        if (isProxyNode(subResult)) {
                                            parsedItems.push(subResult);
                                        }
                                    }
                                }
                            }
                        }
                    } catch (error) {
                        console.error('Error processing HTTP subscription:', error);
                    }
                    continue;
                }

                // Non-HTTP URLs (protocol URIs like ss://, vmess://, etc.)
                const result = await ProxyParser.parse(processedUrl, this.userAgent);
                // Handle yamlConfig, singboxConfig, and surgeConfig types (they have the same structure)
                if (isParsedSubscriptionConfig(result)) {
                    if (result.config) {
                        this.applyConfigOverrides(result.config);
                    }
                    if (Array.isArray(result.proxies)) {
                        result.proxies.forEach((proxy: ProxyNode) => {
                            if (isProxyNode(proxy)) {
                                parsedItems.push(proxy);
                            }
                        });
                    }
                    continue;
                }
                if (Array.isArray(result)) {
                    for (const item of result) {
                        if (isProxyNode(item)) {
                            parsedItems.push(item);
                        } else if (typeof item === 'string') {
                            const subResult = await ProxyParser.parse(item, this.userAgent);
                            if (isProxyNode(subResult)) {
                                parsedItems.push(subResult);
                            }
                        }
                    }
                } else if (isProxyNode(result)) {
                    parsedItems.push(result);
                }
            }
        }

        return parsedItems;
    }

    /**
     * Check if subscription format is compatible for use as a provider
     * Override in child classes to enable provider support
     * @param {'clash'|'singbox'|'unknown'} format - Detected subscription format
     * @returns {boolean} - True if format can be used as provider
     */
    isCompatibleProviderFormat(format: SubscriptionFormat): boolean {
        return false;  // Default: no provider support
    }

    /**
     * Extract node names from an already-fetched provider subscription.
     * Names are only used to enumerate countries for group filters; the nodes
     * themselves stay remote. Best-effort: provider mode must not fail here.
     */
    async collectProviderNodeNames(content: string): Promise<void> {
        try {
            const { parseSubscriptionContent } = await import('../parsers/subscription/subscriptionContentParser.js');
            const result = parseSubscriptionContent(content);
            const proxies = isParsedSubscriptionConfig(result) && Array.isArray(result.proxies) ? result.proxies : [];
            proxies.forEach((proxy: ProxyNode) => {
                const name = proxy?.tag ?? proxy?.name;
                if (typeof name === 'string' && name.trim()) {
                    this.providerNodeNames.push(name.trim());
                }
            });
        } catch (_) { }
    }

    getAutoProviderDescriptors(reservedNames: string[] = []): ProviderDescriptor[] {
        if (this.autoProviderDescriptors) {
            return this.autoProviderDescriptors;
        }

        const usedNames = new Set(reservedNames);
        const providerNamesByUrl = new Map();
        const descriptors: ProviderDescriptor[] = [];

        for (const url of this.providerUrls) {
            if (typeof url !== 'string' || url.trim() === '') {
                throw new Error('Provider URL must be a non-empty string');
            }

            const normalizedUrl = url.trim();
            if (providerNamesByUrl.has(normalizedUrl)) {
                continue;
            }

            const baseName = createStableProviderName(normalizedUrl);
            let name = baseName;
            let suffix = 2;

            while (usedNames.has(name)) {
                name = `${baseName}_${suffix}`;
                suffix += 1;
            }

            usedNames.add(name);
            providerNamesByUrl.set(normalizedUrl, name);
            descriptors.push({ name, url: normalizedUrl });
        }

        this.autoProviderDescriptors = descriptors;
        return descriptors;
    }

    applyConfigOverrides(overrides: unknown): void {
        if (!overrides || typeof overrides !== 'object') {
            return;
        }
        const source = overrides as MutableConfig;
        const config = this.config as MutableConfig;

        // Block keys that are handled specially:
        // - 'proxies': handled by dedicated parser
        // - 'rules', 'rule-providers': generated by our own logic
        // - 'proxy-groups': stored for later intelligent merge (not direct override)
        const blacklistedKeys = new Set(['proxies', 'rules', 'rule-providers', 'proxy-groups']);

        Object.entries(source).forEach(([key, value]) => {
            if (blacklistedKeys.has(key)) {
                return;
            }
            if (value === undefined) {
                delete config[key];
                this.appliedOverrideKeys.add(key);
            } else if (key === 'dns' && typeof value === 'object' && !Array.isArray(value)) {
                // Special handling for dns object - merge array fields instead of overwriting
                config[key] = this.mergeDnsConfig(config[key], value);
                this.appliedOverrideKeys.add(key);
            } else {
                config[key] = deepCopy(value);
                this.appliedOverrideKeys.add(key);
            }
        });

        // Store user proxy-groups for later merge (after system groups are created)
        if (Array.isArray(source['proxy-groups'])) {
            this.pendingUserProxyGroups = this.pendingUserProxyGroups || [];
            this.pendingUserProxyGroups.push(...source['proxy-groups'] as ClashProxyGroup[]);
        }
    }

    /**
     * Merge DNS configuration with intelligent array merging
     * Arrays like nameserver, fallback, fake-ip-filter are merged instead of overwritten
     * @param {object} existing - Existing DNS config
     * @param {object} incoming - Incoming DNS config to merge
     * @returns {object} - Merged DNS config
     */
    mergeDnsConfig(existing: unknown, incoming: unknown): MutableConfig {
        if (!existing || typeof existing !== 'object') {
            return deepCopy(incoming) as MutableConfig;
        }

        const result = deepCopy(existing) as MutableConfig;
        // Array fields that should be merged instead of overwritten
        const mergeableArrayKeys = new Set(['nameserver', 'fallback', 'fake-ip-filter']);

        Object.entries(incoming as MutableConfig).forEach(([key, value]) => {
            if (mergeableArrayKeys.has(key) && Array.isArray(value)) {
                if (Array.isArray(result[key])) {
                    // Merge arrays and deduplicate
                    result[key] = [...new Set([...result[key], ...value])];
                } else {
                    result[key] = deepCopy(value);
                }
            } else if (key === 'nameserver-policy' && typeof value === 'object' && !Array.isArray(value)) {
                // Merge nameserver-policy object
                result[key] = { ...(result[key] || {}), ...deepCopy(value) };
            } else {
                result[key] = deepCopy(value);
            }
        });

        return result;
    }

    hasConfigOverride(key: string): boolean {
        return this.appliedOverrideKeys?.has(key);
    }

    getSubscriptionUserinfo(): string | undefined {
        return this.subscriptionUserinfo;
    }

    getOutboundsList(): string[] {
        let outbounds;
        if (typeof this.selectedRules === 'string' && PREDEFINED_RULE_SETS[this.selectedRules]) {
            outbounds = getOutbounds(PREDEFINED_RULE_SETS[this.selectedRules]);
        } else if (this.selectedRules && Object.keys(this.selectedRules).length > 0) {
            outbounds = getOutbounds(this.selectedRules);
        } else {
            outbounds = getOutbounds(PREDEFINED_RULE_SETS.minimal);
        }
        return outbounds;
    }

    getProxyList(): string[] {
        return this.getProxies().map((proxy: any) => this.getProxyName(proxy));
    }

    getProxies(): any[] {
        throw new Error('getProxies must be implemented in child class');
    }

    getProxyName(proxy: any): string {
        throw new Error('getProxyName must be implemented in child class');
    }

    convertProxy(proxy: ProxyNode): any {
        throw new Error('convertProxy must be implemented in child class');
    }

    addProxyToConfig(proxy: any, original?: ProxyNode): void {
        throw new Error('addProxyToConfig must be implemented in child class');
    }

    createGroupPlan(): GroupPlan {
        throw new Error('createGroupPlan must be implemented in child class');
    }

    renderGroups(plan: GroupPlan): void {
        throw new Error('renderGroups must be implemented in child class');
    }

    addCustomItems(customItems: ProxyNode[]): void {
        const validItems = customItems.filter((item): item is ProxyNode => item != null);
        validItems.forEach(item => {
            if (item?.tag) {
                const convertedProxy = this.convertProxy(item);
                if (convertedProxy) {
                    this.addProxyToConfig(convertedProxy, item);
                }
            }
        });
    }

    addSelectors(): void {
        const plan = this.createGroupPlan();
        this.groupPlan = plan;
        this.renderGroups(plan);

        // Merge user-defined proxy-groups after system groups are created
        if (this.pendingUserProxyGroups && this.pendingUserProxyGroups.length > 0) {
            this.mergeUserProxyGroups(this.pendingUserProxyGroups);
        }
    }

    /**
     * Merge user-defined proxy groups with system-generated ones
     * Override in child classes to implement format-specific merge logic
     * @param {Array} userGroups - User-defined proxy groups
     */
    mergeUserProxyGroups(userGroups: ClashProxyGroup[]): void {
        // Default: no-op. Child classes implement format-specific merge.
    }

    generateRules(): GeneratedRule[] {
        return generateRules(this.selectedRules, this.customRules);
    }

    renderConfig(): TOutput {
        throw new Error('renderConfig must be implemented in child class');
    }
}
