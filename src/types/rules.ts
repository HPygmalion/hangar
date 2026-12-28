export interface UnifiedRule {
    name: string;
    site_rules: string[];
    ip_rules: string[];
    domain_suffix?: string[];
    domain_keyword?: string[];
    ip_cidr?: string[];
    src_ip_cidr?: string[];
    protocol?: string[];
}

export interface CustomRule {
    name: string;
    domain_suffix: string[];
    domain_keyword: string[];
    ip_cidr: string[];
    src_ip_cidr: string[];
    protocol: string[];
    site: string[];
    ip: string[];
    default: string;
}

export type RawCustomRule = Record<string, unknown>;

export interface GeneratedRule {
    site_rules: string[];
    ip_rules: string[];
    domain_suffix?: string[];
    domain_keyword?: string[];
    ip_cidr?: string[];
    src_ip_cidr?: string[];
    protocol?: string[];
    outbound: string;
}

export type RuleInput = Partial<GeneratedRule> & { outbound: string };
export type GroupCustomRule = Pick<CustomRule, 'name'> & Partial<CustomRule>;

export interface RuleSetDefinition {
    tag: string;
    type: 'remote';
    format: 'binary';
    url: string;
}

export type SelectedRules = string | string[] | null | undefined;
