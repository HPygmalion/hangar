import type { Row } from '../store.js';
import type { SourceDerivedState } from '../delivery.js';
import type { OutputFormat, TrafficInfo } from '../types.js';

export function fmtTime(ts: unknown): string {
    const n = Number(ts ?? 0);
    if (!n) return '—';
    return `${new Date(n * 1000).toLocaleString('zh-CN', { hour12: false, timeZone: 'UTC' })} UTC`;
}

export function fmtDate(ts: unknown): string {
    const n = Number(ts ?? 0);
    if (!n) return '—';
    const d = new Date(n * 1000);
    const p = (v: number) => String(v).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function fmtBytes(n: unknown): string {
    const v = Number(n ?? 0);
    if (!Number.isFinite(v) || v < 1024) return `${Math.max(0, Math.floor(v || 0))} B`;
    if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KiB`;
    return `${(v / 1024 / 1024).toFixed(2)} MiB`;
}

export function parseTraffic(source: Row): TrafficInfo | null {
    try {
        if (!source.traffic_json) return null;
        const t = JSON.parse(String(source.traffic_json)) as TrafficInfo;
        return t && typeof t === 'object' ? t : null;
    } catch {
        return null;
    }
}

const KB = 1024;
const MB = KB * 1024;
const GB = MB * 1024;
const TB = GB * 1024;

export function fmtTrafficBytes(n: unknown): string {
    const v = Number(n ?? 0);
    if (!Number.isFinite(v) || v <= 0) return '0 B';
    if (v < KB) return `${Math.floor(v)} B`;
    if (v < MB) return `${(v / KB).toFixed(1)} KiB`;
    if (v < GB) return `${(v / MB).toFixed(1)} MiB`;
    if (v < TB) return `${(v / GB).toFixed(1)} GiB`;
    return `${(v / TB).toFixed(2)} TiB`;
}

export function trafficUsed(t: TrafficInfo): number {
    return Number(t.upload ?? 0) + Number(t.download ?? 0);
}

export function trafficText(source: Row): string {
    const t = parseTraffic(source);
    if (!t) return '上游未提供用量';
    const fmt = (v?: number) => v === undefined ? '—' : fmtTrafficBytes(v);
    return `${fmt(trafficUsed(t))} / ${fmt(t.total)}${t.expire ? `，${fmtDate(t.expire)}到期` : ''}`;
}

export function trafficPct(t: TrafficInfo | null): number {
    if (!t || !t.total || t.total <= 0) return 0;
    return Math.min(100, Math.max(0, Math.round((trafficUsed(t) / t.total) * 100)));
}

export function expiryInfo(t: TrafficInfo | null, nowSec: number): { label: string; days: number | null } {
    if (!t?.expire) return { label: '到期未知', days: null };
    const days = Math.ceil((t.expire - nowSec) / 86400);
    if (days < 0) return { label: '已到期', days };
    if (days === 0) return { label: '今天到期', days };
    if (days > 3650) return { label: `${fmtDate(t.expire)} 到期`, days };
    return { label: `${days} 天后到期`, days };
}

export const SOURCE_STATE_LABELS: Record<SourceDerivedState, { label: string; tone: string }> = {
    ok: { label: '正常', tone: 'good' },
    disabled: { label: '已停用', tone: 'neutral' },
    pending_review: { label: '快照待确认', tone: 'warning' },
    refresh_failed: { label: '刷新失败', tone: 'bad' },
    no_nodes: { label: '无可用节点', tone: 'bad' },
    not_current: { label: '内容待刷新', tone: 'warning' },
};

export const FORMAT_LABELS: Record<OutputFormat, string> = {
    clash: 'Clash / Mihomo',
    singbox: 'Sing-box',
    surge: 'Surge',
    v2ray: 'V2Ray Base64',
};

export function refreshIntervalLabel(minutes: unknown): string {
    const m = Number(minutes ?? 0);
    if (!m) return '仅手动刷新';
    if (m >= 60 && m % 60 === 0) return `每 ${m / 60} 小时刷新`;
    return `每 ${m} 分钟刷新`;
}
