function readName(item: unknown): string {
    if (!item || typeof item !== 'object') return '';
    const record = item as Record<string, any>;
    return String(record.name ?? record.tag ?? '');
}
function writeName<T>(item: T, name: string): T | void {
    if (!item || typeof item !== 'object') return;
    const record = item as Record<string, any>;
    if ('name' in record) record.name = name;
    else record.tag = name;
}
const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function addProxyWithDedup<T>(
    collection: T[],
    proxy: T | null | undefined,
    options: { getName?: (item: T) => unknown; setName?: (item: T, name: string) => T | void; isSame?: (a: T, b: T) => boolean } = {}
): T | undefined {
    if (!proxy) return undefined;
    if (!Array.isArray(collection)) throw new Error('addProxyWithDedup expects the target collection to be an array');
    const getName = options.getName ?? ((item: T) => readName(item));
    const setName = options.setName ?? writeName;
    const isSame = options.isSame ?? ((a: T, b: T) => sameValue(a, b));
    const existing = collection.find(item => isSame(item, proxy));
    if (existing) return existing;
    let candidate: T = proxy;
    const originalName = String(getName(candidate) || '');
    if (originalName) {
        const used = new Set(collection.map(item => String(getName(item) || '')));
        let suffix = 2;
        let nextName = originalName;
        while (used.has(nextName)) nextName = `${originalName} ${suffix++}`;
        if (nextName !== originalName) {
            const updated = setName(candidate, nextName);
            if (updated !== undefined) candidate = updated as T;
        }
    }
    collection.push(candidate);
    return candidate;
}
