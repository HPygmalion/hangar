import { describe, it, expect } from 'vitest';
import { yaml } from './helpers.js';
import { parseCustomRules, normalizeCustomRules } from '../src/config/customRules.js';
import { generateRules } from '../src/config/ruleGenerators.js';
import { ClashConfigBuilder } from '../src/builders/ClashConfigBuilder.js';
import { SingboxConfigBuilder } from '../src/builders/SingboxConfigBuilder.js';
import { SurgeConfigBuilder } from '../src/builders/SurgeConfigBuilder.js';
import { InvalidPayloadError } from '../src/services/errors.js';

const INPUT = [
    'ss://YWVzLTI1Ni1nY206dGVzdA==@us1.example.com:8388#US-Node-1',
    'ss://YWVzLTI1Ni1nY206dGVzdA==@uk1.example.com:8388#UK-Node-1'
].join('\n');

describe('customRules parsing and normalization', () => {
    it('treats missing or empty input as no custom rules', () => {
        expect(parseCustomRules(undefined)).toEqual([]);
        expect(parseCustomRules('')).toEqual([]);
        expect(parseCustomRules(null)).toEqual([]);
        expect(parseCustomRules('[]')).toEqual([]);
    });

    it('rejects malformed JSON or non-array payloads with InvalidPayloadError', () => {
        expect(() => parseCustomRules('{not json')).toThrow(InvalidPayloadError);
        expect(() => parseCustomRules('{"name":"x"}')).toThrow(InvalidPayloadError);
        expect(() => parseCustomRules('"text"')).toThrow(InvalidPayloadError);
    });

    it('normalizes string lists, sanitizes rule-set ids, trims default and drops invalid entries', () => {
        const rules = parseCustomRules(JSON.stringify([
            {
                name: '  Self-Hosted  ',
                domain_suffix: 'example.com, example.org',
                ip_cidr: ['10.0.0.0/8'],
                site: 'google, ../evil, good.set',
                ip: ['cn', '.bad', 'a..b'],
                default: ' DIRECT '
            },
            { name: '' },
            { domain_suffix: ['missing-name.example'] },
            null,
            'string-entry'
        ]));
        expect(rules).toHaveLength(1);
        expect(rules[0]).toMatchObject({
            name: 'Self-Hosted',
            domain_suffix: ['example.com', 'example.org'],
            ip_cidr: ['10.0.0.0/8'],
            site: ['google', 'good.set'],
            ip: ['cn'],
            default: 'DIRECT'
        });
    });

    it('keeps the first rule when names collide and normalizes empty default to an empty string', () => {
        const rules = normalizeCustomRules([
            { name: 'Dup', domain_suffix: 'first.example' },
            { name: 'Dup', domain_suffix: 'second.example' },
            { name: 'NoDefault' }
        ]);
        expect(rules.map(rule => rule.name)).toEqual(['Dup', 'NoDefault']);
        expect(rules[0].domain_suffix).toEqual(['first.example']);
        expect(rules[1].default).toBe('');
    });
});

describe('generateRules custom rules', () => {
    it('does not mutate the caller array and keeps custom-rule order', () => {
        const input = [
            { name: 'First', domain_suffix: ['a.example'] },
            { name: 'Second', domain_suffix: ['b.example'] }
        ];
        const snapshot = JSON.parse(JSON.stringify(input));
        const rules = generateRules('minimal', input);
        expect(input).toEqual(snapshot);
        expect(rules.slice(0, 2).map(rule => rule.outbound)).toEqual(['First', 'Second']);
    });
});

describe('custom rule name and default stay aligned across builders', () => {
    const customRules = [
        { name: 'My.Custom.Rule', domain_suffix: ['example.com'], default: 'DIRECT' }
    ];

    it('Clash: group name, route target and default member', async () => {
        const builder = new ClashConfigBuilder(INPUT, 'minimal', customRules, null, 'zh-CN', 'test-agent', true);
        const config = yaml.load(await builder.build());
        const group = config['proxy-groups'].find(item => item.name === 'My.Custom.Rule');
        expect(group).toBeDefined();
        expect(group.proxies[0]).toBe('DIRECT');
        expect(config.rules).toContain('DOMAIN-SUFFIX,example.com,My.Custom.Rule');
    });

    it('Surge: group name, route target and default member', async () => {
        const builder = new SurgeConfigBuilder(INPUT, 'minimal', customRules, null, 'zh-CN', 'test-agent', true, true);
        const output = await builder.build();
        const group = builder.config['proxy-groups'].find(item => typeof item === 'string' && item.startsWith('My.Custom.Rule = select'));
        expect(group).toBeDefined();
        expect(group).toContain('DIRECT');
        expect(output).toContain('DOMAIN-SUFFIX,example.com,My.Custom.Rule');
    });

    it('Sing-box: selector tag, route target and default member', async () => {
        const builder = new SingboxConfigBuilder(INPUT, 'minimal', customRules, null, 'zh-CN', '', true, false, null, null, '1.12', true);
        const config = await builder.build();
        const outbound = config.outbounds.find(item => item.tag === 'My.Custom.Rule');
        expect(outbound).toBeDefined();
        expect(outbound.outbounds[0]).toBe('DIRECT');
        const routeRule = config.route.rules.find(rule => Array.isArray(rule.domain_suffix) && rule.domain_suffix.includes('example.com'));
        expect(routeRule?.outbound).toBe('My.Custom.Rule');
    });
});
