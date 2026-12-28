import http, { type IncomingMessage, type Server, type ServerResponse } from 'http';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import type { RuntimeLogger } from '../types/index.js';

interface FetchableApp {
    fetch(request: Request): Response | Promise<Response>;
}

export function startNodeHttpServer(
    app: FetchableApp,
    { port = 8787, logger = console }: { port?: number; logger?: RuntimeLogger } = {}
): Server {
    const server = http.createServer(async (req, res) => {
        try {
            const request = toRequest(req);
            const response = await app.fetch(request);
            await sendResponse(res, response);
        } catch (error) {
            logger.error?.('Node server error', error);
            res.statusCode = 500;
            res.end('Internal Server Error');
        }
    });

    server.listen(port, () => {
        logger.info?.(`Sublink worker running on http://0.0.0.0:${port}`);
    });

    return server;
}

function toRequest(req: IncomingMessage): Request {
    const forwardedProto = req.headers['x-forwarded-proto'];
    const protocol = (Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto) || 'http';
    const host = req.headers.host || 'localhost';
    const url = `${protocol}://${host}${req.url ?? ''}`;
    const method = req.method || 'GET';
    const headers = new Headers();

    for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
            value.forEach(v => headers.append(key, v));
        } else {
            headers.set(key, value);
        }
    }

    if (method === 'GET' || method === 'HEAD') {
        return new Request(url, { method, headers });
    }

    const body = Readable.toWeb(req) as unknown as BodyInit;
    return new Request(url, {
        method,
        headers,
        body,
        duplex: 'half'
    } as RequestInit & { duplex: 'half' });
}

async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
    res.statusCode = response.status;
    response.headers.forEach((value: string, key: string) => {
        if (key.toLowerCase() === 'set-cookie') {
            const existing = res.getHeader('Set-Cookie');
            const cookies = Array.isArray(existing)
                ? existing.map(String)
                : existing !== undefined ? [String(existing)] : [];
            const nextValues = Array.isArray(value) ? value : [value];
            res.setHeader('Set-Cookie', [...cookies, ...nextValues]);
        } else {
            res.setHeader(key, value);
        }
    });

    if (!response.body) {
        res.end();
        return;
    }

    const readable = Readable.fromWeb(response.body as any);
    try {
        await pipeline(readable, res);
    } catch (error) {
        res.destroy(error instanceof Error ? error : undefined);
        throw error;
    }
}
