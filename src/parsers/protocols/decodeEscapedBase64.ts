export function decodeEscapedBase64(text: string): string {
    const normalized = decodeURIComponent(text).replace(/-/g, '+').replace(/_/g, '/');
    if (!normalized || /[^A-Za-z0-9+/=]/.test(normalized)) throw new Error('Invalid Base64 share-link payload');
    return atob(normalized + '='.repeat((4 - normalized.length % 4) % 4));
}
