import type { CustomRule, UnifiedRule } from '../types/index.js';
import { createTranslator } from '../i18n/index.js';
import { InvalidPayloadError } from '../services/errors.js';

export const CUSTOM_RULES: CustomRule[] = [];

export const UNIFIED_RULES: UnifiedRule[] = [
    { name: 'Ad Block', site_rules: ['category-ads-all'], ip_rules: [] },
    { name: 'AI Services', site_rules: ['category-ai-!cn'], ip_rules: [] },
    { name: 'Bilibili', site_rules: ['bilibili'], ip_rules: [] },
    { name: 'Youtube', site_rules: ['youtube'], ip_rules: [] },
    { name: 'Google', site_rules: ['google'], ip_rules: ['google'] },
    { name: 'Private', site_rules: [], ip_rules: ['private'] },
    { name: 'Location:CN', site_rules: ['geolocation-cn', 'cn'], ip_rules: ['cn'] },
    { name: 'Telegram', site_rules: [], ip_rules: ['telegram'] },
    { name: 'Github', site_rules: ['github', 'gitlab'], ip_rules: [] },
    { name: 'Microsoft', site_rules: ['microsoft'], ip_rules: [] },
    { name: 'Apple', site_rules: ['apple'], ip_rules: [] },
    { name: 'Social Media', site_rules: ['facebook', 'instagram', 'twitter', 'tiktok', 'linkedin'], ip_rules: [] },
    { name: 'Streaming', site_rules: ['netflix', 'hulu', 'disney', 'hbo', 'amazon', 'bahamut'], ip_rules: [] },
    { name: 'Gaming', site_rules: ['steam', 'epicgames', 'ea', 'ubisoft', 'blizzard'], ip_rules: [] },
    { name: 'Education', site_rules: ['coursera', 'edx', 'udemy', 'khanacademy', 'category-scholar-!cn'], ip_rules: [] },
    { name: 'Financial', site_rules: ['paypal', 'visa', 'mastercard', 'stripe', 'wise'], ip_rules: [] },
    { name: 'Cloud Services', site_rules: ['aws', 'azure', 'digitalocean', 'heroku', 'dropbox'], ip_rules: [] },
    { name: 'Non-China', site_rules: ['geolocation-!cn'], ip_rules: [] },
];

export const DIRECT_DEFAULT_RULES = new Set(['Bilibili', 'Private', 'Location:CN', 'Microsoft', 'Apple']);
export const REJECT_ACTION_RULES = new Set(['Ad Block']);

export const PREDEFINED_RULE_SETS: Record<string, string[]> = {
    minimal: ['Location:CN', 'Private', 'Non-China'],
    balanced: ['Location:CN', 'Private', 'Non-China', 'Github', 'Google', 'Youtube', 'AI Services', 'Telegram'],
    comprehensive: UNIFIED_RULES.map(rule => rule.name),
};

export const SITE_RULE_SETS = Object.fromEntries(UNIFIED_RULES.flatMap(rule => rule.site_rules.map(name => [name, `${name}.srs`])));
export const IP_RULE_SETS = Object.fromEntries(UNIFIED_RULES.flatMap(rule => rule.ip_rules.map(name => [name, `${name}.srs`])));
export const CLASH_SITE_RULE_SETS = Object.fromEntries(UNIFIED_RULES.flatMap(rule => rule.site_rules.map(name => [name, `${name}.mrs`])));
export const CLASH_IP_RULE_SETS = Object.fromEntries(UNIFIED_RULES.flatMap(rule => rule.ip_rules.map(name => [name, `${name}.mrs`])));

export const PRESET_LABELS: Record<string, { label: string; desc: string }> = {
    minimal: { label: '精简', desc: '仅国内/私有直连与漏网之鱼' },
    balanced: { label: '均衡', desc: '常用服务分流 + 国家分组' },
    comprehensive: { label: '完整', desc: '全部内置规则' },
};

export interface RuleCatalogEntry { id: string; label: string; default: 'DIRECT' | 'REJECT' | null; site: string[]; ip: string[]; }
export interface RuleCatalog { rules: RuleCatalogEntry[]; presets: Array<{ id: string; label: string; desc: string; rules: string[] }>; }

function zhName(rule: string): string {
    return String(createTranslator('zh-CN')(`outboundNames.${rule}`)).replace(/^[^A-Za-z0-9一-鿿]+/, '').trim();
}

export function getRuleCatalog(): RuleCatalog {
    return {
        rules: UNIFIED_RULES.map(rule => ({
            id: rule.name, label: zhName(rule.name),
            default: REJECT_ACTION_RULES.has(rule.name) ? 'REJECT' : DIRECT_DEFAULT_RULES.has(rule.name) ? 'DIRECT' : null,
            site: [...rule.site_rules], ip: [...rule.ip_rules],
        })),
        presets: Object.keys(PREDEFINED_RULE_SETS).map(id => ({ id, label: PRESET_LABELS[id]?.label ?? id, desc: PRESET_LABELS[id]?.desc ?? '', rules: [...PREDEFINED_RULE_SETS[id]] })),
    };
}

export function isKnownPreset(value: unknown): boolean {
    return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PREDEFINED_RULE_SETS, value);
}

export function matchPreset(rules: string[]): string | null {
    const signature = (items: string[]) => [...items].sort().join('\n');
    const wanted = signature(rules);
    for (const [id, list] of Object.entries(PREDEFINED_RULE_SETS)) if (signature(list) === wanted) return id;
    return null;
}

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
        if (typeof item !== 'string' || !known.has(item)) throw new InvalidPayloadError(`Unknown built-in rule: ${String(item)}`);
        picked.add(item);
    }
    return JSON.stringify(UNIFIED_RULES.filter(rule => picked.has(rule.name)).map(rule => rule.name));
}

export function parseStoredSelectedRules(stored: string | null | undefined): string[] | null {
    if (!stored) return null;
    try {
        const parsed = JSON.parse(stored);
        if (!Array.isArray(parsed)) return null;
        const known = new Set(UNIFIED_RULES.map(rule => rule.name));
        const picked = new Set(parsed.filter((item): item is string => typeof item === 'string' && known.has(item)));
        if (!picked.size) return null;
        return UNIFIED_RULES.filter(rule => picked.has(rule.name)).map(rule => rule.name);
    } catch { return null; }
}
