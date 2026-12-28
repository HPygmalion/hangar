import { describe, expect, it, vi, afterEach } from 'vitest';
import { yaml } from './helpers.js';
import { generateRules } from '../src/config/ruleGenerators.js';
import { MemoryKVAdapter } from '../src/adapters/kv/memoryKv.js';
import { ClashConfigBuilder } from '../src/builders/ClashConfigBuilder.js';

describe('sync regressions', () => {
    afterEach(() => vi.useRealTimers());

    it('accepts upstream negated rule identifiers while rejecting unsafe paths', () => {
        const [rule] = generateRules([], [{ name: 'Custom', site: ['category-ai-!cn', 'geolocation-!cn', '../secret', 'a?x'] }]);
        expect(rule.site_rules).toEqual(['category-ai-!cn', 'geolocation-!cn']);
    });

    it('converts sing-box durations to Clash seconds', async () => {
        const input = JSON.stringify({ outbounds: [{ type: 'anytls', tag: 'test', server: 'example.com', server_port: 443, password: 'secret', idle_session_check_interval: '30s', idle_session_timeout: '2m' }] });
        const config = yaml.load(await new ClashConfigBuilder(input, 'minimal', [], null, 'zh-CN', 'mihomo/1.0').build());
        expect(config.proxies.find(p => p.type === 'anytls')).toMatchObject({ 'idle-session-check-interval': 30, 'idle-session-timeout': 120 });
    });

    it('cancels an expired timer before a key is reused', async () => {
        vi.useFakeTimers();
        const kv = new MemoryKVAdapter();
        await kv.put('k', 'old', { expirationTtl: 1 });
        vi.setSystemTime(Date.now() + 2000);
        expect(await kv.get('k')).toBeNull();
        await kv.put('k', 'new', { expirationTtl: 60 });
        await vi.advanceTimersByTimeAsync(1000);
        expect(await kv.get('k')).toBe('new');
    });
});
