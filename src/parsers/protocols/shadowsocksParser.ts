import { base64ToBinary, parseServerInfo } from '../../utils.js';
import { decodeEscapedBase64 } from './decodeEscapedBase64.js';
import type { ProxyNode } from '../../types/index.js';

export function parsePluginString(input: string): { plugin: string; plugin_opts?: Record<string, any> } | null {
    if (!input) return null;
    const fields: string[] = [];
    let buffer = '';
    for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        if (ch === '\\' && i + 1 < input.length) buffer += ch + input[++i];
        else if (ch === ';') { fields.push(buffer); buffer = ''; }
        else buffer += ch;
    }
    fields.push(buffer);
    const plugin = fields.shift()?.trim();
    if (!plugin) return null;
    const opts: Record<string, any> = {};
    const unescape = (value: string) => value.replace(/\\([;=\\])/g, '$1');
    for (const field of fields) {
        const eq = field.indexOf('=');
        if (eq < 0) { const key = field.trim(); if (key) opts[key] = true; continue; }
        const key = field.slice(0, eq).trim();
        if (!key) continue;
        const value = unescape(field.slice(eq + 1));
        opts[key === 'obfs' ? 'mode' : key === 'obfs-host' ? 'host' : key === 'obfs-uri' ? 'path' : key] = value;
    }
    return {
        plugin: plugin === 'simple-obfs' || plugin === 'obfs-local' ? 'obfs' : plugin,
        ...(Object.keys(opts).length ? { plugin_opts: opts } : {}),
    };
}

export function parseShadowsocks(url: string): ProxyNode | null {
    try {
        const body = url.replace(/^ss:\/\//i, '');
        const hash = body.indexOf('#');
        let rawTag = hash >= 0 ? body.slice(hash + 1) : '';
        try { rawTag = decodeURIComponent(rawTag); } catch { /* keep */ }
        let main = hash >= 0 ? body.slice(0, hash) : body;
        let plugin: { plugin: string; plugin_opts?: Record<string, any> } | null = null;
        const queryAt = main.indexOf('?');
        if (queryAt >= 0) {
            const query = new URLSearchParams(main.slice(queryAt + 1));
            const rawPlugin = query.get('plugin');
            if (rawPlugin) plugin = parsePluginString(rawPlugin);
            main = main.slice(0, queryAt);
        }
        main = main.replace(/\/$/, '');
        let method: string; let password: string; let server: string | null; let port: number | null;
        const at = main.lastIndexOf('@');
        if (at < 0) {
            const decoded = decodeEscapedBase64(main);
            const sep = decoded.lastIndexOf('@');
            const colon = decoded.indexOf(':');
            if (colon < 1 || sep <= colon) return null;
            method = decoded.slice(0, colon);
            password = decoded.slice(colon + 1, sep);
            ({ host: server, port } = parseServerInfo(decoded.slice(sep + 1)));
        } else {
            const decodedAuth = base64ToBinary(decodeURIComponent(main.slice(0, at)));
            const colon = decodedAuth.indexOf(':');
            if (colon < 1) return null;
            method = decodedAuth.slice(0, colon);
            password = decodedAuth.slice(colon + 1);
            ({ host: server, port } = parseServerInfo(main.slice(at + 1)));
        }
        if (!server || !Number.isFinite(port)) return null;
        return {
            tag: rawTag || 'Shadowsocks', type: 'shadowsocks', server, server_port: port, method, password,
            tcp_fast_open: false, ...(plugin ? { plugin: plugin.plugin, ...(plugin.plugin_opts ? { plugin_opts: plugin.plugin_opts } : {}) } : {}),
        };
    } catch { return null; }
}
