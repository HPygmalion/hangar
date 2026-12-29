import type { ExecutionContext } from 'hono';
import { createHangarApp } from './hangar/app.js';
import { CryptoBox } from './hangar/crypto.js';
import { runScheduledRefresh } from './hangar/refresh.js';
import { ensureSeedTemplates } from './hangar/store.js';
import type { HangarEnv } from './hangar/types.js';

let hangarApp: ReturnType<typeof createHangarApp> | undefined;

function getHangarApp() {
    if (!hangarApp) hangarApp = createHangarApp();
    return hangarApp;
}

interface ScheduledEventLike {
    scheduledTime: number;
    cron: string;
}

export default {
    fetch(request: Request, env: HangarEnv, ctx: ExecutionContext) {
        return getHangarApp().fetch(request, env as unknown as Record<string, unknown>, ctx);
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
