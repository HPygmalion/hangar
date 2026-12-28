import type { GroupCustomRule } from './rules.js';

export type Translator = (key: string) => string;

export interface CountryInfo {
    code: string;
    name: string;
    emoji: string;
    aliases: string[];
}

export interface CountryGroupInfo {
    name: string;
    emoji: string;
    aliases: string[];
    proxies: string[];
}

export interface CountryGroupPlan {
    name: string;
    emoji: string;
    countryName: string;
    aliases: string[];
    proxies: string[];
}

export interface GroupMembersPlan {
    name: string;
    members: string[];
}

export interface OutboundGroupPlan extends GroupMembersPlan {
    outbound: string;
    preferred: string | null;
}

export interface CustomRuleGroupPlan extends GroupMembersPlan {
    rule: GroupCustomRule;
}

export interface GroupPlan {
    proxyList: string[];
    autoSelect: GroupMembersPlan | null;
    nodeSelect: GroupMembersPlan;
    manualSwitch: GroupMembersPlan | null;
    countryGroups: CountryGroupPlan[];
    countryGroupNames: string[];
    outboundGroups: OutboundGroupPlan[];
    customRuleGroups: CustomRuleGroupPlan[];
    fallback: GroupMembersPlan;
}
