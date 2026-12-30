/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */
import { Shell, ICONS } from '../ui/shell.js';
import { CLIENT_SCRIPT } from '../ui/client.js';
import { outputStateOf } from './outputs.js';
import { fmtBytes, fmtTime, FORMAT_LABELS } from '../ui/format.js';
import type { OutputDiagnosis, StalePinDetail } from '../delivery.js';
import type { Row } from '../store.js';

export interface OutputDetailData {
    output: Row;
    diagnosis: OutputDiagnosis;
    quotaInfo: { text: string; pct: number | null };
    pulls: Row[];
    sourceNames: Map<number, string>;
    contributions: Array<{ sourceId: number; count: number }>;
    stalePins: StalePinDetail[];
    selectionModeText: string;
}

const TABS = [
    { key: 'overview', label: '运行概况' },
    { key: 'preview', label: '配置预览' },
    { key: 'pulls', label: '拉取记录' },
    { key: 'security', label: '链接与安全' },
] as const;

export function renderOutputDetailPage(data: OutputDetailData) {
    const { output, diagnosis: d, quotaInfo, pulls, sourceNames, contributions, stalePins, selectionModeText } = data;
    const id = Number(output.id);
    const st = outputStateOf(d);
    const formatLabel = FORMAT_LABELS[String(output.format) as keyof typeof FORMAT_LABELS] ?? String(output.format);
    const lastOkPull = pulls.find(p => String(p.status) === 'ok');

    return (
        <Shell title={String(output.name)} active="outputs">
            <a class="back-link" href="/admin/outputs">{ICONS.arrowL} 订阅出口</a>
            <div class="page-head">
                <div>
                    <h1 style="display:inline">{String(output.name)}</h1>{' '}
                    <span class={`tag ${st.tone}`}>{st.label}</span>
                    <p class="lead">{formatLabel} · v{Number(output.version)} · 尾号 …{String(output.token_hint ?? '')}</p>
                </div>
                <div class="page-actions">
                    <a class="btn" href={`/admin/outputs/new?clone=${id}`}>复制配置</a>
                    <a class="btn primary" href={`/admin/outputs/${id}/edit`}>编辑配置</a>
                </div>
            </div>
            <input type="hidden" id="outVersion" value={String(output.version)} />
            <input type="hidden" id="outEnabledVal" value={String(output.enabled)} />

            {stalePins.length > 0 && (
                <div class="notice warn" style="margin-bottom:16px">
                    <div class="grow"><strong>手选节点失效（{stalePins.length} 个）。</strong>节点恢复后会自动重新命中；如需调整请到编辑页重绑。</div>
                    <a class="btn small" href={`/admin/outputs/${id}/edit?tab=sources`}>查看重绑候选</a>
                </div>
            )}

            <div class="utabs" role="tablist">
                {TABS.map(t => <button type="button" data-tab={t.key}>{t.label}</button>)}
            </div>

            <section data-panel="overview">
                <div class="split">
                    <div class="card"><div class="sec-head"><h2>来源与节点</h2><span class="tag neutral">{selectionModeText}</span></div><div class="sec-body">
                        {contributions.length === 0 && <p class="muted small-text">暂无可用节点贡献。</p>}
                        {contributions.map(c => (
                            <div class="diag-row"><span>{sourceNames.get(c.sourceId) ?? `#${c.sourceId}`}</span><span class="v num">{c.count} 个节点</span></div>
                        ))}
                        <div class="diag-row"><span class="k muted">策略模板</span><span class="v">{String(output.format) === 'v2ray' ? '跳过（仅节点）' : String(output.template_name ?? '未绑定')}</span></div>
                        <div class="diag-row"><span class="k muted">最近成功拉取</span><span class="v">{lastOkPull ? <time data-ts={String(lastOkPull.ts)}>{fmtTime(lastOkPull.ts)}</time> : output.last_pull_at ? <time data-ts={String(output.last_pull_at)}>{fmtTime(output.last_pull_at)}</time> : '暂无'}</span></div>
                        <div class="diag-row"><span class="k muted">配额</span><span class="v">{quotaInfo.text}</span></div>
                        {quotaInfo.pct !== null && (
                            <div class="pbar" style="margin-top:8px"><span class={quotaInfo.pct >= 100 ? 'bad' : quotaInfo.pct >= 80 ? 'warn' : ''} style={`width:${quotaInfo.pct}%`}></span></div>
                        )}
                    </div></div>
                    <div class="card dark">
                        <div class="dark-head"><h2>下发诊断</h2></div>
                        <div class="dark-body">
                            <div class="summary-row"><span class="k">预检状态</span><span class="v">{d.httpStatus === 200 ? '可下发' : `HTTP ${d.httpStatus} · ${d.detail || d.reason}`}</span></div>
                            <div class="summary-row"><span class="k">当前缓存</span><span class="v">{d.status === 'prev_cache' ? '待重新生成（下次拉取）' : String(output.cache_state ?? '') === 'clean' ? '已生成' : String(output.cache_state ?? 'dirty')}</span></div>
                            <div class="summary-row"><span class="k">选中节点</span><span class="v num">{d.nodeCount} 个</span></div>
                            {d.alerts.length > 0 && <div class="notice warn" style="margin-top:12px"><div class="grow">{d.alerts.join('；')}</div></div>}
                            <div class="rowflex" style="margin-top:14px">
                                <button type="button" class="btn" id="openDiagBtn" style="flex:1;justify-content:center">检查下发状态</button>
                                <a class="btn" href={`?tab=preview`} data-goto-preview style="flex:1;justify-content:center">查看配置</a>
                            </div>
                            <p class="muted small-text" style="margin:12px 0 0">诊断为预检与干跑渲染，不扣减配额；客户端是否成功以「拉取记录」中的真实记录为准。</p>
                        </div>
                    </div>
                </div>
                <div class="card" style="margin-top:16px">
                    <div class="sec-head"><h2>最近拉取</h2><button type="button" class="link-btn" data-goto-tab="pulls">全部记录</button></div>
                    <div class="sec-body">
                        {pulls.length === 0 && <p class="muted small-text" style="margin:0">暂无拉取记录。</p>}
                        {pulls.slice(0, 3).map(p => (
                            <div class="diag-row"><span class="muted"><time data-ts={String(p.ts)}>{fmtTime(p.ts)}</time></span><span class="v">{p.status === 'ok' ? <span class="tag good">成功</span> : p.status === 'blocked' ? <span class="tag warning">被拦截</span> : <span class="tag bad">出错</span>} <span class="muted small-text">{String(p.public_msg ?? '')} · {fmtBytes(p.bytes)}</span></span></div>
                        ))}
                    </div>
                </div>
            </section>

            <section data-panel="preview" hidden>
                <div class="card"><div class="sec-body">
                    <div class="seg" id="pvSeg">
                        <button type="button" data-pv="fresh" class="on">当前配置</button>
                        <button type="button" data-pv="cache">可下发缓存</button>
                        <button type="button" data-pv="headers">响应头</button>
                    </div>
                    <p class="muted small-text" id="previewMeta" style="margin:12px 0">加载中…</p>
                    <div id="previewHeaders" hidden></div>
                    <pre class="code wrap" id="previewText" style="max-height:560px">加载中…</pre>
                </div></div>
            </section>

            <section data-panel="pulls" hidden>
                <div class="card"><div class="tbl-wrap"><table class="data">
                    <thead><tr><th>时间</th><th>结果</th><th>说明</th><th>缓存</th><th>大小</th><th>客户端</th></tr></thead>
                    <tbody>
                        {pulls.map(p => (
                            <tr class="clickable pull-row" data-pull={JSON.stringify({ ts: Number(p.ts), status: String(p.status), public_msg: p.public_msg ? String(p.public_msg) : '', internal_reason: p.internal_reason ? String(p.internal_reason) : '', cache_path: String(p.cache_path ?? 'none'), bytes: Number(p.bytes ?? 0), ua: p.ua ? String(p.ua) : '' })} tabindex={0}>
                                <td class="num"><time data-ts={String(p.ts)}>{fmtTime(p.ts)}</time></td>
                                <td>{p.status === 'ok' ? <span class="tag good">成功</span> : p.status === 'blocked' ? <span class="tag warning">被拦截</span> : <span class="tag bad">出错</span>}</td>
                                <td>{String(p.public_msg ?? '')}<div class="muted small-text">{String(p.internal_reason ?? '')}</div></td>
                                <td>{String(p.cache_path ?? '')}</td>
                                <td class="num">{fmtBytes(p.bytes)}</td>
                                <td class="muted small-text">{String(p.ua ?? '')}</td>
                            </tr>
                        ))}
                        {pulls.length === 0 && <tr><td colspan={6}><div class="empty"><h3>暂无拉取记录</h3><p>客户端拉取后会在这里显示结果。</p></div></td></tr>}
                    </tbody>
                </table></div></div>
            </section>

            <section data-panel="security" hidden>
                <div class="card"><div class="sec-body">
                    <p style="margin-top:0">明文链接仅在创建或重新生成时显示一次。重新生成后，所有使用旧链接的设备均需更新；7 天内访问已轮换的旧链接会收到「已轮换」提示 (410)，之后失效。每次轮换的旧链接都会保留各自的 7 天提示期。</p>
                    <div class="rowflex" style="margin-top:16px;justify-content:flex-start">
                        <button type="button" class="btn" id="toggleEnabledBtn">{Number(output.enabled) === 1 ? '停用出口' : '启用出口'}</button>
                        <button type="button" class="btn danger" id="regenBtn">重新生成链接</button>
                        <span class="spacer"></span>
                        <button type="button" class="btn solid-danger" id="deleteOutBtn">删除出口</button>
                    </div>
                    <p id="secMsg" style="margin:12px 0 0"></p>
                </div></div>
            </section>

            <script src="/hangar-qrcode.js"></script>
            <script dangerouslySetInnerHTML={{ __html: CLIENT_SCRIPT + DETAIL_SCRIPT.replace('__OUT_ID__', () => String(id)) }} />
        </Shell>
    );
}

const DETAIL_SCRIPT = `
const outId=__OUT_ID__;
let activeTab='overview';
function showTab(tab){
  activeTab=tab;
  document.querySelectorAll('[data-tab]').forEach(b=>b.classList.toggle('on',b.dataset.tab===tab));
  document.querySelectorAll('[data-panel]').forEach(p=>p.hidden=p.dataset.panel!==tab);
  if(tab==='preview')loadPreview(currentPv);
}
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>showTab(b.dataset.tab));
document.querySelectorAll('[data-goto-tab]').forEach(b=>b.onclick=()=>showTab(b.dataset.gotoTab));
document.querySelectorAll('[data-goto-preview]').forEach(b=>b.addEventListener('click',e=>{e.preventDefault();showTab('preview')}));
let currentPv='fresh';let pvLoaded=false;
async function loadPreview(mode){
  currentPv=mode;
  document.querySelectorAll('#pvSeg button').forEach(b=>b.classList.toggle('on',b.dataset.pv===mode));
  const meta=document.getElementById('previewMeta');const pre=document.getElementById('previewText');const hd=document.getElementById('previewHeaders');
  meta.textContent='加载中…';pre.hidden=mode==='headers';hd.hidden=mode!=='headers';
  try{
    const j=await api('/admin/api/outputs/'+outId+'/preview',{method:'POST',body:JSON.stringify({fresh:mode==='fresh'})});
    const d=j.diagnosis||{};
    const droppedTxt=j.dropped&&j.dropped.length?(' · 跳过 '+Number(j.dropped.length)+' 个不兼容节点（'+j.dropped.slice(0,3).map(x=>esc(x.name)).join('、')+(j.dropped.length>3?'…':'')+'）'):'';
    if(mode==='fresh'){
      meta.innerHTML='当前重新渲染结果 · '+esc(j.format)+' · '+Number(j.bytes||0)+' 字节 · 导出 '+(j.exportedNodeCount!==null&&j.exportedNodeCount!==undefined?j.exportedNodeCount:'?')+' / '+Number(j.nodeCount||0)+' 个节点'+droppedTxt+'<br>诊断状态 HTTP '+esc(String(d.httpStatus??''))+' '+esc(d.reason||'')+(d.detail?' · '+esc(d.detail):'');
      pre.textContent=j.text;
    }else if(mode==='cache'){
      const pathTxt=j.cachePath==='hit'?'缓存命中（实际下发内容）':j.cachePath==='prev'?'上一版缓存（实际下发兜底）':j.cachePath==='lazy'?'尚未生成，下次拉取时生成（此处为同源预览渲染）':'无可用缓存';
      meta.innerHTML='可下发缓存 · '+esc(pathTxt)+' · '+Number(j.bytes||0)+' 字节<br>诊断状态 HTTP '+esc(String(d.httpStatus??''))+' '+esc(d.reason||'');
      pre.textContent=j.text;
    }else{
      const lines=Object.entries(j.headers||{}).map(([k,v])=>esc(k+': '+v)).join('<br>');
      hd.innerHTML='<div class="card" style="padding:14px 16px"><div class="mono small-text">'+lines+'</div><p class="muted small-text" style="margin:10px 0 0">HTTP 状态为当前预检结论（'+esc(String(d.httpStatus??''))+'）；缓存路径 '+esc(j.cachePath||'none')+'。客户端真实拉取结果见「拉取记录」。</p></div>';
    }
    pvLoaded=true;
  }catch(e){
    meta.innerHTML='<span class="err-text">'+esc(e.message)+'</span>（当前无可预览配置：可能被停发、超限或无节点，见运行概况诊断）';
    pre.textContent='';
  }
}
document.querySelectorAll('#pvSeg button').forEach(b=>b.onclick=()=>loadPreview(b.dataset.pv));
async function openDiag(){
  const d=openDrawer('下发诊断','<p class="muted small-text" style="margin-top:0">预检 + 干跑渲染：不扣配额、不写记录。预检通过后仍需客户端实际拉取验证。</p><div id="diagBody"><p class="muted">诊断中…</p></div>','<button type="button" class="btn" id="diagAgain">重新检查</button><button type="button" class="btn primary" id="diagClose">关闭</button>');
  if(!d)return;
  document.getElementById('diagClose').onclick=()=>d.close();
  const run=async()=>{
    const box=document.getElementById('diagBody');box.innerHTML='<p class="muted">诊断中…</p>';
    let j;
    try{j=await api('/admin/api/outputs/'+outId+'/test-pull',{method:'POST',body:'{}'})}
    catch(e){box.innerHTML='<p class="err-text">'+esc(e.message)+'</p>';return}
    const r=j.render||{};
    const last=j.lastRealPull;
    const rows=[];
    rows.push('<div class="diag-row"><span class="k">下发条件预检</span><span class="v">HTTP '+j.status+' · '+esc(j.reason||'')+(j.detail?' · '+esc(j.detail):'')+'</span></div>');
    if(j.alerts&&j.alerts.length)rows.push('<div class="notice warn" style="margin:8px 0"><div class="grow">'+esc(j.alerts.join('；'))+'</div></div>');
    rows.push('<div class="diag-row"><span class="k">配置实际生成（干跑）</span><span class="v">'+(r.ok?('成功 · '+Number(r.bytes||0)+' 字节'):(r.error?('失败 · '+esc(String(r.error))):'未执行'))+'</span></div>');
    if(r.ok)rows.push('<div class="diag-row"><span class="k">格式兼容性</span><span class="v">导出 '+Number(r.exported||0)+' / '+Number(j.nodeCount||0)+' 个节点'+(r.droppedCount?'，跳过 '+r.droppedCount+' 个：'+r.dropped.map(x=>esc(x.name)+'('+esc(x.proto)+')').join('、'):'')+'</span></div>');
    rows.push('<div class="diag-row"><span class="k">最近客户端真实拉取</span><span class="v">'+(last?(fmtDate(last.ts)+' '+fmtTime(last.ts).split(' ').pop()+' · '+esc(last.status)+' · '+esc(last.cachePath)+' · '+fmtBytes(last.bytes)):'暂无真实拉取记录')+'</span></div>');
    box.innerHTML=rows.join('');
  };
  document.getElementById('diagAgain').onclick=run;
  run();
}
const diagBtn=document.getElementById('openDiagBtn');if(diagBtn)diagBtn.onclick=openDiag;
document.querySelectorAll('.pull-row').forEach(row=>{
  row.addEventListener('click',()=>{
    let p={};try{p=JSON.parse(row.dataset.pull||'{}')}catch{}
    const d=openDrawer('拉取详情','<div class="diag-row"><span class="k">时间</span><span class="v">'+fmtDate(p.ts)+' '+fmtTime(p.ts)+'</span></div><div class="diag-row"><span class="k">结果</span><span class="v">'+esc(p.status==='ok'?'成功':p.status==='blocked'?'被拦截':'出错')+'</span></div><div class="diag-row"><span class="k">缓存路径</span><span class="v">'+esc(p.cache_path||'none')+'</span></div><div class="diag-row"><span class="k">响应大小</span><span class="v">'+fmtBytes(p.bytes)+'</span></div><div class="diag-row"><span class="k">客户端 UA</span><span class="v" style="word-break:break-all">'+esc(p.ua||'—')+'</span></div><div class="diag-row"><span class="k">公开说明</span><span class="v">'+esc(p.public_msg||'—')+'</span></div><div class="diag-row"><span class="k">内部原因</span><span class="v">'+esc(p.internal_reason||'—')+'</span></div>','<button type="button" class="btn primary pull-close">关闭</button>');
    if(d)d.root.querySelector('.pull-close').onclick=()=>d.close();
  });
});
function showNewLink(url){
  const root=document.getElementById('modalRoot');if(!root)return;
  root.innerHTML='<div class="overlay"><div class="modal" role="dialog" aria-modal="true"><div class="modal-head"><h2>新链接只显示一次</h2><button type="button" class="x-btn" data-x aria-label="关闭">✕</button></div><div class="modal-body"><div class="qr-box"><canvas id="regenQr" width="372" height="372"></canvas></div><div class="link-code mono">'+esc(url)+'</div><div class="notice warn" style="margin-top:12px"><div class="grow">请立即复制保存，关闭后将无法再次查看这条链接。</div></div></div><div class="modal-foot"><button type="button" class="btn" data-x>关闭</button><button type="button" class="btn primary" id="regenCopy">复制链接</button></div></div></div>';
  const close=()=>{root.innerHTML='';location.reload()};
  root.querySelectorAll('[data-x]').forEach(el=>el.onclick=close);
  root.querySelector('.overlay').addEventListener('click',e=>{if(e.target.classList.contains('overlay'))close()});
  const cv=document.getElementById('regenQr');
  if(cv&&window.HangarQR){window.HangarQR.toCanvas(cv,url).catch(()=>{})}
  document.getElementById('regenCopy').onclick=()=>copyText(url,'链接已复制');
}
document.getElementById('toggleEnabledBtn').onclick=async e=>{
  const btn=e.currentTarget;const enabled=document.getElementById('outEnabledVal').value==='1';
  try{
    const j=await api('/admin/api/outputs/'+outId,{method:'PUT',body:JSON.stringify({version:Number(document.getElementById('outVersion').value||1),enabled:!enabled})});
    document.getElementById('outVersion').value=String(j.output.version);document.getElementById('outEnabledVal').value=enabled?'0':'1';
    btn.textContent=enabled?'启用出口':'停用出口';toast(enabled?'已停用，下次拉取将被拦截':'已启用');location.reload();
  }catch(err){toast(err.message)}
};
document.getElementById('regenBtn').onclick=async()=>{
  if(!await confirmModal('重新生成链接？','旧链接立即失效：7 天内访问会收到「已轮换」提示 (410)，之后失效。所有使用旧链接的设备均需更新。','重新生成',true))return;
  try{
    const j=await api('/admin/api/outputs/'+outId+'/regenerate-token',{method:'POST',body:JSON.stringify({version:Number(document.getElementById('outVersion').value||1)})});
    document.getElementById('outVersion').value=String(j.version);
    showNewLink(new URL(j.url,location.origin).href);
  }catch(err){toast(err.message)}
};
document.getElementById('deleteOutBtn').onclick=async()=>{
  if(!await confirmModal('删除出口？','此出口将停止下发，已有拉取记录仍保留。此操作无法撤销。','删除',true))return;
  try{await api('/admin/api/outputs/'+outId,{method:'DELETE'});location.href='/admin/outputs'}catch(err){toast(err.message)}
};
const params=new URLSearchParams(location.search);
const startTab=params.get('tab');
if(startTab&&['overview','preview','pulls','security'].includes(startTab))showTab(startTab);else showTab('overview');
if(params.get('diag')==='1')openDiag();
try{const t=sessionStorage.getItem('hgToast');if(t){sessionStorage.removeItem('hgToast');toast(t)}}catch{}
`;
