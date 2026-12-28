import { InvalidPayloadError } from '../services/errors.js';
import type { CustomRule, RawCustomRule } from '../types/index.js';

// Rule-set identifiers end up in download URLs (e.g. `${BASE}${site}.srs`),
// so only allow characters found in upstream rule-set filenames and reject
// traversal-shaped values.
const SAFE_RULE_ID_RE = /^[A-Za-z0-9_!-]+(?:\.[A-Za-z0-9_!-]+)*$/;

export function toStringArray(value: unknown): string[] {
	if (Array.isArray(value)) {
		return value.filter(item => typeof item === 'string').map(item => item.trim()).filter(Boolean);
	}
	if (typeof value === 'string') {
		return value.split(',').map(item => item.trim()).filter(Boolean);
	}
	return [];
}

export function sanitizeRuleIds(value: unknown): string[] {
	return toStringArray(value).filter(id => SAFE_RULE_ID_RE.test(id) && !id.includes('..'));
}

const asDefaultMember = (value: unknown): string => typeof value === 'string' ? value.trim() : '';

export function normalizeCustomRule(raw: unknown): CustomRule | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const input = raw as RawCustomRule;
	const name = typeof input.name === 'string' ? input.name.trim() : '';
	return {
		name,
		domain_suffix: toStringArray(input.domain_suffix),
		domain_keyword: toStringArray(input.domain_keyword),
		ip_cidr: toStringArray(input.ip_cidr),
		src_ip_cidr: toStringArray(input.src_ip_cidr),
		protocol: toStringArray(input.protocol),
		site: sanitizeRuleIds(input.site),
		ip: sanitizeRuleIds(input.ip),
		default: asDefaultMember(input.default)
	};
}

// Canonical shape shared by all builders: string lists, sanitized rule-set
// ids, trimmed default member. First entry wins when names collide.
export function normalizeCustomRules(value: unknown): CustomRule[] {
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	const rules: CustomRule[] = [];
	for (const raw of value) {
		const rule = normalizeCustomRule(raw);
		if (!rule) continue;
		if (rule.name) {
			if (seen.has(rule.name)) continue;
			seen.add(rule.name);
		}
		rules.push(rule);
	}
	return rules;
}

// API boundary: missing value means "no custom rules"; malformed JSON or a
// non-array payload is a client error instead of silently disappearing.
export function parseCustomRules(input: unknown): CustomRule[] {
	if (input === undefined || input === null || input === '') return [];
	if (Array.isArray(input)) return normalizeCustomRules(input).filter(rule => rule.name);
	if (typeof input !== 'string') {
		throw new InvalidPayloadError('Invalid customRules: must be a JSON array');
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(input);
	} catch {
		throw new InvalidPayloadError('Invalid customRules: must be a JSON array');
	}
	if (!Array.isArray(parsed)) {
		throw new InvalidPayloadError('Invalid customRules: must be a JSON array');
	}
	// API callers build routing groups, so a name is required; nameless entries
	// are only meaningful to the internal rule-set collector.
	return normalizeCustomRules(parsed).filter(rule => rule.name);
}
