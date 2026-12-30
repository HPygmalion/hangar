/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */
import { Shell, ICONS } from '../ui/shell.js';
import { CLIENT_SCRIPT } from '../ui/client.js';
import { deriveSourceState, parseOutputSelection, stalePinDetails, type StalePinDetail } from '../delivery.js';
import { FORMAT_LABELS, SOURCE_STATE_LABELS } from '../ui/format.js';
import type { Row } from '../store.js';
import type { NormalizedNode } from '../types.js';

export interface EditNode {
    sourceId: number;
    sourceName: string;
    name: string;
    rawName: string;
    country: string;
    nodeKey: string;
    proto: string;
    matchIndex?: string;
}

export interface OutputEditData {
    output: Row;
    sources: Row[];
    templates: Row[];
    allNodes: EditNode[];
    rebindNodes: Array<NormalizedNode & { rawName?: string; sourceId?: number }>;
}

export function renderOutputEditPage(data: OutputEditData) {
    const { output, sources, templates, allNodes, rebindNodes } = data;
    const selection = parseOutputSelection(output.selection_json);
    const selectedSources = new Set((selection.sources ?? []).map(Number));
    const pins = new Set(selection.pins ?? []);
    const mode = selection.mode ?? 'all';
    const selectedEnabledNodes = rebindNodes.filter(n => n.sourceId !== undefined && selectedSources.has(n.sourceId));
    const stalePinList: StalePinDetail[] = stalePinDetails(selection, selectedEnabledNodes);
    const nodeSourceIds = new Map(allNodes.map(n => [n.nodeKey, n.sourceId]));
    const safeJson = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    const editNodesJson = safeJson(allNodes);
    const pinMetaJson = safeJson(selection.pinMeta ?? {});
    const pinsJson = safeJson([...pins]);
    const airportEnabledIds = sources.filter(s => String(s.kind) === 'airport' && Number(s.enabled) === 1).map(s => Number(s.id));
    const initialGiB = output.quota_limit_bytes ? String(Number(output.quota_limit_bytes) / 1073741824) : '';
    const format = String(output.format);
    const isV2ray = format === 'v2ray';

    return (
        <Shell title="编辑出口" active="outputs">
            <a class="back-link" href={`/admin/outputs/${output.id}`}>{ICONS.arrowL} {String(output.name)}</a>
            <div class="page-head">
                <div>
                    <h1 style="display:inline">编辑出口</h1>{' '}
                    <span class="tag neutral">{FORMAT_LABELS[format as keyof typeof FORMAT_LABELS] ?? format} · 格式锁定</span>
                    <p class="lead">格式创建后不可修改；其余项保存后在下次拉取时更新。</p>
                </div>
            </div>
            <input type="hidden" id="outId" value={String(output.id)} />
            <input type="hidden" id="outVersion" value={String(output.version)} />

            <div class="utabs" role="tablist">
                <button type="button" class="on" data-edit-tab="basic">基本配置与策略</button>
                <button type="button" data-edit-tab="sources">来源与节点</button>
                <button type="button" data-edit-tab="quota">用量与配额</button>
            </div>

            <section data-edit-panel="basic">
                <div class="card"><div class="sec-body">
                    <label class="flabel" for="outName">出口名称</label>
                    <input id="outName" type="text" value={String(output.name)} />
                    <p style="margin-top:16px"><label class="checkline"><input type="checkbox" id="outEnabled" checked={Number(output.enabled) === 1} /> 启用出口</label></p>
                    {!isV2ray && (
                        <>
                            <label class="flabel" for="outTemplate">策略模板</label>
                            <select id="outTemplate">
                                {templates.map(t => <option value={String(t.id)} selected={Number(output.policy_template_id) === Number(t.id)}>{String(t.name)}{Number(t.is_default) === 1 ? '（默认）' : ''}</option>)}
                            </select>
                            <p class="hint">修改共享模板或切换模板后，关联出口在下次拉取时更新。</p>
                        </>
                    )}
                    {isV2ray && <div class="notice info" style="margin-top:16px"><div class="grow">V2Ray Base64 仅导出节点链接，不使用策略模板。</div></div>}
                    <div class="notice info" style="margin-top:16px"><div class="grow">客户端格式已锁定为 {FORMAT_LABELS[format as keyof typeof FORMAT_LABELS] ?? format}。如需其他格式，请复制配置新建出口。</div></div>
                </div></div>
            </section>

            <section data-edit-panel="sources" hidden>
                <div class="card"><div class="sec-body">
                    <div class="rowflex" style="flex-wrap:nowrap"><h2 style="margin:0;font-size:16px;flex:1">选择订阅源</h2></div>
                    <div class="src-pick" style="margin-top:12px">
                        {sources.map(s => {
                            const state = deriveSourceState(s);
                            const checked = selectedSources.has(Number(s.id));
                            return (
                                <label class={`sp${checked ? ' on' : ''}`} data-src-card={String(s.id)}>
                                    <input type="checkbox" class="src-check" value={String(s.id)} checked={checked} />
                                    <span style="flex:1"><strong>{String(s.name)}</strong><span class="muted small-text" style="display:block">{SOURCE_STATE_LABELS[state].label} · {Number(s.node_count ?? 0)} 个节点</span></span>
                                </label>
                            );
                        })}
                        {sources.length === 0 && <p class="err-text">还没有订阅源，请先添加。</p>}
                    </div>

                    <h2 style="font-size:16px;margin:22px 0 10px">节点选择</h2>
                    <div class="seg" id="selModeSeg">
                        <button type="button" data-mode="all" class={mode === 'all' ? 'on' : ''}>全部节点</button>
                        <button type="button" data-mode="filter" class={mode === 'filter' ? 'on' : ''}>关键词筛选</button>
                        <button type="button" data-mode="pins" class={mode === 'pins' ? 'on' : ''}>手动选择</button>
                    </div>
                    <div id="filterBox" hidden={mode !== 'filter'}>
                        <label class="flabel" for="kwInclude">名称包含</label>
                        <input id="kwInclude" type="text" value={String(selection.keyword ?? '')} placeholder="例如 香港,日本（逗号分隔，任一命中）" />
                        <label class="flabel" for="kwExclude">名称排除</label>
                        <input id="kwExclude" type="text" value={String(selection.excludeKeyword ?? '')} placeholder="例如 过期" />
                    </div>
                    <div id="pinsBox" hidden={mode !== 'pins'}>
                        <div id="stalePinsBox" style="margin-bottom:12px">
                            {stalePinList.length > 0 && (
                                <div>
                                    <h3 style="margin:0 0 6px">已失效的手选节点（{stalePinList.length}）</h3>
                                    <p class="muted small-text">这些节点当前不在选中的启用来源中。默认保留选择，节点恢复后会自动重新命中；取消勾选才会移除。</p>
                                    {stalePinList.map(detail => (
                                        <div class="stale-pin-row" style="margin:8px 0">
                                            <label class="checkline">
                                                <input type="checkbox" class="pin-check-stale" value={detail.pin} checked />{' '}
                                                <span class="tag warning">已失效</span>
                                                {detail.meta ? <span>{detail.meta.name} <span class="muted small-text">· {detail.meta.proto} · {detail.meta.country}</span></span> : <span class="mono">{detail.pin.slice(0, 12)}…</span>}
                                            </label>
                                            {detail.suggestions.length > 0 && (
                                                <div style="margin:4px 0 0 26px">
                                                    <div class="muted small-text">建议重绑（人工确认，保存后生效）：</div>
                                                    {detail.suggestions.map(s => (
                                                        <div class="rebind-item" style="margin-top:4px" data-source-id={nodeSourceIds.get(s.nodeKey) !== undefined ? String(nodeSourceIds.get(s.nodeKey)) : ''}>
                                                            <span class="rebind-info" style="flex:1">候选：<strong>{s.name}</strong> · {s.proto}{s.reason === 'match_index' ? '（同协议/服务器/端口）' : '（同名同协议）'}</span>
                                                            <button type="button" class="btn small ghost pin-rebind" data-stale={detail.pin} data-target={s.nodeKey}>改用</button>
                                                        </div>
                                                    ))}
                                                </div>
                                            )}
                                            {detail.meta && detail.suggestions.length === 0 && <p class="muted small-text" style="margin:4px 0 0 26px">未找到匹配的现有节点，可手动勾选下方节点。</p>}
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                        <input type="search" id="pinSearch" placeholder="搜索地区、协议或来源" aria-label="搜索节点" style="margin-bottom:10px" />
                        <div class="node-list" id="pinPool">
                            {allNodes.map(n => (
                                <label class="node-row pin-node" data-source-id={String(n.sourceId)} data-search={`${n.name} ${n.proto} ${n.sourceName} ${n.country}`.toLowerCase()} style={`display:${selectedSources.has(n.sourceId) ? 'flex' : 'none'}`}>
                                    <input type="checkbox" class="pin-check" value={n.nodeKey} checked={pins.has(n.nodeKey)} />
                                    <span class="grow">{n.name}</span>
                                    <span class="muted small-text">{n.sourceName} · {n.proto}</span>
                                </label>
                            ))}
                            {allNodes.length === 0 && <p class="muted" style="padding:14px">暂无可选节点。</p>}
                        </div>
                    </div>
                    {mode === 'all' && <p class="hint" id="allModeHint">使用所选来源中全部已确认的有效节点。</p>}
                </div></div>
            </section>

            <section data-edit-panel="quota" hidden>
                <div class="card"><div class="sec-body">
                    <h2 style="font-size:16px;margin:0 0 6px">客户端显示谁的用量？</h2>
                    <div class="seg" id="userinfoSeg">
                        <button type="button" data-ui="none">不显示</button>
                        <button type="button" data-ui="auto">自动第一个有效机场</button>
                        <button type="button" data-ui="pinned">固定指定机场</button>
                    </div>
                    <div id="userinfoSourceBox" hidden>
                        <p class="hint" id="boundDisabledHint" hidden>当前绑定机场已停用：用量头暂不发送，软限将告警放行。更换绑定请在下方重新选择；关闭展示请选上方「不显示」。</p>
                        <label class="flabel" for="userinfoSource">绑定机场</label>
                        <select id="userinfoSource"><option value="">请选择机场</option>{sources.filter(s => String(s.kind) === 'airport').map(s => <option value={String(s.id)} selected={Number(output.userinfo_source_id) === Number(s.id)}>{String(s.name)}</option>)}</select>
                    </div>
                    <h2 style="font-size:16px;margin:24px 0 6px">什么时候停止下发？</h2>
                    <div class="seg" id="quotaSeg">
                        <button type="button" data-qm="none">不限制</button>
                        <button type="button" data-qm="pulls">按拉取次数限制</button>
                        <button type="button" data-qm="upstream">跟随机场上游用量（软限）</button>
                    </div>
                    <div id="quotaPullsBox" hidden>
                        <div class="rowflex" style="margin-top:12px">
                            <span style="flex:1"><label class="flabel" for="quotaLimit">次数上限</label><input id="quotaLimit" type="number" value={output.quota_limit ? String(output.quota_limit) : '100'} /></span>
                            <span style="flex:1"><label class="flabel" for="quotaPeriod">统计周期</label><select id="quotaPeriod"><option value="monthly" selected={String(output.quota_period) === 'monthly'}>每月</option><option value="total" selected={String(output.quota_period) === 'total'}>累计</option></select></span>
                        </div>
                    </div>
                    <div id="quotaUpstreamBox" hidden>
                        <label class="flabel" for="quotaGiB">上游用量上限（GiB）</label>
                        <input id="quotaGiB" type="number" step="any" min="0" value={initialGiB || '50'} />
                        <div class="notice warn" style="margin-top:12px"><div class="grow">按绑定机场的整体已用流量判断。数据缺失或过期时告警放行。软限启用后，变更绑定机场前需先关闭软限并保存。</div></div>
                    </div>
                    <input type="hidden" id="initialQuotaMode" value={String(output.quota_mode)} />
                    <input type="hidden" id="initialQuotaGiB" value={initialGiB} />
                    <input type="hidden" id="initialUserinfoMode" value={String(output.userinfo_mode)} />
                    <input type="hidden" id="initialUserinfoSource" value={output.userinfo_source_id ? String(output.userinfo_source_id) : ''} />
                </div></div>
            </section>

            <div class="savebar">
                <span class="st" data-dirty-label>已保存</span>
                <span class="spacer"></span>
                <a class="btn" href={`/admin/outputs/${output.id}`}>取消</a>
                <button type="button" class="btn primary" id="saveOutBtn">保存修改</button>
            </div>
            <p id="editMsg" style="margin:10px 0 0"></p>

            <div class="card dark" style="margin-top:16px">
                <div class="dark-head"><h2>配置诊断</h2><button type="button" class="btn small" id="diagBtn">重新诊断</button></div>
                <div class="dark-body"><div id="diagBox"><p class="muted">诊断中…</p></div></div>
            </div>

            <script dangerouslySetInnerHTML={{ __html: CLIENT_SCRIPT + EDIT_SCRIPT
                .replace('__AIRPORT_IDS__', () => safeJson(airportEnabledIds))
                .replace('__EDIT_NODES__', () => editNodesJson)
                .replace('__PIN_META__', () => pinMetaJson)
                .replace('__PINS__', () => pinsJson)
                .replace('__INIT_UI_MODE__', () => safeJson(String(output.userinfo_mode)))
                .replace('__INIT_UI_SRC__', () => safeJson(output.userinfo_source_id ? String(output.userinfo_source_id) : ''))
                .replace('__INIT_QM__', () => safeJson(String(output.quota_mode)))
                .replace('__INIT_GIB__', () => safeJson(initialGiB))
            }} />
        </Shell>
    );
}

const EDIT_SCRIPT = `
const airportEnabledIds=new Set(__AIRPORT_IDS__);
const initialQuotaGiB=__INIT_GIB__;
const editNodes=__EDIT_NODES__;const editPinMeta=__PIN_META__;const selectedPins=new Set(__PINS__);
let selModeSegValue='all';
function showEditTab(tab){
  document.querySelectorAll('[data-edit-tab]').forEach(b=>b.classList.toggle('on',b.dataset.editTab===tab));
  document.querySelectorAll('[data-edit-panel]').forEach(p=>p.hidden=p.dataset.editPanel!==tab);
}
document.querySelectorAll('[data-edit-tab]').forEach(b=>b.onclick=()=>showEditTab(b.dataset.editTab));
function metaForPin(pin){if(editPinMeta[pin])return editPinMeta[pin];const n=editNodes.find(x=>x.nodeKey===pin);if(!n)return null;return {name:n.rawName||n.name,proto:n.proto,country:n.country,matchIndex:n.matchIndex}}
function selectedSourceIdSet(){return new Set([...document.querySelectorAll('.src-check:checked')].map(x=>x.value))}
function availableEditNodes(){const s=selectedSourceIdSet();return editNodes.filter(n=>s.has(String(n.sourceId)))}
function syncSrcCards(){document.querySelectorAll('[data-src-card]').forEach(el=>el.classList.toggle('on',selectedSourceIdSet().has(el.dataset.srcCard)))}
function syncPinPool(){
  const s=selectedSourceIdSet();
  document.querySelectorAll('.pin-node').forEach(l=>{const on=s.has(l.dataset.sourceId);if(on)l.style.display='flex';else l.style.display='none';const cb=l.querySelector('.pin-check');if(cb)cb.checked=selectedPins.has(cb.value)});
}
function editSuggestions(pin){
  const meta=metaForPin(pin);if(!meta)return [];
  const avail=availableEditNodes();const valid=new Set(avail.filter(n=>selectedPins.has(n.nodeKey)).map(n=>n.nodeKey));
  const seen=new Set();const out=[];
  for(const n of avail){
    if(valid.has(n.nodeKey))continue;
    const byMatch=Boolean(meta.matchIndex&&n.matchIndex===meta.matchIndex);
    const byName=Boolean(meta.name&&(!meta.proto||n.proto===meta.proto)&&(n.name===meta.name||n.rawName===meta.name));
    if(!byMatch&&!byName)continue;
    if(seen.has(n.nodeKey))continue;
    seen.add(n.nodeKey);out.push({n,reason:byMatch?'match_index':'name_proto'});
  }
  out.sort((a,b)=>a.reason===b.reason?a.n.name.localeCompare(b.n.name):a.reason==='match_index'?-1:1);
  return out.slice(0,5);
}
function renderStalePins(){
  const box=document.getElementById('stalePinsBox');if(!box)return;
  const avail=availableEditNodes();const availKeys=new Set(avail.map(n=>n.nodeKey));
  const stale=[...selectedPins].filter(p=>!availKeys.has(p));
  if(!stale.length){box.innerHTML='';return}
  let html='<h3 style="margin:0 0 6px">已失效的手选节点（'+stale.length+'）</h3><p class="muted small-text">这些节点当前不在选中的启用来源中。默认保留选择，节点恢复后会自动重新命中；取消勾选才会移除。</p>';
  for(const pin of stale){
    const meta=metaForPin(pin);const sugs=editSuggestions(pin);
    html+='<div class="stale-pin-row" style="margin:8px 0"><label class="checkline"><input type="checkbox" class="pin-check-stale" value="'+esc(pin)+'" checked> <span class="tag warning">已失效</span>';
    html+=meta?'<span>'+esc(meta.name)+' <span class="muted small-text">· '+esc(meta.proto||'')+' · '+esc(meta.country||'')+'</span></span>':'<span class="mono">'+esc(pin.slice(0,12))+'…</span>';
    html+='</label>';
    if(sugs.length){
      html+='<div style="margin:4px 0 0 26px"><div class="muted small-text">建议重绑（人工确认，保存后生效）：</div>';
      for(const s of sugs){const n=s.n;html+='<div class="rebind-item" style="margin-top:4px"><span class="rebind-info" style="flex:1">候选：<strong>'+esc(n.name)+'</strong> · '+esc(n.proto)+(s.reason==='match_index'?'（同协议/服务器/端口）':'（同名同协议）')+'</span><button type="button" class="btn small ghost pin-rebind" data-stale="'+esc(pin)+'" data-target="'+esc(n.nodeKey)+'">改用</button></div>'}
      html+='</div>';
    }else if(meta){html+='<p class="muted small-text" style="margin:4px 0 0 26px">未找到匹配的现有节点，可手动勾选下方节点。</p>'}
    html+='</div>';
  }
  box.innerHTML=html;
}
function refreshEditCandidates(){syncPinPool();renderStalePins();syncSrcCards()}
const editPinPool=document.getElementById('pinPool');
if(editPinPool)editPinPool.addEventListener('change',e=>{const cb=e.target.closest('.pin-check');if(!cb)return;if(cb.checked)selectedPins.add(cb.value);else selectedPins.delete(cb.value);setDirty(true);refreshEditCandidates()});
const stalePinsBox=document.getElementById('stalePinsBox');
if(stalePinsBox){
  stalePinsBox.addEventListener('change',e=>{const cb=e.target.closest('.pin-check-stale');if(!cb)return;if(cb.checked)selectedPins.add(cb.value);else selectedPins.delete(cb.value);setDirty(true);refreshEditCandidates()});
  stalePinsBox.addEventListener('click',e=>{const b=e.target.closest('.pin-rebind');if(!b)return;const target=availableEditNodes().find(n=>n.nodeKey===b.dataset.target);if(!target){toast('目标节点当前不可选，请刷新页面');return}selectedPins.delete(b.dataset.stale);selectedPins.add(b.dataset.target);setDirty(true);refreshEditCandidates()});
}
const pinSearch=document.getElementById('pinSearch');
if(pinSearch)pinSearch.addEventListener('input',()=>{const q=pinSearch.value.toLowerCase();document.querySelectorAll('.pin-node').forEach(l=>{l.style.opacity=(!q||String(l.dataset.search||'').includes(q))?'1':'0.35'})});
document.querySelectorAll('#selModeSeg button').forEach(b=>b.onclick=()=>{
  document.querySelectorAll('#selModeSeg button').forEach(x=>x.classList.toggle('on',x===b));
  selModeSegValue=b.dataset.mode;
  document.getElementById('filterBox').hidden=selModeSegValue!=='filter';
  document.getElementById('pinsBox').hidden=selModeSegValue!=='pins';
  const hint=document.getElementById('allModeHint');if(hint)hint.style.display=selModeSegValue==='all'?'':'none';
  setDirty(true);
});
function syncModeSegFromServer(current){
  selModeSegValue=current||'all';
  document.querySelectorAll('#selModeSeg button').forEach(x=>x.classList.toggle('on',x.dataset.mode===selModeSegValue));
  document.getElementById('filterBox').hidden=selModeSegValue!=='filter';
  document.getElementById('pinsBox').hidden=selModeSegValue!=='pins';
  const hint=document.getElementById('allModeHint');if(hint)hint.style.display=selModeSegValue==='all'?'':'none';
}
// quota / userinfo two-question sync
let uiMode=__INIT_UI_MODE__;let uiSource=__INIT_UI_SRC__;let quotaModeVal=__INIT_QM__;
function syncUserinfoOptions(){
  const selected=selectedSourceIdSet();const sel=document.getElementById('userinfoSource');
  const boundId=document.getElementById('initialUserinfoSource')?.value||'';
  let valid=false;
  [...sel.options].forEach(o=>{
    if(!o.value)return;
    const isBound=o.value===boundId;
    const keep=(selected.has(o.value)&&airportEnabledIds.has(Number(o.value)))||isBound;
    o.hidden=!keep;o.disabled=!keep&&!isBound;
    if(o.value===sel.value&&(keep||isBound))valid=true;
  });
  // Never silently clear or re-pick an existing binding (even disabled):
  // the server validates it, and a 400 beats a silent switch.
  if(sel.value&&!valid){sel.value='';uiSource='';if(quotaModeVal!=='upstream')uiMode='none'}
  if(quotaModeVal==='upstream'){
    uiMode='pinned';
    if(sel.value)uiSource=sel.value;
    else if(!boundId){const first=[...sel.options].find(o=>o.value&&!o.disabled&&!o.hidden);if(first){sel.value=first.value;uiSource=first.value}}
  }
  else if(sel.value)uiSource=sel.value;
}
function syncQuotaUI(){
  document.querySelectorAll('#userinfoSeg button').forEach(b=>b.classList.toggle('on',b.dataset.ui===uiMode));
  document.querySelectorAll('#quotaSeg button').forEach(b=>b.classList.toggle('on',b.dataset.qm===quotaModeVal));
  document.getElementById('userinfoSourceBox').hidden=uiMode!=='pinned';
  const bdh=document.getElementById('boundDisabledHint');
  if(bdh)bdh.hidden=!(uiMode==='pinned'&&uiSource&&!airportEnabledIds.has(Number(uiSource)));
  document.getElementById('quotaPullsBox').hidden=quotaModeVal!=='pulls';
  document.getElementById('quotaUpstreamBox').hidden=quotaModeVal!=='upstream';
  syncUserinfoOptions();
  document.querySelectorAll('#userinfoSeg button').forEach(b=>b.disabled=quotaModeVal==='upstream');
}
document.querySelectorAll('#userinfoSeg button').forEach(b=>b.onclick=()=>{uiMode=b.dataset.ui;setDirty(true);syncQuotaUI()});
document.querySelectorAll('#quotaSeg button').forEach(b=>b.onclick=()=>{quotaModeVal=b.dataset.qm;setDirty(true);syncQuotaUI()});
document.getElementById('userinfoSource').addEventListener('change',e=>{uiSource=e.target.value;setDirty(true);syncQuotaUI()});
document.querySelectorAll('.src-check').forEach(x=>x.onchange=()=>{setDirty(true);syncQuotaUI();refreshEditCandidates()});
document.querySelectorAll('main input, main select, main textarea').forEach(el=>{
  el.addEventListener('input',()=>setDirty(true));
  el.addEventListener('change',()=>setDirty(true));
});
async function runDiagnosis(){
  const box=document.getElementById('diagBox');if(!box)return;
  try{
    const j=await api('/admin/api/outputs/'+document.getElementById('outId').value+'/test-pull',{method:'POST',body:'{}'});
    const r=j.render||{};const last=j.lastRealPull;
    let html='<div class="diag-row"><span class="k" style="color:#b3c0cb">下发条件预检</span><span class="v">HTTP '+j.status+' · '+esc(j.reason||'')+(j.detail?' · '+esc(j.detail):'')+'</span></div>';
    if(j.alerts&&j.alerts.length)html+='<p style="color:#ffd047;margin:6px 0">'+esc(j.alerts.join('；'))+'</p>';
    html+='<div class="diag-row"><span class="k" style="color:#b3c0cb">配置实际生成（干跑）</span><span class="v">'+(r.ok?('成功 · '+Number(r.bytes||0)+' 字节'):('失败 · '+esc(String(r.error||'未执行'))))+'</span></div>';
    if(r.ok)html+='<div class="diag-row"><span class="k" style="color:#b3c0cb">格式兼容性</span><span class="v">导出 '+Number(r.exported||0)+' / '+Number(j.nodeCount||0)+' 个节点'+(r.droppedCount?'，跳过 '+r.droppedCount+' 个：'+r.dropped.map(x=>esc(x.name)+'('+esc(x.proto)+')').join('、'):'')+'</span></div>';
    html+='<div class="diag-row"><span class="k" style="color:#b3c0cb">最近客户端真实拉取</span><span class="v">'+(last?(fmtTime(last.ts)+' · '+esc(last.status)+' · '+fmtBytes(last.bytes)):'暂无真实拉取记录')+'</span></div>';
    box.innerHTML=html;
  }catch(e){box.innerHTML='<p class="err-text">'+esc(e.message)+'</p>'}
}
document.getElementById('diagBtn').onclick=runDiagnosis;
document.getElementById('saveOutBtn').onclick=async()=>{
  const m=document.getElementById('editMsg');
  try{
    const mode=selModeSegValue;
    const selection={sources:[...document.querySelectorAll('.src-check:checked')].map(x=>Number(x.value)),mode};
    if(mode==='pins')selection.pins=[...selectedPins];
    if(selModeSegValue==='filter'){selection.keyword=document.getElementById('kwInclude').value;selection.excludeKeyword=document.getElementById('kwExclude').value}
    const quotaRaw=document.getElementById('quotaGiB').value;
    const body={
      version:Number(document.getElementById('outVersion').value||1),
      name:document.getElementById('outName').value,
      enabled:document.getElementById('outEnabled').checked,
      selection,
      policyTemplateId:document.getElementById('outTemplate')?Number(document.getElementById('outTemplate').value):null,
      quotaMode:quotaModeVal,
      quotaPeriod:document.getElementById('quotaPeriod').value,
      quotaLimit:quotaModeVal==='pulls'?Number(document.getElementById('quotaLimit').value||0):null,
      userinfoMode:uiMode,
      userinfoSourceId:document.getElementById('userinfoSource').value?Number(document.getElementById('userinfoSource').value):null,
    };
    if(quotaModeVal==='upstream'){
      const gib=Number(quotaRaw||0);
      if(quotaModeVal!==document.getElementById('initialQuotaMode').value||quotaRaw!==document.getElementById('initialQuotaGiB').value||uiMode!==document.getElementById('initialUserinfoMode').value||body.userinfoSourceId!==Number(document.getElementById('initialUserinfoSource').value||0))body.quotaLimitBytes=Math.floor(gib*1073741824);
    }else body.quotaLimitBytes=null;
    await api('/admin/api/outputs/'+document.getElementById('outId').value,{method:'PUT',body:JSON.stringify(body)});
    setDirty(false);
    try{sessionStorage.setItem('hgToast','已保存，下次拉取时更新')}catch{}
    location.href='/admin/outputs/'+document.getElementById('outId').value+'?tab=overview';
  }catch(e){m.innerHTML='<span class="err-text">'+esc(e.message)+'</span>'}
};
const initUsEl=document.getElementById('userinfoSource');if(initUsEl&&uiSource)initUsEl.value=uiSource;
syncModeSegFromServer(document.querySelector('#selModeSeg button.on')?.dataset.mode||'all');
syncQuotaUI();refreshEditCandidates();runDiagnosis();setDirty(false);
const startTab=new URLSearchParams(location.search).get('tab');
if(startTab&&['basic','sources','quota'].includes(startTab))showEditTab(startTab);
`;
