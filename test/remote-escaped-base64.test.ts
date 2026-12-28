import { afterEach, describe, expect, it, vi } from 'vitest';
import { yaml } from './helpers.js';
import { ClashConfigBuilder } from '../src/builders/ClashConfigBuilder.js';
import { encodeBase64 } from '../src/utils.js';

const vmessData = {
    ps: 'VMess 内部名', add: 'vmess.example.com', port: '443',
    id: 'da8cad16-b135-42fe-a3b6-752daac9b0d2', aid: '0'
};
const vmessPayload = encodeBase64(JSON.stringify(vmessData) + ' ');
const legacyPayload = btoa('aes-128-gcm:pw?#:@%23@ss.example.com:8443');
const modernUserinfo = btoa('aes-128-gcm:test+pass/word');
const wrapCases: Array<[string, (content: string) => string]> = [
    ['plain text', (content: string) => content],
    ['Base64 wrapper', encodeBase64]
];

async function importSubscription(content: string) {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(content)));
    const builder = new ClashConfigBuilder(
        'https://subscription.example.com/cases', 'minimal', [], null, 'en-US', 'mihomo/1.19.34'
    );
    return yaml.load(await builder.build()).proxies;
}

describe('escaped Base64 payloads in remote proxy subscriptions', () => {
    afterEach(() => vi.unstubAllGlobals());

    it.each(wrapCases)('preserves both legacy protocols and component boundaries (%s)', async (_, wrap) => {
        const subscription = [
            'vmess://' + encodeURIComponent(vmessPayload) + '#VMess%20%E6%97%A5%23%2541',
            'ss://' + encodeURIComponent(legacyPayload) + '?plugin=simple-obfs%3Bobfs%3Dhttp%3Bobfs-host%3Dss.example.com#Old%20SS%23%2523',
            'ss://' + encodeURIComponent(modernUserinfo) + '@modern.example.com:8388#Modern%20SS',
            'anytls://p%23ss%2F%3F%40%2523@anytls.example.com:8443/#AnyTLS'
        ].join('\r\n');

        expect(encodeURIComponent(vmessPayload)).toContain('%3D');
        expect(encodeURIComponent(legacyPayload)).toContain('%2F');
        const proxies = await importSubscription(wrap(subscription));
        expect(proxies).toHaveLength(4);
        expect(proxies).toEqual(expect.arrayContaining([
            expect.objectContaining({
                type: 'vmess', name: 'VMess 日#%41', server: 'vmess.example.com', port: 443, uuid: vmessData.id
            }),
            expect.objectContaining({
                type: 'ss', name: 'Old SS#%23', server: 'ss.example.com', port: 8443,
                cipher: 'aes-128-gcm', password: 'pw?#:@%23',
                plugin: 'obfs', 'plugin-opts': { mode: 'http', host: 'ss.example.com' }
            }),
            expect.objectContaining({
                type: 'ss', name: 'Modern SS', server: 'modern.example.com', port: 8388, password: 'test+pass/word'
            }),
            expect.objectContaining({
                type: 'anytls', name: 'AnyTLS', server: 'anytls.example.com', port: 8443, password: 'p#ss/?@%23'
            })
        ]));
    });

    it.each(wrapCases)('skips malformed or twice-escaped payloads without discarding later valid nodes (%s)', async (_, wrap) => {
        const v = encodeURIComponent(vmessPayload);
        const s = encodeURIComponent(legacyPayload);
        const subscription = [
            'vmess://' + v.replace('%3D', '%GG') + '#Bad%20escape',
            'vmess://' + v.replace('%3D', '%253D') + '#Double%20escape',
            'ss://' + s.replace('%2F', '%40') + '#Bad%20alphabet',
            'ss://' + s.replace('%2F', '%252F') + '#Double%20escape',
            'ss://' + s.replace('%2F', '%0A') + '#No%20line%20splitting',
            'ss://' + encodeURIComponent(modernUserinfo) + '@#Missing%20server',
            'vmess://' + encodeBase64(JSON.stringify(vmessData))
        ].join('\n');

        const proxies = await importSubscription(wrap(subscription));
        expect(proxies).toHaveLength(1);
        expect(proxies[0]).toMatchObject({ type: 'vmess', name: 'VMess 内部名', server: 'vmess.example.com' });
    });
});
