import { afterEach, describe, expect, it, vi } from 'vitest';
import { SingboxConfigBuilder } from '../src/builders/SingboxConfigBuilder.js';
import { SING_BOX_CONFIG_V1_11 } from '../src/config/index.js';

function node(tag, server) {
    return { type: 'shadowsocks', tag, server, server_port: 443, method: 'aes-128-gcm', password: 'test' };
}
function ruleSet(tag, options = {}) {
    return { type: 'remote', tag, format: 'source', url: 'https://rules.example/{tag}.json', ...options };
}
function subscription(outbounds, rule_set, http_clients = undefined, default_http_client = undefined) {
    return { outbounds, http_clients, route: { rule_set, default_http_client } };
}
function build(sources, version) {
    const urls = sources.map((_, i) => `https://subscriptions.example/${i}.json`);
    vi.stubGlobal('fetch', vi.fn(async url => Response.json(sources[urls.indexOf(url)])));
    return new SingboxConfigBuilder(
        urls.join('\n'), [], [], version === '1.11' ? SING_BOX_CONFIG_V1_11 : null,
        'en-US', undefined, false, false, undefined, undefined, version
    ).build();
}
const setsByTag = config => Object.fromEntries(config.route.rule_set.map(set => [set.tag, set]));

afterEach(() => vi.unstubAllGlobals());

describe.each(['1.11', '1.12', '1.14'])('sing-box %s imported download provenance', version => {
    const detour = set => version === '1.14' ? set.http_client?.detour : set.download_detour;

    it('routes each download through its own subscription proxy, including renamed and deduplicated nodes', async () => {
        const config = await build([
            subscription([node('Feed', 'one.example')], [ruleSet('one', { download_detour: 'Feed' })]),
            subscription([node('Feed', 'two.example')], [ruleSet('two', { http_client: 'source-feed' })],
                [{ tag: 'source-feed', detour: 'Feed' }]),
            subscription([node('Duplicate', 'two.example')], [ruleSet('three', { download_detour: 'Duplicate' })])
        ], version);
        const result = setsByTag(config);
        const [one, two] = ['one.example', 'two.example'].map(server => config.outbounds.find(o => o.server === server));
        expect(one.tag).toBe('Feed');
        expect(two.tag).toBe('Feed 2');
        expect(config.outbounds.some(o => o.tag === 'Duplicate')).toBe(false);
        expect(detour(result.one)).toBe(one.tag);
        expect(detour(result.two)).toBe(two.tag);
        expect(detour(result.three)).toBe(two.tag);
        if (version === '1.14') expect(config.http_clients.find(c => c.tag === 'source-feed').detour).toBe(two.tag);
    });

    it.each(['source-default', undefined])('resolves empty inline options against source defaults (%s)', async defaultTag => {
        const config = await build([
            subscription([node('First', 'first.example'), node('Default', 'default.example'), node('Legacy', 'legacy.example')], [
                ruleSet('inline-fallback', { http_client: {} }),
                ruleSet('legacy-fallback', { http_client: {}, download_detour: 'Legacy' })
            ], [{ tag: 'first', detour: 'First' }, { tag: 'source-default', detour: 'Default' }], defaultTag)
        ], version);
        const sets = setsByTag(config);
        expect(detour(sets['inline-fallback'])).toBe(defaultTag ? 'Default' : 'First');
        expect(detour(sets['legacy-fallback'])).toBe('Legacy');
    });

    it('does not use another source when the originally named proxy cannot be built', async () => {
        const unsupported = { type: 'vless', tag: 'Feed', server: 'two.example', server_port: 443, encryption: 'unsupported' };
        const config = await build([
            subscription([node('Feed', 'one.example')], [ruleSet('one', { download_detour: 'Feed' })]),
            subscription([unsupported, node('Other', 'other.example')], [ruleSet('two', { download_detour: 'Feed' })])
        ], version);
        expect(detour(setsByTag(config).two)).toBe('DIRECT');
    });

    it('expands raw tag placeholders with the original tag, even after a collision', async () => {
        const config = await build([
            subscription([node('Feed', 'one.example')], [
                ruleSet('cn', { http_client: 'public-feed', initial_path: './cache/{tag}.json' }),
                ruleSet('test$&', { url: 'https://rules.example/{tag}/{tag}.json?literal=%7Btag%7D' })
            ], [{ tag: 'public-feed' }])
        ], version);
        const sets = setsByTag(config);
        const imported = config.route.rule_set.find(set => set.tag.startsWith('cn-import-'));
        expect(imported.url).toBe('https://rules.example/cn.json');
        const literalTag = version === '1.14' ? '{tag}' : 'test$&';
        expect(sets['test$&'].url).toBe(`https://rules.example/${literalTag}/${literalTag}.json?literal=%7Btag%7D`);
        if (version === '1.14') {
            expect(imported.initial_path).toBe('./cache/cn.json');
        } else {
            expect(imported).not.toHaveProperty('initial_path');
        }
    });
});

it('distinguishes a named anonymous client from an empty literal in sing-box 1.14', async () => {
    const config = await build([
        subscription([node('Feed', 'one.example')], [
            ruleSet('named-anonymous', { http_client: 'anonymous' }),
            ruleSet('inline-inherits-default', { http_client: {} }),
            ruleSet('inherited'),
            ruleSet('invalid-reference', { http_client: 'not-configured' })
        ], [{ tag: 'source-default', headers: { 'X-Synthetic-Test': 'source-only' } }, { tag: 'anonymous' }], 'source-default')
    ], '1.14');
    const sets = setsByTag(config);
    expect(sets['named-anonymous'].http_client).toEqual({ version: 2 });
    expect(sets['inline-inherits-default'].http_client.headers).toEqual({ 'X-Synthetic-Test': 'source-only' });
    expect(sets.inherited.http_client.headers).toEqual({ 'X-Synthetic-Test': 'source-only' });
    expect(sets['invalid-reference'].http_client).toEqual({ detour: 'DIRECT' });
    expect(sets.cn.http_client).toEqual({ detour: 'DIRECT' });
});

it('never lets an empty client with no source settings inherit a different source in sing-box 1.14', async () => {
    const config = await build([
        subscription([node('First', 'first.example')], [ruleSet('no-source-default', { http_client: {} })]),
        subscription([node('Second', 'second.example')], [ruleSet('uses-source-default')], [
            { tag: 'second-source-default', headers: { 'X-Synthetic-Test': 'second-source' } }
        ])
    ], '1.14');
    const sets = setsByTag(config);
    expect(sets['no-source-default'].http_client).toEqual({ version: 2 });
    expect(sets['uses-source-default'].http_client.headers).toEqual({ 'X-Synthetic-Test': 'second-source' });
});
