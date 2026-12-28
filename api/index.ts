import { Readable } from 'stream';
import type { IncomingMessage, ServerResponse } from 'http';
import { createVercelRuntime } from '../src/runtime/vercel.js';
import 'hono/jsx/jsx-runtime';
import { loadCreateApp } from './loadCreateApp.js';

const runtime = createVercelRuntime(process.env);
const appPromise = loadCreateApp().then((createApp) => createApp(runtime));

export const config = {
    runtime: 'nodejs'
};

export default async function handler(
    req: IncomingMessage & { body?: unknown },
    res: ServerResponse
): Promise<void> {
    try {
        const app = await appPromise;
        const request = await toRequest(req);
        const response = await app.fetch(request);
        await sendResponse(res, response);
    } catch (error) {
        console.error('Vercel handler error', error);
        if (!res.headersSent) {
            res.statusCode = 500;
        }
        res.end('Internal Server Error');
    }
}

const HOP_BY_HOP_HEADERS = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailers',
    'transfer-encoding',
    'upgrade',
    'content-length'
]);

const MAX_BODY_BYTES = 5 * 1024 * 1024;

async function toRequest(req: IncomingMessage & { body?: unknown }): Promise<Request> {
    const forwardedProto = req.headers['x-forwarded-proto'];
    const protocol = (Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto) || 'http';
    const forwardedHost = req.headers['x-forwarded-host'];
    const host = (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost) || req.headers.host || 'localhost';
    const url = `${protocol}://${host}${req.url ?? ''}`;
    const method = req.method || 'GET';
    const headers = new Headers();

    for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
        if (Array.isArray(value)) {
            for (const entry of value) {
                headers.append(key, entry);
            }
        } else {
            headers.set(key, value);
        }
    }

    if (method === 'GET' || method === 'HEAD') {
        return new Request(url, { method, headers });
    }

    const body = await resolveBody(req);
    return new Request(url, {
        method,
        headers,
        body
    });
}

async function resolveBody(req: IncomingMessage & { body?: unknown }): Promise<BodyInit | undefined> {
    if (req.body !== undefined) {
        return normalizeBody(req.body);
    }

    if (req.readableEnded || req.complete) {
        return undefined;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
        const bufferChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += bufferChunk.length;
        if (totalBytes > MAX_BODY_BYTES) {
            throw new Error(`Request body too large (>${MAX_BODY_BYTES} bytes)`);
        }
        chunks.push(bufferChunk);
    }

    if (!chunks.length) {
        return undefined;
    }
    return Buffer.concat(chunks, totalBytes);
}

function normalizeBody(body: unknown): BodyInit | undefined {
    if (body === null || body === undefined) {
        return undefined;
    }
    if (typeof body === 'string') {
        return body;
    }
    if (Buffer.isBuffer(body)) {
        return body as unknown as BodyInit;
    }
    if (body instanceof ArrayBuffer) {
        return new Uint8Array(body) as BodyInit;
    }
    if (ArrayBuffer.isView(body)) {
        return new Uint8Array(body.buffer, body.byteOffset, body.byteLength) as BodyInit;
    }
    if (typeof body === 'object') {
        return JSON.stringify(body) as string;
    }
    return String(body);
}

async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
    res.statusCode = response.status;
    response.headers.forEach((value: string, key: string) => {
        if (key.toLowerCase() === 'set-cookie') {
            const existing = res.getHeader('Set-Cookie');
            const cookies = Array.isArray(existing)
                ? existing.map(String)
                : existing !== undefined ? [String(existing)] : [];
            cookies.push(value);
            res.setHeader('Set-Cookie', cookies);
        } else {
            res.setHeader(key, value);
        }
    });

    if (!response.body) {
        res.end();
        return;
    }

    const readable = Readable.fromWeb(response.body as any);
    await new Promise<void>((resolve, reject) => {
        readable.on('error', reject);
        res.on('error', reject);
        res.on('close', () => resolve());
        readable.on('end', () => resolve());
        readable.pipe(res);
    });
}
