import { base64ToBinary } from '../../utils.js';
import { decodeEscapedBase64 } from './decodeEscapedBase64.js';
import type { ProxyNode } from '../../types/index.js';

interface PluginInfo {
    plugin: string;
    plugin_opts?: Record<string, any>;
}

function parseServer(serverPart: string): string[] {
    const match = serverPart.match(/\[([^\]]+)\]:(\d+)/);
    if (match) {
        return [match[1], match[2]];
    }
    return serverPart.split(':');
}

const OBFS_PLUGIN_ALIASES = new Set(['simple-obfs', 'obfs-local']);

/**
 * Parse plugin string from URL query parameter
 * Format: "simple-obfs;obfs=http;obfs-host=example.com" or "v2ray-plugin;mode=websocket;host=example.com"
 * @param {string} pluginStr - The plugin parameter value (URL decoded)
 * @returns {{plugin: string, plugin_opts: object}|null} - Parsed plugin info or null
 */
export function parsePluginString(pluginStr: string): PluginInfo | null {
    if (!pluginStr) return null;

    // Split on unescaped ';' only; exporters backslash-escape ; = and \ in values.
    const parts: string[] = [];
    let current = '';
    for (let i = 0; i < pluginStr.length; i++) {
        const ch = pluginStr[i]!;
        if (ch === '\\' && i + 1 < pluginStr.length) {
            current += ch + pluginStr[++i];
        } else if (ch === ';') {
            parts.push(current);
            current = '';
        } else {
            current += ch;
        }
    }
    parts.push(current);
    const unescape = (v: string) => v.replace(/\\([;=\\])/g, '$1');
    const pluginName = parts[0];

    if (!pluginName) return null;

    const opts: Record<string, any> = {};
    for (let i = 1; i < parts.length; i++) {
        const eqIndex = parts[i].indexOf('=');
        if (eqIndex === -1) {
            // Boolean flag without value (e.g., "tls")
            const key = parts[i].trim();
            if (key) {
                opts[key] = true;
            }
            continue;
        }
        const key = parts[i].substring(0, eqIndex);
        const value = unescape(parts[i].substring(eqIndex + 1));
        if (key) {
            // Map SIP003 parameter names to Clash plugin-opts format
            // simple-obfs parameters: obfs -> mode, obfs-host -> host
            // v2ray-plugin parameters: mode, host, path, tls, etc.
            if (key === 'obfs') {
                opts.mode = value;
            } else if (key === 'obfs-host') {
                opts.host = value;
            } else if (key === 'obfs-uri') {
                opts.path = value;
            } else {
                opts[key] = value;
            }
        }
    }

    // The IR uses Clash's plugin names; Mihomo silently ignores the SIP003
    // spellings and would connect without obfuscation.
    const normalizedPlugin = OBFS_PLUGIN_ALIASES.has(pluginName) ? 'obfs' : pluginName;

    return {
        plugin: normalizedPlugin,
        plugin_opts: Object.keys(opts).length > 0 ? opts : undefined
    };
}

function createConfig(
    tag: string | undefined,
    server: string,
    server_port: string,
    method: string,
    password: string | undefined,
    pluginInfo: PluginInfo | null
): ProxyNode {
    const config: ProxyNode = {
        tag: tag || 'Shadowsocks',
        type: 'shadowsocks',
        server,
        server_port: parseInt(server_port),
        method,
        password,
        tcp_fast_open: false
    };

    // Add plugin fields if present
    if (pluginInfo) {
        config.plugin = pluginInfo.plugin;
        if (pluginInfo.plugin_opts) {
            config.plugin_opts = pluginInfo.plugin_opts;
        }
    }

    return config;
}

export function parseShadowsocks(url: string): ProxyNode | null {
    let parts = url.replace('ss://', '').split('#');
    let mainPart = parts[0];
    let tag = parts[1];
    if (tag && tag.includes('%')) {
        tag = decodeURIComponent(tag);
    }

    // Extract query parameters (for plugin support)
    let queryString = '';
    const queryIndex = mainPart.indexOf('?');
    if (queryIndex !== -1) {
        queryString = mainPart.substring(queryIndex + 1);
        mainPart = mainPart.substring(0, queryIndex);
    }

    // Parse plugin from query string
    let pluginInfo: PluginInfo | null = null;
    if (queryString) {
        const params = new URLSearchParams(queryString);
        const pluginParam = params.get('plugin');
        if (pluginParam) {
            pluginInfo = parsePluginString(pluginParam);
        }
    }

    try {
        let [base64, serverPart] = mainPart.split('@');
        if (!serverPart) {
            if (serverPart !== undefined) return null;
            const decodedLegacy = decodeEscapedBase64(mainPart);
            const separator = decodedLegacy.lastIndexOf('@');
            const methodEnd = decodedLegacy.indexOf(':');
            if (methodEnd < 1 || methodEnd >= separator || separator === decodedLegacy.length - 1) {
                return null;
            }
            const method = decodedLegacy.slice(0, methodEnd);
            const password = decodedLegacy.slice(methodEnd + 1, separator);
            const [server, server_port] = parseServer(decodedLegacy.slice(separator + 1));
            return createConfig(tag, server, server_port, method, password, pluginInfo);
        }

        let decodedParts = base64ToBinary(decodeURIComponent(base64)).split(':');
        let method = decodedParts[0];
        let password = decodedParts.slice(1).join(':');
        let [server, server_port] = parseServer(serverPart);

        return createConfig(tag, server, server_port, method, password, pluginInfo);
    } catch (e) {
        console.error('Failed to parse shadowsocks URL:', e);
        return null;
    }
}
