import { describe, expect, it } from 'vitest';
import { yaml } from './helpers.js';
import { ClashConfigBuilder } from '../src/builders/ClashConfigBuilder.js';
import { SingboxConfigBuilder } from '../src/builders/SingboxConfigBuilder.js';
import { SurgeConfigBuilder } from '../src/builders/SurgeConfigBuilder.js';
import { CLASH_CONFIG, SING_BOX_CONFIG, SURGE_CONFIG } from '../src/config/index.js';
import { createTranslator } from '../src/i18n/index.js';
import { deepCopy } from '../src/utils.js';

const input = 'ss://YWVzLTEyOC1nY206dGVzdA@example.com:443#JP-Node';
const t = createTranslator('zh-CN');
const nodeSelectName = t('outboundNames.Node Select');
const autoSelectName = t('outboundNames.Auto Select');
const manualSwitchName = t('outboundNames.Manual Switch');
const japanName = '🇯🇵 Japan';

describe('country mode updates an existing Node Select group', () => {
    it('Clash: replaces members while preserving group settings', async () => {
        const baseConfig = deepCopy(CLASH_CONFIG);
        baseConfig['proxy-groups'] = [
            {
                name: nodeSelectName,
                type: 'select',
                proxies: ['DIRECT'],
                marker: 'keep'
            }
        ];
        const builder = new ClashConfigBuilder(
            input,
            'minimal',
            [],
            baseConfig,
            'zh-CN',
            'test-agent',
            true
        );
        const config = yaml.load(await builder.build());
        const nodeSelect = config['proxy-groups'].find(group => group.name === nodeSelectName);

        expect(nodeSelect.proxies).toEqual([
            autoSelectName,
            manualSwitchName,
            japanName,
            'DIRECT',
            'REJECT'
        ]);
        expect(nodeSelect.marker).toBe('keep');
    });

    it('Sing-box: replaces outbounds while preserving group settings', async () => {
        const baseConfig = deepCopy(SING_BOX_CONFIG);
        baseConfig.outbounds = [
            { type: 'direct', tag: 'DIRECT' },
            {
                type: 'selector',
                tag: nodeSelectName,
                outbounds: ['DIRECT'],
                marker: 'keep'
            }
        ];
        const builder = new SingboxConfigBuilder(
            input,
            'minimal',
            [],
            baseConfig,
            'zh-CN',
            'test-agent',
            true,
            false,
            null,
            null,
            '1.14',
            true
        );
        const config = await builder.build();
        const nodeSelect = config.outbounds.find(outbound => outbound.tag === nodeSelectName);

        expect(nodeSelect?.outbounds).toEqual([
            autoSelectName,
            manualSwitchName,
            japanName,
            'DIRECT'
        ]);
        expect(nodeSelect?.marker).toBe('keep');
    });

    it('Surge: replaces an existing Node Select group line', async () => {
        const baseConfig = deepCopy(SURGE_CONFIG);
        baseConfig['proxy-groups'] = [`${nodeSelectName} = select, DIRECT`];
        const builder = new SurgeConfigBuilder(
            input,
            'minimal',
            [],
            baseConfig,
            'zh-CN',
            'test-agent',
            true,
            true
        );
        const configText = await builder.build();
        const nodeSelectLine = configText
            .split('\n')
            .find(line => line.startsWith(`${nodeSelectName} = `));

        expect(nodeSelectLine).toBeDefined();
        expect(nodeSelectLine).toContain(autoSelectName);
        expect(nodeSelectLine).toContain(manualSwitchName);
        expect(nodeSelectLine).toContain(japanName);
        expect(nodeSelectLine).toContain('DIRECT');
        expect(nodeSelectLine).toContain('REJECT');
    });
});

describe('Clash proxy-group override cycle handling', () => {
    const inputWithGroups = () => `
proxies:
  - name: Inline-Node
    type: ss
    server: inline.example.com
    port: 443
    cipher: aes-128-gcm
proxy-groups:
  - name: "${nodeSelectName}"
    type: select
    proxies: ["${manualSwitchName}"]
  - name: "${manualSwitchName}"
    type: select
    proxies: ["Inline-Node"]
`;

    const baseTemplate = (manualSwitchProxies: string[]) => {
        const baseConfig = deepCopy(CLASH_CONFIG);
        baseConfig['proxy-groups'] = [
            {
                name: nodeSelectName,
                type: 'select',
                use: ['primary']
            },
            {
                name: manualSwitchName,
                type: 'select',
                proxies: manualSwitchProxies
            }
        ];
        return baseConfig;
    };

    it('drops a merged Node Select -> Manual Switch edge that would close a template cycle', async () => {
        const builder = new ClashConfigBuilder(
            inputWithGroups(),
            'minimal',
            [],
            baseTemplate([nodeSelectName, 'DIRECT']),
            'zh-CN',
            'test-agent',
            true
        );
        const config = yaml.load(await builder.build());
        const nodeSelect = config['proxy-groups'].find(group => group.name === nodeSelectName);
        const manualSwitch = config['proxy-groups'].find(group => group.name === manualSwitchName);

        expect(nodeSelect.proxies ?? []).not.toContain(manualSwitchName);
        expect(manualSwitch.proxies).toContain(nodeSelectName);
        expect(manualSwitch.proxies).toContain('DIRECT');
        expect(manualSwitch.proxies).toContain('Inline-Node');
    });

    it('keeps a one-way reference when the template has no reverse edge', async () => {
        const builder = new ClashConfigBuilder(
            inputWithGroups(),
            'minimal',
            [],
            baseTemplate(['DIRECT']),
            'zh-CN',
            'test-agent',
            true
        );
        const config = yaml.load(await builder.build());
        const nodeSelect = config['proxy-groups'].find(group => group.name === nodeSelectName);
        const manualSwitch = config['proxy-groups'].find(group => group.name === manualSwitchName);

        expect(nodeSelect.proxies).toContain(manualSwitchName);
        expect(manualSwitch.proxies).not.toContain(nodeSelectName);
        expect(manualSwitch.proxies).toContain('DIRECT');
        expect(manualSwitch.proxies).toContain('Inline-Node');
    });
});

describe('Clash proxy-group cycle detection uses exact identifiers', () => {
    it('keeps a node whose name differs from a group only by internal spaces', async () => {
        const clashInput = `
proxies:
  - name: "HK  Relay"
    type: ss
    server: hk.example.com
    port: 443
    cipher: aes-128-gcm
proxy-groups:
  - name: "HK Relay"
    type: url-test
    url: http://www.gstatic.com/generate_204
    interval: 300
    proxies:
      - "HK  Relay"
`;
        const builder = new ClashConfigBuilder(
            clashInput,
            'minimal',
            [],
            null,
            'zh-CN',
            'test-agent',
            false
        );
        const config = yaml.load(await builder.build());
        const group = config['proxy-groups'].find(candidate => candidate.name === 'HK Relay');

        expect(group).toBeDefined();
        expect(group.proxies).toEqual(['HK  Relay']);
    });

    it('preserves leading whitespace in a node reference instead of creating a self-reference', async () => {
        const clashInput = `
proxies:
  - name: " HK Relay"
    type: ss
    server: hk.example.com
    port: 443
    cipher: aes-128-gcm
proxy-groups:
  - name: "HK Relay"
    type: url-test
    url: http://www.gstatic.com/generate_204
    interval: 300
    proxies:
      - DIRECT
      - " HK Relay"
`;
        const builder = new ClashConfigBuilder(
            clashInput,
            'minimal',
            [],
            null,
            'zh-CN',
            'test-agent',
            false
        );
        const config = yaml.load(await builder.build());
        const group = config['proxy-groups'].find(candidate => candidate.name === 'HK Relay');

        expect(config.proxies.map(proxy => proxy.name)).toContain(' HK Relay');
        expect(group).toBeDefined();
        expect(group.proxies).toEqual(['DIRECT', ' HK Relay']);
        expect(group.proxies).not.toContain('HK Relay');
    });
});
