import { decodeBase64 } from '../../utils.js';
import { parseSubscriptionContent } from './subscriptionContentParser.js';
import type { FetchSubscriptionResult, ParsedSubscriptionContent, SubscriptionFormat } from '../../types/index.js';

const URI_LINE = /^(ss|vmess|vless|hysteria|hysteria2|hy2|trojan|tuic|anytls|http|https):\/\//i;

function looksLikeContent(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    if (trimmed.split(/\r?\n/).some(line => URI_LINE.test(line.trim()))) return true;
    if (/%/.test(trimmed) === false && false) return false;
    if (trimmed.includes('proxies:') || /\[(General|Proxy|Rule|Proxy Group)\]/i.test(trimmed)) return true;
    if (trimmed.startsWith('{')) {
        try { const parsed = JSON.parse(trimmed); return !!(parsed.outbounds || parsed.inbounds || parsed.route); } catch { return false; }
    }
    if (/^\s*\[[^\]]+\]\s*$/m.test(trimmed) && /^\s*[A-Za-z0-9_.-]+\s*=/m.test(trimmed)) return true;
    return false;
}

function maybeDecodeUrl(text: string): string {
    const trimmed = text.trim();
    if (!trimmed.includes('%') || looksLikeContent(trimmed)) return trimmed;
    try { return decodeURIComponent(trimmed).trim(); } catch { return trimmed; }
}

function decodeContent(text: string): string {
    const urlDecoded = maybeDecodeUrl(text);
    if (looksLikeContent(urlDecoded)) return urlDecoded;
    const compact = urlDecoded.replace(/\s+/g, '');
    if (!compact || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)) return urlDecoded;
    const raw = compact.replace(/=+$/, '');
    if (raw.length % 4 === 1 || /=/.test(raw)) return urlDecoded;
    try {
        const decoded = maybeDecodeUrl(decodeBase64(raw.replace(/-/g, '+').replace(/_/g, '/')));
        return looksLikeContent(decoded) ? decoded : urlDecoded;
    } catch { return urlDecoded; }
}

function detectFormat(content: string): SubscriptionFormat {
    const text = content.trim();
    if (text.startsWith('{')) {
        try { const parsed = JSON.parse(text); if (parsed.outbounds || parsed.inbounds || parsed.route) return 'singbox'; } catch { /* ignore */ }
    }
    if (text.includes('proxies:')) return 'clash';
    if (/\[(General|Proxy|Rule|Proxy Group)\]/i.test(text)) return 'surge';
    return 'unknown';
}

async function requestText(url: string, userAgent?: string): Promise<{ text: string; userinfo?: string } | null> {
    try {
        const headers = new Headers();
        if (userAgent) headers.set('User-Agent', userAgent);
        const response = await fetch(url, { method: 'GET', headers });
        if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
        return { text: await response.text(), userinfo: response.headers.get('subscription-userinfo') || undefined };
    } catch (error) { console.error('Error fetching subscription:', error); return null; }
}

export async function fetchSubscription(url: string, userAgent?: string): Promise<ParsedSubscriptionContent> {
    const result = await requestText(url, userAgent);
    return result ? parseSubscriptionContent(decodeContent(result.text)) : null;
}

export async function fetchSubscriptionWithFormat(url: string, userAgent?: string): Promise<FetchSubscriptionResult | null> {
    const result = await requestText(url, userAgent);
    if (!result) return null;
    const content = decodeContent(result.text);
    return { content, format: detectFormat(content), url, ...(result.userinfo ? { subscriptionUserinfo: result.userinfo } : {}) };
}
