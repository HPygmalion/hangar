import { describe, it, expect } from 'vitest';
import { SingboxConfigBuilder } from '../src/builders/SingboxConfigBuilder.js';
import { SING_BOX_CONFIG } from '../src/config/index.js';

/**
 * Issues #401/#408: remote rule-sets must not rely on sing-box's implicit
 * default HTTP client (deprecated in 1.14, removed in 1.16) and downloads
 * should go DIRECT so fetching never depends on a proxy that is not up yet.
 * <1.14 keeps the legacy download_detour field (http_client is an unknown
 * field there and would fail config validation); >=1.14 gets an explicit
 * shared http_clients entry + route.default_http_client.
 */
describe('sing-box rule-set download detour', () => {
    const vlessUrl = 'vless://12345678-1234-1234-1234-123456789abc@example.com:443?security=tls&sni=example.com#TestVless';

    const buildWithVersion = async (singboxVersion, baseConfig = null) => {
        const builder = new SingboxConfigBuilder(
            vlessUrl, [], [], baseConfig, 'zh-CN', null, false,
            false, undefined, undefined, singboxVersion
        );
        return builder.build();
    };

    it('adds download_detour to every remote rule-set on the default 1.12 tier', async () => {
        const result = await buildWithVersion('1.12');
        const ruleSets = result.route.rule_set;
        expect(ruleSets.length).toBeGreaterThan(0);
        ruleSets.forEach(rs => {
            if (rs.type === 'remote') {
                expect(rs.download_detour).toBe('DIRECT');
                expect(rs).not.toHaveProperty('http_client');
            }
        });
        expect(result).not.toHaveProperty('http_clients');
        expect(result.route).not.toHaveProperty('default_http_client');
    });

    it('adds download_detour on the 1.11 tier', async () => {
        const result = await buildWithVersion('1.11');
        const ruleSets = result.route.rule_set;
        expect(ruleSets.length).toBeGreaterThan(0);
        ruleSets.forEach(rs => {
            if (rs.type === 'remote') {
                expect(rs.download_detour).toBe('DIRECT');
                expect(rs).not.toHaveProperty('http_client');
            }
        });
    });

    it('uses a shared http_client instead of download_detour on the 1.14 tier', async () => {
        const result = await buildWithVersion('1.14');
        result.route.rule_set.forEach(rs => {
            expect(rs).not.toHaveProperty('download_detour');
            expect(rs).not.toHaveProperty('http_client');
        });
        expect(result.http_clients).toEqual([{ tag: 'rule-set-download', detour: 'DIRECT' }]);
        expect(result.route.default_http_client).toBe('rule-set-download');
    });

    it('keeps the DIRECT detour target non-empty on the 1.14 tier', async () => {
        // sing-box >=1.12 rejects a detour to an empty direct outbound
        const result = await buildWithVersion('1.14');
        const direct = result.outbounds.find(o => o.tag === 'DIRECT');
        expect(direct.domain_resolver).toBe('dns_resolver');
    });

    it('leaves the DIRECT outbound untouched on legacy tiers', async () => {
        for (const version of ['1.11', '1.12']) {
            const result = await buildWithVersion(version);
            const direct = result.outbounds.find(o => o.tag === 'DIRECT');
            expect(direct).toEqual({ type: 'direct', tag: 'DIRECT' });
        }
    });

    it('falls back to the first direct dns server tag when no default resolver exists', async () => {
        const baseConfig = JSON.parse(JSON.stringify(SING_BOX_CONFIG));
        delete baseConfig.route.default_domain_resolver;
        const result = await buildWithVersion('1.14', baseConfig);
        const direct = result.outbounds.find(o => o.tag === 'DIRECT');
        expect(direct.domain_resolver).toBe('dns_resolver');
    });

    it('respects an existing http_clients entry from the base config on the 1.14 tier', async () => {
        const baseConfig = {
            ...SING_BOX_CONFIG,
            http_clients: [{ tag: 'my-client', detour: 'DIRECT' }]
        };
        const result = await buildWithVersion('1.14', baseConfig);
        expect(result.http_clients).toEqual([{ tag: 'my-client', detour: 'DIRECT' }]);
        expect(result.route.default_http_client).toBe('my-client');
        const direct = result.outbounds.find(o => o.tag === 'DIRECT');
        expect(direct.domain_resolver).toBe('dns_resolver');
    });
});
