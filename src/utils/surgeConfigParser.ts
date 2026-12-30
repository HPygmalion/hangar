function castValue(raw: string): unknown {
    const text = raw.trim();
    if (/^".*"$/.test(text) || /^'.*'$/.test(text)) return text.slice(1, -1);
    if (text === 'true') return true;
    if (text === 'false') return false;
    if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
    return text;
}

export function convertSurgeIniToJson(content: string): Record<string, any> {
    const result: Record<string, any> = {};
    let section = '';
    const lists: Record<string, string> = { proxy: 'proxies', 'proxy group': 'proxy-groups', rule: 'rules' };
    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#') || line.startsWith(';')) continue;
        const heading = line.match(/^\[([^\]]+)\]$/);
        if (heading) { section = heading[1].trim().toLowerCase(); continue; }
        if (!section) continue;
        if (section === 'proxy' || section === 'proxy group' || section === 'rule') {
            (result[lists[section]] ??= []).push(line);
            continue;
        }
        const eq = line.indexOf('=');
        if (eq < 0) continue;
        (result[section] ??= {})[line.slice(0, eq).trim()] = castValue(line.slice(eq + 1));
    }
    if (!Object.keys(result).length) throw new Error('Invalid Surge INI content');
    return result;
}

export function parseSurgeConfigInput(content: string): { configObject: any; convertedFromIni: boolean } {
    try { return { configObject: JSON.parse(content), convertedFromIni: false }; }
    catch { return { configObject: convertSurgeIniToJson(content), convertedFromIni: true }; }
}
