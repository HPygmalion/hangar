import { InvalidPayloadError } from '../services/errors.js';
import type { CustomRule } from '../types/index.js';

const RULE_ID = /^[A-Za-z0-9_!-]+(?:\.[A-Za-z0-9_!-]+)*$/;

export function toStringArray(value: unknown): string[] {
    const values = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
    return values.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean);
}

export function sanitizeRuleIds(value: unknown): string[] {
    return toStringArray(value).filter(id => RULE_ID.test(id) && !id.includes('..'));
}

export function normalizeCustomRule(raw: unknown): CustomRule | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const source = raw as Record<string, unknown>;
    return {
        name: typeof source.name === 'string' ? source.name.trim() : '',
        domain_suffix: toStringArray(source.domain_suffix),
        domain_keyword: toStringArray(source.domain_keyword),
        ip_cidr: toStringArray(source.ip_cidr),
        src_ip_cidr: toStringArray(source.src_ip_cidr),
        protocol: toStringArray(source.protocol),
        site: sanitizeRuleIds(source.site),
        ip: sanitizeRuleIds(source.ip),
        default: typeof source.default === 'string' ? source.default.trim() : '',
    };
}

export function normalizeCustomRules(value: unknown): CustomRule[] {
    if (!Array.isArray(value)) return [];
    const names = new Set<string>();
    const out: CustomRule[] = [];
    for (const raw of value) {
        const rule = normalizeCustomRule(raw);
        if (!rule) continue;
        if (rule.name) {
            if (names.has(rule.name)) continue;
            names.add(rule.name);
        }
        out.push(rule);
    }
    return out;
}

export function parseCustomRules(value: unknown): CustomRule[] {
    if (value === undefined || value === null || value === '') return [];
    let parsed: unknown = value;
    if (typeof value === 'string') {
        try { parsed = JSON.parse(value); } catch { throw new InvalidPayloadError('Invalid customRules: must be a JSON array'); }
    }
    if (!Array.isArray(parsed)) throw new InvalidPayloadError('Invalid customRules: must be a JSON array');
    return normalizeCustomRules(parsed).filter(rule => rule.name);
}
