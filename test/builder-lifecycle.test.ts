import { describe, it, expect } from 'vitest';
import { yaml } from './helpers.js';
import { ClashConfigBuilder } from '../src/builders/ClashConfigBuilder.js';
import { SingboxConfigBuilder } from '../src/builders/SingboxConfigBuilder.js';
import { SurgeConfigBuilder } from '../src/builders/SurgeConfigBuilder.js';

const INPUT = [
    'ss://YWVzLTI1Ni1nY206dGVzdA==@us1.example.com:8388#US-Node-1',
    'ss://YWVzLTI1Ni1nY206dGVzdA==@uk1.example.com:8388#UK-Node-1'
].join('\n');

describe('builder single exit (build)', () => {
    it('Clash: returns YAML once and stays idempotent on repeated build()', async () => {
        const builder = new ClashConfigBuilder(INPUT, 'minimal', [], null, 'zh-CN', 'test-agent', true);
        const first = await builder.build();
        const second = await builder.build();
        expect(typeof first).toBe('string');
        expect(second).toBe(first);

        const config = yaml.load(first);
        expect(config['proxy-groups'].filter(g => g.name === '🚀 节点选择')).toHaveLength(1);
        expect(first.match(/^rules:/gm)).toHaveLength(1);
    });

    it('Surge: returns text once without duplicating sections on repeated build()', async () => {
        const builder = new SurgeConfigBuilder(INPUT, 'minimal', [], null, 'zh-CN', 'test-agent', true, true);
        const first = await builder.build();
        const second = await builder.build();
        expect(typeof first).toBe('string');
        expect(second).toBe(first);
        expect(first.match(/^\[Proxy Group\]$/gm)).toHaveLength(1);
        expect(first.match(/^FINAL,/gm)).toHaveLength(1);
    });

    it('Sing-box: returns the config object once without accumulating route rules', async () => {
        const builder = new SingboxConfigBuilder(INPUT, 'minimal', [], null, 'zh-CN', '', true, false, null, null, '1.12', true);
        const first = await builder.build();
        const rulesAfterFirst = JSON.stringify(first.route.rules);
        const second = await builder.build();
        expect(second).toBe(first);
        expect(typeof first).toBe('object');
        expect(JSON.stringify(second.route.rules)).toBe(rulesAfterFirst);
        expect(first.outbounds.filter(outbound => outbound.tag === '🚀 节点选择')).toHaveLength(1);
    });
});
