import { COUNTRY_DATA, parseCountryFromNodeName } from '../utils.js';

export const OTHER_COUNTRY = 'OTHER';

export interface CountryDisplay {
    code: string;
    name: string;
    emoji: string;
}

const EXTRA_ALIASES: Record<string, string[]> = {
    HK: ['hong kong', 'hk'],
    TW: ['taiwan', 'tw'],
    JP: ['japan', 'jp'],
    KR: ['korea', 'south korea', 'kr'],
    SG: ['singapore', 'sg'],
    US: ['united states', 'usa', 'america', 'us'],
    GB: ['united kingdom', 'uk', 'britain'],
    DE: ['germany', 'de'],
};

export function countryDisplay(code: string): CountryDisplay {
    if (code === OTHER_COUNTRY) return { code, name: 'Other', emoji: '🌐' };
    const info = COUNTRY_DATA[code];
    if (!info) return { code, name: code, emoji: '🌐' };
    return { code, name: info.name, emoji: info.emoji };
}

export function detectCountryCode(name: string): string {
    const parsed = parseCountryFromNodeName(name);
    if (parsed?.code) return parsed.code;
    const lower = name.toLowerCase();
    for (const [code, aliases] of Object.entries(EXTRA_ALIASES)) {
        const matched = aliases.some(alias => {
            // Short codes must stand alone; long aliases may appear anywhere.
            if (alias.length <= 3) return new RegExp(`(^|[^a-z0-9])${alias}([^a-z0-9]|$)`).test(lower);
            return lower.includes(alias);
        });
        if (matched) return code;
    }
    return OTHER_COUNTRY;
}

export function countryGroupName(code: string): string {
    const display = countryDisplay(code);
    return `${display.emoji} ${display.name}`;
}
