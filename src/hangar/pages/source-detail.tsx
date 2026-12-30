/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */
import { Shell, ICONS } from '../ui/shell.js';
import { CLIENT_SCRIPT } from '../ui/client.js';
import { deriveSourceState } from '../delivery.js';
import { fmtTime, refreshIntervalLabel, SOURCE_STATE_LABELS, trafficText } from '../ui/format.js';
import type { Row } from '../store.js';
import type { NormalizedNode } from '../types.js';

export interface SourceDetailData {
    source: Row;
    nodes: NormalizedNode[];
    affectedOutputs: Array<{ id: number; name: string }>;
    diff: { oldCount?: number; newCount?: number; dropped?: string[]; added?: string[] } | null;
}

const REFRESH_OPTIONS = [0, 60, 120, 240, 360, 720, 1440];

export function renderSourceDetailPage(data: SourceDetailData) {
    const { source, nodes, affectedOutputs, diff } = data;
    const isPending = String(source.status ?? '') === 'pending_review';
    const state = deriveSourceState(source);
    const meta = SOURCE_STATE_LABELS[state];
    const currentRefresh = Number(source.refresh_minutes ?? 0);
    const refreshOptions = REFRESH_OPTIONS.includes(currentRefresh) ? REFRESH_OPTIONS : [...REFRESH_OPTIONS, currentRefresh].sort((a, b) => a - b);
    const refreshLabel = (m: number) => m === 0 ? '仅手动刷新' : m >= 60 && m % 60 === 0 ? `每 ${m / 60} 小时` : `每 ${m} 分钟`;
    const diffJson = diff ? JSON.stringify(diff, null, 2) : '';
    const safeJson = (v: unknown) => JSON.stringify(v)
        .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

    return (
        <Shell title={String(source.name)} active="sources">
            <a class="back-link" href="/admin/sources">{ICONS.arrowL} 订阅源</a>
            <div class="page-head">
                <div>
                    <h1 style="display:inline">{String(source.name)}</h1>{' '}
                    <span class={`tag ${meta.tone}`}>{meta.label}</span>
                    <p class="lead">{String(source.kind) === 'self' ? '自建节点' : '机场订阅'} · {Number(source.node_count ?? 0)} 个节点</p>
                </div>
                <div class="page-actions">
                    {!isPending && <button type="button" class="btn" id="refreshBtn">{ICONS.refresh} 立即刷新</button>}
                </div>
            </div>

            <input type="hidden" id="srcVersion" value={String(source.version ?? 1)} />
            <input type="hidden" id="opsVersion" value={String(source.ops_version ?? 1)} />
            <input type="hidden" id="pendingSnapshotHash" value={isPending ? String(source.pending_snapshot_hash ?? '') : ''} />
            <input type="hidden" id="pendingOpsVersion" value={isPending ? String(source.pending_ops_version ?? source.ops_version ?? 0) : ''} />
            <input type="hidden" id="srcNameVal" value={String(source.name)} />

            {isPending && (
                <div class="notice warn" style="margin-bottom:16px">
                    <div class="grow"><strong>节点变化较大 · {diff?.oldCount ?? '?'} → {diff?.newCount ?? '?'} 个</strong>，确认前继续使用原节点，节点处理已锁定。</div>
                    <button type="button" class="btn small" id="openSnapshotBtn">查看变化</button>
                </div>
            )}
            {state === 'refresh_failed' && (
                <div class="notice bad" style="margin-bottom:16px"><div class="grow"><strong>上次刷新失败{source.last_error ? ` · ${String(source.last_error)}` : ''}。</strong>{Number(source.node_count ?? 0) > 0 ? '正在使用旧节点，请检查地址后重试。' : '暂无可用节点，请检查地址后重试。'}</div></div>
            )}

            <div class="split">
                <div style="min-width:0">
                    <div class="utabs" role="tablist">
                        <button type="button" class="on" data-tab="conn">连接与刷新</button>
                        <button type="button" data-tab="ops">节点处理</button>
                        <button type="button" data-tab="nodes">节点列表（{nodes.length}）</button>
                    </div>

                    <section data-panel="conn">
                        <div class="card"><div class="sec-body">
                            <label class="flabel" for="editName">名称</label>
                            <input id="editName" type="text" value={String(source.name)} />
                            <label class="flabel" for="editPayload">{String(source.kind) === 'self' ? '节点文本' : '订阅地址'}</label>
                            <textarea id="editPayload" rows={3} placeholder="留空保持不变，填写则替换"></textarea>
                            <label class="flabel" for="editRefresh">自动刷新</label>
                            <select id="editRefresh">
                                {refreshOptions.map(m => <option value={String(m)} selected={m === currentRefresh}>{refreshLabel(m)}</option>)}
                            </select>
                            <p style="margin-top:16px"><label class="checkline"><input type="checkbox" id="editEnabled" checked={Number(source.enabled) === 1} /> 启用订阅源</label></p>
                            <p id="connMsg" style="margin:10px 0 0"></p>
                            <div style="border-top:1px solid var(--line);margin-top:20px;padding-top:16px">
                                <button type="button" class="btn danger" id="deleteSourceBtn">{ICONS.trash} 删除订阅源</button>
                                <p class="hint">删除后其节点将不再进入任何出口。</p>
                            </div>
                        </div></div>
                    </section>

                    <section data-panel="ops" hidden>
                        <div class="card"><div class="sec-body">
                            {isPending ? (
                                <>
                                    <div class="notice warn"><div class="grow">请先处理待确认快照，再调整节点处理。</div><button type="button" class="btn small" id="openSnapshotBtn2">查看变化</button></div>
                                    <label class="flabel">处理规则（已锁定）</label>
                                    <textarea id="opsJson" rows={6} disabled style="font-family:ui-monospace,Menlo,monospace;font-size:13px">{String(source.ops_json ?? '[]')}</textarea>
                                    <div class="ops-add-grid">
                                        <button type="button" class="btn small ghost preset-op" disabled>排除匹配</button>
                                        <button type="button" class="btn small ghost preset-op" disabled>只保留匹配</button>
                                        <button type="button" class="btn small ghost preset-op" disabled>替换名称</button>
                                        <button type="button" class="btn small ghost preset-op" disabled>模板改名</button>
                                        <button type="button" class="btn small ghost preset-op" disabled>添加地区标识</button>
                                        <button type="button" class="btn small ghost preset-op" disabled>去除国旗</button>
                                        <button type="button" class="btn small ghost preset-op" disabled>排序</button>
                                        <button type="button" class="btn small ghost preset-op" disabled>去重</button>
                                    </div>
                                </>
                            ) : (
                                <>
                                    <p class="muted small-text" style="margin-top:0">按顺序处理，每一步都可启停、排序和删除；正则在保存时校验。</p>
                                    <div class="ops-add-grid">
                                        <button type="button" class="btn small ghost preset-op" data-op="exclude">排除匹配</button>
                                        <button type="button" class="btn small ghost preset-op" data-op="include">只保留匹配</button>
                                        <button type="button" class="btn small ghost preset-op" data-op="replace">替换名称</button>
                                        <button type="button" class="btn small ghost preset-op" data-op="rename">模板改名</button>
                                        <button type="button" class="btn small ghost preset-op" data-op="badge">添加地区标识</button>
                                        <button type="button" class="btn small ghost preset-op" data-op="remove_flag">去除国旗</button>
                                        <button type="button" class="btn small ghost preset-op" data-op="sort">排序</button>
                                        <button type="button" class="btn small ghost preset-op" data-op="dedupe">去重</button>
                                    </div>
                                    <div id="opsVisual"></div>
                                    <details style="margin-top:12px">
                                        <summary class="link-btn" style="list-style:none">高级 JSON（与可视化编辑同步）</summary>
                                        <textarea id="opsJson" rows={10} style="font-family:ui-monospace,Menlo,monospace;font-size:13px;margin-top:8px">{String(source.ops_json ?? '[]')}</textarea>
                                    </details>
                                    <p id="opsMsg" style="margin:10px 0 0"></p>
                                </>
                            )}
                        </div></div>
                    </section>

                    <section data-panel="nodes" hidden>
                        <div class="card"><div class="sec-body">
                            <input type="search" id="nodeSearch" placeholder="搜索节点名称、地区或协议" aria-label="搜索节点" style="margin-bottom:12px" />
                            <div style="max-height:52vh;overflow:auto">
                                {nodes.length === 0 && <p class="muted">暂无节点，先刷新一次。</p>}
                                {nodes.map(n => (
                                    <div class="diag-row node-row-item">
                                        <span>{n.name}</span>
                                        <span class="muted small-text">{String(source.name)} · {String(n.proxy.type ?? '')} · {n.country}</span>
                                    </div>
                                ))}
                            </div>
                        </div></div>
                    </section>

                    <div class="savebar" id="savebar">
                        <span class="st" data-dirty-label>已保存</span>
                        <span class="spacer"></span>
                        <button type="button" class="btn" id="cancelEditBtn">取消</button>
                        <button type="button" class="btn primary" id="saveAllBtn">保存修改</button>
                    </div>
                    <p id="saveMsg" style="margin:10px 0 0"></p>
                </div>

                <div class="stack sticky-side">
                    <section class="card dark" data-side="conn">
                        <div class="dark-head"><h2>源信息</h2></div>
                        <div class="dark-body">
                            <div class="summary-row"><span class="k">状态</span><span class="v">{meta.label}</span></div>
                            <div class="summary-row"><span class="k">节点</span><span class="v num">{Number(source.node_count ?? 0)} 个</span></div>
                            <div class="summary-row"><span class="k">用量</span><span class="v">{trafficText(source)}</span></div>
                            <div class="summary-row"><span class="k">自动刷新</span><span class="v">{refreshIntervalLabel(source.refresh_minutes)}</span></div>
                            <div class="summary-row"><span class="k">最近刷新</span><span class="v">{source.last_fetch_at ? <time data-ts={String(source.last_fetch_at)}>{fmtTime(source.last_fetch_at)}</time> : '尚未刷新'}</span></div>
                            {source.last_error ? <div class="summary-row"><span class="k">失败原因</span><span class="v">{String(source.last_error)}</span></div> : null}
                        </div>
                    </section>
                    <section class="card dark" data-side="ops" hidden>
                        <div class="dark-head"><h2>处理结果</h2><label class="checkline small-text" style="color:#b3c0cb"><input type="checkbox" id="onlyChanged" /> 只看有变化</label></div>
                        <div class="dark-body">
                            <p class="muted small-text" id="ruleSummary" style="margin:0 0 8px">加载中…</p>
                            <div id="ruleRows" style="max-height:420px;overflow:auto"></div>
                            <p class="small-text" id="ruleImpact" style="margin:12px 0 0;color:#b3c0cb"></p>
                        </div>
                    </section>
                    <section class="card" data-side="nodes" hidden>
                        <div class="sec-body">
                            <p class="muted small-text" style="margin:0">当前生效快照共 {nodes.length} 个节点。节点处理在「节点处理」页签调整。</p>
                        </div>
                    </section>
                    <section class="card">
                        <div class="sec-head"><h2>关联出口</h2><span class="tag neutral">{affectedOutputs.length} 个</span></div>
                        <div class="sec-body">
                            {affectedOutputs.length === 0 && <p class="muted small-text" style="margin:0">暂无关联出口。</p>}
                            {affectedOutputs.map(o => <div class="diag-row"><span>{o.name}</span><a class="link-btn" href={`/admin/outputs/${o.id}`}>查看</a></div>)}
                        </div>
                    </section>
                </div>
            </div>

            {isPending && (
                <script type="application/json" id="diffData" dangerouslySetInnerHTML={{ __html: diffJson.replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') }} />
            )}
            <script dangerouslySetInnerHTML={{ __html: CLIENT_SCRIPT + `
const srcId=${Number(source.id)};
const initialConn=${safeJson({ name: String(source.name), refreshMinutes: Number(source.refresh_minutes ?? 0), enabled: Number(source.enabled) === 1 })};
let initialOpsJson=${safeJson(String(source.ops_json ?? '[]'))};
const isPending=${isPending ? 'true' : 'false'};
let activeTab='conn';
function showTab(tab){
  activeTab=tab;
  document.querySelectorAll('[data-tab]').forEach(b=>b.classList.toggle('on',b.dataset.tab===tab));
  document.querySelectorAll('[data-panel]').forEach(p=>p.hidden=p.dataset.panel!==tab);
  document.querySelectorAll('[data-side]').forEach(p=>p.hidden=p.dataset.side!==tab);
  const sb=document.getElementById('savebar');if(sb)sb.style.display=tab==='nodes'?'none':'';
}
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>showTab(b.dataset.tab));
const initTab=new URLSearchParams(location.search).get('tab');
if(initTab&&['conn','ops','nodes'].includes(initTab))showTab(initTab);else showTab('conn');
const connPanel=document.querySelector('[data-panel="conn"]');
if(connPanel){connPanel.addEventListener('input',()=>setDirty(true));connPanel.addEventListener('change',()=>setDirty(true))}
async function saveConn(){
  const payload=document.getElementById('editPayload').value;
  const body={version:Number(document.getElementById('srcVersion').value||1),name:document.getElementById('editName').value,refreshMinutes:Number(document.getElementById('editRefresh').value||0),enabled:document.getElementById('editEnabled').checked};
  if(payload)body.payload=payload;
  const j=await api('/admin/api/sources/'+srcId,{method:'PUT',body:JSON.stringify(body)});
  document.getElementById('srcVersion').value=String(j.source.version);
  initialConn.name=body.name;initialConn.refreshMinutes=body.refreshMinutes;initialConn.enabled=body.enabled;
  const payloadEl=document.getElementById('editPayload');if(payloadEl)payloadEl.value='';
  return j;
}
const opLabels={filter_exclude:'排除匹配',filter_include:'只保留匹配',regex_replace:'替换名称',rename_template:'模板改名',region_badge:'添加地区标识',remove_flag:'去除国旗',sort:'排序',dedupe:'去重'};
const presets={exclude:{op:'filter_exclude',pattern:'官网|剩余流量|过期'},include:{op:'filter_include',pattern:''},replace:{op:'regex_replace',pattern:'\\\\s*·\\\\s*IEPL|\\\\s*\\\\d+\\\\.\\\\d+x',replacement:''},badge:{op:'region_badge'},rename:{op:'rename_template',template:'{name}'},remove_flag:{op:'remove_flag'},sort:{op:'sort',field:'name',order:'asc'},dedupe:{op:'dedupe'}};
const opsTa=document.getElementById('opsJson');const opsVisual=document.getElementById('opsVisual');
let currentOps=[];
function opFieldHtml(op,i){const idx=String(i);const v=x=>esc(String(x??''));
  if(op.op==='filter_exclude'||op.op==='filter_include')return '<label class="flabel">匹配内容（支持正则）<input data-op-index="'+idx+'" data-field="pattern" value="'+v(op.pattern??op.value??'')+'"></label>';
  if(op.op==='regex_replace')return '<label class="flabel">匹配正则<input data-op-index="'+idx+'" data-field="pattern" value="'+v(op.pattern)+'"></label><label class="flabel">替换为<input data-op-index="'+idx+'" data-field="replacement" value="'+v(op.replacement)+'"></label>';
  if(op.op==='rename_template')return '<label class="flabel">名称模板（支持 {name} / {country} / {proto}）<input data-op-index="'+idx+'" data-field="template" value="'+v(op.template??'{name}')+'"></label>';
  if(op.op==='region_badge')return '<label class="flabel">地区标识（留空使用国家码）<input data-op-index="'+idx+'" data-field="value" value="'+v(op.value??op.template??'')+'"></label>';
  if(op.op==='sort')return '<div class="rowflex"><span style="flex:1"><label class="flabel">排序字段<select data-op-index="'+idx+'" data-field="field"><option value="name"'+(op.field!=='country'?' selected':'')+'>名称</option><option value="country"'+(op.field==='country'?' selected':'')+'>地区</option></select></label></span><span style="flex:1"><label class="flabel">方向<select data-op-index="'+idx+'" data-field="order"><option value="asc"'+(op.order!=='desc'?' selected':'')+'>升序</option><option value="desc"'+(op.order==='desc'?' selected':'')+'>降序</option></select></label></span></div>';
  return '<p class="hint">无需额外参数</p>'}
function renderVisualOps(){
  if(!opsVisual)return;
  if(!currentOps.length){opsVisual.innerHTML='<div class="notice info"><div class="grow">原样保留所有节点。选择下方步骤开始处理。</div></div>';return}
  opsVisual.innerHTML=currentOps.map((op,i)=>'<div class="op-card"><div class="rowflex" style="flex-wrap:nowrap"><strong>'+(i+1)+'. '+esc(opLabels[op.op]||op.op||'规则')+'</strong><span class="spacer"></span><label class="checkline small-text"><input type="checkbox" data-op-index="'+i+'" data-field="enabled"'+(op.enabled===false?'':' checked')+'> 启用</label></div>'+opFieldHtml(op,i)+'<div class="rowflex" style="margin-top:8px"><button type="button" class="link-btn op-move" data-index="'+i+'" data-dir="-1">上移</button><button type="button" class="link-btn op-move" data-index="'+i+'" data-dir="1">下移</button><span class="spacer"></span><button type="button" class="link-btn danger op-del" data-index="'+i+'">移除规则</button></div></div>').join('');
}
function syncOpsJson(){if(opsTa)opsTa.value=JSON.stringify(currentOps,null,2)}
function loadVisualOps(){if(!opsTa)return;try{const p=JSON.parse(opsTa.value||'[]');currentOps=Array.isArray(p)?p:[]}catch{currentOps=[]}renderVisualOps()}
document.querySelectorAll('.preset-op').forEach(b=>b.onclick=()=>{currentOps.push(JSON.parse(JSON.stringify(presets[b.dataset.op])));syncOpsJson();renderVisualOps();setDirty(true);scheduleRulesPreview()});
if(opsVisual){
  const applyField=t=>{const idx=Number(t.dataset.opIndex);if(!Number.isInteger(idx)||!currentOps[idx])return;const field=t.dataset.field;if(!field)return;if(t.type==='checkbox')currentOps[idx][field]=t.checked;else{currentOps[idx][field]=t.value;if(field==='pattern'&&(currentOps[idx].op==='filter_exclude'||currentOps[idx].op==='filter_include'))delete currentOps[idx].value}syncOpsJson();setDirty(true);scheduleRulesPreview()};
  opsVisual.addEventListener('input',e=>applyField(e.target));
  opsVisual.addEventListener('change',e=>applyField(e.target));
  opsVisual.addEventListener('click',e=>{const btn=e.target.closest('button');if(!btn)return;const idx=Number(btn.dataset.index);if(!Number.isInteger(idx)||!currentOps[idx])return;if(btn.classList.contains('op-del'))currentOps.splice(idx,1);else if(btn.classList.contains('op-move')){const nx=idx+Number(btn.dataset.dir);if(nx<0||nx>=currentOps.length)return;const tmp=currentOps[idx];currentOps[idx]=currentOps[nx];currentOps[nx]=tmp}else return;syncOpsJson();renderVisualOps();setDirty(true);scheduleRulesPreview()});
}
if(opsTa)opsTa.addEventListener('input',()=>{setDirty(true);try{const p=JSON.parse(opsTa.value||'[]');if(Array.isArray(p)){currentOps=p;renderVisualOps()}}catch{}scheduleRulesPreview()});
loadVisualOps();
let sourceOutputs=[];let previewSeq=0;let previewTimer=null;
async function renderRulesPreview(){
  const summary=document.getElementById('ruleSummary');const box=document.getElementById('ruleRows');const impact=document.getElementById('ruleImpact');
  if(!opsTa||!summary||!box||!impact)return;
  let ops=[];try{const p=JSON.parse(opsTa.value||'[]');if(!Array.isArray(p))throw new Error('必须为 JSON 数组');ops=p}catch(e){summary.textContent='规则 JSON 格式有误';box.innerHTML='<p class="err-text">'+esc(e.message)+'</p>';return}
  const seq=++previewSeq;
  try{
    const j=await api('/admin/api/sources/'+srcId+'/operators/preview',{method:'POST',body:JSON.stringify({operators:ops})});
    if(seq!==previewSeq)return;
    const rows=Array.isArray(j.rows)?j.rows:[];
    summary.textContent='保留 '+j.keptCount+' 个，过滤 '+j.droppedCount+' 个，改名 '+j.renamedCount+' 个';
    const only=document.getElementById('onlyChanged')?.checked;
    const visible=rows.filter(r=>!only||!r.keep||r.name!==r.raw);
    box.innerHTML=visible.length?visible.map(r=>'<div class="diag-row" style="border-color:var(--dark-line)"><span>'+esc(r.raw)+'</span><span class="v" style="'+(r.keep?'':'color:#ff9e85')+'">'+(r.keep?esc(r.name):'已过滤')+'</span></div>').join(''):'<p class="muted">暂无节点</p>';
    const affected=sourceOutputs.filter(o=>{try{const sel=JSON.parse(o.selection_json||'{}');return Array.isArray(sel.sources)&&sel.sources.map(Number).includes(srcId)}catch{return false}});
    const names=affected.map(o=>String(o.name));
    let text=names.length?('保存后会影响 '+names.length+' 个出口：'+names.join('、')+'。'):'还没有出口引用这个源。';
    if(names.length&&j.keptCount===0)text+=' 处理结果没有可用节点，这些出口将无法下发。';
    impact.textContent=text;
  }catch(e){if(seq!==previewSeq)return;summary.textContent=e.message;box.innerHTML='<p class="err-text">'+esc(e.message)+'</p>'}
}
function scheduleRulesPreview(){if(previewTimer)clearTimeout(previewTimer);previewTimer=setTimeout(renderRulesPreview,220)}
api('/admin/api/outputs').then(oj=>{sourceOutputs=Array.isArray(oj.outputs)?oj.outputs:[];renderRulesPreview()}).catch(e=>{const s=document.getElementById('ruleSummary');if(s)s.textContent=e.message});
const oc=document.getElementById('onlyChanged');if(oc)oc.addEventListener('change',renderRulesPreview);
async function saveOps(){
  const ops=JSON.parse(opsTa.value||'[]');
  const j=await api('/admin/api/sources/'+srcId+'/operators',{method:'PUT',body:JSON.stringify({operators:ops,expectedOpsVersion:Number(document.getElementById('opsVersion').value||1)})});
  document.getElementById('opsVersion').value=String(j.opsVersion);
  initialOpsJson=opsTa?opsTa.value:initialOpsJson;
  return j;
}
const saveMsg=document.getElementById('saveMsg');
async function saveAll(){
  const btn=document.getElementById('saveAllBtn');btn.disabled=true;saveMsg.innerHTML='';
  try{
    const payloadEl=document.getElementById('editPayload');
    const connDirtyNow=document.getElementById('editName').value!==initialConn.name
      || Number(document.getElementById('editRefresh').value||0)!==initialConn.refreshMinutes
      || document.getElementById('editEnabled').checked!==initialConn.enabled
      || (payloadEl&&payloadEl.value!=='');
    const opsDirtyNow=!isPending&&opsTa&&opsTa.value!==initialOpsJson;
    if(!connDirtyNow&&!opsDirtyNow){toast('没有修改');btn.disabled=false;return}
    if(connDirtyNow)await saveConn();
    let opsResult=null;
    if(opsDirtyNow)opsResult=await saveOps();
    setDirty(false);
    if(opsResult&&opsResult.refreshStatus==='pending_review'){saveMsg.innerHTML='<span class="warn-text">已保存；新快照差异过大，等待确认</span>';setTimeout(()=>location.reload(),1100);return}
    location.reload();
  }catch(e){saveMsg.innerHTML='<span class="err-text">'+esc(e.message)+'</span>'}
  btn.disabled=false;
}
document.getElementById('saveAllBtn').onclick=saveAll;
document.getElementById('cancelEditBtn').onclick=async()=>{if(await guardLeave())location.href='/admin/sources'};
const refreshBtn=document.getElementById('refreshBtn');
if(refreshBtn)refreshBtn.onclick=async()=>{refreshBtn.disabled=true;try{const j=await api('/admin/api/sources/'+srcId+'/refresh',{method:'POST',body:'{}'});if(j&&j.status==='pending_review'){location.href='/admin/sources/'+srcId+'?tab=ops&snapshot=1';return}location.reload()}catch(e){toast(e.message);refreshBtn.disabled=false}};
const delBtn=document.getElementById('deleteSourceBtn');
if(delBtn)delBtn.onclick=async()=>{
  let linked=0;
  try{const oj=await api('/admin/api/outputs');linked=(oj.outputs||[]).filter(o=>{try{const sel=JSON.parse(o.selection_json||'{}');return Array.isArray(sel.sources)&&sel.sources.map(Number).includes(srcId)}catch{return false}}).length}catch{}
  if(linked>0){toast('请先在关联出口中移除此来源（'+linked+' 个出口引用）');return}
  if(!await confirmModal('删除订阅源？','删除后其节点将不再进入任何出口，此操作无法撤销。','删除',true))return;
  try{await api('/admin/api/sources/'+srcId,{method:'DELETE'});setDirty(false);location.href='/admin/sources'}catch(e){toast(e.message)}
};
async function openSnapshot(){
  if(isDirty()){toast('请先保存修改，再处理快照');return}
  let diff=null;try{diff=JSON.parse(document.getElementById('diffData')?.textContent||'null')}catch{}
  const oldCount=diff&&typeof diff.oldCount==='number'?diff.oldCount:'?';
  const newCount=diff&&typeof diff.newCount==='number'?diff.newCount:'?';
  const dropped=diff?((typeof diff.dropped==='number')?diff.dropped:(Array.isArray(diff.dropped)?diff.dropped.length:0)):0;
  const affected=${safeJson(affectedOutputs.map(o => o.name))};
  const d=openDrawer('确认节点变化',\`
    <div class="notice warn"><div class="grow">当前 \${oldCount} 个节点，候选快照 \${newCount} 个。确认前继续使用原节点，机场用量独立更新。</div></div>
    <div class="diag-row"><span class="k">受影响出口</span><span class="v">\${affected.length ? affected.map(x => esc(x)).join('、') : '暂无'}</span></div>
    <div class="diag-row"><span class="k">将移除节点</span><span class="v">\${dropped} 个</span></div>
  \`, '<button type="button" class="btn" id="snapDiscard">丢弃，保留旧节点</button><button type="button" class="btn primary" id="snapAccept">接受新快照</button>');
  if(!d)return;
  const snapBody=()=>JSON.stringify({expectedOpsVersion:Number(document.getElementById('pendingOpsVersion').value||0),expectedSnapshotHash:document.getElementById('pendingSnapshotHash').value});
  document.getElementById('snapAccept').onclick=async()=>{try{await api('/admin/api/sources/'+srcId+'/accept-pending',{method:'POST',body:snapBody()});location.reload()}catch(e){toast(e.message)}};
  document.getElementById('snapDiscard').onclick=async()=>{if(!await confirmModal('丢弃候选快照？','将保留当前 '+oldCount+' 个节点。','丢弃',true))return;try{await api('/admin/api/sources/'+srcId+'/discard-pending',{method:'POST',body:snapBody()});location.reload()}catch(e){toast(e.message)}};
}
['openSnapshotBtn','openSnapshotBtn2'].forEach(id=>{const el=document.getElementById(id);if(el)el.onclick=openSnapshot});
const nodeSearch=document.getElementById('nodeSearch');
if(nodeSearch)nodeSearch.addEventListener('input',()=>{const q=nodeSearch.value;document.querySelectorAll('.node-row-item').forEach(row=>{row.hidden=!row.textContent.includes(q)})});
if(new URLSearchParams(location.search).get('snapshot')==='1'&&isPending)openSnapshot();
`}} />
        </Shell>
    );
}
