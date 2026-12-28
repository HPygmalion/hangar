declare module 'esbuild-register/dist/node' {
    export interface RegisterOptions {
        extensions?: string[];
        jsx?: 'automatic' | 'transform';
        target?: string;
        supported?: Record<string, boolean>;
    }

    export function register(options?: RegisterOptions): void;
}

declare module 'cloudflare:test' {
    export const env: Record<string, unknown>;
    export const SELF: { fetch(request: Request): Promise<Response> };
}

declare global {
    interface Window {
        formData: () => any;
        APP_TRANSLATIONS: any;
        PREDEFINED_RULE_SETS: any;
        APP_LANG: string;
        jsyaml?: {
            load(content: string): unknown;
        };
    }
}

export {};
