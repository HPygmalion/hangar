import { describe, it, expect } from 'vitest';
import { buildGroupPlan } from '../src/builders/helpers/groupPlan.js';
import { createTranslator } from '../src/i18n/index.js';

const t = createTranslator('zh-CN');
const proxies = ['韩国-Trojan-1.1', '美国-AnyTLS-1.1'];
const customRules = [
    { name: 'Self', default: 'DIRECT' },
    { name: 'Plain', default: '' }
];

describe('buildGroupPlan', () => {
    it('country mode computes node select, manual switch, and country groups in one pass', () => {
        const plan = buildGroupPlan({
            proxyList: proxies,
            providerNodeNames: ['日本-vmess-1.7'],
            translator: t,
            groupByCountry: true,
            includeAutoSelect: true,
            includeReject: true,
            outbounds: ['Microsoft', 'Ad Block', 'Google'],
            customRules
        });

        expect(plan.nodeSelect.name).toBe('🚀 节点选择');
        expect(plan.nodeSelect.members).toEqual([
            '⚡ 自动选择', '🖐️ 手动切换', '🇯🇵 Japan', '🇰🇷 Korea', '🇺🇸 United States', 'DIRECT', 'REJECT'
        ]);
        expect(plan.manualSwitch).toEqual({ name: '🖐️ 手动切换', members: proxies });
        expect(plan.countryGroups.map(country => country.name)).toEqual(['🇯🇵 Japan', '🇰🇷 Korea', '🇺🇸 United States']);
        // provider-only countries are enumerated with no inline proxies
        expect(plan.countryGroups.find(country => country.name === '🇯🇵 Japan').proxies).toEqual([]);
        expect(plan.countryGroups.find(country => country.name === '🇺🇸 United States').proxies).toEqual(['美国-AnyTLS-1.1']);
        expect(plan.outboundGroups.map(item => [item.outbound, item.members[0]])).toEqual([
            ['Microsoft', 'DIRECT'],
            ['Ad Block', 'REJECT'],
            ['Google', '🚀 节点选择']
        ]);
        expect(plan.customRuleGroups[0].members[0]).toBe('DIRECT');
        expect(plan.customRuleGroups[1].members[0]).toBe('🚀 节点选择');
        expect(plan.fallback.name).toBe('🐟 漏网之鱼');
    });

    it('flat mode has no manual switch or country groups and includes inline proxies directly', () => {
        const plan = buildGroupPlan({
            proxyList: proxies,
            translator: t,
            groupByCountry: false,
            includeAutoSelect: true,
            includeReject: false,
            outbounds: ['Google'],
            customRules: []
        });

        expect(plan.manualSwitch).toBeNull();
        expect(plan.countryGroups).toEqual([]);
        expect(plan.nodeSelect.members).toEqual(['⚡ 自动选择', ...proxies, 'DIRECT']);
        expect(plan.outboundGroups[0].members).toEqual(['🚀 节点选择', ...proxies, 'DIRECT']);
        expect(plan.fallback.members).toEqual(['🚀 节点选择', ...proxies, 'DIRECT']);
    });

    it('omits auto select when disabled', () => {
        const plan = buildGroupPlan({
            proxyList: proxies,
            translator: t,
            groupByCountry: true,
            includeAutoSelect: false,
            outbounds: [],
            customRules: []
        });
        expect(plan.autoSelect).toBeNull();
        expect(plan.nodeSelect.members).not.toContain('⚡ 自动选择');
    });

    it('creates manual switch for provider-only country mode', () => {
        const plan = buildGroupPlan({
            proxyList: [],
            providerNodeNames: [],
            hasProviderSources: true,
            translator: t,
            groupByCountry: true,
            includeAutoSelect: false,
            outbounds: [],
            customRules: []
        });

        expect(plan.manualSwitch).toEqual({ name: '🖐️ 手动切换', members: [] });
        expect(plan.nodeSelect.members).toContain('🖐️ 手动切换');
    });

    it('preserves exact node identifiers when grouping names with surrounding whitespace', () => {
        const whitespaceProxies = ['US Relay ', 'US Relay'];
        const plan = buildGroupPlan({
            proxyList: whitespaceProxies,
            translator: t,
            groupByCountry: true,
            includeAutoSelect: true,
            includeReject: false,
            outbounds: [],
            customRules: []
        });

        expect(plan.manualSwitch?.members).toEqual(whitespaceProxies);
        expect(plan.autoSelect?.members).toEqual(whitespaceProxies);
        expect(plan.countryGroups.find(country => country.name === '🇺🇸 United States')?.proxies)
            .toEqual(whitespaceProxies);
    });
});
