import { InvalidPayloadError } from '../services/errors.js';

// Rule-set identifiers end up in download URLs (e.g. `${BASE}${site}.srs`),
// so only allow characters found in upstream rule-set filenames and reject
// traversal-shaped values.
const SAFE_RULE_ID_RE = /^[A-Za-z0-9_!-]+(?:\.[A-Za-z0-9_!-]+)*$/;

export function toStringArray(value) {
	if (Array.isArray(value)) {
		return value.filter(item => typeof item === 'string').map(item => item.trim()).filter(Boolean);
	}
	if (typeof value === 'string') {
		return value.split(',').map(item => item.trim()).filter(Boolean);
	}
	return [];
}

export function sanitizeRuleIds(value) {
	return toStringArray(value).filter(id => SAFE_RULE_ID_RE.test(id) && !id.includes('..'));
}

const asDefaultMember = (value) => typeof value === 'string' ? value.trim() : '';

export function normalizeCustomRule(raw) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const name = typeof raw.name === 'string' ? raw.name.trim() : '';
	return {
		name,
		domain_suffix: toStringArray(raw.domain_suffix),
		domain_keyword: toStringArray(raw.domain_keyword),
		ip_cidr: toStringArray(raw.ip_cidr),
		src_ip_cidr: toStringArray(raw.src_ip_cidr),
		protocol: toStringArray(raw.protocol),
		site: sanitizeRuleIds(raw.site),
		ip: sanitizeRuleIds(raw.ip),
		default: asDefaultMember(raw.default)
	};
}

// Canonical shape shared by all builders: string lists, sanitized rule-set
// ids, trimmed default member. First entry wins when names collide.
export function normalizeCustomRules(value) {
	if (!Array.isArray(value)) return [];
	const seen = new Set();
	const rules = [];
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
export function parseCustomRules(input) {
	if (input === undefined || input === null || input === '') return [];
	if (Array.isArray(input)) return normalizeCustomRules(input).filter(rule => rule.name);
	if (typeof input !== 'string') {
		throw new InvalidPayloadError('Invalid customRules: must be a JSON array');
	}
	let parsed;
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
