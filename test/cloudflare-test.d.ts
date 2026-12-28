declare module 'cloudflare:test' {
    export const env: Record<string, unknown>;
    export const SELF: { fetch(request: Request): Promise<Response> };
}
