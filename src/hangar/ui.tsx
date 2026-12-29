/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */
import type { Child } from 'hono/jsx';

const CSS = `
:root{--bg:#ECEEEF;--card:#FFFFFF;--head:#F6F7F8;--line:#D5DADD;--edge:#AEB6BB;--dark:#2A3137;--dark2:#363F46;--yellow:#F8C800;--ink:#1A2127;--sub:#56616A;--ok:#1C6B4F;--warn:#7A4F00;--err:#B42E1C;--focus:#1F6FB5}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei","Segoe UI",Roboto,sans-serif;font-size:14px;line-height:1.55}
a{color:var(--ink)}a:hover{color:#000}button:hover,a:hover{filter:brightness(.96)}:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
.shell{display:flex;min-height:100vh}.side{width:208px;flex:0 0 208px;background:var(--card);border-right:1px solid var(--line);padding:18px 14px;display:flex;flex-direction:column;gap:4px}
.logo{display:flex;align-items:center;gap:9px;font-weight:700;font-size:18px;margin:2px 6px 18px;text-decoration:none}
.nav a{display:block;padding:8px 10px;border-radius:6px;text-decoration:none;color:var(--ink)}.nav a.on{background:var(--dark);color:#fff}.nav a:hover{background:var(--head)}.side .foot{margin-top:auto;color:var(--sub);font-size:12px}
.main{flex:1;padding:26px 30px;max-width:1180px}.main h1{font-size:24px;margin:0 0 6px}.lead{color:var(--sub);margin:0 0 20px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px 18px;margin-bottom:14px}
.dark{background:var(--dark);color:#ECEEEF;border-color:var(--dark)}.dark .sub{color:#C9D0D4}
table.t{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
table.t th{background:var(--head);text-align:left;font-weight:600;padding:9px 12px;border-bottom:1px solid var(--line);font-size:13px}
table.t td{padding:9px 12px;border-bottom:1px solid var(--line);vertical-align:top}table.t tr:last-child td{border-bottom:none}
.btn{display:inline-block;background:var(--dark);color:#fff;border:0;border-radius:6px;padding:8px 14px;font-size:14px;cursor:pointer;text-decoration:none;white-space:nowrap}
.btn.yellow{background:var(--yellow);color:var(--ink);font-weight:700}.btn.ghost{background:transparent;color:var(--ink);border:1px solid var(--edge)}.btn.danger{background:var(--err);color:#fff}.btn.small{padding:4px 10px;font-size:13px}
input,select,textarea{width:100%;padding:8px 10px;border:1px solid var(--edge);border-radius:6px;font:inherit;background:#fff;color:var(--ink)}
label{display:block;font-size:13px;color:var(--sub);margin:10px 0 4px}.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}.row>*{flex:1}
.badge{display:inline-block;background:#DDE2E5;border-radius:4px;padding:1px 6px;font-size:12px;font-weight:700;margin-right:4px}
.ok{color:var(--ok);font-weight:700}.warn{color:var(--warn);font-weight:700}.err{color:var(--err);font-weight:700}.sub{color:var(--sub)}
.num{font-variant-numeric:tabular-nums}.stopbar{height:10px;background:var(--yellow);border-radius:3px;margin:8px 0}
pre.code{background:var(--dark);color:#ECEEEF;padding:14px;border-radius:8px;overflow:auto;max-height:420px;font-size:12px;line-height:1.5}
.mono{font-family:ui-monospace,Menlo,monospace;word-break:break-all}.grid2{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.tabs{display:flex;gap:8px;margin-bottom:14px}.tabs a{padding:6px 12px;border:1px solid var(--edge);border-radius:6px;text-decoration:none;background:var(--card)}.tabs a.on{background:var(--dark);color:#fff;border-color:var(--dark)}
.step{display:none}.step.on{display:block}.stepdots{display:flex;gap:8px;margin-bottom:14px}.stepdots span{padding:5px 12px;border-radius:99px;border:1px solid var(--edge);background:var(--card)}.stepdots span.on{background:var(--dark);color:#fff}
@media(max-width:760px){.shell{flex-direction:column}.side{width:auto;flex:none;flex-direction:row;flex-wrap:wrap;align-items:center;padding:10px 12px}.logo{margin:0 8px 0 0}.nav{display:flex;flex-wrap:wrap;gap:4px}.nav a{padding:6px 9px}.side .foot{margin:0 0 0 auto}.main{padding:16px 12px;min-width:0}.main h1{font-size:21px}.grid2{grid-template-columns:1fr}table.t{display:block;overflow-x:auto;white-space:nowrap}table.t td,table.t th{white-space:nowrap}.row>*{min-width:140px}pre.code{max-width:100%}}
`;

export function HangarLogo() {
    return (
        <img src="/hangar-icon.svg" width="28" height="28" alt="" />
    );
}

export function Shell(props: { title: string; active: string; bare?: boolean; children: Child }) {
    const item = (href: string, key: string, label: string) => (
        <a class={props.active === key ? 'on' : ''} href={href}>{label}</a>
    );
    if (props.bare) {
        return (
            <html lang="zh-CN">
                <head>
                    <meta charset="utf-8" />
                    <meta name="viewport" content="width=device-width, initial-scale=1" />
                    <title>{props.title} · Hangar</title>
                    <link rel="icon" href="/favicon.svg" />
                    <style dangerouslySetInnerHTML={{ __html: CSS }} />
                </head>
                <body>{props.children}</body>
            </html>
        );
    }
    return (
        <html lang="zh-CN">
            <head>
                <meta charset="utf-8" />
                <meta name="viewport" content="width=device-width, initial-scale=1" />
                <title>{props.title} · Hangar</title>
                <link rel="icon" href="/favicon.svg" />
                <style dangerouslySetInnerHTML={{ __html: CSS }} />
            </head>
            <body>
                <div class="shell">
                    <aside class="side">
                        <a class="logo" href="/admin"><HangarLogo />Hangar</a>
                        <nav class="nav">
                            {item('/admin', 'overview', '总览')}
                            {item('/admin/sources', 'sources', '订阅源')}
                            {item('/admin/templates', 'templates', '策略模板')}
                            {item('/admin/outputs', 'outputs', '订阅出口')}
                            {item('/admin/pulls', 'pulls', '拉取记录')}
                        </nav>
                        <div class="foot">
                            <button class="btn ghost small logout-btn" type="button">退出登录</button>
                        </div>
                    </aside>
                    <main class="main">{props.children}</main>
                </div>
                <script dangerouslySetInnerHTML={{ __html: `document.querySelectorAll('.logout-btn').forEach(b=>b.addEventListener('click',async()=>{await fetch('/admin/api/session',{method:'DELETE'});location.href='/login'}))`}} />
            </body>
        </html>
    );
}

export function CountryBadge(props: { code: string }) {
    return <span class="badge">{props.code}</span>;
}

export const CLIENT_SCRIPT = `
async function api(path,opts={}){const r=await fetch(path,{headers:{'Content-Type':'application/json',...(opts.headers||{})},...opts});const t=await r.text();let j=null;try{j=JSON.parse(t)}catch{j={error:t}}if(!r.ok)throw new Error(j.error||('HTTP '+r.status));return j}
function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
`;
