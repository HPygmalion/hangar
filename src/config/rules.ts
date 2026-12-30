/**
 * Rule Definitions
 * Contains unified rule structure and predefined rule sets
 */
import type { CustomRule, UnifiedRule } from '../types/index.js';
import { createTranslator } from '../i18n/index.js';
import { InvalidPayloadError } from '../services/errors.js';

export const CUSTOM_RULES: CustomRule[] = [];

export const UNIFIED_RULES: UnifiedRule[] = [
	{
		name: 'Ad Block',
		site_rules: ['category-ads-all'],
		ip_rules: []
	},
	{
		name: 'AI Services',
		site_rules: ['category-ai-!cn',],
		ip_rules: []
	},
	{
		name: 'Bilibili',
		site_rules: ['bilibili'],
		ip_rules: []
	},
	{
		name: 'Youtube',
		site_rules: ['youtube'],
		ip_rules: []
	},
	{
		name: 'Google',
		site_rules: ['google'],
		ip_rules: ['google']
	},
	{
		name: 'Private',
		site_rules: [],
		ip_rules: ['private']
	},
	{
		name: 'Location:CN',
		site_rules: ['geolocation-cn', 'cn'],
		ip_rules: ['cn']
	},
	{
		name: 'Telegram',
		site_rules: [],
		ip_rules: ['telegram']
	},
	{
		name: 'Github',
		site_rules: ['github', 'gitlab'],
		ip_rules: []
	},
	{
		name: 'Microsoft',
		site_rules: ['microsoft'],
		ip_rules: []
	},
	{
		name: 'Apple',
		site_rules: ['apple'],
		ip_rules: []
	},
	{
		name: 'Social Media',
		site_rules: ['facebook', 'instagram', 'twitter', 'tiktok', 'linkedin'],
		ip_rules: []
	},
	{
		name: 'Streaming',
		site_rules: ['netflix', 'hulu', 'disney', 'hbo', 'amazon', 'bahamut'],
		ip_rules: []
	},
	{
		name: 'Gaming',
		site_rules: ['steam', 'epicgames', 'ea', 'ubisoft', 'blizzard'],
		ip_rules: []
	},
	{
		name: 'Education',
		site_rules: ['coursera', 'edx', 'udemy', 'khanacademy', 'category-scholar-!cn'],
		ip_rules: []
	},
	{
		name: 'Financial',
		site_rules: ['paypal', 'visa', 'mastercard', 'stripe', 'wise'],
		ip_rules: []
	},
	{
		name: 'Cloud Services',
		site_rules: ['aws', 'azure', 'digitalocean', 'heroku', 'dropbox'],
		ip_rules: []
	},
	{
		name: 'Non-China',
		site_rules: ['geolocation-!cn'],
		ip_rules: []
	}
];

// Rule names that should default to DIRECT instead of Node Select
export const DIRECT_DEFAULT_RULES = new Set<string>(['Bilibili', 'Private', 'Location:CN', 'Microsoft', 'Apple']);
export const REJECT_ACTION_RULES = new Set<string>(['Ad Block']);

export const PREDEFINED_RULE_SETS: Record<string, string[]> = {
	minimal: ['Location:CN', 'Private', 'Non-China'],
	balanced: ['Location:CN', 'Private', 'Non-China', 'Github', 'Google', 'Youtube', 'AI Services', 'Telegram'],
	comprehensive: UNIFIED_RULES.map(rule => rule.name)
};

// Generate SITE_RULE_SETS and IP_RULE_SETS from UNIFIED_RULES
export const SITE_RULE_SETS = UNIFIED_RULES.reduce<Record<string, string>>((acc, rule) => {
	rule.site_rules.forEach(site_rule => {
		acc[site_rule] = `${site_rule}.srs`;
	});
	return acc;
}, {});

export const IP_RULE_SETS = UNIFIED_RULES.reduce<Record<string, string>>((acc, rule) => {
	rule.ip_rules.forEach(ip_rule => {
		acc[ip_rule] = `${ip_rule}.srs`;
	});
	return acc;
}, {});

// Generate CLASH_SITE_RULE_SETS and CLASH_IP_RULE_SETS for .mrs format
export const CLASH_SITE_RULE_SETS = UNIFIED_RULES.reduce<Record<string, string>>((acc, rule) => {
	rule.site_rules.forEach(site_rule => {
		acc[site_rule] = `${site_rule}.mrs`;
	});
	return acc;
}, {});

export const CLASH_IP_RULE_SETS = UNIFIED_RULES.reduce<Record<string, string>>((acc, rule) => {
	rule.ip_rules.forEach(ip_rule => {
		acc[ip_rule] = `${ip_rule}.mrs`;
	});
	return acc;
}, {});

// ---------- Hangar rule catalog (single source of truth for the UI) ----------

export const PRESET_LABELS: Record<string, { label: string; desc: string }> = {
    minimal: { label: '精简', desc: '仅国内/私有直连与漏网之鱼' },
    balanced: { label: '均衡', desc: '常用服务分流 + 国家分组' },
    comprehensive: { label: '完整', desc: '全部内置规则' },
};

export interface RuleCatalogEntry {
    id: string;
    label: string;
    default: 'DIRECT' | 'REJECT' | null;
    site: string[];
    ip: string[];
}

export interface RuleCatalog {
    rules: RuleCatalogEntry[];
    presets: Array<{ id: string; label: string; desc: string; rules: string[] }>;
}

export function getRuleCatalog(): RuleCatalog {
    const t = createTranslator('zh-CN');
    const clean = (value: string) => value.replace(/^[^一-鿿A-Za-z]+/, '').trim();
    return {
        rules: UNIFIED_RULES.map(rule => ({
            id: rule.name,
            label: clean(String(t(`outboundNames.${rule.name}`) ?? rule.name)),
            default: REJECT_ACTION_RULES.has(rule.name) ? 'REJECT' : DIRECT_DEFAULT_RULES.has(rule.name) ? 'DIRECT' : null,
            site: [...rule.site_rules],
            ip: [...rule.ip_rules],
        })),
        presets: Object.keys(PREDEFINED_RULE_SETS).map(id => ({
            id,
            label: PRESET_LABELS[id]?.label ?? id,
            desc: PRESET_LABELS[id]?.desc ?? '',
            rules: [...PREDEFINED_RULE_SETS[id]],
        })),
    };
}

export function isKnownPreset(value: unknown): boolean {
    return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PREDEFINED_RULE_SETS, value);
}

/** Returns the preset id whose rule set exactly equals the given selection, else null. */
export function matchPreset(rules: string[]): string | null {
    const key = (list: string[]) => [...list].sort().join('\n');
    const target = key(rules);
    for (const [id, presetRules] of Object.entries(PREDEFINED_RULE_SETS)) {
        if (key(presetRules) === target) return id;
    }
    return null;
}

/**
 * Parses an explicit built-in rule selection for a template.
 * null/undefined/'' means "no explicit selection — fall back to base_preset".
 * An explicit empty array is rejected: silently rendering the minimal preset
 * after the user cleared every rule would be a wrong-config bug (the UI
 * blocks saving with zero rules too, this is the server-side guarantee).
 */
export function parseSelectedRules(input: unknown): string | null {
    if (input === null || input === undefined || input === '') return null;
    let list: unknown = input;
    if (typeof input === 'string') {
        try { list = JSON.parse(input); } catch { throw new InvalidPayloadError('selected_rules_json must be a JSON array'); }
    }
    if (!Array.isArray(list)) throw new InvalidPayloadError('selected_rules_json must be a JSON array');
    if (list.length === 0) throw new InvalidPayloadError('至少选择一条内置规则，或选择预设恢复默认');
    const known = new Set(UNIFIED_RULES.map(rule => rule.name));
    const picked = new Set<string>();
    for (const item of list) {
        if (typeof item !== 'string' || !known.has(item)) {
            throw new InvalidPayloadError(`Unknown built-in rule: ${String(item)}`);
        }
        picked.add(item);
    }
    const ordered = UNIFIED_RULES.map(rule => rule.name).filter(name => picked.has(name));
    return JSON.stringify(ordered);
}

/** Parses a stored selected_rules_json for rendering; null when unset/invalid-shape handled by caller. */
export function parseStoredSelectedRules(stored: string | null | undefined): string[] | null {
    if (!stored) return null;
    try {
        const parsed = JSON.parse(stored);
        if (!Array.isArray(parsed)) return null;
        const known = new Set(UNIFIED_RULES.map(rule => rule.name));
        const picked = new Set(parsed.filter((v): v is string => typeof v === 'string' && known.has(v)));
        if (picked.size === 0) return null;
        return UNIFIED_RULES.map(rule => rule.name).filter(name => picked.has(name));
    } catch {
        return null;
    }
}
