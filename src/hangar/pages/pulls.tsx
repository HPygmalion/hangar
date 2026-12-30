/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */
import { Shell, ICONS } from '../ui/shell.js';
import { CLIENT_SCRIPT } from '../ui/client.js';
import { fmtBytes, fmtTime } from '../ui/format.js';
import type { Row } from '../store.js';

export interface PullsData {
    pulls: Row[];
    filter: string;
    outputs: Array<{ id: number; name: string }>;
    outputFilter: string;
    hours: number;
}

const TIME_OPTIONS = [
    { v: 0, label: '全部时间' },
    { v: 1, label: '最近 1 小时' },
    { v: 24, label: '最近 24 小时' },
    { v: 168, label: '最近 7 天' },
    { v: 720, label: '最近 30 天' },
];

const TABS = [
    { key: 'all', label: '全部' },
    { key: 'ok', label: '成功' },
    { key: 'blocked', label: '被拦截' },
    { key: 'error', label: '出错' },
];

export function renderPullsPage(data: PullsData) {
    const { pulls, filter, outputs, outputFilter, hours } = data;
    const nameOf = (id: unknown) => outputs.find(o => o.id === Number(id))?.name;
    const statusTag = (s: string) =>
        s === 'ok' ? <span class="tag good">成功</span> : s === 'blocked' ? <span class="tag warning">被拦截</span> : <span class="tag bad">出错</span>;
    const hrefFor = (status: string, out: string) => `/admin/pulls?status=${status}${out && out !== 'all' ? `&output=${out}` : ''}${hours ? `&hours=${hours}` : ''}`;

    return (
        <Shell title="拉取记录" active="pulls">
            <div class="page-head">
                <div>
                    <h1>拉取记录</h1>
                    <p class="lead">保留 90 天，记录清理不影响配额计数。</p>
                </div>
            </div>

            <div class="list-tabs">
                <div class="seg" role="tablist" aria-label="按结果筛选">
                    {TABS.map(t => <a class={filter === t.key ? 'btn small black' : 'btn small'} href={hrefFor(t.key, outputFilter)} role="tab">{t.label}</a>)}
                </div>
                <span class="spacer"></span>
                <select id="pullTimeFilter" aria-label="按时间筛选" style="width:auto;max-width:170px">
                    {TIME_OPTIONS.map(o => <option value={String(o.v)} selected={hours === o.v}>{o.label}</option>)}
                </select>
                <select id="pullOutputFilter" aria-label="按出口筛选" style="width:auto;max-width:240px">
                    <option value="all" selected={outputFilter === 'all'}>全部出口</option>
                    {outputs.map(o => <option value={String(o.id)} selected={String(o.id) === outputFilter}>{o.name}</option>)}
                </select>
                <input type="search" class="searchbox" id="pullUaSearch" placeholder="搜索客户端 UA" aria-label="搜索客户端 UA" />
            </div>

            <div class="card"><div class="tbl-wrap"><table class="data">
                <thead><tr><th>时间</th><th>出口</th><th>结果</th><th>说明</th><th>缓存</th><th>大小</th><th>客户端</th></tr></thead>
                <tbody>
                    {pulls.map(p => {
                        const outName = nameOf(p.output_id);
                        const rowData = JSON.stringify({
                            ts: Number(p.ts), status: String(p.status), output_id: Number(p.output_id), output_name: outName ?? null,
                            public_msg: p.public_msg ? String(p.public_msg) : '', internal_reason: p.internal_reason ? String(p.internal_reason) : '',
                            cache_path: String(p.cache_path ?? 'none'), bytes: Number(p.bytes ?? 0), ua: p.ua ? String(p.ua) : '',
                        });
                        return (
                            <tr class="clickable pull-row" data-pull={rowData} tabindex={0}>
                                <td class="num"><time data-ts={String(p.ts)}>{fmtTime(p.ts)}</time></td>
                                <td>{outName ? <a href={`/admin/outputs/${p.output_id}`}>{outName}</a> : <span class="muted">#{String(p.output_id)}（已删除）</span>}</td>
                                <td>{statusTag(String(p.status))}</td>
                                <td>{String(p.public_msg ?? '')}<div class="muted small-text">{String(p.internal_reason ?? '')}</div></td>
                                <td>{String(p.cache_path ?? '')}</td>
                                <td class="num">{fmtBytes(p.bytes)}</td>
                                <td class="muted small-text" style="max-width:220px;word-break:break-all">{String(p.ua ?? '')}</td>
                            </tr>
                        );
                    })}
                    {pulls.length === 0 && <tr><td colspan={7}><div class="empty"><h3>暂无拉取记录</h3><p>客户端拉取后会在这里显示结果。</p></div></td></tr>}
                </tbody>
            </table></div></div>

            <script dangerouslySetInnerHTML={{ __html: CLIENT_SCRIPT + `
function reloadPulls(){
  const q=new URLSearchParams(location.search);
  const status=q.get('status')||'all';
  const out=document.getElementById('pullOutputFilter').value;
  const hrs=document.getElementById('pullTimeFilter').value;
  location.href='/admin/pulls?status='+encodeURIComponent(status)+(out&&out!=='all'?'&output='+encodeURIComponent(out):'')+(hrs&&hrs!=='0'?'&hours='+encodeURIComponent(hrs):'');
}
const outSel=document.getElementById('pullOutputFilter');
if(outSel)outSel.onchange=reloadPulls;
const timeSel=document.getElementById('pullTimeFilter');
if(timeSel)timeSel.onchange=reloadPulls;
const uaSearch=document.getElementById('pullUaSearch');
if(uaSearch)uaSearch.addEventListener('input',()=>{
  const q=uaSearch.value.toLowerCase();
  document.querySelectorAll('.pull-row').forEach(r=>{r.hidden=q&&!r.textContent.toLowerCase().includes(q)});
});
document.querySelectorAll('.pull-row').forEach(row=>{
  row.addEventListener('click',()=>{
    let p={};try{p=JSON.parse(row.dataset.pull||'{}')}catch{}
    const foot=p.output_name?'<a class="btn primary" href="/admin/outputs/'+p.output_id+'">查看出口</a>':'<span class="muted small-text">出口已删除</span>';
    const d=openDrawer('拉取详情','<div class="diag-row"><span class="k">出口</span><span class="v">'+esc(p.output_name||('#'+p.output_id+'（已删除）'))+'</span></div><div class="diag-row"><span class="k">时间</span><span class="v">'+fmtTime(p.ts)+'</span></div><div class="diag-row"><span class="k">结果</span><span class="v">'+esc(p.status==='ok'?'成功':p.status==='blocked'?'被拦截':'出错')+'</span></div><div class="diag-row"><span class="k">缓存路径</span><span class="v">'+esc(p.cache_path||'none')+'</span></div><div class="diag-row"><span class="k">响应大小</span><span class="v">'+fmtBytes(p.bytes)+'</span></div><div class="diag-row"><span class="k">客户端 UA</span><span class="v" style="word-break:break-all">'+esc(p.ua||'—')+'</span></div><div class="diag-row"><span class="k">公开说明</span><span class="v">'+esc(p.public_msg||'—')+'</span></div><div class="diag-row"><span class="k">内部原因</span><span class="v">'+esc(p.internal_reason||'—')+'</span></div>',foot+'<button type="button" class="btn pd-close">关闭</button>');
    if(d)d.root.querySelector('.pd-close').onclick=()=>d.close();
  });
});
`}} />
        </Shell>
    );
}
