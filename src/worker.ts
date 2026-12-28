import type { ExecutionContext } from 'hono';
import { createApp } from './app/createApp.jsx';
import { createHangarApp } from './hangar/app.js';
import { CryptoBox } from './hangar/crypto.js';
import { runScheduledRefresh } from './hangar/refresh.js';
import { ensureSeedTemplates } from './hangar/store.js';
import { createCloudflareRuntime } from './runtime/cloudflare.js';
import type { CloudflareBindings } from './types/index.js';
import type { HangarEnv } from './hangar/types.js';

let honoApp: ReturnType<typeof createApp> | undefined;
let hangarApp: ReturnType<typeof createHangarApp> | undefined;

function getApp(env: CloudflareBindings) {
    if (!honoApp) {
        const runtime = createCloudflareRuntime(env);
        honoApp = createApp(runtime);
    }
    return honoApp;
}

function getHangarApp() {
    if (!hangarApp) hangarApp = createHangarApp();
    return hangarApp;
}

interface ScheduledEventLike {
    scheduledTime: number;
    cron: string;
}

export default {
    fetch(request: Request, env: CloudflareBindings, ctx: ExecutionContext) {
        const hangarEnv = env as unknown as HangarEnv;
        if (hangarEnv.DB) {
            return getHangarApp().fetch(request, hangarEnv as Record<string, unknown>, ctx);
        }
        const app = getApp(env);
        return app.fetch(request, env as unknown as Record<string, unknown>, ctx);
    },

    async scheduled(_event: ScheduledEventLike, env: HangarEnv, ctx: ExecutionContext) {
        if (!env.DB || !env.ENCRYPTION_KEY) return;
        const work = (async () => {
            await ensureSeedTemplates(env.DB!);
            const cryptoBox = new CryptoBox(String(env.ENCRYPTION_KEY), env.ENCRYPTION_KEY_PREV ?? null);
            await runScheduledRefresh(env.DB!, cryptoBox);
        })();
        ctx.waitUntil(work);
        await work;
    }
};
