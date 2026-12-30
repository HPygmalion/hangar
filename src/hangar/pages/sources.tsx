/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */
import { Shell, ICONS } from '../ui/shell.js';
import { CLIENT_SCRIPT } from '../ui/client.js';
import { deriveSourceState } from '../delivery.js';
import { expiryInfo, fmtTime, parseTraffic, refreshIntervalLabel, SOURCE_STATE_LABELS, trafficPct, trafficUsed } from '../ui/format.js';
import { nowSeconds, type Row } from '../store.js';

export interface SourcesData {
    sources: Row[];
    budget: number;
    budgetLimit: number;
    supply: Map<number, string[]>;
    defaultRefreshMinutes: number;
}

/** Drawer used to add a source; reused by the creation wizard via SOURCE_DRAWER_SCRIPT. */
export const SOURCE_DRAWER_SCRIPT = `
function openAddSourceDrawer(opts){
  opts=opts||{};
  const defMin=opts.defaultRefreshMinutes!=null?opts.defaultRefreshMinutes:360;
  const d=openDrawer('添加订阅源',\`
    <label class="flabel">类型</label>
    <div class="seg" id="dfKindSeg"><button type="button" data-kind="airport" class="on">机场订阅</button><button type="button" data-kind="self">自建节点</button></div>
    <label class="flabel" for="dfName">名称</label>
    <input id="dfName" type="text" placeholder="例如 Home-Edge" />
    <label class="flabel" for="dfPayload" id="dfPayloadLabel">订阅地址</label>
    <textarea id="dfPayload" rows="4" placeholder="https://…"></textarea>
    <p class="hint" id="dfPayloadHint">不要填写裸 IP 或内网地址。</p>
    <label class="flabel" for="dfRefresh">自动刷新间隔</label>
    <select id="dfRefresh">
      <option value="0">仅手动刷新</option>
      <option value="60">每 1 小时</option><option value="120">每 2 小时</option>
      <option value="240">每 4 小时</option><option value="360">每 6 小时</option>
      <option value="720">每 12 小时</option><option value="1440">每 24 小时</option>
    </select>
    <p class="hint" id="dfBudget"></p>
    <p id="dfMsg" class="err-text"></p>
  \`, '<button type="button" class="btn" id="dfCancel">取消</button><button type="button" class="btn primary" id="dfSave">保存并刷新</button>');
  if(!d)return;
  const kindSeg=document.getElementById('dfKindSeg');
  const payloadEl=document.getElementById('dfPayload');
  const refreshEl=document.getElementById('dfRefresh');
  const budgetEl=document.getElementById('dfBudget');
  function syncKind(){
    const kind=kindSeg.querySelector('button.on').dataset.kind;
    document.getElementById('dfPayloadLabel').textContent=kind==='self'?'节点文本（每行一个）':'订阅地址';
    payloadEl.placeholder=kind==='self'?'ss://… 每行一个节点':'https://…';
    refreshEl.value=kind==='self'?'0':String(defMin);
    budgetEl.textContent=kind==='self'?'自建节点通常仅手动刷新。':'保存后将立即刷新一次并预估刷新预算。';
  }
  kindSeg.querySelectorAll('button').forEach(b=>b.onclick=()=>{kindSeg.querySelectorAll('button').forEach(x=>x.classList.toggle('on',x===b));syncKind()});
  refreshEl.value=String(defMin);
  document.getElementById('dfCancel').onclick=()=>d.close();
  document.getElementById('dfSave').onclick=async()=>{
    const msg=document.getElementById('dfMsg');const btn=document.getElementById('dfSave');
    const name=document.getElementById('dfName').value;
    const payload=payloadEl.value;
    const kind=kindSeg.querySelector('button.on').dataset.kind;
    if(!name||!payload){msg.textContent='请填写名称和地址';return}
    btn.disabled=true;
    try{
      const j=await api('/admin/api/sources',{method:'POST',body:JSON.stringify({name,kind,payload,refreshMinutes:Number(refreshEl.value||0)})});
      d.close();
      if(typeof opts.onDone==='function')opts.onDone(j);
      else showSourceAdded(j);
    }catch(e){msg.textContent=e.message;btn.disabled=false}
  };
  syncKind();
  const nameEl=document.getElementById('dfName');if(nameEl)nameEl.focus();
}
function showSourceAdded(j){
  const root=document.getElementById('modalRoot');if(!root){location.reload();return}
  const s=j.source||{};const r=j.refresh||{};
  const detail=r.status==='error'?'刷新失败：'+(r.error||'请检查地址'):('已获取 '+(r.nodeCount!==undefined?r.nodeCount:'?')+' 个节点');
  root.innerHTML='<div class="overlay"><div class="modal" role="dialog" aria-modal="true"><div class="modal-head"><h2>订阅源已添加</h2><button type="button" class="x-btn" data-x aria-label="关闭">✕</button></div><div class="modal-body"><p style="margin:0"><strong>'+esc(String(s.name||''))+'</strong> · '+esc(detail)+'</p>'+(j.overBudget?'<div class="notice warn" style="margin-top:12px"><div class="grow">今日预计自动刷新 '+esc(String(j.dailyBudget))+' 次，已超出 '+esc(String(j.dailyBudgetLimit||288))+' 次预算，部分刷新将顺延。</div></div>':'')+'</div><div class="modal-foot"><button type="button" class="btn" data-x>查看节点</button><a class="btn primary" href="/admin/outputs/new?sourceId='+esc(String(s.id||''))+'">创建订阅出口</a></div></div></div>';
  const done=()=>{root.innerHTML='';location.reload()};
  root.querySelectorAll('[data-x]').forEach(el=>el.onclick=done);
  root.querySelector('.overlay').addEventListener('click',e=>{if(e.target.classList.contains('overlay'))done()});
}
`;

export function renderSourcesPage(data: SourcesData) {
    const { sources, budget, budgetLimit, supply, defaultRefreshMinutes } = data;
    const now = nowSeconds();
    const gb = (v: number) => `${(v / 1073741824).toFixed(1)} GiB`;
    return (
        <Shell title="订阅源" active="sources">
            <div class="page-head">
                <div>
                    <h1>订阅源</h1>
                    <p class="lead">自动刷新预算预计 {Math.round(budget * 10) / 10} / {budgetLimit} 次（每日）{budget > budgetLimit ? ' · 已超预算，部分刷新将顺延' : budget > budgetLimit * 0.85 ? ' · 已接近预算上限' : ''}</p>
                </div>
                <div class="page-actions"><button type="button" class="btn primary" id="addSourceBtn">{ICONS.plus} 添加订阅源</button></div>
            </div>

            <div class="list-tabs">
                <div class="seg" id="srcFilterSeg" role="tablist" aria-label="筛选订阅源">
                    <button type="button" data-filter="all" class="on">全部 {sources.length}</button>
                    <button type="button" data-filter="airport">机场订阅 {sources.filter(s => String(s.kind) === 'airport').length}</button>
                    <button type="button" data-filter="self">自建节点 {sources.filter(s => String(s.kind) === 'self').length}</button>
                    <button type="button" data-filter="todo">需要处理 {sources.filter(s => deriveSourceState(s) !== 'ok').length}</button>
                </div>
                <span class="spacer"></span>
                <input type="search" class="searchbox" id="srcSearch" placeholder="搜索订阅源" aria-label="搜索订阅源" />
            </div>

            {sources.length === 0 && (
                <div class="card"><div class="empty"><h3>还没有订阅源</h3><p>添加机场订阅地址或自建节点文本，Hangar 会自动刷新并整理节点。</p><button type="button" class="btn primary" id="addSourceBtnEmpty">{ICONS.plus} 添加订阅源</button></div></div>
            )}

            <div id="srcList">
                {sources.map(s => {
                    const state = deriveSourceState(s);
                    const meta = SOURCE_STATE_LABELS[state];
                    const t = parseTraffic(s);
                    const pct = trafficPct(t);
                    const ex = expiryInfo(t, now);
                    const stale = Boolean(s.traffic_stale_at) || state === 'refresh_failed';
                    const supplied = supply.get(Number(s.id)) ?? [];
                    const pendingDiff = state === 'pending_review';
                    return (
                        <article class="entity-card" data-kind={String(s.kind)} data-todo={state !== 'ok' ? '1' : '0'} data-name={String(s.name).toLowerCase()}>
                            <div class="entity-top">
                                <span class="symbol">{String(s.kind) === 'airport' ? ICONS.globe : ICONS.server}</span>
                                <div class="grow">
                                    <h2 class="entity-name">{String(s.name)}</h2>{' '}
                                    <span class={`tag ${meta.tone}`}>{meta.label}</span>
                                    <div class="entity-meta">{String(s.kind) === 'self' ? '自建节点' : '机场订阅'} · {Number(s.node_count ?? 0)} 个节点 · 供给 {supplied.length} 个出口</div>
                                </div>
                                <div class="entity-actions">
                                    {pendingDiff
                                        ? <a class="btn small" href={`/admin/sources/${s.id}?tab=ops&snapshot=1`}>查看变化</a>
                                        : <button type="button" class="btn small refresh-btn" data-id={String(s.id)}>立即刷新</button>}
                                    <a class="btn small black" href={`/admin/sources/${s.id}`}>管理</a>
                                </div>
                            </div>
                            <div class="entity-grid">
                                <div>
                                    {String(s.kind) === 'airport' ? (
                                        t ? (
                                            <>
                                                <div class="usage-line"><span class="num">{gb(trafficUsed(t))} / {t.total !== undefined ? gb(t.total) : '—'}</span><span class="r">剩余 {t.total !== undefined ? gb(Math.max(0, t.total - trafficUsed(t))) : '—'}</span></div>
                                                <div class="pbar"><span class={pct >= 100 ? 'bad' : pct >= 80 ? 'warn' : ''} style={`width:${pct}%`}></span></div>
                                                <div class="small-text muted" style="margin-top:5px">{stale ? '用量待核实（上次数据）' : ex.label}{s.traffic_stale_at ? ' · 用量已过期' : ''}</div>
                                            </>
                                        ) : <div class="muted small-text">上游未提供用量</div>
                                    ) : <div class="muted small-text">自建节点不显示机场用量</div>}
                                </div>
                                <div class="meta-stack">
                                    {state === 'refresh_failed'
                                        ? <span>上次刷新失败{s.last_error ? ` · ${String(s.last_error)}` : ''}</span>
                                        : <span>上次刷新 <strong>{s.last_fetch_at ? <time data-ts={String(s.last_fetch_at)}>{fmtTime(s.last_fetch_at)}</time> : '尚未刷新'}</strong></span>}
                                    <span>{refreshIntervalLabel(s.refresh_minutes)}</span>
                                </div>
                                <a class="link-btn" href={`/admin/outputs/new?sourceId=${s.id}`}>用此源新建出口</a>
                            </div>
                        </article>
                    );
                })}
            </div>
            <p class="muted small-text" id="srcEmpty" hidden>没有符合条件的订阅源。</p>

            <script dangerouslySetInnerHTML={{ __html: CLIENT_SCRIPT + SOURCE_DRAWER_SCRIPT + `
const defMin=${Number(defaultRefreshMinutes)};
const openAdd=()=>openAddSourceDrawer({defaultRefreshMinutes:defMin});
const b1=document.getElementById('addSourceBtn');if(b1)b1.onclick=openAdd;
const b2=document.getElementById('addSourceBtnEmpty');if(b2)b2.onclick=openAdd;
const seg=document.getElementById('srcFilterSeg');const search=document.getElementById('srcSearch');
function applySrcFilter(){
  const f=seg?seg.querySelector('button.on').dataset.filter:'all';
  const q=(search?search.value:'').toLowerCase();
  let visible=0;
  document.querySelectorAll('#srcList .entity-card').forEach(card=>{
    const okF=f==='all'||(f==='todo'?card.dataset.todo==='1':card.dataset.kind===f);
    const okQ=!q||String(card.dataset.name||'').includes(q);
    const show=okF&&okQ;card.hidden=!show;if(show)visible++;
  });
  const em=document.getElementById('srcEmpty');if(em)em.hidden=visible>0;
}
if(seg)seg.querySelectorAll('button').forEach(b=>b.onclick=()=>{seg.querySelectorAll('button').forEach(x=>x.classList.toggle('on',x===b));applySrcFilter()});
if(search)search.addEventListener('input',applySrcFilter);
document.querySelectorAll('.refresh-btn').forEach(b=>b.onclick=async()=>{
  b.disabled=true;const old=b.textContent;b.textContent='刷新中…';
  try{
    const j=await api('/admin/api/sources/'+b.dataset.id+'/refresh',{method:'POST',body:'{}'});
    if(j&&j.status==='pending_review'){location.href='/admin/sources/'+b.dataset.id+'?tab=ops&snapshot=1';return}
    toast('刷新完成');location.reload();
  }catch(e){toast(e.message);b.disabled=false;b.textContent=old}
});
`}} />
        </Shell>
    );
}
