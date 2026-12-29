/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */
import type { Child } from 'hono/jsx';
import { HangarLogo } from './logo.js';

export { HangarLogo };

const I = (paths: string) => (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{paths}</svg>
);

export const ICONS = {
    grid: I('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>'),
    db: I('<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>'),
    send: I('<path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4Z"/>'),
    layers: I('<path d="m12 2 9 5-9 5-9-5Z"/><path d="m3 12 9 5 9-5"/><path d="m3 17 9 5 9-5"/>'),
    history: I('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>'),
    gear: I('<circle cx="12" cy="12" r="3.2"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1"/>'),
    logout: I('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>'),
    globe: I('<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a15 15 0 0 1 0 18"/><path d="M12 3a15 15 0 0 0 0 18"/>'),
    server: I('<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>'),
    laptop: I('<rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M2 19h20"/>'),
    phone: I('<rect x="7" y="2" width="10" height="20" rx="2.5"/><path d="M11 18.5h2"/>'),
    network: I('<circle cx="12" cy="5" r="2.5"/><circle cx="5" cy="19" r="2.5"/><circle cx="19" cy="19" r="2.5"/><path d="m10.5 7 -3.6 9.4M13.5 7l3.6 9.4M7.5 19h9"/>'),
    plus: I('<path d="M12 5v14M5 12h14"/>'),
    x: I('<path d="M18 6 6 18M6 6l12 12"/>'),
    search: I('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>'),
    refresh: I('<path d="M21 12a9 9 0 1 1-2.6-6.3"/><path d="M21 3v6h-6"/>'),
    alert: I('<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4M12 17h.01"/>'),
    check: I('<path d="M20 6 9 17l-5-5"/>'),
    chevR: I('<path d="m9 18 6-6-6-6"/>'),
    chevL: I('<path d="m15 18-6-6 6-6"/>'),
    arrowL: I('<path d="M19 12H5"/><path d="m12 19-7-7 7-7"/>'),
    copy: I('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'),
    eye: I('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>'),
    pen: I('<path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/>'),
    trash: I('<path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/>'),
    menu: I('<path d="M4 6h16M4 12h16M4 18h16"/>'),
    zap: I('<path d="M13 2 3 14h7l-1 8 10-12h-7Z"/>'),
    shield: I('<path d="M12 22s8-3.6 8-10V5l-8-3-8 3v7c0 6.4 8 10 8 10Z"/>'),
    clock: I('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
};

const NAV: Array<{ href: string; key: string; label: string; icon: typeof ICONS.grid }> = [
    { href: '/admin', key: 'overview', label: '总览', icon: ICONS.grid },
    { href: '/admin/sources', key: 'sources', label: '订阅源', icon: ICONS.db },
    { href: '/admin/outputs', key: 'outputs', label: '订阅出口', icon: ICONS.send },
    { href: '/admin/templates', key: 'templates', label: '策略模板', icon: ICONS.layers },
    { href: '/admin/pulls', key: 'pulls', label: '拉取记录', icon: ICONS.history },
];

export function Shell(props: { title: string; active: string; bare?: boolean; children: Child }) {
    if (props.bare) {
        return (
            <html lang="zh-CN">
                <head>
                    <meta charset="utf-8" />
                    <meta name="viewport" content="width=device-width, initial-scale=1" />
                    <title>{props.title} · Hangar</title>
                    <link rel="icon" href="/favicon.svg" />
                    <link rel="stylesheet" href="/hangar.css" />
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
                <link rel="stylesheet" href="/hangar.css" />
            </head>
            <body>
                <div id="modalRoot"></div>
                <div id="drawerRoot"></div>
                <div class="toast-wrap" id="toastWrap"></div>
                <div class="topbar">
                    <button type="button" class="x-btn" id="menuBtn" aria-label="打开导航">{ICONS.menu}</button>
                    <a class="brand" href="/admin"><HangarLogo />Hangar</a>
                    <span class="spacer"></span>
                </div>
                <div class="shell">
                    <aside class="side" id="sideNav">
                        <a class="brand" href="/admin"><HangarLogo />Hangar</a>
                        <nav class="nav">
                            {NAV.map(item => (
                                <a class={props.active === item.key ? 'on' : ''} href={item.href}>{item.icon}<span>{item.label}</span></a>
                            ))}
                        </nav>
                        <div class="side-foot">
                            <a href="/admin/settings" class={props.active === 'settings' ? 'on' : ''} style={props.active === 'settings' ? 'background:var(--dark);color:#fff' : ''}>{ICONS.gear}<span>设置</span></a>
                            <button type="button" class="logout-btn">{ICONS.logout}<span>退出登录</span></button>
                        </div>
                    </aside>
                    <main class="main">{props.children}</main>
                </div>
                <script dangerouslySetInnerHTML={{ __html: `
document.querySelectorAll('.logout-btn').forEach(b=>b.addEventListener('click',async()=>{await fetch('/admin/api/session',{method:'DELETE'});location.href='/login'}));
const mb=document.getElementById('menuBtn'),sn=document.getElementById('sideNav');
if(mb&&sn){mb.addEventListener('click',()=>{sn.classList.toggle('open');const s=document.querySelector('.scrim');if(s)s.remove();if(sn.classList.contains('open')){const sc=document.createElement('div');sc.className='scrim';sc.onclick=()=>{sn.classList.remove('open');sc.remove()};document.body.appendChild(sc)}})}
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&sn){sn.classList.remove('open');const s=document.querySelector('.scrim');if(s)s.remove()}});
`}} />
            </body>
        </html>
    );
}
