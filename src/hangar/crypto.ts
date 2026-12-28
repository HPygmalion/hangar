const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
    const padded = value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (value.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
    const data: Uint8Array<ArrayBuffer> = typeof input === 'string' ? encoder.encode(input) : Uint8Array.from(input);
    const digest = await crypto.subtle.digest('SHA-256', data);
    return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export function timingSafeEqual(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
    return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function hmacHex(secret: string, message: string): Promise<string> {
    const key = await importHmacKey(secret);
    const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
    return [...new Uint8Array(signature)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export function randomToken(prefix: string, bytes = 32): string {
    return `${prefix}${toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)))}`;
}

export function randomId(): string {
    return crypto.randomUUID();
}

export class CryptoBox {
    private readonly currentKey: string;
    private readonly previousKey: string | null;

    constructor(currentKey: string, previousKey?: string | null) {
        if (!currentKey) throw new Error('ENCRYPTION_KEY is required');
        this.currentKey = currentKey;
        this.previousKey = previousKey ?? null;
    }

    private async keyId(secret: string): Promise<string> {
        return (await sha256Hex(secret)).slice(0, 12);
    }

    private async importKey(secret: string): Promise<CryptoKey> {
        // Derive a fixed 32-byte AES key so any sufficiently strong secret
        // string (hex-encoded or passphrase) works as an ENCRYPTION_KEY.
        const digest = await crypto.subtle.digest('SHA-256', encoder.encode(secret));
        const material = await crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
        return material;
    }

    async encrypt(plaintext: string, aad: string): Promise<string> {
        const secret = this.currentKey;
        const key = await this.importKey(secret);
        const keyId = await this.keyId(secret);
        const iv: Uint8Array<ArrayBuffer> = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
        const cipher = await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv: iv as BufferSource, additionalData: encoder.encode(aad) as BufferSource },
            key,
            encoder.encode(plaintext)
        );
        return `v1:${keyId}:${toBase64Url(iv)}:${toBase64Url(new Uint8Array(cipher))}`;
    }

    async decrypt(payload: string, aad: string): Promise<string> {
        const parts = payload.split(':');
        if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Invalid encrypted payload');
        const [, keyId, ivPart, cipherPart] = parts as [string, string, string, string];
        const candidates = [this.currentKey, ...(this.previousKey ? [this.previousKey] : [])];
        let secret: string | undefined;
        for (const candidate of candidates) {
            if ((await this.keyId(candidate)) === keyId) { secret = candidate; break; }
        }
        if (!secret) throw new Error(`Unknown encryption key id: ${keyId}`);
        const key = await this.importKey(secret);
        const plain = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: fromBase64Url(ivPart), additionalData: encoder.encode(aad) },
            key,
            fromBase64Url(cipherPart)
        );
        return decoder.decode(plain);
    }
}

export function redactSecrets(text: string): string {
    return text
        .replace(/(https?:\/\/[^/\s:@]+:)[^@\s]+@/gi, '$1***@')
        .replace(/\b(?:hgr_[A-Za-z0-9_-]+|gho_[A-Za-z0-9]+|sk-[A-Za-z0-9_-]+)\b/g, '***')
        .replace(/((?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*)\S+/gi, '$1***');
}
