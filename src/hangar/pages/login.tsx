/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */
import { Shell, HangarLogo } from '../ui/shell.js';

export function renderLoginPage() {
    return (
        <Shell title="登录" active="" bare>
            <div class="auth-split">
                <section class="auth-visual" aria-hidden="true">
                    <svg viewBox="0 0 800 900" preserveAspectRatio="xMidYMax slice">
                        <path d="M110 900V560C110 380 240 260 400 260s290 120 290 300v340" fill="none" stroke="#39434d" stroke-width="64"></path>
                        <path d="M400 900V470" stroke="#F8C800" stroke-width="16"></path>
                        <path d="M400 900C400 760 250 760 250 620V560M400 900C400 760 550 760 550 620V560" fill="none" stroke="#F8C800" stroke-width="8"></path>
                    </svg>
                    <p>多个机场和自建节点，汇成你自己的订阅链接。</p>
                </section>
                <section class="auth-form">
                    <div class="auth-card">
                        <div style="display:flex;align-items:center;gap:10px"><HangarLogo /><h1 style="margin:0;font-size:24px">Hangar</h1></div>
                        <p class="muted" style="margin:6px 0 22px">管理员登录</p>
                        <label class="flabel" for="pw">管理员密码</label>
                        <input id="pw" type="password" autocomplete="current-password" />
                        <p id="msg" class="err-text" style="min-height:22px;margin:8px 0"></p>
                        <button class="btn primary" id="loginBtn" type="button" style="width:100%;justify-content:center;padding:11px">进入控制台</button>
                        <p class="muted small-text" style="margin-top:16px">忘记密码时，在 Cloudflare 里重新设置 ADMIN_PASSWORD。</p>
                    </div>
                </section>
            </div>
            <script dangerouslySetInnerHTML={{ __html: `const go=async()=>{const b=document.getElementById('loginBtn');b.disabled=true;try{const r=await fetch('/admin/api/session',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:document.getElementById('pw').value})});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||'登录失败');location.href='/admin'}catch(e){document.getElementById('msg').textContent=e.message;b.disabled=false}};document.getElementById('loginBtn').onclick=go;document.getElementById('pw').addEventListener('keydown',e=>{if(e.key==='Enter')go()});`}} />
        </Shell>
    );
}
