import { sha256Hex } from './crypto.js';
import { detectCountryCode } from './country.js';
import { sanitizeNodeName } from './operators.js';
import type { NormalizedNode, TrafficInfo } from './types.js';
import type { ProxyNode } from '../types/index.js';

function credentialMaterial(proxy: ProxyNode): string {
    return [
        proxy.type ?? '',
        proxy.server ?? '',
        proxy.server_port ?? proxy.port ?? '',
        proxy.password ?? proxy.uuid ?? proxy.auth ?? '',
        proxy.method ?? proxy.cipher ?? proxy.security ?? '',
        proxy.tls?.server_name ?? '',
        proxy.transport?.type ?? '',
        proxy.transport?.path ?? '',
        proxy.transport?.service_name ?? '',
        proxy.plugin ?? '',
        proxy.flow ?? '',
    ].join('|');
}

export async function normalizeProxies(proxies: ProxyNode[]): Promise<NormalizedNode[]> {
    const nodes: NormalizedNode[] = [];
    const keyCounts = new Map<string, number>();
    for (const proxy of proxies) {
        const rawName = sanitizeNodeName(String(proxy.tag ?? proxy.name ?? ''));
        if (!rawName || !proxy.type) continue;
        const material = credentialMaterial(proxy);
        let nodeKey = await sha256Hex(material);
        const seen = (keyCounts.get(nodeKey) ?? 0) + 1;
        keyCounts.set(nodeKey, seen);
        if (seen > 1) nodeKey = `${nodeKey}#${seen}`;
        const matchIndex = await sha256Hex(`${proxy.type}|${proxy.server ?? ''}|${proxy.server_port ?? proxy.port ?? ''}`);
        nodes.push({
            name: rawName,
            country: detectCountryCode(rawName),
            nodeKey,
            matchIndex,
            proxy: { ...proxy, tag: rawName },
        });
    }
    return nodes;
}

export function parseSubscriptionUserinfo(header: string | null | undefined): TrafficInfo | null {
    if (!header) return null;
    const info: TrafficInfo = { raw: header };
    for (const part of header.split(';')) {
        const [key, value] = part.split('=').map(segment => segment?.trim());
        if (!key || value === undefined) continue;
        const numeric = Number(value);
        if (!Number.isFinite(numeric)) continue;
        if (key === 'upload') info.upload = numeric;
        if (key === 'download') info.download = numeric;
        if (key === 'total') info.total = numeric;
        if (key === 'expire') info.expire = numeric;
    }
    return info.upload === undefined && info.download === undefined && info.total === undefined ? null : info;
}
