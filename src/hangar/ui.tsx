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
.page-head{display:flex;flex-wrap:wrap;gap:16px;align-items:flex-end;justify-content:space-between;margin-bottom:18px}.page-head h1{font-size:28px;letter-spacing:-.01em;margin:0}.page-head .lead{margin:4px 0 0;max-width:46em}.page-actions{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.flow-desktop{background:var(--dark);color:#fff;border-radius:10px;padding:18px 22px 14px;overflow-x:auto;margin-bottom:16px}.flow-inner{min-width:840px;display:flex;flex-direction:column;gap:12px}.flow-heads{display:grid;grid-template-columns:minmax(210px,250fr) minmax(240px,400fr) minmax(240px,320fr);font-weight:600;font-size:13px;color:#DDE2E5}.flow-grid{display:grid;grid-template-columns:minmax(210px,250fr) minmax(240px,400fr) minmax(240px,320fr);align-items:start}.flow-col{display:flex;flex-direction:column;gap:16px}.flow-out-col{gap:24px}.flow-src{height:72px;box-sizing:border-box;padding:0 16px;border:1px solid #59646C;border-radius:6px;background:var(--dark2);color:#fff;font:inherit;text-align:left;cursor:pointer;display:flex;flex-direction:column;justify-content:center;gap:2px}.flow-src strong{font-size:16px}.flow-src span{font-size:13px;color:#C9D0D4}.flow-src.active{border-color:var(--yellow);box-shadow:inset 0 0 0 1px var(--yellow)}.flow-src.dim{opacity:.45}.flow-center{position:relative;min-height:220px}.flow-center svg{position:absolute;inset:0;width:100%;height:100%}.flow-path{transition:opacity .15s}.flow-path.dim{opacity:.14}.flow-stop-mark{transition:opacity .15s}.flow-stop-mark.dim{opacity:.14}.flow-out{height:96px;box-sizing:border-box;padding:0 18px;border:1px solid var(--yellow);border-radius:6px;background:var(--yellow);color:var(--ink);text-decoration:none;display:flex;align-items:center;justify-content:space-between;gap:12px;transition:opacity .15s}.flow-out:hover{filter:brightness(.97)}.flow-out strong{font-size:18px;font-weight:700}.flow-out .flow-meta{font-size:13px}.flow-out .flow-count{font-size:34px;line-height:1;font-weight:700;font-variant-numeric:tabular-nums}.flow-out.stopped{background:var(--dark2);color:#fff;border:1px dashed #C9D0D4}.flow-out.stopped .flow-meta{color:#FFB4A6}.flow-out.privacy{background:#fff;border-color:#D5DADD}.flow-out.dim{opacity:.25}.flow-out.highlight{outline:2px solid #fff;outline-offset:2px}.flow-hint{margin:0;color:#DDE2E5;font-size:13px}.flow-mobile{display:none;background:var(--dark);color:#fff;border-radius:10px;padding:16px 18px 8px;margin-bottom:16px}.flow-mobile h2{margin:0 0 8px;font-size:17px}.flow-mobile-out{display:block;padding:14px 0;border-top:1px solid #4A545B;color:#fff;text-decoration:none}.flow-mobile-out .top{display:flex;align-items:center;justify-content:space-between;gap:16px}.flow-mobile-out .name{font-size:17px;font-weight:700}.flow-mobile-out .meta{font-size:13px;color:#DDE2E5}.flow-mobile-out .count{font-size:32px;font-weight:700;line-height:1;color:var(--yellow)}.flow-mobile-out.stopped .count{color:#FFB4A6}.flow-mobile-out.stopped .meta{color:#FFB4A6}.flow-chips{display:flex;gap:3px;margin-top:10px;border-radius:3px;overflow:hidden}.flow-chip{flex:1 1 0;min-width:0;padding:4px 8px;background:var(--yellow);color:var(--ink);font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.flow-mobile-out.stopped .flow-chip{background:#4A545B;color:#fff}
.out-list{background:var(--card);border:1px solid var(--line);border-radius:10px;overflow-x:auto}.out-inner{min-width:860px}.out-head,.out-row{display:grid;grid-template-columns:minmax(200px,2.2fr) minmax(96px,1fr) minmax(64px,.7fr) minmax(150px,1.5fr) minmax(110px,1fr) 150px;gap:20px;align-items:center;padding:0 24px}.out-head{padding-top:12px;padding-bottom:12px;font-size:13px;font-weight:600;color:var(--sub);border-bottom:1px solid var(--line)}.out-item{border-bottom:1px solid var(--line)}.out-item:last-child{border-bottom:none}.out-item.open{background:var(--head)}.out-row{min-height:76px;padding-top:12px;padding-bottom:12px}.out-name h2{margin:0;font-size:17px;line-height:1.4}.out-name .sub{font-size:13px}.out-status{font-weight:600}.out-status.ok{color:var(--ok)}.out-status.warn{color:var(--warn)}.out-status.err{color:var(--err)}.out-count{font-size:20px;font-weight:700;font-variant-numeric:tabular-nums}.out-quota .bar{height:6px;border-radius:3px;background:#DDE2E5;margin-top:6px;overflow:hidden}.out-quota .bar span{display:block;height:100%;border-radius:3px;background:var(--ink)}.out-quota .bar.danger span{background:var(--err)}.out-row-actions{display:flex;gap:18px;justify-content:flex-end;align-items:center}.link-btn{display:inline-flex;align-items:center;min-height:40px;padding:0;border:0;background:none;color:var(--ink);font:inherit;font-weight:600;text-decoration:underline;text-underline-offset:4px;text-decoration-color:#8C969D;cursor:pointer;white-space:nowrap}.link-btn.danger{color:var(--err)}.out-detail{display:none;padding:2px 24px 20px}.out-item.open .out-detail{display:block}.out-warning{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 16px;border:1px solid #E3B4AB;border-radius:6px;background:#fff;margin-bottom:16px;flex-wrap:wrap}.out-detail dl{margin:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:16px}.out-detail dt{color:var(--sub);font-size:13px}.out-detail dd{margin:2px 0 0;font-weight:600;word-break:break-word}.out-detail-actions{display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin-top:14px}.out-detail-actions .spacer{flex:1}
.seg-tabs{display:flex;gap:24px;border-bottom:1px solid #C5CCD0;margin:0 0 18px}.seg-tab{min-height:40px;padding:0;border:0;background:none;color:var(--ink);font:inherit;font-weight:500;cursor:pointer;border-bottom:3px solid transparent}.seg-tab.on{font-weight:700;border-bottom-color:var(--ink)}.seg-panel{display:none}.seg-panel.on{display:block}
.rules-layout{display:flex;flex-wrap:wrap;gap:20px;align-items:flex-start}.rules-edit{flex:1 1 380px;min-width:0}.rules-result{flex:1.25 1 480px;min-width:0;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}.rules-result-head{background:var(--dark);color:#fff;padding:14px 20px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}.rules-result-head h2{margin:0;font-size:17px}.rules-result-head .sub{color:#DDE2E5}.rules-table{max-height:440px;overflow:auto}.rules-row{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0;border-bottom:1px solid var(--line)}.rules-row span{padding:9px 16px;font-size:13px}.rules-row .raw{color:var(--sub);padding-left:20px}.rules-row .out{font-weight:600}.rules-row .gone{color:var(--err)}.rules-impact{padding:14px 20px;background:var(--head);border-top:1px solid var(--line);font-size:13px}.rules-affected{margin-top:8px}.rule-item{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 14px;margin-bottom:10px}
.tpl-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr));gap:12px;margin-bottom:16px}.tpl-card{box-sizing:border-box;padding:14px 18px;border:2px solid #fff;border-radius:8px;background:var(--card);color:var(--ink);font:inherit;text-align:left;cursor:pointer}.tpl-card.on{border-color:var(--ink)}.tpl-card strong{display:block;font-size:16px}.tpl-card span{color:var(--sub);font-size:13px}.tpl-layout{display:flex;flex-wrap:wrap;gap:20px;align-items:flex-start}.tpl-edit{flex:1.25 1 480px;min-width:0}.tpl-preview{flex:1 1 340px;min-width:0;background:var(--dark);color:#fff;border-radius:10px;padding:22px}.tpl-preview h2{margin:0 0 4px;font-size:17px}.tpl-preview .sub{color:#DDE2E5}.tpl-preview-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:9px 0;border-top:1px solid #4A545B}.tpl-preview-row span:last-child{color:#DDE2E5;font-size:13px;text-align:right}
.auth-split{min-height:100vh;display:flex;flex-wrap:wrap;background:var(--bg)}.auth-visual{flex:1.3 1 460px;min-height:280px;background:var(--dark);color:#fff;position:relative;overflow:hidden;padding:44px;display:flex;align-items:flex-end}.auth-visual p{position:relative;margin:0;font-size:32px;line-height:1.35;font-weight:700;max-width:12em}.auth-visual svg{position:absolute;inset:0;width:100%;height:100%}.auth-form{flex:1 1 420px;display:flex;align-items:center;justify-content:center;padding:28px}.auth-card{width:100%;max-width:400px}
@media(max-width:760px){.shell{flex-direction:column}.side{width:auto;flex:none;flex-direction:row;flex-wrap:wrap;align-items:center;padding:10px 12px;gap:6px}.logo{margin:0 8px 0 0}.nav{display:flex;flex-wrap:wrap;gap:4px}.nav a{padding:7px 9px;font-size:13px}.side .foot{margin:0 0 0 auto}.main{padding:16px 12px;min-width:0}.main h1{font-size:23px}.page-head h1{font-size:24px}.grid2{grid-template-columns:1fr}table.t{display:block;overflow-x:auto;white-space:nowrap}table.t td,table.t th{white-space:nowrap}.row>*{min-width:140px}pre.code{max-width:100%}.flow-desktop{display:none}.flow-mobile{display:block}.out-list{overflow-x:visible}.out-inner{min-width:0}.out-head{display:none}.out-row{grid-template-columns:1fr auto;row-gap:8px;padding:12px 16px;min-height:0}.out-row .out-name{grid-column:1/3}.out-row .out-status{grid-column:1/2}.out-row .out-count{grid-column:2/3;justify-self:end}.out-row .out-quota{grid-column:1/3}.out-row .out-last{grid-column:1/2;font-size:13px}.out-row .out-row-actions{grid-column:2/3;justify-self:end;gap:12px}.out-detail{padding:0 16px 16px}.auth-visual{padding:28px;min-height:200px}.auth-visual p{font-size:25px}}
.src-mobile{display:none}.src-card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px;margin-bottom:10px}.src-card-head{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;align-items:flex-start}.src-actions{display:flex;flex-wrap:wrap;gap:6px}.src-meta{display:grid;grid-template-columns:1fr 1fr;gap:6px 12px;margin-top:10px;font-size:13px}
@media(max-width:760px){table.src-desktop{display:none}.src-mobile{display:block}.src-card-head{flex-wrap:wrap}}
.rebind-list{margin:2px 0 0;max-width:100%}.rebind-title{font-size:13px;color:var(--sub);margin-bottom:4px}
.rebind-item{display:flex;flex-wrap:wrap;align-items:center;gap:6px;max-width:100%;margin:4px 0}
.rebind-info{flex:1 1 150px;min-width:0;font-size:13px;color:var(--sub);overflow-wrap:anywhere;word-break:break-word;line-height:1.4}
.pin-rebind{flex:0 0 auto;text-align:center}.pin-stale-meta{overflow-wrap:anywhere;word-break:break-word}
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
