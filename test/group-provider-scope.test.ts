import { describe, it, expect, vi, afterEach } from 'vitest';
import { yaml } from './helpers.js';

vi.mock('../src/parsers/subscription/httpSubscriptionFetcher.js', async (importOriginal) => {
    const original = await importOriginal<typeof import('../src/parsers/subscription/httpSubscriptionFetcher.js')>();
    return {
        ...original,
        fetchSubscriptionWithFormat: vi.fn()
    };
});

import { fetchSubscriptionWithFormat as rawFetchSubscriptionWithFormat } from '../src/parsers/subscription/httpSubscriptionFetcher.js';
import { ClashConfigBuilder } from '../src/builders/ClashConfigBuilder.js';
import { CLASH_CONFIG } from '../src/config/index.js';
import { deepCopy } from '../src/utils.js';

const fetchSubscriptionWithFormat = vi.mocked(rawFetchSubscriptionWithFormat);

const SUB_URL = 'https://example.com/clash-sub?token=xxx';

const providerYaml = `
proxies:
  - name: 日本-vmess-1.7
    type: ss
    server: jp1.example.com
    port: 443
    cipher: aes-128-gcm
    password: test-jp1
  - name: 日本-vmess-2.8
    type: ss
    server: jp2.example.com
    port: 443
    cipher: aes-128-gcm
    password: test-jp2
  - name: 香港-HK-1
    type: ss
    server: hk.example.com
    port: 443
    cipher: aes-128-gcm
    password: test-hk
`;

const inlineInput = [
    'ss://YWVzLTI1Ni1nY206dGVzdA==@kr.example.com:443#韩国-Trojan-1.1',
    'ss://YWVzLTI1Ni1nY206dGVzdA==@us.example.com:443#美国-AnyTLS-1.1'
].join('\n');

const selectedRules = ['Microsoft', 'Apple', 'Ad Block', 'Private', 'Location:CN'];
const customRules = [
    { name: '自建服务', domain_suffix: ['internal.example.com'], default: 'DIRECT' },
    { name: 'Plain-Custom', domain_suffix: ['example.com'] }
];

const findGroup = (config, name) => (config['proxy-groups'] || []).find(g => g && g.name === name);
const toJsRegex = (filter) => new RegExp(filter.replace(/^\(\?i\)/, ''), 'i');

async function buildMixed(groupByCountry) {
    fetchSubscriptionWithFormat.mockResolvedValue({
        content: providerYaml,
        format: 'clash',
        url: SUB_URL
    });
    const builder = new ClashConfigBuilder(
        `${inlineInput}\n${SUB_URL}`,
        selectedRules,
        customRules,
        null,
        'zh-CN',
        'test-agent',
        groupByCountry
    );
    return yaml.load(await builder.build());
}

describe('group provider scope and default members', () => {
    afterEach(() => vi.clearAllMocks());

    it('country mode: country groups, auto select and manual switch reference providers', async () => {
        const config = await buildMixed(true);
        const providerNames = Object.keys(config['proxy-providers'] || {});
        expect(providerNames).toHaveLength(1);

        for (const name of ['🚀 节点选择', '🐟 漏网之鱼']) {
            const group = findGroup(config, name);
            expect(group, name).toBeDefined();
            expect(group.use, name).toBeUndefined();
        }

        const autoSelect = findGroup(config, '⚡ 自动选择');
        expect(autoSelect.use).toEqual(providerNames);

        const manualSwitch = findGroup(config, '🖐️ 手动切换');
        expect(manualSwitch.use).toEqual(providerNames);
        expect(manualSwitch.proxies).toContain('韩国-Trojan-1.1');

        const nodeSelect = findGroup(config, '🚀 节点选择');
        expect(nodeSelect.proxies).toContain('🇯🇵 Japan');
        expect(nodeSelect.proxies).not.toContain('日本-vmess-1.7');

        const jpGroup = findGroup(config, '🇯🇵 Japan');
        expect(jpGroup.use).toEqual(providerNames);
        expect(jpGroup.filter).toBeDefined();
        const jpFilter = toJsRegex(jpGroup.filter);
        expect(jpFilter.test('日本-vmess-1.7')).toBe(true);
        expect(jpFilter.test('韩国-Trojan-1.1')).toBe(false);
    });

    it('country mode: outbound defaults and custom default', async () => {
        const config = await buildMixed(true);

        expect(findGroup(config, 'Ⓜ️ 微软服务').proxies[0]).toBe('DIRECT');
        expect(findGroup(config, '🍏 苹果服务').proxies[0]).toBe('DIRECT');
        expect(findGroup(config, '🏠 私有网络').proxies[0]).toBe('DIRECT');
        expect(findGroup(config, '🔒 国内服务').proxies[0]).toBe('DIRECT');

        const adBlock = findGroup(config, '🛑 广告拦截');
        expect(adBlock.proxies[0]).toBe('REJECT');
        // still switchable: the full member list is retained after the default
        expect(adBlock.proxies).toContain('🚀 节点选择');

        const selfBuilt = findGroup(config, '自建服务');
        expect(selfBuilt.use).toBeUndefined();
        expect(selfBuilt.proxies[0]).toBe('DIRECT');
        expect(selfBuilt.proxies).toContain('🇯🇵 Japan');
        expect(selfBuilt.proxies).not.toContain('日本-vmess-1.7');
        expect(selfBuilt.proxies).not.toContain('韩国-Trojan-1.1');

        const plain = findGroup(config, 'Plain-Custom');
        expect(plain.proxies[0]).toBe('🚀 节点选择');
        expect(plain.proxies).toContain('🇯🇵 Japan');
        expect(plain.use).toBeUndefined();
    });

    it('flat mode: providers stay attached and custom default still applies', async () => {
        const config = await buildMixed(false);

        const nodeSelect = findGroup(config, '🚀 节点选择');
        expect(nodeSelect.use).toBeDefined();

        const selfBuilt = findGroup(config, '自建服务');
        expect(selfBuilt.use).toBeDefined();
        expect(selfBuilt.proxies[0]).toBe('DIRECT');
        expect(selfBuilt.proxies).toContain('韩国-Trojan-1.1');
    });

    it('pure provider country mode: auto select keeps providers so url-test stays valid', async () => {
        fetchSubscriptionWithFormat.mockResolvedValue({
            content: providerYaml,
            format: 'clash',
            url: SUB_URL
        });
        const builder = new ClashConfigBuilder(
            SUB_URL,
            selectedRules,
            customRules,
            null,
            'zh-CN',
            'test-agent',
            true
        );
        const config = yaml.load(await builder.build());

        const providerNames = Object.keys(config['proxy-providers'] || {});
        expect(findGroup(config, '⚡ 自动选择').use).toEqual(providerNames);
        expect(findGroup(config, '🚀 节点选择').use).toBeUndefined();
        expect(findGroup(config, '🇯🇵 Japan').use).toEqual(providerNames);
    });

    it('pure provider country mode creates manual switch even when provider names have no country', async () => {
        const providerWithoutCountries = `
proxies:
  - name: Relay One
    type: ss
    server: relay1.example.com
    port: 443
    cipher: aes-128-gcm
  - name: Relay Two
    type: ss
    server: relay2.example.com
    port: 443
    cipher: aes-128-gcm
`;
        fetchSubscriptionWithFormat.mockResolvedValue({
            content: providerWithoutCountries,
            format: 'clash',
            url: SUB_URL
        });
        const builder = new ClashConfigBuilder(
            SUB_URL,
            [],
            [],
            null,
            'zh-CN',
            'test-agent',
            true
        );
        const config = yaml.load(await builder.build());
        const providerNames = Object.keys(config['proxy-providers'] || {});
        const manualSwitch = findGroup(config, '🖐️ 手动切换');

        expect(manualSwitch).toBeDefined();
        expect(manualSwitch.use).toEqual(providerNames);
        expect(manualSwitch.proxies ?? []).toEqual([]);
        expect(findGroup(config, '🚀 节点选择').proxies).toContain('🖐️ 手动切换');
        expect(findGroup(config, '🚀 节点选择').proxies).not.toContain('Relay One');
        expect(findGroup(config, '🇺🇸 United States')).toBeUndefined();
    });

    it('pure provider country mode breaks an existing Node Select / Manual Switch cycle', async () => {
        fetchSubscriptionWithFormat.mockResolvedValue({
            content: providerYaml,
            format: 'clash',
            url: SUB_URL
        });
        const baseConfig = deepCopy(CLASH_CONFIG);
        baseConfig['proxy-groups'] = [
            {
                name: '🚀 节点选择',
                type: 'select',
                proxies: ['⚡ 自动选择']
            },
            {
                name: '🖐️ 手动切换',
                type: 'select',
                proxies: ['🚀 节点选择', 'DIRECT'],
                marker: 'keep'
            }
        ];
        const builder = new ClashConfigBuilder(
            SUB_URL,
            [],
            [],
            baseConfig,
            'zh-CN',
            'test-agent',
            true
        );
        const config = yaml.load(await builder.build());
        const nodeSelect = findGroup(config, '🚀 节点选择');
        const manualSwitch = findGroup(config, '🖐️ 手动切换');
        const providerNames = Object.keys(config['proxy-providers'] || {});

        expect(manualSwitch.marker).toBe('keep');
        expect(manualSwitch.proxies).not.toContain('🚀 节点选择');
        expect(manualSwitch.proxies).toContain('DIRECT');
        expect(manualSwitch.use).toEqual(providerNames);
        expect(nodeSelect.proxies).toContain('🖐️ 手动切换');
        expect(nodeSelect.proxies).not.toContain('🚀 节点选择');
    });

    it('preserves Manual Switch back-references when the Node Select template is use-only', async () => {
        fetchSubscriptionWithFormat.mockResolvedValue({
            content: providerYaml,
            format: 'clash',
            url: SUB_URL
        });
        const baseConfig = deepCopy(CLASH_CONFIG);
        baseConfig['proxy-groups'] = [
            {
                name: '🚀 节点选择',
                type: 'select',
                use: ['primary']
            },
            {
                name: '🖐️ 手动切换',
                type: 'select',
                proxies: ['🚀 节点选择', 'DIRECT']
            }
        ];
        const builder = new ClashConfigBuilder(
            SUB_URL,
            [],
            [],
            baseConfig,
            'zh-CN',
            'test-agent',
            true
        );
        const config = yaml.load(await builder.build());
        const nodeSelect = findGroup(config, '🚀 节点选择');
        const manualSwitch = findGroup(config, '🖐️ 手动切换');

        expect(nodeSelect.proxies).toBeUndefined();
        expect(manualSwitch.proxies).toEqual(['🚀 节点选择', 'DIRECT']);
    });
});
