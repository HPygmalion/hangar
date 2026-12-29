// Decode only an isolated URI payload. Decoding the whole link would turn
// escaped passwords, query values or tag text into URI delimiters.
export function decodeEscapedBase64(value: string): string {
    const base64 = decodeURIComponent(value).replace(/-/g, '+').replace(/_/g, '/');
    if (!base64 || /[^A-Za-z0-9+/=]/.test(base64)) {
        throw new Error('Invalid Base64 share-link payload');
    }
    return atob(base64);
}
