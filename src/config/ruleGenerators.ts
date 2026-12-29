/**
 * Rule Generators
 * Functions for generating rules and rule sets
 */

import { UNIFIED_RULES, PREDEFINED_RULE_SETS } from './rules.js';
import { SITE_RULE_SET_BASE_URL, IP_RULE_SET_BASE_URL, CLASH_SITE_RULE_SET_BASE_URL, CLASH_IP_RULE_SET_BASE_URL } from './ruleUrls.js';
import { normalizeCustomRules } from './customRules.js';
import type {
	ClashRuleProvider,
	GeneratedRule,
	RuleSetDefinition,
	SelectedRules
} from '../types/index.js';

// Helper function to get outbounds based on selected rule names
export function getOutbounds(selectedRuleNames: unknown): string[] {
	if (!selectedRuleNames || !Array.isArray(selectedRuleNames)) {
		return [];
	}
	return UNIFIED_RULES
		.filter(rule => selectedRuleNames.includes(rule.name))
		.map(rule => rule.name);
}

// Helper function to generate rules based on selected rule names
export function generateRules(selectedRules: SelectedRules = [], customRules: unknown = []): GeneratedRule[] {
	if (typeof selectedRules === 'string' && PREDEFINED_RULE_SETS[selectedRules]) {
		selectedRules = PREDEFINED_RULE_SETS[selectedRules];
	}

	if (!selectedRules || selectedRules.length === 0) {
		selectedRules = PREDEFINED_RULE_SETS.minimal;
	}

	const rules: GeneratedRule[] = [];

	UNIFIED_RULES.forEach(rule => {
		if (selectedRules.includes(rule.name)) {
			rules.push({
				site_rules: rule.site_rules,
				ip_rules: rule.ip_rules,
				domain_suffix: rule?.domain_suffix,
				ip_cidr: rule?.ip_cidr,
				outbound: rule.name
			});
		}
	});

	// Copy before reversing: callers' arrays must stay untouched.
	[...normalizeCustomRules(customRules).filter(rule => rule.name)].reverse().forEach((rule) => {
		rules.unshift({
			site_rules: rule.site,
			ip_rules: rule.ip,
			domain_suffix: rule.domain_suffix,
			domain_keyword: rule.domain_keyword,
			ip_cidr: rule.ip_cidr,
			src_ip_cidr: rule.src_ip_cidr,
			protocol: rule.protocol,
			outbound: rule.name
		});
	});

	return rules;
}

export function generateRuleSets(
	selectedRules: SelectedRules = [],
	customRules: unknown = []
): { site_rule_sets: RuleSetDefinition[]; ip_rule_sets: RuleSetDefinition[] } {
	if (typeof selectedRules === 'string' && PREDEFINED_RULE_SETS[selectedRules]) {
		selectedRules = PREDEFINED_RULE_SETS[selectedRules];
	}

	if (!selectedRules || selectedRules.length === 0) {
		selectedRules = PREDEFINED_RULE_SETS.minimal;
	}

	const selectedRulesSet = new Set(selectedRules);

	const siteRuleSets = new Set<string>();
	const ipRuleSets = new Set<string>();

	UNIFIED_RULES.forEach(rule => {
		if (selectedRulesSet.has(rule.name)) {
			rule.site_rules.forEach(siteRule => siteRuleSets.add(siteRule));
			rule.ip_rules.forEach(ipRule => ipRuleSets.add(ipRule));
		}
	});

	// DNS rules require these sets even when their routing rules are not selected.
	['geolocation-cn', 'cn', 'geolocation-!cn'].forEach(rule => siteRuleSets.add(rule));

	normalizeCustomRules(customRules).forEach(rule => {
		rule.site.forEach(site => siteRuleSets.add(site));
		rule.ip.forEach(ip => ipRuleSets.add(ip));
	});

	const site_rule_sets: RuleSetDefinition[] = Array.from(siteRuleSets).map(rule => ({
		tag: rule,
		type: 'remote',
		format: 'binary',
		url: `${SITE_RULE_SET_BASE_URL}${rule}.srs`,
	}));

	const ip_rule_sets: RuleSetDefinition[] = Array.from(ipRuleSets).map(rule => ({
		tag: `${rule}-ip`,
		type: 'remote',
		format: 'binary',
		url: `${IP_RULE_SET_BASE_URL}${rule}.srs`,
	}));

	return { site_rule_sets, ip_rule_sets };
}

// Generate rule sets for Clash using .mrs format
export function generateClashRuleSets(
	selectedRules: SelectedRules = [],
	customRules: unknown = [],
	useMrs = true
): { site_rule_providers: Record<string, ClashRuleProvider>; ip_rule_providers: Record<string, ClashRuleProvider> } {
	if (typeof selectedRules === 'string' && PREDEFINED_RULE_SETS[selectedRules]) {
		selectedRules = PREDEFINED_RULE_SETS[selectedRules];
	}

	if (!selectedRules || selectedRules.length === 0) {
		selectedRules = PREDEFINED_RULE_SETS.minimal;
	}

	// Determine format based on client compatibility
	const format = useMrs ? 'mrs' : 'yaml';
	const ext = useMrs ? '.mrs' : '.yaml';

	const selectedRulesSet = new Set<string>(selectedRules);

	const siteRuleSets = new Set<string>();
	const ipRuleSets = new Set<string>();

	UNIFIED_RULES.forEach(rule => {
		if (selectedRulesSet.has(rule.name)) {
			rule.site_rules.forEach(siteRule => siteRuleSets.add(siteRule));
			rule.ip_rules.forEach(ipRule => ipRuleSets.add(ipRule));
		}
	});

	const site_rule_providers: Record<string, ClashRuleProvider> = {};
	const ip_rule_providers: Record<string, ClashRuleProvider> = {};

	Array.from(siteRuleSets).forEach(rule => {
		site_rule_providers[rule] = {
			type: 'http',
			format: format,
			behavior: 'domain',
			url: `${CLASH_SITE_RULE_SET_BASE_URL}${rule}${ext}`,
			path: `./ruleset/${rule}${ext}`,
			interval: 86400
		};
	});

	Array.from(ipRuleSets).forEach(rule => {
		ip_rule_providers[`${rule}-ip`] = {
			type: 'http',
			format: format,
			behavior: 'ipcidr',
			url: `${CLASH_IP_RULE_SET_BASE_URL}${rule}${ext}`,
			path: `./ruleset/${rule}-ip${ext}`,
			interval: 86400
		};
	});

	// Add Non-China rule set if not included
	if (!selectedRules.includes('Non-China')) {
		site_rule_providers['geolocation-!cn'] = {
			type: 'http',
			format: format,
			behavior: 'domain',
			url: `${CLASH_SITE_RULE_SET_BASE_URL}geolocation-!cn${ext}`,
			path: `./ruleset/geolocation-!cn${ext}`,
			interval: 86400
		};
	}

	// Add custom rules
	normalizeCustomRules(customRules).forEach(rule => {
			rule.site.forEach(site => {
				site_rule_providers[site] = {
					type: 'http',
					format: format,
					behavior: 'domain',
					url: `${CLASH_SITE_RULE_SET_BASE_URL}${site}${ext}`,
					path: `./ruleset/${site}${ext}`,
					interval: 86400
				};
			});
			rule.ip.forEach(ip => {
				ip_rule_providers[`${ip}-ip`] = {
					type: 'http',
					format: format,
					behavior: 'ipcidr',
					url: `${CLASH_IP_RULE_SET_BASE_URL}${ip}${ext}`,
					path: `./ruleset/${ip}-ip${ext}`,
					interval: 86400
				};
			});
	});

	return { site_rule_providers, ip_rule_providers };
}
