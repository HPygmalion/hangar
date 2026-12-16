import { afterEach, describe, expect, it, vi } from 'vitest';
import { SingboxConfigBuilder } from '../src/builders/SingboxConfigBuilder.js';
import { SING_BOX_CONFIG_V1_11 } from '../src/config/index.js';
import subscription from './fixtures/client-compat/singbox-downloads.json';

const build = (input, version = '1.12') => new SingboxConfigBuilder(
    input, [], [], version === '1.11' ? SING_BOX_CONFIG_V1_11 : null,
    'en-US', undefined, false, false, undefined, undefined, version
).build();
const setsByTag = config => Object.fromEntries(config.route.rule_set.map(set => [set.tag, set]));
const fromSources = (...sources) => {
    const urls = sources.map((_, i) => `https://sub.example/${i}`);
    vi.stubGlobal('fetch', vi.fn(async url => Response.json(sources[urls.indexOf(url)])));
    return urls.join('\n');
};

afterEach(() => vi.unstubAllGlobals());

describe('sing-box imported rule-set compatibility', () => {
    it.each([['cn', 'cn-import-1'], ['cn-import-1', 'cn']])(
        'keeps unique tags across sources importing %s then %s', async (first, second) => {
            const source = (tag, name) => ({
                outbounds: subscription.outbounds,
                route: {
                    rule_set: [{ type: 'inline', tag, rules: [{ domain: name }] }],
                    rules: [{ rule_set: tag, outbound: 'DIRECT' }]
                },
                dns: { rules: [{ rule_set: tag, server: 'dns_direct' }] }
            });
            const config = await build(fromSources(source(first, 'a.example'), source(second, 'b.example')));
            const sets = config.route.rule_set;
            expect(new Set(sets.map(set => set.tag)).size).toBe(sets.length);
            expect(sets.find(set => set.tag === 'cn').type).toBe('remote');
            expect(sets.some(set => set.rules?.[0]?.domain === 'a.example')).toBe(true);
            const active = sets.find(set => set.rules?.[0]?.domain === 'b.example');
            expect(config.dns.rules[0].rule_set).toBe(active.tag);
            expect(config.route.rules).toContainEqual({ rule_set: active.tag, outbound: 'DIRECT' });
        }
    );

    it.each(['1.11', '1.12'])('downgrades download settings for %s without losing valid detours', async version => {
        const config = await build(fromSources(subscription), version);
        const sets = setsByTag(config);
        expect(config).not.toHaveProperty('http_clients');
        expect(config.route).not.toHaveProperty('default_http_client');
        expect(config.route.rule_set.every(set =>
            !Object.hasOwn(set, 'http_client') && !Object.hasOwn(set, 'initial_path')
        )).toBe(true);
        expect(sets['named-feed'].download_detour).toBe('rule-proxy');
        expect(sets['inline-feed'].download_detour).toBe('rule-proxy');
        expect(sets['legacy-feed'].download_detour).toBe('DIRECT');
        expect(sets['orphan-feed'].download_detour).toBe('DIRECT');
        expect(sets['default-feed'].download_detour).toBe('DIRECT');
        expect(sets.cn.download_detour).toBe('DIRECT');
    });

    it('preserves modern options without propagating orphaned detours', async () => {
        const config = await build(fromSources(subscription), '1.14');
        const sets = setsByTag(config);
        expect(config.route.default_http_client).toBe('rules-fallback');
        expect(config.http_clients.find(client => client.tag === 'rules-fallback').detour).toBe('DIRECT');
        expect(sets['named-feed'].http_client).toEqual({ detour: 'rule-proxy', headers: { 'X-Example': 'test' } });
        expect(sets['named-feed'].initial_path).toBe('rules.json');
        expect(sets['inline-feed'].http_client).toEqual({ detour: 'rule-proxy' });
        expect(sets['legacy-feed'].http_client).toEqual({ detour: 'DIRECT' });
        expect(sets['orphan-feed'].http_client).toEqual({ detour: 'DIRECT' });
        expect(sets['default-feed'].http_client).toEqual({ detour: 'DIRECT' });
        expect(config.route.rule_set.every(set => !Object.hasOwn(set, 'download_detour'))).toBe(true);
        expect(config.outbounds.find(outbound => outbound.tag === 'DIRECT').domain_resolver).toBe('dns_resolver');
    });

    it.each(['rules-feed', undefined])('isolates generated downloads from imported default client %s', async defaultTag => {
        const source = {
            ...subscription,
            route: { ...subscription.route, default_http_client: defaultTag }
        };
        const config = await build(fromSources(source), '1.14');
        const sets = setsByTag(config);
        expect(config.route.default_http_client).toBe('rules-feed');
        expect(sets.cn.http_client).toEqual({ detour: 'DIRECT' });
        expect(sets['default-feed'].http_client).toEqual({ detour: 'rule-proxy', headers: { 'X-Example': 'test' } });
    });

    it('resolves imported clients and discarded direct tags in their source, not globally', async () => {
        const other = {
            outbounds: [{ ...subscription.outbounds[1], tag: 'bypass', server: '2.3.4.5' }],
            http_clients: [{ tag: 'rules-feed', detour: 'bypass' }],
            route: {
                rule_set: [{ ...subscription.route.rule_set[0], tag: 'second-feed' }]
            }
        };
        const config = await build(fromSources(subscription, other), '1.14');
        const sets = setsByTag(config);
        expect(sets['named-feed'].http_client.detour).toBe('rule-proxy');
        expect(sets['legacy-feed'].http_client.detour).toBe('DIRECT');
        expect(sets['second-feed'].http_client.detour).toBe('bypass');
    });
});
