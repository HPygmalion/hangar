import { ProxyParser } from '../parsers/index.js';
import { parseSubscriptionContent } from '../parsers/subscription/subscriptionContentParser.js';
import { fetchSubscriptionWithFormat } from '../parsers/subscription/httpSubscriptionFetcher.js';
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

function isParsedSubscription(value: unknown): value is ParsedSubscriptionConfig {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const type = (value as { type?: unknown }).type;
    return type === 'yamlConfig' || type === 'singboxConfig' || type === 'surgeConfig';
}

function isProxyNode(value: unknown): value is ProxyNode {
    return !!value && typeof value === 'object' && !Array.isArray(value) && Boolean((value as { tag?: unknown }).tag);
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
        this.providerUrls = [];
        this.providerNodeNames = [];
        this.autoProviderDescriptors = undefined;
        this.subscriptionUserinfo = undefined;
        this._builtOutput = undefined;
        this.pendingUserProxyGroups = undefined;
        this.groupPlan = undefined;
    }

    setCountryByName(countryByName: Record<string, string>): this {
        this.countryByName = countryByName;
        return this;
    }

    async build(): Promise<TOutput> {
        if (this._builtOutput !== undefined) return this._builtOutput;
        const customItems = await this.parseCustomItems();
        this.addCustomItems(customItems);
        this.addSelectors();
        this._builtOutput = this.renderConfig();
        return this._builtOutput;
    }

    private consumeParsed(result: unknown, items: ProxyNode[]): boolean {
        if (!isParsedSubscription(result)) return false;
        if (result.config) this.applyConfigOverrides(result.config);
        for (const proxy of result.proxies ?? []) {
            if (isProxyNode(proxy)) items.push(proxy);
        }
        return items.length > 0;
    }

    private async consumeUriItems(input: unknown, items: ProxyNode[]): Promise<void> {
        if (isProxyNode(input)) {
            items.push(input);
            return;
        }
        if (isParsedSubscription(input)) {
            this.consumeParsed(input, items);
            return;
        }
        if (Array.isArray(input)) {
            for (const item of input) await this.consumeUriItems(item, items);
            return;
        }
        if (typeof input !== 'string') return;
        const text = input.trim();
        if (!text) return;
        if (/^https?:\/\//i.test(text)) {
            await this.fetchAndParse(text, items);
            return;
        }
        const parsed = await ProxyParser.parse(text, this.userAgent);
        await this.consumeUriItems(parsed, items);
    }

    private async fetchAndParse(url: string, items: ProxyNode[]): Promise<void> {
        try {
            const fetched = await fetchSubscriptionWithFormat(url, this.userAgent);
            if (!fetched) return;
            if (fetched.subscriptionUserinfo && !this.subscriptionUserinfo) {
                this.subscriptionUserinfo = fetched.subscriptionUserinfo;
            }
            if (this.isCompatibleProviderFormat(fetched.format)) {
                this.providerUrls.push(fetched.url);
                await this.collectProviderNodeNames(fetched.content);
                return;
            }
            const content = parseSubscriptionContent(fetched.content);
            if (this.consumeParsed(content, items)) return;
            if (Array.isArray(content)) await this.consumeUriItems(content, items);
        } catch (error) {
            console.error('Error processing HTTP subscription:', error);
        }
    }

    async parseCustomItems(): Promise<ProxyNode[]> {
        const input = this.inputString || '';
        const items: ProxyNode[] = [];

        const direct = parseSubscriptionContent(input);
        if (this.consumeParsed(direct, items)) return items;

        if (/^[A-Za-z0-9+/=\r\n]+$/.test(input) && input.replace(/[\r\n]/g, '').length % 4 === 0) {
            try {
                const decoded = parseSubscriptionContent(decodeBase64(input.replace(/\s+/g, '')));
                if (this.consumeParsed(decoded, items)) return items;
            } catch {
                // Input is not a Base64-encoded subscription.
            }
        }

        for (const rawLine of input.split('\n').filter(line => line.trim() !== '')) {
            const decodedLines = tryDecodeSubscriptionLines(rawLine);
            for (const line of Array.isArray(decodedLines) ? decodedLines : [decodedLines]) {
                if (typeof line === 'string') await this.consumeUriItems(line, items);
            }
        }
        return items;
    }

    isCompatibleProviderFormat(_format: SubscriptionFormat): boolean {
        return false;
    }

    async collectProviderNodeNames(content: string): Promise<void> {
        try {
            const result = parseSubscriptionContent(content);
            if (!isParsedSubscription(result)) return;
            for (const proxy of result.proxies ?? []) {
                const name = proxy?.tag ?? proxy?.name;
                if (typeof name === 'string' && name.trim()) this.providerNodeNames.push(name.trim());
            }
        } catch {
            // Provider enumeration is best-effort.
        }
    }

    getAutoProviderDescriptors(reservedNames: string[] = []): ProviderDescriptor[] {
        if (this.autoProviderDescriptors) return this.autoProviderDescriptors;

        const usedNames = new Set(reservedNames);
        const seenUrls = new Set<string>();
        const descriptors: ProviderDescriptor[] = [];
        for (const rawUrl of this.providerUrls) {
            if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
                throw new Error('Provider URL must be a non-empty string');
            }
            const url = rawUrl.trim();
            if (seenUrls.has(url)) continue;
            const baseName = createStableProviderName(url);
            let name = baseName;
            let suffix = 2;
            while (usedNames.has(name)) {
                name = `${baseName}_${suffix}`;
                suffix += 1;
            }
            usedNames.add(name);
            seenUrls.add(url);
            descriptors.push({ name, url });
        }
        this.autoProviderDescriptors = descriptors;
        return descriptors;
    }

    applyConfigOverrides(overrides: unknown): void {
        if (!overrides || typeof overrides !== 'object') return;
        const source = overrides as MutableConfig;
        const config = this.config as MutableConfig;
        const reserved = new Set(['proxies', 'rules', 'rule-providers', 'proxy-groups']);

        for (const [key, value] of Object.entries(source)) {
            if (reserved.has(key)) continue;
            if (value === undefined) {
                delete config[key];
                this.appliedOverrideKeys.add(key);
            } else if (key === 'dns' && value && typeof value === 'object' && !Array.isArray(value)) {
                config[key] = this.mergeDnsConfig(config[key], value);
                this.appliedOverrideKeys.add(key);
            } else {
                config[key] = deepCopy(value);
                this.appliedOverrideKeys.add(key);
            }
        }

        if (Array.isArray(source['proxy-groups'])) {
            this.pendingUserProxyGroups = this.pendingUserProxyGroups ?? [];
            this.pendingUserProxyGroups.push(...(source['proxy-groups'] as ClashProxyGroup[]));
        }
    }

    mergeDnsConfig(existing: unknown, incoming: unknown): MutableConfig {
        if (!existing || typeof existing !== 'object') return deepCopy(incoming) as MutableConfig;
        const result = deepCopy(existing) as MutableConfig;
        const arrayFields = new Set(['nameserver', 'fallback', 'fake-ip-filter']);
        for (const [key, value] of Object.entries(incoming as MutableConfig)) {
            if (arrayFields.has(key) && Array.isArray(value)) {
                result[key] = Array.isArray(result[key])
                    ? [...new Set([...result[key], ...value])]
                    : deepCopy(value);
            } else if (key === 'nameserver-policy' && value && typeof value === 'object' && !Array.isArray(value)) {
                result[key] = { ...(result[key] || {}), ...deepCopy(value) };
            } else {
                result[key] = deepCopy(value);
            }
        }
        return result;
    }

    hasConfigOverride(key: string): boolean {
        return this.appliedOverrideKeys?.has(key);
    }

    getSubscriptionUserinfo(): string | undefined {
        return this.subscriptionUserinfo;
    }

    getOutboundsList(): string[] {
        if (typeof this.selectedRules === 'string' && PREDEFINED_RULE_SETS[this.selectedRules]) {
            return getOutbounds(PREDEFINED_RULE_SETS[this.selectedRules]);
        }
        if (this.selectedRules && Object.keys(this.selectedRules).length > 0) {
            return getOutbounds(this.selectedRules);
        }
        return getOutbounds(PREDEFINED_RULE_SETS.minimal);
    }

    getProxyList(): string[] {
        return this.getProxies().map((proxy: any) => this.getProxyName(proxy));
    }

    getProxies(): any[] {
        throw new Error('getProxies must be implemented in child class');
    }

    getProxyName(_proxy: any): string {
        throw new Error('getProxyName must be implemented in child class');
    }

    convertProxy(_proxy: ProxyNode): any {
        throw new Error('convertProxy must be implemented in child class');
    }

    addProxyToConfig(_proxy: any, _original?: ProxyNode): void {
        throw new Error('addProxyToConfig must be implemented in child class');
    }

    createGroupPlan(): GroupPlan {
        throw new Error('createGroupPlan must be implemented in child class');
    }

    renderGroups(_plan: GroupPlan): void {
        throw new Error('renderGroups must be implemented in child class');
    }

    addCustomItems(customItems: ProxyNode[]): void {
        for (const item of customItems) {
            if (!item?.tag) continue;
            const converted = this.convertProxy(item);
            if (converted) this.addProxyToConfig(converted, item);
        }
    }

    addSelectors(): void {
        const plan = this.createGroupPlan();
        this.groupPlan = plan;
        this.renderGroups(plan);
        if (this.pendingUserProxyGroups?.length) {
            this.mergeUserProxyGroups(this.pendingUserProxyGroups);
        }
    }

    mergeUserProxyGroups(_userGroups: ClashProxyGroup[]): void {
        // Implemented by format-specific builders.
    }

    generateRules(): GeneratedRule[] {
        return generateRules(this.selectedRules, this.customRules);
    }

    renderConfig(): TOutput {
        throw new Error('renderConfig must be implemented in child class');
    }
}
