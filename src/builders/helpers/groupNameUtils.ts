export function normalizeGroupName(name: unknown): string {
    if (typeof name !== 'string') return name as string;
    return name.replace(/[\s\u00A0\u2000-\u200B\u3000]+/g, ' ').trim();
}

export function isSameGroupName(a: unknown, b: unknown): boolean {
    return normalizeGroupName(a) === normalizeGroupName(b);
}

export function findGroupByName<T extends { name?: unknown } = { name?: unknown }>(groups: unknown, name: unknown): T | undefined {
    if (!Array.isArray(groups)) return undefined;
    const wanted = normalizeGroupName(name);
    return groups.find(group => group && normalizeGroupName(group.name) === wanted) as T | undefined;
}

export function findGroupIndexByName(groups: unknown, name: unknown): number {
    if (!Array.isArray(groups)) return -1;
    const wanted = normalizeGroupName(name);
    return groups.findIndex(group => group && normalizeGroupName(group.name) === wanted);
}
