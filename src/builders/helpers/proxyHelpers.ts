function defaultGetName(item?: unknown): string {
    if (!item || typeof item !== 'object') return '';
    const record = item as Record<string, any>;
    return record.name || record.tag || '';
}

function defaultSetName<T>(item: T, name: string): void {
    if (item && typeof item === 'object') {
        const record = item as Record<string, any>;
        if ('name' in record) {
            record.name = name;
        } else if ('tag' in record) {
            record.tag = name;
        }
    }
}

function defaultIsSame(a: unknown, b: unknown): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
}

export function addProxyWithDedup<T>(
    collection: T[],
    proxy: T | null | undefined,
    {
        getName = defaultGetName,
        setName = defaultSetName,
        isSame = defaultIsSame
    }: {
        getName?: (item: T) => unknown;
        setName?: (item: T, name: string) => T | void;
        isSame?: (a: T, b: T) => boolean;
    } = {}
): T | undefined {
    if (!proxy) return;
    if (!Array.isArray(collection)) {
        throw new Error('addProxyWithDedup expects the target collection to be an array');
    }

    let candidate = proxy as T;
    const targetName = String(getName(candidate) || '');
    const existing = collection.find(item => isSame(item, candidate));
    if (existing) return existing;

    const usedNames = new Set<string>(collection.map(item => String(getName(item) || '')));
    if (usedNames.has(targetName) && typeof setName === 'function' && targetName) {
        let suffix = 2;
        while (usedNames.has(`${targetName} ${suffix}`)) suffix += 1;
        const updated = setName(candidate, `${targetName} ${suffix}`);
        if (typeof updated !== 'undefined') {
            candidate = updated;
        }
    }

    collection.push(candidate);
    return candidate;
}
