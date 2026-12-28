import type { ExecutionContext } from 'hono';
import { createApp } from './app/createApp.jsx';
import { createCloudflareRuntime } from './runtime/cloudflare.js';
import type { CloudflareBindings } from './types/index.js';

let honoApp: ReturnType<typeof createApp> | undefined;

function getApp(env: CloudflareBindings) {
    if (!honoApp) {
        const runtime = createCloudflareRuntime(env);
        honoApp = createApp(runtime);
    }
    return honoApp;
}

export default {
    fetch(request: Request, env: CloudflareBindings, ctx: ExecutionContext) {
        const app = getApp(env);
        return app.fetch(request, env as unknown as Record<string, unknown>, ctx);
    }
};
