import { createUtlsConfig } from '../../utils.js';
import { decodeEscapedBase64 } from './decodeEscapedBase64.js';
import type { ProxyNode, TlsConfig, TransportConfig } from '../../types/index.js';

function normalizeArray(value: unknown): any[] | undefined {
    if (!value) return undefined;
    return Array.isArray(value) ? value : [value];
}

function buildHttpHeaders(vmessConfig: Record<string, any>): Record<string, string[]> | undefined {
    const hostHeader = normalizeArray(vmessConfig.host || vmessConfig.sni);
    if (vmessConfig.headers && typeof vmessConfig.headers === 'object') {
        const normalized: Record<string, string[]> = {};
        Object.entries(vmessConfig.headers).forEach(([key, value]) => {
            const normalizedValue = normalizeArray(value)?.map(entry => `${entry}`);
            if (normalizedValue && normalizedValue.length > 0) {
                normalized[key] = normalizedValue;
            }
        });
        if (hostHeader && !normalized.host) {
            normalized.host = hostHeader;
        }
        if (Object.keys(normalized).length > 0) {
            return normalized;
        }
    }
    return hostHeader ? { host: hostHeader } : undefined;
}

export function parseVmess(url: string): ProxyNode {
    const shareLink = url.replace(/^vmess:\/\//i, '');
    const hashPos = shareLink.indexOf('#');
    const tagOverride = hashPos < 0 ? undefined : decodeURIComponent(shareLink.slice(hashPos + 1));
    const payloadAndQuery = hashPos < 0 ? shareLink : shareLink.slice(0, hashPos);
    const payload = payloadAndQuery.split('?', 1)[0];
    const binary = decodeEscapedBase64(payload);
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    const vmessConfig = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, any>;
    let tls: TlsConfig = { enabled: false };
    let transport: TransportConfig | undefined;
    const networkType = vmessConfig.net || 'tcp';
    const transportType = vmessConfig.type || networkType;

    const tlsEnabled = vmessConfig.tls && vmessConfig.tls !== '' && vmessConfig.tls !== 'none';
    if (tlsEnabled) {
        tls = {
            enabled: true,
            server_name: vmessConfig.sni,
            insecure: vmessConfig['skip-cert-verify'] || false,
            ...(vmessConfig.fp ? { utls: createUtlsConfig(vmessConfig.fp) } : {})
        };
    }

    if (networkType === 'ws') {
        transport = {
            type: 'ws',
            path: vmessConfig.path,
            headers: { 'host': vmessConfig.host ? vmessConfig.host : vmessConfig.sni }
        };
    } else if ((networkType === 'tcp' && transportType === 'http') || networkType === 'http') {
        const method = vmessConfig.method || 'GET';
        const path = vmessConfig.path || '/';
        transport = {
            type: 'http',
            method,
            path: Array.isArray(path) ? path : [path],
            headers: buildHttpHeaders(vmessConfig)
        };
    } else if (networkType === 'grpc') {
        transport = {
            type: 'grpc',
            service_name: vmessConfig?.path || vmessConfig?.serviceName
        };
    } else if (networkType === 'h2') {
        const hostValue = vmessConfig.host || vmessConfig.sni;
        transport = {
            type: 'h2',
            path: vmessConfig.path,
            host: hostValue ? (Array.isArray(hostValue) ? hostValue : [hostValue]) : undefined
        };
    }

    return {
        tag: tagOverride || vmessConfig.ps,
        type: 'vmess',
        server: vmessConfig.add,
        server_port: parseInt(vmessConfig.port),
        uuid: vmessConfig.id,
        alter_id: parseInt(vmessConfig.aid) || 0,
        security: vmessConfig.scy || 'auto',
        tcp_fast_open: false,
        transport,
        tls: tls.enabled ? tls : undefined
    };
}
