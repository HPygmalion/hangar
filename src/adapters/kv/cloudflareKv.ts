import type { CloudflareKVNamespace, KeyValueStore, KvPutOptions } from '../../types/index.js';

export class CloudflareKVAdapter implements KeyValueStore {
    binding: CloudflareKVNamespace;

    constructor(binding: CloudflareKVNamespace) {
        this.binding = binding;
    }

    async get(key: string) {
        return this.binding.get(key);
    }

    async put(key: string, value: string, options: KvPutOptions = {}) {
        return this.binding.put(key, value, options);
    }

    async delete(key: string) {
        return this.binding.delete(key);
    }
}
