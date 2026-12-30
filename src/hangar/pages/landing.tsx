/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */
import { HangarLogo } from '../ui/logo.js';

export function renderLandingPage() {
    return (
        <html lang="zh-CN">
            <head>
                <meta charset="utf-8" />
                <meta name="viewport" content="width=device-width, initial-scale=1" />
                <title>Hangar</title>
                <link rel="icon" href="/favicon.svg" />
                <link rel="stylesheet" href="/hangar.css" />
            </head>
            <body>
                <main class="landing">
                    <div>
                        <div style="display:flex;justify-content:center"><HangarLogo /></div>
                        <h1>Hangar</h1>
                        <p style="color:var(--muted);font-size:17px;margin:0">多个机场和自建节点，汇成你自己的订阅链接。</p>
                        <p style="margin-top:26px"><a class="btn primary" href="/login" style="padding:11px 22px;font-size:15px">进入管理台</a></p>
                        <p style="color:var(--muted);font-size:12px;margin-top:36px">MIT 许可 · 基于 Sublink Worker 构建</p>
                    </div>
                </main>
            </body>
        </html>
    );
}
