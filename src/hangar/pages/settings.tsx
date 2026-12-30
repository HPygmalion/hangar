/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */
import { Shell, ICONS } from '../ui/shell.js';
import { CLIENT_SCRIPT } from '../ui/client.js';
import { HANGAR_LIMITS } from '../../config/hangarLimits.js';
import { FORMAT_LABELS } from '../ui/format.js';
import type { Row } from '../store.js';
import type { AppSettings } from '../types.js';

export interface SettingsData {
    settings: AppSettings;
    templates: Row[];
}

const REFRESH_OPTIONS: Array<{ v: number; label: string }> = [
    { v: 0, label: '仅手动刷新' },
    { v: 60, label: '每 1 小时' },
    { v: 120, label: '每 2 小时' },
    { v: 240, label: '每 4 小时' },
    { v: 360, label: '每 6 小时' },
    { v: 720, label: '每 12 小时' },
    { v: 1440, label: '每 24 小时' },
];

export function renderSettingsPage(data: SettingsData) {
    const { settings, templates } = data;
    return (
        <Shell title="设置" active="settings">
            <div class="page-head">
                <div>
                    <h1>设置</h1>
                    <p class="lead">新建订阅源与出口时的默认值，以及当前部署的运行限制。</p>
                </div>
                <div class="page-actions"><button type="button" class="btn" id="logoutBtn2">{ICONS.logout} 退出登录</button></div>
            </div>

            <div class="set-grid">
                <div class="card"><div class="sec-head"><h2>新建时的默认值</h2></div><div class="sec-body">
                    <label class="flabel" for="setFormat">默认客户端格式</label>
                    <select id="setFormat">
                        {(Object.keys(FORMAT_LABELS) as Array<keyof typeof FORMAT_LABELS>).map(f => (
                            <option value={f} selected={settings.default_format === f}>{FORMAT_LABELS[f]}</option>
                        ))}
                    </select>
                    <label class="flabel" for="setRefresh">默认自动刷新间隔（机场订阅）</label>
                    <select id="setRefresh">
                        {REFRESH_OPTIONS.map(o => <option value={String(o.v)} selected={settings.default_refresh_minutes === o.v}>{o.label}</option>)}
                    </select>
                    <label class="flabel" for="setTemplate">默认策略模板</label>
                    <select id="setTemplate">
                        <option value="">跟随模板的默认标记</option>
                        {templates.map(t => (
                            <option value={String(t.id)} selected={settings.default_template_id === Number(t.id)}>{String(t.name)}{Number(t.is_default) === 1 ? '（默认）' : ''}</option>
                        ))}
                    </select>
                    <p class="hint">「默认策略模板」是新建出口时优先选中的模板；模板页的「默认用于新出口」标记决定未指定时的回退。</p>
                    <div class="rowflex" style="margin-top:18px;justify-content:flex-start">
                        <a class="btn small" href="/admin/templates">管理默认策略模板</a>
                        <span class="spacer"></span>
                        <button type="button" class="btn primary" id="saveSettingsBtn">保存设置</button>
                    </div>
                    <p id="setMsg" style="margin:10px 0 0"></p>
                </div></div>

                <div class="stack">
                    <div class="card"><div class="sec-head"><h2>运行信息</h2></div><div class="sec-body">
                        <div class="info-row"><span class="k">单源 / 单出口节点上限</span><span class="v num">{HANGAR_LIMITS.maxSourceNodes} 个</span></div>
                        <div class="info-row"><span class="k">单份渲染缓存上限</span><span class="v num">{HANGAR_LIMITS.maxRenderedCacheBytes.toLocaleString('en-US')} 字节</span></div>
                        <div class="info-row"><span class="k">自动刷新预算</span><span class="v num">{HANGAR_LIMITS.cronDailyRuns} 次 / 天</span></div>
                        <div class="info-row"><span class="k">拉取记录保留</span><span class="v num">90 天</span></div>
                        <div class="info-row"><span class="k">链接轮换提示期</span><span class="v num">7 天（410）</span></div>
                        <div class="info-row"><span class="k">定时任务</span><span class="v">每 {HANGAR_LIMITS.cronHeartbeatMinutes} 分钟（Cron）</span></div>
                        <p class="hint">这些限制由部署代码固定，修改需重新发布 Worker。</p>
                    </div></div>
                    <div class="card"><div class="sec-head"><h2>安全</h2></div><div class="sec-body">
                        <p class="small-text" style="margin-top:0">单管理员密码登录 · 会话 Cookie 7 天 · 登录失败限流（10 次 / 10 分钟）。忘记密码时在 Cloudflare 里重新设置 ADMIN_PASSWORD。</p>
                        <button type="button" class="btn danger" id="logoutBtn3">退出登录</button>
                    </div></div>
                </div>
            </div>

            <script dangerouslySetInnerHTML={{ __html: CLIENT_SCRIPT + `
async function doLogout(){await fetch('/admin/api/session',{method:'DELETE'});location.href='/login'}
['logoutBtn2','logoutBtn3'].forEach(id=>{const b=document.getElementById(id);if(b)b.onclick=doLogout});
document.getElementById('saveSettingsBtn').onclick=async()=>{
  const m=document.getElementById('setMsg');const btn=document.getElementById('saveSettingsBtn');
  btn.disabled=true;
  try{
    await api('/admin/api/settings',{method:'PUT',body:JSON.stringify({
      default_format:document.getElementById('setFormat').value,
      default_refresh_minutes:Number(document.getElementById('setRefresh').value||0),
      default_template_id:document.getElementById('setTemplate').value?Number(document.getElementById('setTemplate').value):null,
    })});
    m.innerHTML='<span class="ok-text">已保存</span>';toast('设置已保存');
  }catch(e){m.innerHTML='<span class="err-text">'+esc(e.message)+'</span>'}
  btn.disabled=false;
};
`}} />
        </Shell>
    );
}
