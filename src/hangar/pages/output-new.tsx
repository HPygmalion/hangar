/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */
import { Shell, ICONS } from '../ui/shell.js';
import { CLIENT_SCRIPT } from '../ui/client.js';
import { SOURCE_DRAWER_SCRIPT } from './sources.js';
import { SOURCE_STATE_LABELS } from '../ui/format.js';
import { deriveSourceState } from '../delivery.js';
import { getRuleCatalog } from '../../config/rules.js';
import type { Row } from '../store.js';

export interface CloneConfig {
    name: string;
    format: string;
    selection: import('../delivery.js').OutputSelection;
    policyTemplateId: number | null;
    quotaMode: string;
    quotaPeriod: string;
    quotaLimit: number | null;
    quotaLimitBytes: number | null;
    userinfoMode: string;
    userinfoSourceId: number | null;
}

export interface OutputNewData {
    sources: Row[];
    templates: Row[];
    defaults: { default_format: string; default_template_id: number | null; default_refresh_minutes: number };
    clone: CloneConfig | null;
}

const FORMAT_CARDS = [
    { id: 'clash', name: 'Clash / Mihomo', desc: 'Mihomo YAML 配置' },
    { id: 'singbox', name: 'Sing-box', desc: 'JSON 配置' },
    { id: 'surge', name: 'Surge', desc: 'Surge 配置' },
    { id: 'v2ray', name: 'V2Ray Base64', desc: '仅节点链接，不使用模板' },
];

export function renderNewOutputPage(data: OutputNewData) {
    const { sources, templates, defaults, clone } = data;
    const catalog = getRuleCatalog();
    const tplLite = templates.map(t => {
        let customCount = 0;
        try { const c = JSON.parse(String(t.custom_rules_json ?? '[]')); if (Array.isArray(c)) customCount = c.length; } catch { customCount = 0; }
        return {
            id: Number(t.id), name: String(t.name), is_default: Number(t.is_default) === 1,
            base_preset: String(t.base_preset), selected_rules_json: t.selected_rules_json === null || t.selected_rules_json === undefined ? null : String(t.selected_rules_json),
            auto_select: Number(t.auto_select) === 1, group_by_country: Number(t.group_by_country) === 1, customCount,
            custom_rules_json: String(t.custom_rules_json ?? '[]'),
        };
    });
    const srcLite = sources.map(s => ({
        id: Number(s.id), name: String(s.name), kind: String(s.kind), enabled: Number(s.enabled) === 1,
        node_count: Number(s.node_count ?? 0), state: deriveSourceState(s),
    }));

    return (
        <Shell title="新建出口" active="outputs">
            <a class="back-link" href="/admin/outputs">{ICONS.arrowL} 订阅出口</a>
            <div class="page-head"><div><h1>新建出口</h1></div></div>

            <div id="wizWrap">
                <div class="steps" id="stepDots">
                    <span class="step on" data-dot="1">1　来源与节点</span>
                    <span class="step" data-dot="2">2　格式与分流</span>
                    <span class="step" data-dot="3">3　用量与配额</span>
                </div>
                <div class="wiz-layout">
                    <div style="min-width:0">
                        <section data-step-panel="1">
                            <div class="card"><div class="sec-body">
                                <label class="flabel" for="outName">出口名称</label>
                                <input id="outName" type="text" placeholder="例如 MacBook 主力" />
                                <div class="rowflex" style="margin-top:20px;flex-wrap:nowrap">
                                    <h2 style="margin:0;font-size:16px;flex:1">选择订阅源</h2>
                                    {srcLite.length > 0 && (
                                        <>
                                            <button type="button" class="btn small" id="srcSelectAllBtn">全选</button>
                                            <button type="button" class="btn small" id="srcClearAllBtn">清空</button>
                                        </>
                                    )}
                                    <button type="button" class="btn small" id="addSourceInWiz">{ICONS.plus} 添加源</button>
                                </div>
                                <div class="src-pick" id="srcPickList" style="margin-top:12px">
                                    {srcLite.map(s => (
                                        <label class="sp" data-src-card={String(s.id)}>
                                            <input type="checkbox" class="src-check" value={String(s.id)} />
                                            <span style="flex:1"><strong>{s.name}</strong><span class="muted small-text" style="display:block">{SOURCE_STATE_LABELS[s.state].label} · {s.node_count} 个节点</span></span>
                                        </label>
                                    ))}
                                    {srcLite.length === 0 && <p class="muted small-text">还没有订阅源，点击「添加源」创建。</p>}
                                </div>

                                <h2 style="font-size:16px;margin:22px 0 10px">节点选择</h2>
                                <div class="seg" id="selModeSeg">
                                    <button type="button" data-mode="all" class="on">全部节点</button>
                                    <button type="button" data-mode="filter">关键词筛选</button>
                                    <button type="button" data-mode="pins">手动选择</button>
                                </div>
                                <div id="filterBox" hidden>
                                    <label class="flabel" for="kwInclude">名称包含</label>
                                    <input id="kwInclude" type="text" placeholder="例如 香港" />
                                    <label class="flabel" for="kwExclude">名称排除</label>
                                    <input id="kwExclude" type="text" placeholder="例如 过期" />
                                </div>
                                <div id="pinsBox" hidden>
                                    <p class="hint">使用所选来源中全部已确认的有效节点；勾选将作为手选保存，失效后可到编辑页重绑。</p>
                                    <div id="wizStalePins"></div>
                                    <input type="search" id="pinSearch" placeholder="搜索地区、协议或来源" aria-label="搜索节点" style="margin:8px 0 10px" />
                                    <div class="node-list" id="pinPool"><p class="muted" style="padding:14px">加载节点中…</p></div>
                                </div>
                                <p class="hint" id="allModeHint">使用所选来源中全部已确认的有效节点。</p>
                            </div></div>
                        </section>

                        <section data-step-panel="2" hidden>
                            <div class="card"><div class="sec-body">
                                <h2 style="font-size:16px;margin:0 0 6px">客户端格式</h2>
                                <p class="hint" style="margin-top:0">创建后格式锁定。如需其他格式，可复制配置新建出口。</p>
                                <div class="opt-grid" id="formatGrid">
                                    {FORMAT_CARDS.map(f => (
                                        <button type="button" class={`opt-card${f.id === defaults.default_format ? ' on' : ''}`} data-format={f.id} aria-pressed={f.id === defaults.default_format ? 'true' : 'false'}>
                                            <strong>{f.name}</strong><span class="d">{f.desc}</span>
                                        </button>
                                    ))}
                                </div>
                                <div id="templateBox">
                                    <label class="flabel" for="outTemplate">策略模板</label>
                                    <select id="outTemplate">
                                        {tplLite.map(t => <option value={String(t.id)}>{t.name}{t.is_default ? '（默认）' : ''}</option>)}
                                    </select>
                                    <p class="small-text muted" id="tplMeta" style="margin:8px 0 0"></p>
                                    <div class="rowflex" style="margin-top:8px;justify-content:flex-start">
                                        <button type="button" class="link-btn" id="tplRulesToggle">展开规则详情</button>
                                        <button type="button" class="link-btn" id="tplAdjustBtn">调整并另存为新模板</button>
                                    </div>
                                    <div class="chiprow" id="tplRuleChips" hidden style="margin-top:10px"></div>
                                </div>
                                <div class="notice info" id="v2rayNotice" hidden style="margin-top:16px"><div class="grow">V2Ray Base64 仅导出节点链接，跳过策略模板。</div></div>
                            </div></div>
                        </section>

                        <section data-step-panel="3" hidden>
                            <div class="card"><div class="sec-body">
                                <h2 style="font-size:16px;margin:0 0 6px">客户端显示谁的用量？</h2>
                                <div class="seg" id="userinfoSeg">
                                    <button type="button" data-ui="none" class="on">不显示</button>
                                    <button type="button" data-ui="auto">自动第一个有效机场</button>
                                    <button type="button" data-ui="pinned">固定指定机场</button>
                                </div>
                                <div id="userinfoSourceBox" hidden>
                                    <label class="flabel" for="userinfoSource">绑定机场</label>
                                    <select id="userinfoSource"><option value="">请选择机场</option></select>
                                </div>
                                <h2 style="font-size:16px;margin:24px 0 6px">什么时候停止下发？</h2>
                                <div class="seg" id="quotaSeg">
                                    <button type="button" data-qm="none" class="on">不限制</button>
                                    <button type="button" data-qm="pulls">按拉取次数限制</button>
                                    <button type="button" data-qm="upstream">跟随机场上游用量（软限）</button>
                                </div>
                                <div id="quotaPullsBox" hidden>
                                    <div class="rowflex" style="margin-top:12px">
                                        <span style="flex:1"><label class="flabel" for="quotaLimit">拉取次数上限</label><input id="quotaLimit" type="number" value="100" /></span>
                                        <span style="flex:1"><label class="flabel" for="quotaPeriod">统计周期</label><select id="quotaPeriod"><option value="monthly">每月</option><option value="total">累计</option></select></span>
                                    </div>
                                </div>
                                <div id="quotaUpstreamBox" hidden>
                                    <label class="flabel" for="quotaGiB">上游用量上限（GiB）</label>
                                    <input id="quotaGiB" type="number" step="any" min="0" value="50" />
                                    <div class="notice warn" style="margin-top:12px"><div class="grow">按绑定机场的整体已用流量判断。数据缺失或过期时告警放行。上游软限与客户端用量固定使用同一个机场。</div></div>
                                </div>
                                <p id="outMsg" class="err-text" style="margin:14px 0 0"></p>
                            </div></div>
                        </section>

                        <div class="savebar">
                            <button type="button" class="btn" id="wizCancel">取消</button>
                            <button type="button" class="btn" id="wizBack" hidden>上一步</button>
                            <span class="spacer"></span>
                            <button type="button" class="btn primary" id="wizNext">下一步</button>
                            <button type="button" class="btn primary" id="wizCreate" hidden>创建并获取链接</button>
                        </div>
                    </div>

                    <aside class="card dark sticky-side" aria-label="订阅摘要">
                        <div class="dark-head"><h2>订阅摘要</h2></div>
                        <div class="dark-body">
                            <div class="summary-row"><span class="k">已选来源</span><span class="v" id="sumSources">—</span></div>
                            <div class="summary-row"><span class="k">筛选后节点</span><span class="v num" id="sumNodes">0 / 100</span></div>
                            <div class="summary-row"><span class="k">目标格式</span><span class="v" id="sumFormat">—</span></div>
                            <div class="summary-row"><span class="k">预计导出</span><span class="v num" id="sumExported">—</span></div>
                            <div class="summary-row"><span class="k">策略模板</span><span class="v" id="sumTemplate">—</span></div>
                            <div class="summary-row"><span class="k">用量展示</span><span class="v" id="sumUserinfo">不显示</span></div>
                            <div class="summary-row"><span class="k">配额</span><span class="v" id="sumQuota">不限制</span></div>
                            <div id="sumWarn"></div>
                            <button type="button" class="btn" id="nodeDetailBtn" style="width:100%;justify-content:center;margin-top:14px;background:#2b3641;border-color:#414b54;color:#fff">查看节点明细</button>
                        </div>
                    </aside>
                </div>
            </div>

            <div id="successWrap" hidden>
                <div class="card"><div class="sec-body link-panel" style="padding-top:22px">
                    <span class="tag good">创建成功</span>
                    <h2 id="okName" style="font-size:22px;margin:12px 0 2px"></h2>
                    <p class="muted" id="okMeta" style="margin:0"></p>
                    <div class="qr-box"><canvas id="okQr" width="372" height="372"></canvas></div>
                    <div class="link-code mono" id="newUrl"></div>
                    <div class="notice warn" style="margin-top:14px"><div class="grow">链接仅展示一次。关闭页面后将无法再次查看这条链接，请先复制保存。</div></div>
                    <div class="rowflex" style="margin-top:16px">
                        <button type="button" class="btn primary" id="copyUrlBtn" style="flex:1;justify-content:center">复制链接</button>
                        <a class="btn" id="savedLinkBtn" href="/admin/outputs">已保存，查看出口</a>
                    </div>
                </div></div>
            </div>

            <script src="/hangar-qrcode.js"></script>
            <script type="application/json" id="wizData" dangerouslySetInnerHTML={{ __html: JSON.stringify({ sources: srcLite, templates: tplLite, catalog, defaults, clone }).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') }} />
            <script dangerouslySetInnerHTML={{ __html: CLIENT_SCRIPT + SOURCE_DRAWER_SCRIPT + WIZARD_SCRIPT }} />
        </Shell>
    );
}

const WIZARD_SCRIPT = `
const W=JSON.parse(document.getElementById('wizData').textContent||'{}');
const sourcesState=W.sources||[];const templatesState=W.templates||[];const catalog=W.catalog||{rules:[],presets:[]};const defaults=W.defaults||{};
const airportEnabledIds=new Set(sourcesState.filter(s=>s.kind==='airport'&&s.enabled).map(s=>s.id));
const FORMAT_NAMES={clash:'Clash / Mihomo',singbox:'Sing-box',surge:'Surge',v2ray:'V2Ray Base64'};
let step=1;let format=defaults.default_format||'clash';let selMode='all';
let uiMode='none';let uiSource='';let quotaModeVal='none';let nodesPool=[];let pinsChecked=new Set();
let dryResult=null;let dryTimer=null;let poolLoaded=false;
const $=id=>document.getElementById(id);
function checkedSourceIds(){return [...document.querySelectorAll('.src-check:checked')].map(x=>Number(x.value))}
function sourceById(id){return sourcesState.find(s=>s.id===Number(id))}
function currentTemplate(){return templatesState.find(t=>t.id===Number($('outTemplate').value))||null}
function templateRules(t){
  if(!t)return [];
  if(t.selected_rules_json){try{const p=JSON.parse(t.selected_rules_json);if(Array.isArray(p)&&p.length)return p}catch{}}
  const p=catalog.presets.find(x=>x.id===t.base_preset);return p?p.rules:[];
}
function templatePresetLabel(t){
  const ids=templateRules(t);const key=l=>[...l].sort().join('\\n');
  for(const p of catalog.presets){if(key(p.rules)===key(ids))return p.label}
  return '自定义';
}
function selection(){
  const sel={sources:checkedSourceIds(),mode:selMode};
  if(selMode==='pins')sel.pins=[...pinsChecked];
  if(selMode==='filter'){sel.keyword=$('kwInclude').value;sel.excludeKeyword=$('kwExclude').value}
  return sel;
}
function poolNodes(){const ids=new Set(checkedSourceIds());return nodesPool.filter(n=>ids.has(n.sourceId))}
function matchedNodes(){
  const pool=poolNodes();
  if(selMode==='pins')return pool.filter(n=>pinsChecked.has(n.nodeKey));
  if(selMode==='filter'){
    const terms=v=>String(v||'').split(/[,，]/).map(x=>x.trim()).filter(Boolean);
    const inc=terms($('kwInclude').value);const exc=terms($('kwExclude').value);let out=pool;
    if(inc.length)out=out.filter(n=>inc.some(t=>n.name.includes(t)));
    if(exc.length)out=out.filter(n=>!exc.some(t=>n.name.includes(t)));
    return out;
  }
  return pool;
}
function renderPinPool(){
  const box=$('pinPool');const pool=poolNodes();const prevChecked=new Set(pinsChecked);
  const q=($('pinSearch')?$('pinSearch').value:'');
  if(!pool.length){box.innerHTML='<p class="muted" style="padding:14px">所选来源暂无可选节点。</p>';renderWizStalePins();return}
  box.innerHTML=pool.map(n=>{
    const dim=q&&!String(n.name+' '+n.proto+' '+n.sourceName+' '+n.country).toLowerCase().includes(q.toLowerCase())?' style="opacity:.35"':'';
    return '<label class="node-row" data-nodekey="'+esc(n.nodeKey)+'"'+dim+'><input type="checkbox" class="pin-check" value="'+esc(n.nodeKey)+'"'+(prevChecked.has(n.nodeKey)?' checked':'')+' /><span class="grow">'+esc(n.name)+'</span><span class="muted small-text">'+esc(n.sourceName)+' · '+esc(n.proto)+'</span></label>';
  }).join('');
  box.querySelectorAll('.pin-check').forEach(cb=>cb.onchange=()=>{if(cb.checked)pinsChecked.add(cb.value);else pinsChecked.delete(cb.value);setDirty(true);updateSummary();scheduleDryRun()});
  renderWizStalePins();
}
function renderWizStalePins(){
  const box=$('wizStalePins');if(!box||!poolLoaded)return;
  const poolKeys=new Set(poolNodes().map(n=>n.nodeKey));
  const stale=[...pinsChecked].filter(p=>!poolKeys.has(p));
  if(selMode!=='pins'||!stale.length){box.innerHTML='';return}
  const meta=(W.clone&&W.clone.selection&&W.clone.selection.pinMeta)||{};
  box.innerHTML='<div class="notice warn" style="margin-bottom:12px"><div class="grow"><strong>保留的失效手选节点（'+stale.length+' 个）</strong><div class="small-text">不在当前所选来源的节点池中，恢复后会自动重新命中；不需要时可移除。</div>'+stale.map(p=>{const m=meta[p]||{};return '<div class="rowflex" style="margin-top:6px"><span style="flex:1">'+esc(m.name||p.slice(0,12)+'…')+' <span class="muted small-text">'+esc(m.proto||'')+' '+esc(m.country||'')+'</span></span><button type="button" class="btn small" data-remove-stale="'+esc(p)+'">移除</button></div>'}).join('')+'</div></div>';
  box.querySelectorAll('[data-remove-stale]').forEach(b=>b.onclick=()=>{pinsChecked.delete(b.dataset.removeStale);setDirty(true);renderWizStalePins();updateSummary();scheduleDryRun()});
}
async function loadPool(){
  try{const j=await api('/admin/api/nodes');nodesPool=Array.isArray(j.nodes)?j.nodes:[];poolLoaded=true}catch{nodesPool=[]}
  renderPinPool();updateSummary();scheduleDryRun();
}
function syncUserinfoOptions(){
  const sel=$('userinfoSource');const selected=new Set(checkedSourceIds().map(String));
  while(sel.options.length>1)sel.remove(1);
  for(const s of sourcesState){
    if(s.kind!=='airport'||!s.enabled||!selected.has(String(s.id)))continue;
    const o=document.createElement('option');o.value=String(s.id);o.textContent=s.name;sel.appendChild(o);
  }
  // Retain an existing/cloned binding even when its airport is disabled
  // or currently unselected; never silently substitute another airport.
  if(uiSource&&![...sel.options].some(o=>o.value===String(uiSource))){
    const b=sourceById(uiSource);
    if(b){const o=document.createElement('option');o.value=String(b.id);o.textContent=b.name+(b.enabled?'':'（已停用）');sel.appendChild(o)}
  }
  if(sel.value)uiSource=sel.value;
  else if(uiSource&&[...sel.options].some(o=>o.value===String(uiSource)))sel.value=String(uiSource);
  if(quotaModeVal==='upstream'){
    uiMode='pinned';
    if(!sel.value&&!uiSource){const first=sel.options[1];if(first)sel.value=first.value}
    if(sel.value)uiSource=sel.value;
  }
}
function syncQuotaUI(){
  document.querySelectorAll('#userinfoSeg button').forEach(b=>b.classList.toggle('on',b.dataset.ui===uiMode));
  document.querySelectorAll('#quotaSeg button').forEach(b=>b.classList.toggle('on',b.dataset.qm===quotaModeVal));
  $('userinfoSourceBox').hidden=uiMode!=='pinned';
  $('quotaPullsBox').hidden=quotaModeVal!=='pulls';
  $('quotaUpstreamBox').hidden=quotaModeVal!=='upstream';
  document.querySelectorAll('#userinfoSeg button').forEach(b=>b.disabled=quotaModeVal==='upstream');
  syncUserinfoOptions();updateSummary();
}
function updateSummary(){
  const ids=checkedSourceIds();
  $('sumSources').textContent=ids.length?ids.map(id=>{const s=sourceById(id);return s?s.name:'#'+id}).join('、'):'未选择';
  const n=poolLoaded?matchedNodes().length:ids.reduce((a,id)=>{const s=sourceById(id);return a+(s?s.node_count:0)},0);
  $('sumNodes').textContent=n+' / 100';
  $('sumNodes').style.color=n>100?'#ff9e85':'';
  $('sumFormat').textContent=FORMAT_NAMES[format]||format;
  const tpl=currentTemplate();
  $('sumTemplate').textContent=format==='v2ray'?'跳过':(tpl?tpl.name:'—');
  const uiText=uiMode==='pinned'?('固定：'+(($('userinfoSource').selectedOptions[0]||{}).textContent||'未绑定')):uiMode==='auto'?'自动第一个有效机场':'不显示';
  $('sumUserinfo').textContent=uiText;
  let qText='不限制';
  if(quotaModeVal==='pulls')qText=($('quotaPeriod').value==='total'?'累计':'每月')+'拉取 · '+($('quotaLimit').value||0)+' 次';
  if(quotaModeVal==='upstream')qText='软限 · '+($('quotaGiB').value||0)+' GiB';
  $('sumQuota').textContent=qText;
  const warn=$('sumWarn');let html='';
  if(n>100)html+='<div class="notice bad" style="margin-top:12px"><div class="grow">超过 100 个节点，请缩小选择范围。</div></div>';
  else if(poolLoaded&&n===0)html+='<div class="notice warn" style="margin-top:12px"><div class="grow">暂无可导出的节点。</div></div>';
  if(dryResult&&dryResult.droppedCount>0)html+='<div class="notice warn" style="margin-top:12px"><div class="grow">'+esc(FORMAT_NAMES[format]||format)+' 将跳过 '+dryResult.droppedCount+' 个不兼容节点：'+dryResult.dropped.slice(0,4).map(x=>esc(x.name)).join('、')+(dryResult.droppedCount>4?' 等':'')+'。</div></div>';
  if(dryResult)$('sumExported').textContent=dryResult.exported+' 个';
  warn.innerHTML=html;
  const meta=$('tplMeta');
  if(meta&&tpl&&format!=='v2ray'){
    meta.textContent=templatePresetLabel(tpl)+' · '+templateRules(tpl).length+' 条规则 · '+(tpl.auto_select?'自动选择开启':'手动选择')+' · '+(tpl.group_by_country?'按地区分组':'平铺')+' · '+tpl.customCount+' 个自定义分组';
  }
  const chips=$('tplRuleChips');
  if(chips&&tpl){
    const ruleMap={};catalog.rules.forEach(r=>ruleMap[r.id]=r.label);
    chips.innerHTML=templateRules(tpl).map(id=>'<span class="chip">'+esc(ruleMap[id]||id)+'</span>').join('');
  }
}
async function dryRun(){
  dryResult=null;
  if(!checkedSourceIds().length){updateSummary();return}
  try{
    const body={format,selection:selection(),policyTemplateId:format==='v2ray'?null:Number($('outTemplate').value||0)};
    dryResult=await api('/admin/api/outputs/dry-run',{method:'POST',body:JSON.stringify(body)});
  }catch(e){dryResult=null}
  updateSummary();
}
function scheduleDryRun(){if(dryTimer)clearTimeout(dryTimer);dryTimer=setTimeout(dryRun,300)}
function showStep(n){
  step=n;
  document.querySelectorAll('[data-step-panel]').forEach(p=>p.hidden=Number(p.dataset.stepPanel)!==n);
  document.querySelectorAll('[data-dot]').forEach(d=>{
    const dn=Number(d.dataset.dot);
    d.classList.toggle('on',dn===n);d.classList.toggle('done',dn<n);
  });
  $('wizBack').hidden=n===1;
  $('wizNext').hidden=n===3;
  $('wizCreate').hidden=n!==3;
  $('wizNext').textContent=n===1?'下一步：格式与分流':'下一步：用量与配额';
  if(n===3)scheduleDryRun();
}
function validateStep1(){
  if(!checkedSourceIds().length){toast('至少选择一个订阅源');return false}
  if(!poolLoaded){toast('节点加载中，请稍候');return false}
  const n=matchedNodes().length;
  if(n<1||n>100){toast('请选择 1 至 100 个节点（当前 '+n+' 个）');return false}
  return true;
}
$('wizNext').onclick=async()=>{
  if(step===1){if(!validateStep1())return;showStep(2)}
  else if(step===2){
    if(format!=='v2ray'&&!currentTemplate()){toast('请选择策略模板');return}
    await dryRun();
    if(dryResult&&dryResult.exported<1){toast('当前格式没有可导出的节点');return}
    showStep(3);
  }
};
$('wizBack').onclick=()=>showStep(Math.max(1,step-1));
$('wizCancel').onclick=async()=>{if(await guardLeave())location.href='/admin/outputs'};
$('wizCreate').onclick=async()=>{
  const msg=$('outMsg');msg.textContent='';
  const name=$('outName').value;
  if(!name){msg.textContent='请填写出口名称';showStep(1);return}
  if(!validateStep1()){showStep(1);return}
  if(quotaModeVal==='upstream'&&!$('userinfoSource').value){msg.textContent='请选择已启用且已选中的绑定机场';return}
  if(uiMode==='pinned'&&!$('userinfoSource').value){msg.textContent='请选择绑定机场';return}
  const gib=Number($('quotaGiB').value||0);
  const body={
    name,format,selection:selection(),
    policyTemplateId:format==='v2ray'?null:Number($('outTemplate').value||0),
    quotaMode:quotaModeVal,quotaPeriod:$('quotaPeriod').value,
    quotaLimit:quotaModeVal==='pulls'?Number($('quotaLimit').value||0):null,
    quotaLimitBytes:quotaModeVal==='upstream'?Math.floor(gib*1073741824):null,
    userinfoMode:uiMode,userinfoSourceId:$('userinfoSource').value?Number($('userinfoSource').value):null,
  };
  const btn=$('wizCreate');btn.disabled=true;
  try{
    const j=await api('/admin/api/outputs',{method:'POST',body:JSON.stringify(body)});
    showSuccess(j,body);
  }catch(e){msg.textContent=e.message;btn.disabled=false}
};
let linkShown=false;let linkSaved=false;
function showSuccess(j,body){
  linkShown=true;setDirty(false);
  $('wizWrap').hidden=true;$('successWrap').hidden=false;
  const abs=new URL(j.url,location.origin).href;
  $('newUrl').textContent=abs;window.scrollTo(0,0);
  $('okName').textContent=body.name;
  $('okMeta').textContent=(FORMAT_NAMES[format]||format)+' · '+(dryResult?dryResult.exported:matchedNodes().length)+' 个节点导出';
  const cv=$('okQr');
  if(cv&&window.HangarQR){window.HangarQR.toCanvas(cv,abs).catch(()=>{})}
  $('savedLinkBtn').href='/admin/outputs/'+j.output.id;
  $('copyUrlBtn').onclick=()=>copyText(abs,'链接已复制');
}
document.addEventListener('click',async e=>{
  if(!linkShown||linkSaved)return;
  const a=e.target.closest?e.target.closest('a[href^="/admin"]'):null;
  if(!a||a.id==='savedLinkBtn')return;
  e.preventDefault();e.stopPropagation();
  if(await confirmModal('已保存订阅链接？','关闭后无法再次查看这条链接。','已保存，离开',false)){linkSaved=true;location.href=a.getAttribute('href')}
},true);
window.addEventListener('beforeunload',e=>{if(!linkSaved&&linkShown){e.preventDefault();e.returnValue=''}});
$('savedLinkBtn').addEventListener('click',()=>{linkSaved=true});
// sources
const onSrcSelectionChange=()=>{setDirty(true);syncSrcCardsWiz();syncQuotaUI();renderPinPool();updateSummary();scheduleDryRun()};
document.querySelectorAll('.src-check').forEach(x=>x.onchange=onSrcSelectionChange);
function syncSrcCardsWiz(){document.querySelectorAll('[data-src-card]').forEach(el=>el.classList.toggle('on',checkedSourceIds().includes(Number(el.dataset.srcCard))))}
const srcSelectAllBtn=$('srcSelectAllBtn');if(srcSelectAllBtn)srcSelectAllBtn.onclick=()=>{document.querySelectorAll('.src-check').forEach(cb=>{cb.checked=true});onSrcSelectionChange()};
const srcClearAllBtn=$('srcClearAllBtn');if(srcClearAllBtn)srcClearAllBtn.onclick=()=>{document.querySelectorAll('.src-check').forEach(cb=>{cb.checked=false});onSrcSelectionChange()};
$('addSourceInWiz').onclick=()=>openAddSourceDrawer({
  defaultRefreshMinutes:defaults.default_refresh_minutes!=null?defaults.default_refresh_minutes:360,
  onDone(j){
    const s=j.source||{};const id=Number(s.id||0);
    const rst=j.refresh&&j.refresh.status?j.refresh.status:'ok';
    const entryState=rst==='error'?'refresh_failed':rst==='pending_review'?'pending_review':'ok';
    const stateLabels={ok:'正常',refresh_failed:'刷新失败',pending_review:'快照待确认'};
    const entry={id,name:String(s.name||'新订阅源'),kind:String(s.kind||'airport'),enabled:s.enabled!==0,node_count:Number(s.node_count!==undefined?s.node_count:(j.refresh?j.refresh.nodeCount||0:0)),state:entryState};
    sourcesState.push(entry);
    if(entry.kind==='airport'&&entry.enabled&&entryState==='ok')airportEnabledIds.add(id);
    const label=document.createElement('label');label.className='sp on';label.dataset.srcCard=String(id);
    label.innerHTML='<input type="checkbox" class="src-check" value="'+id+'" checked><span style="flex:1"><strong>'+esc(entry.name)+'</strong><span class="muted small-text" style="display:block">'+esc(stateLabels[entryState]||entryState)+' · '+entry.node_count+' 个节点</span></span>';
    const list=$('srcPickList');const empty=list.querySelector('p');if(empty)empty.remove();
    list.appendChild(label);
    label.querySelector('.src-check').onchange=()=>{setDirty(true);syncSrcCardsWiz();syncQuotaUI();renderPinPool();updateSummary();scheduleDryRun()};
    toast('已添加并选中订阅源');
    loadPool();
  }
});
// node selection mode
function setSelMode(mode){
  selMode=mode;
  document.querySelectorAll('#selModeSeg button').forEach(x=>x.classList.toggle('on',x.dataset.mode===mode));
  $('filterBox').hidden=selMode!=='filter';
  $('pinsBox').hidden=selMode!=='pins';
  $('allModeHint').style.display=selMode==='all'?'':'none';
}
document.querySelectorAll('#selModeSeg button').forEach(b=>b.onclick=()=>{setSelMode(b.dataset.mode);setDirty(true);updateSummary();scheduleDryRun()});
$('kwInclude').addEventListener('input',()=>{setDirty(true);updateSummary();scheduleDryRun()});
$('kwExclude').addEventListener('input',()=>{setDirty(true);updateSummary();scheduleDryRun()});
const pinSearchEl=$('pinSearch');if(pinSearchEl)pinSearchEl.addEventListener('input',renderPinPool);
// format + template
document.querySelectorAll('[data-format]').forEach(b=>b.onclick=()=>{
  document.querySelectorAll('[data-format]').forEach(x=>{x.classList.toggle('on',x===b);x.setAttribute('aria-pressed',String(x===b))});
  format=b.dataset.format;
  $('templateBox').hidden=format==='v2ray';
  $('v2rayNotice').hidden=format!=='v2ray';
  setDirty(true);updateSummary();scheduleDryRun();
});
$('outTemplate').onchange=()=>{setDirty(true);updateSummary();scheduleDryRun()};
$('tplRulesToggle').onclick=e=>{
  const chips=$('tplRuleChips');const open=chips.hidden;
  chips.hidden=!open;e.currentTarget.textContent=open?'收起规则详情':'展开规则详情';
};
$('tplAdjustBtn').onclick=()=>{
  const tpl=currentTemplate();if(!tpl)return;
  const ids=new Set(templateRules(tpl));
  const d=openDrawer('调整分流规则',\`
    <p class="hint" style="margin-top:0">基于「\${esc(tpl.name)}」另存为新模板，当前出口将自动选用。</p>
    <label class="flabel">新模板名称</label><input id="adjName" type="text" value="\${esc(tpl.name+' 副本')}" />
    <div class="seg" id="adjPresetSeg" style="margin:12px 0;display:flex">\${catalog.presets.map(p=>'<button type="button" data-preset="'+esc(p.id)+'">'+esc(p.label)+'</button>').join('')}<button type="button" data-preset="custom">自定义</button></div>
    <div class="rule-grid" id="adjRuleGrid">\${catalog.rules.map(r=>'<label class="rule-card'+(ids.has(r.id)?' on':'')+'" data-rule-id="'+esc(r.id)+'"><input type="checkbox" value="'+esc(r.id)+'"'+(ids.has(r.id)?' checked':'')+' /><span><span class="nm">'+esc(r.label)+'</span><span class="df">'+(r.default==='DIRECT'?'直连':r.default==='REJECT'?'拒绝':'节点选择')+'</span></span></label>').join('')}</div>
    <div class="notice warn" id="adjEmptyWarn" hidden style="margin-top:12px"><div class="grow">至少选择一条内置规则。</div></div>
    <p id="adjMsg" class="err-text"></p>
  \`, '<button type="button" class="btn" id="adjCancel">取消</button><button type="button" class="btn primary" id="adjSave">另存并选用</button>');
  if(!d)return;
  const grid=document.getElementById('adjRuleGrid');
  const syncAdj=()=>{
    const picked=[...grid.querySelectorAll('input:checked')].map(x=>x.value);
    const key=l=>[...l].sort().join('\\n');let matched=null;
    for(const p of catalog.presets){if(key(p.rules)===key(picked))matched=p.id}
    document.querySelectorAll('#adjPresetSeg button').forEach(b=>b.classList.toggle('on',b.dataset.preset===(matched||'custom')));
    document.getElementById('adjEmptyWarn').hidden=picked.length>0;
    return picked;
  };
  document.querySelectorAll('#adjPresetSeg button').forEach(b=>b.onclick=()=>{
    if(b.dataset.preset==='custom'){toast('直接勾选下方规则即可自定义');return}
    const p=catalog.presets.find(x=>x.id===b.dataset.preset);
    grid.querySelectorAll('.rule-card').forEach(card=>{const on=p.rules.includes(card.dataset.ruleId);card.classList.toggle('on',on);card.querySelector('input').checked=on});
    syncAdj();
  });
  grid.querySelectorAll('.rule-card').forEach(card=>{card.querySelector('input').addEventListener('change',e=>{card.classList.toggle('on',e.target.checked);syncAdj()})});
  syncAdj();
  document.getElementById('adjCancel').onclick=()=>d.close();
  document.getElementById('adjSave').onclick=async()=>{
    const picked=syncAdj();
    const name=document.getElementById('adjName').value;
    const msg=document.getElementById('adjMsg');
    if(!name){msg.textContent='请填写模板名称';return}
    if(!picked.length){msg.textContent='至少选择一条内置规则';return}
    try{
      const j=await api('/admin/api/templates',{method:'POST',body:JSON.stringify({name,base_preset:tpl.base_preset,selected_rules_json:picked,group_by_country:tpl.group_by_country,auto_select:tpl.auto_select,is_default:false,custom_rules_json:tpl.custom_rules_json||'[]'})});
      const nt=j.template;
      templatesState.push({id:Number(nt.id),name:String(nt.name),is_default:false,base_preset:String(nt.base_preset),selected_rules_json:nt.selected_rules_json||null,auto_select:Number(nt.auto_select)===1,group_by_country:Number(nt.group_by_country)===1,customCount:(JSON.parse(tpl.custom_rules_json||'[]')||[]).length,custom_rules_json:tpl.custom_rules_json||'[]'});
      const sel=$('outTemplate');const o=document.createElement('option');o.value=String(nt.id);o.textContent=String(nt.name);sel.appendChild(o);sel.value=String(nt.id);
      d.close();toast('已另存并选用新模板');setDirty(true);updateSummary();scheduleDryRun();
    }catch(e){msg.textContent=e.message}
  };
};
// quota / userinfo
document.querySelectorAll('#userinfoSeg button').forEach(b=>b.onclick=()=>{uiMode=b.dataset.ui;setDirty(true);syncQuotaUI()});
document.querySelectorAll('#quotaSeg button').forEach(b=>b.onclick=()=>{quotaModeVal=b.dataset.qm;setDirty(true);syncQuotaUI()});
$('userinfoSource').addEventListener('change',e=>{uiSource=e.target.value;setDirty(true);updateSummary()});
['quotaLimit','quotaPeriod','quotaGiB','outName'].forEach(id=>{const el=$(id);if(el)el.addEventListener('input',()=>{setDirty(true);updateSummary()})});
$('nodeDetailBtn').onclick=()=>{
  const nodes=matchedNodes();
  const d=openDrawer('节点明细',nodes.length?nodes.map(n=>'<div class="diag-row"><span>'+esc(n.name)+'</span><span class="v muted">'+esc(n.sourceName)+' · '+esc(n.proto)+'</span></div>').join(''):'<p class="muted">暂无节点。</p>','<button type="button" class="btn primary nd-close">关闭</button>');
  if(d)d.root.querySelector('.nd-close').onclick=()=>d.close();
};
// init
(function initWiz(){
  const wanted=Number(new URLSearchParams(location.search).get('sourceId')||0);
  if(wanted){document.querySelectorAll('.src-check').forEach(cb=>{cb.checked=Number(cb.value)===wanted})}
  let tplId=defaults.default_template_id||0;
  if(tplId&&!templatesState.some(t=>t.id===tplId))tplId=0;
  if(!tplId){const def=templatesState.find(t=>t.is_default);tplId=def?def.id:(templatesState[0]?templatesState[0].id:0)}
  if(tplId)$('outTemplate').value=String(tplId);
  const clone=W.clone||null;
  if(clone){
    $('outName').value=clone.name||'';
    if(clone.format&&FORMAT_NAMES[clone.format]){
      format=clone.format;
      document.querySelectorAll('[data-format]').forEach(x=>{const on=x.dataset.format===format;x.classList.toggle('on',on);x.setAttribute('aria-pressed',String(on))});
    }
    if(clone.policyTemplateId)$('outTemplate').value=String(clone.policyTemplateId);
    const sel=clone.selection||{};
    const srcIds=new Set((sel.sources||[]).map(Number));
    document.querySelectorAll('.src-check').forEach(cb=>{cb.checked=srcIds.has(Number(cb.value))});
    setSelMode(sel.mode||'all');
    if(sel.keyword!==undefined)$('kwInclude').value=sel.keyword||'';
    if(sel.excludeKeyword!==undefined)$('kwExclude').value=sel.excludeKeyword||'';
    if(Array.isArray(sel.pins))sel.pins.forEach(p=>pinsChecked.add(p));
    quotaModeVal=clone.quotaMode||'none';uiMode=clone.userinfoMode||'none';uiSource=clone.userinfoSourceId?String(clone.userinfoSourceId):'';
    if(clone.quotaLimit!==null&&clone.quotaLimit!==undefined)$('quotaLimit').value=String(clone.quotaLimit);
    if(clone.quotaPeriod)$('quotaPeriod').value=clone.quotaPeriod;
    if(clone.quotaLimitBytes)$('quotaGiB').value=String(clone.quotaLimitBytes/1073741824);
  }
  if(format==='v2ray'){$('templateBox').hidden=true;$('v2rayNotice').hidden=false}
  syncSrcCardsWiz();syncQuotaUI();
  if(clone&&clone.userinfoSourceId){const us=$('userinfoSource');if([...us.options].some(o=>o.value===String(clone.userinfoSourceId)))us.value=String(clone.userinfoSourceId);updateSummary()}
  showStep(1);loadPool();setDirty(!!clone);
})();
`;
