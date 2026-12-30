/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */
import { Shell, ICONS } from '../ui/shell.js';
import { CLIENT_SCRIPT } from '../ui/client.js';
import { getRuleCatalog, matchPreset, parseStoredSelectedRules, PREDEFINED_RULE_SETS } from '../../config/rules.js';
import type { Row } from '../store.js';

export interface TemplatesData {
    templates: Row[];
    outputs: Array<{ id: number; name: string; policy_template_id: number | null; format: string }>;
}

const DEFAULT_LABEL = (d: string | null) => d === 'DIRECT' ? '直连' : d === 'REJECT' ? '拒绝' : '节点选择';

export function renderTemplatesPage(data: TemplatesData) {
    const { templates, outputs } = data;
    const catalog = getRuleCatalog();
    const refsOf = (tplId: number) => outputs.filter(o => o.policy_template_id === tplId && o.format !== 'v2ray');
    const initial = templates.find(t => Number(t.is_default) === 1) ?? templates[0];

    return (
        <Shell title="策略模板" active="templates">
            <div class="page-head">
                <div>
                    <h1>策略模板</h1>
                    <p class="lead">决定客户端里有哪些分组、流量默认怎么走。多个出口可以共用一个模板，勾选下方规则即可自由组合。</p>
                </div>
                <div class="page-actions"><button type="button" class="btn primary" id="tplNewBtn">{ICONS.plus} 新建模板</button></div>
            </div>

            <div class="tpl-layout">
                <div class="tpl-lib" aria-label="模板库">
                    {templates.map(t => {
                        const refs = refsOf(Number(t.id));
                        const storedSel = parseStoredSelectedRules(t.selected_rules_json === null || t.selected_rules_json === undefined ? null : String(t.selected_rules_json));
                        const preset = matchPreset(storedSel ?? PREDEFINED_RULE_SETS[String(t.base_preset)] ?? []);
                        const label = preset ? (catalog.presets.find(x => x.id === preset)?.label ?? preset) : '自定义';
                        return (
                            <button type="button" class={`tpl-card${initial && Number(t.id) === Number(initial.id) ? ' on' : ''}`} data-id={String(t.id)}>
                                <strong>{String(t.name)}{Number(t.is_default) === 1 ? ' ★' : ''}</strong>
                                <span class="d">{label} · {refs.length} 个出口</span>
                            </button>
                        );
                    })}
                    {templates.length === 0 && <p class="muted small-text">还没有模板，点击右上角新建。</p>}
                </div>

                <div class="stack" style="min-width:0">
                    <div class="card"><div class="sec-body">
                        <input type="hidden" id="tplId" value={initial ? String(initial.id) : ''} />
                        <input type="hidden" id="tplVersion" value={initial ? String(initial.version ?? 1) : ''} />
                        <label class="flabel" for="tplName">模板名称</label>
                        <input id="tplName" type="text" value={initial ? String(initial.name) : ''} />
                        <div class="switch-row" style="margin-top:14px">
                            <label class="switch-card"><input type="checkbox" id="tplAuto" checked={initial ? Number(initial.auto_select) === 1 : true} /> 自动选择</label>
                            <label class="switch-card"><input type="checkbox" id="tplCountry" checked={initial ? Number(initial.group_by_country) === 1 : true} /> 按地区分组</label>
                        </div>
                    </div></div>

                    <div class="card"><div class="sec-body">
                        <div class="rowflex" style="flex-wrap:nowrap">
                            <h2 style="margin:0;font-size:16px;flex:1">分流规则</h2>
                            <span class="muted small-text" id="ruleCount"></span>
                        </div>
                        <div class="seg" id="presetSeg" style="margin:12px 0;display:flex">
                            {catalog.presets.map(p => <button type="button" data-preset={p.id}>{p.label}</button>)}
                            <button type="button" data-preset="custom">自定义</button>
                        </div>
                        <div class="rule-grid" id="ruleGrid"></div>
                        <div class="notice warn" id="ruleEmptyWarn" hidden style="margin-top:12px"><div class="grow">保存前至少选择一条内置规则。</div></div>
                        <div class="rowflex" style="margin-top:12px;justify-content:flex-start">
                            <button type="button" class="btn small" id="ruleSelectAll">全选</button>
                            <button type="button" class="btn small" id="ruleClearAll">清空</button>
                            <button type="button" class="btn small" id="ruleRestore">恢复预设</button>
                            <span class="spacer"></span>
                            <span class="muted small-text">勾选即自定义；与预设完全一致时自动识别为该预设。</span>
                        </div>
                    </div></div>

                    <div class="card"><div class="sec-body">
                        <div class="rowflex" style="flex-wrap:nowrap">
                            <h2 style="margin:0;font-size:16px;flex:1">自定义分组</h2>
                            <button type="button" class="link-btn" id="tplJsonBtn">JSON</button>
                            <button type="button" class="btn small" id="tplAddRuleBtn">添加分组</button>
                        </div>
                        <p class="hint">按规则集或域名后缀补充分流策略，排在内置规则之前。</p>
                        <div id="tplCustomList" class="stack-tight" style="margin-top:10px"></div>
                        <label class="checkline" style="margin-top:16px"><input type="checkbox" id="tplDefault" checked={initial ? Number(initial.is_default) === 1 : false} /> 默认用于新出口</label>
                        <div id="tplDeleteBox" style="margin-top:16px" hidden>
                            <button type="button" class="btn danger" id="tplDeleteBtn">{ICONS.trash} 删除模板</button>
                        </div>
                    </div></div>

                    <div class="savebar">
                        <span class="st" data-dirty-label>已保存</span>
                        <span class="muted small-text" id="tplVersionLabel"></span>
                        <span class="spacer"></span>
                        <button type="button" class="btn" id="tplSaveAsBtn">另存为新模板</button>
                        <button type="button" class="btn primary" id="tplSaveBtn">保存模板</button>
                    </div>
                    <p id="tplMsg" style="margin:0"></p>
                </div>

                <div class="stack sticky-side">
                    <section class="card dark">
                        <div class="dark-head"><h2>分组结构预览</h2></div>
                        <div class="dark-body">
                            <div class="seg" id="previewFormatSeg" style="margin-bottom:8px;display:flex">
                                <button type="button" data-fmt="clash" class="on" style="flex:1">Clash</button>
                                <button type="button" data-fmt="singbox" style="flex:1">Sing-box</button>
                                <button type="button" data-fmt="surge" style="flex:1">Surge</button>
                            </div>
                            <div class="seg preview-kind-seg" id="previewKindSeg" style="margin-bottom:10px;display:flex">
                                <button type="button" data-kind="all" class="on">全部<span class="seg-cnt" id="cntAll">0</span></button>
                                <button type="button" data-kind="policy">策略组<span class="seg-cnt" id="cntPolicy">0</span></button>
                                <button type="button" data-kind="node">节点组<span class="seg-cnt" id="cntNode">0</span></button>
                            </div>
                            <p class="muted small-text" id="tplPreviewMeta" style="margin:0 0 6px">加载预览中…</p>
                            <div id="tplPreview"></div>
                        </div>
                    </section>
                    <section class="card">
                        <div class="sec-head"><h2>受影响出口</h2><span class="tag neutral" id="tplRefsCount">0 个</span></div>
                        <div class="sec-body" id="tplRefs"></div>
                    </section>
                </div>
            </div>

            <script type="application/json" id="tplData" dangerouslySetInnerHTML={{ __html: JSON.stringify({ templates, outputs, catalog }).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') }} />
            <script dangerouslySetInnerHTML={{ __html: CLIENT_SCRIPT + TEMPLATE_PAGE_SCRIPT }} />
        </Shell>
    );
}

const TEMPLATE_PAGE_SCRIPT = `
const pageData=JSON.parse(document.getElementById('tplData').textContent||'{}');
const templates=pageData.templates||[];const allOutputs=pageData.outputs||[];const catalog=pageData.catalog||{rules:[],presets:[]};
let tplCustomRules=[];let currentPreset='balanced';let lastPreset='balanced';let previewFormat='clash';let previewKind='all';let lastPreviewGroups=[];let tplDirty=false;
const $=id=>document.getElementById(id);
function setTplDirty(v){tplDirty=v;setDirty(v);updateVersionLabel()}
function updateVersionLabel(){const id=$('tplId').value;const el=$('tplVersionLabel');if(el)el.textContent=id?('版本 v'+($('tplVersion').value||1)):'未保存的新模板'}
function splitRuleList(v){return String(v||'').split(/[，,]/).map(x=>x.trim()).filter(Boolean)}
function joinRuleList(v){return Array.isArray(v)?v.map(String).join(', '):''}
function parseRulesText(text){try{const p=JSON.parse(text||'[]');return Array.isArray(p)?p:null}catch{return null}}
function refsOf(tplId){return allOutputs.filter(o=>o.policy_template_id===Number(tplId)&&o.format!=='v2ray')}
function selectedRuleIds(){return [...document.querySelectorAll('.rule-card[data-rule-id] input:checked')].map(x=>x.value)}
function matchedPreset(ids){
  const key=l=>[...l].sort().join('\\n');
  for(const p of catalog.presets){if(key(p.rules)===key(ids))return p.id}
  return null;
}
function syncPresetSeg(){
  const ids=selectedRuleIds();const m=matchedPreset(ids);
  document.querySelectorAll('#presetSeg button').forEach(b=>b.classList.toggle('on',b.dataset.preset===(m||'custom')));
  const c=$('ruleCount');if(c)c.textContent='已选 '+ids.length+' / '+catalog.rules.length;
  const w=$('ruleEmptyWarn');if(w)w.hidden=ids.length>0;
  const save=$('tplSaveBtn');if(save)save.disabled=ids.length===0;
  return m;
}
function applyPreset(id){
  const p=catalog.presets.find(x=>x.id===id);if(!p)return;
  lastPreset=id;
  document.querySelectorAll('.rule-card[data-rule-id]').forEach(card=>{const on=p.rules.includes(card.dataset.ruleId);const cb=card.querySelector('input');if(cb)cb.checked=on;card.classList.toggle('on',on)});
  syncPresetSeg();setTplDirty(true);schedulePreview();
}
function setCheckedRules(ids){
  const set=new Set(ids);
  document.querySelectorAll('.rule-card[data-rule-id]').forEach(card=>{const on=set.has(card.dataset.ruleId);const cb=card.querySelector('input');if(cb)cb.checked=on;card.classList.toggle('on',on)});
  syncPresetSeg();
}
function buildRuleGrid(){
  const grid=$('ruleGrid');if(!grid)return;
  const cards=catalog.rules.map(r=>{
    const d=r.default==='DIRECT'?'直连':r.default==='REJECT'?'拒绝':'节点选择';
    return '<label class="rule-card" data-rule-id="'+esc(r.id)+'"><input type="checkbox" value="'+esc(r.id)+'" /><span><span class="nm">'+esc(r.label)+'</span><span class="df">'+esc(d)+'</span></span></label>';
  });
  cards.push('<div class="rule-card locked" title="始终生成作为兜底规则，无法取消"><input type="checkbox" checked disabled /><span><span class="nm">漏网之鱼</span><span class="df">节点选择 · 固定兜底</span></span></div>');
  grid.innerHTML=cards.join('');
  grid.querySelectorAll('.rule-card[data-rule-id]').forEach(card=>{
    const cb=card.querySelector('input');
    cb.addEventListener('change',()=>{card.classList.toggle('on',cb.checked);syncPresetSeg();setTplDirty(true);schedulePreview()});
  });
}
function renderCustomRules(){
  const box=$('tplCustomList');if(!box)return;
  if(!tplCustomRules.length){box.innerHTML='<p class="muted small-text" style="margin:0">暂无自定义分组。</p>';return}
  box.innerHTML=tplCustomRules.map((r,i)=>'<div class="group-row"><strong style="flex:1;min-width:0">'+esc(String(r.name||'未命名分组'))+'</strong><button type="button" class="btn small" data-edit-group="'+i+'">编辑</button></div>').join('');
  box.querySelectorAll('[data-edit-group]').forEach(b=>b.onclick=()=>openGroupEditor(Number(b.dataset.editGroup)));
}
function openGroupEditor(index){
  const rule=index>=0?{...tplCustomRules[index]}:{name:'',site:[],domain_suffix:[],default:''};
  const d=openDrawer(index>=0?'编辑分组':'添加分组',\`
    <label class="flabel">名称</label><input id="geName" type="text" value="\${esc(String(rule.name||''))}" />
    <label class="flabel">规则集（逗号分隔）</label><input id="geSite" type="text" value="\${esc(joinRuleList(rule.site))}" placeholder="例如 category-ai-!cn" />
    <label class="flabel">域名后缀（逗号分隔）</label><input id="geSuffix" type="text" value="\${esc(joinRuleList(rule.domain_suffix))}" placeholder="example.com" />
    <label class="flabel">默认走向</label>
    <select id="geDefault">
      <option value="">节点选择</option>
      <option value="AUTO">自动选择</option>
      <option value="DIRECT">直连</option>
      <option value="REJECT">拒绝</option>
    </select>
    <p id="geMsg" class="err-text"></p>
  \`, (index>=0?'<button type="button" class="btn danger" id="geDelete" style="margin-right:auto">删除分组</button>':'')+'<button type="button" class="btn" id="geCancel">取消</button><button type="button" class="btn primary" id="geOk">确定</button>');
  if(!d)return;
  const sel=document.getElementById('geDefault');
  const cur=String(rule.default??'');
  if(cur==='DIRECT'||cur==='REJECT'||cur==='AUTO')sel.value=cur;
  else if(cur){const o=document.createElement('option');o.value=cur;o.textContent=cur;sel.appendChild(o);sel.value=cur}
  document.getElementById('geCancel').onclick=()=>d.close();
  const del=document.getElementById('geDelete');
  if(del)del.onclick=async()=>{if(await confirmModal('删除分组？','该自定义分组将从模板中移除。','删除',true)){tplCustomRules.splice(index,1);setTplDirty(true);d.close();renderCustomRules();schedulePreview()}};
  document.getElementById('geOk').onclick=()=>{
    const name=document.getElementById('geName').value;
    const site=splitRuleList(document.getElementById('geSite').value);
    const suffix=splitRuleList(document.getElementById('geSuffix').value);
    const msg=document.getElementById('geMsg');
    if(!name||(!site.length&&!suffix.length)){msg.textContent='请填写名称和匹配条件';return}
    let def=sel.value;if(def==='AUTO')def='⚡ 自动选择';
    const next={...rule,name,site,domain_suffix:suffix,default:def};
    if(index>=0)tplCustomRules[index]=next;else tplCustomRules.push(next);
    setTplDirty(true);d.close();renderCustomRules();schedulePreview();
  };
}
function openJsonEditor(){
  const d=openDrawer('高级 JSON 编辑',\`<p class="hint" style="margin-top:0">自定义分组的 JSON 数组，与表单双向同步。</p><textarea id="tplJsonTa" rows="15" style="font-family:ui-monospace,Menlo,monospace;font-size:13px">\${esc(JSON.stringify(tplCustomRules,null,2))}</textarea><p id="tplJsonMsg" class="err-text"></p>\`,'<button type="button" class="btn" id="tjCancel">取消</button><button type="button" class="btn primary" id="tjApply">应用到草稿</button>');
  if(!d)return;
  document.getElementById('tjCancel').onclick=()=>d.close();
  document.getElementById('tjApply').onclick=()=>{
    const parsed=parseRulesText(document.getElementById('tplJsonTa').value);
    if(!parsed){document.getElementById('tplJsonMsg').textContent='请检查 JSON 数组、字段和正则表达式';return}
    tplCustomRules=parsed;setTplDirty(true);renderCustomRules();schedulePreview();d.close();toast('已应用到草稿');
  };
}
function tplBody(){
  const ids=selectedRuleIds();const m=matchedPreset(ids);
  return {
    name:$('tplName').value,
    base_preset:m||lastPreset,
    selected_rules_json:ids,
    group_by_country:$('tplCountry').checked,
    auto_select:$('tplAuto').checked,
    is_default:$('tplDefault').checked,
    custom_rules_json:JSON.stringify(tplCustomRules),
  };
}
let previewTimer=null;
function formatDefaultLabel(v){
  if(!v)return '';
  if(v==='DIRECT')return '直连';
  if(v==='REJECT')return '拒绝';
  return String(v).replace(/^[^\\u4e00-\\u9fffA-Za-z]+/,'').trim()||String(v);
}
function previewRowHtml(g){
  const isNode=g.kind==='node';
  const typeText=g.isFallback?'兜底':String(g.type||(isNode?'url-test':'select'));
  const typeCls=g.isFallback?'grp-badge fb':(typeText.indexOf('url')>=0||typeText==='load-balance'?'grp-badge node':'grp-badge');
  if(isNode){
    return '<div class="grp-prev-row"><span class="grp-prev-left"><span class="grp-prev-nm">'+esc(g.name)+'</span></span><span class="'+typeCls+'">'+esc(typeText)+'</span></div>';
  }
  const def=g.showDefault===false?'':formatDefaultLabel(g.defaultMember);
  const defCls=g.defaultMember==='DIRECT'?'grp-prev-def direct':(g.defaultMember==='REJECT'?'grp-prev-def reject':'grp-prev-def');
  return '<div class="grp-prev-row"><span class="grp-prev-left"><span class="grp-prev-nm">'+esc(g.name)+'</span><span class="'+typeCls+'">'+esc(typeText)+'</span></span>'+(def?'<span class="grp-prev-right"><span class="'+defCls+'">→ '+esc(def)+'</span></span>':'')+'</div>';
}
function templateNodeGroups(){
  const urlType=previewFormat==='singbox'?'urltest':'url-test';
  const selType=previewFormat==='singbox'?'selector':'select';
  const out=[];
  if($('tplAuto').checked)out.push({name:'⚡ 自动选择',kind:'node',type:urlType});
  if($('tplCountry').checked){
    out.push({name:'🖐️ 手动切换',kind:'node',type:selType});
    out.push({name:'按地区分组',kind:'node',type:urlType});
  }
  return out;
}
function renderPreviewGroups(){
  const box=$('tplPreview');if(!box)return;
  const groups=Array.isArray(lastPreviewGroups)?lastPreviewGroups:[];
  const policy=groups.filter(g=>g.kind!=='node');
  const node=templateNodeGroups();
  const ca=$('cntAll');if(ca)ca.textContent=String(policy.length+node.length);
  const cp=$('cntPolicy');if(cp)cp.textContent=String(policy.length);
  const cn=$('cntNode');if(cn)cn.textContent=String(node.length);
  if(!policy.length&&!node.length){box.innerHTML='<p class="muted">暂无分组。</p>';return}
  if(previewKind==='policy'){
    box.innerHTML=policy.length?policy.map(previewRowHtml).join(''):'<p class="muted small-text">暂无策略组。</p>';
  }else if(previewKind==='node'){
    box.innerHTML=node.length?node.map(previewRowHtml).join(''):'<p class="muted small-text">暂无节点组。</p>';
  }else{
    let html='';
    if(policy.length)html+='<div class="grp-prev-head"><span>策略组</span><span>'+policy.length+'</span></div>'+policy.map(previewRowHtml).join('');
    if(node.length)html+='<div class="grp-prev-head" style="margin-top:8px"><span>节点组</span><span>'+node.length+'</span></div>'+node.map(previewRowHtml).join('');
    box.innerHTML=html;
  }
}
async function renderTemplatePreview(){
  const box=$('tplPreview');const meta=$('tplPreviewMeta');if(!box||!meta)return;
  const body={...tplBody(),format:previewFormat,sourceIds:[]};
  const id=$('tplId').value;if(id)body.templateId=Number(id);
  try{
    const j=await api('/admin/api/templates/preview',{method:'POST',body:JSON.stringify(body)});
    const fmtName=previewFormat==='singbox'?'Sing-box':previewFormat==='surge'?'Surge':'Clash';
    meta.textContent=fmtName+' 格式';
    lastPreviewGroups=(Array.isArray(j.groups)?j.groups:[]).map(g=>g.name.indexOf('节点选择')>=0?{...g,showDefault:false}:g);
    renderPreviewGroups();
  }catch(e){meta.textContent='预览失败';lastPreviewGroups=[];box.innerHTML='<p class="err-text">'+esc(e.message)+'</p>'}
}
function schedulePreview(){if(previewTimer)clearTimeout(previewTimer);previewTimer=setTimeout(renderTemplatePreview,250)}
function renderRefs(){
  const id=$('tplId').value;const refs=id?refsOf(id):[];
  const c=$('tplRefsCount');if(c)c.textContent=refs.length+' 个';
  const box=$('tplRefs');if(!box)return;
  box.innerHTML=refs.length?refs.map(o=>'<div class="diag-row"><span>'+esc(o.name)+'</span><a class="link-btn" href="/admin/outputs/'+o.id+'">查看</a></div>').join(''):'<p class="muted small-text" style="margin:0">暂无出口引用此模板。</p>';
  return refs;
}
function fillTemplate(t,dirty){
  if(!t)return;
  $('tplId').value=t.id;$('tplVersion').value=t.version;$('tplName').value=t.name;
  $('tplCountry').checked=Number(t.group_by_country)===1;$('tplAuto').checked=Number(t.auto_select)===1;$('tplDefault').checked=Number(t.is_default)===1;
  tplCustomRules=parseRulesText(t.custom_rules_json||'[]')||[];
  lastPreset=t.base_preset;
  let ids=null;
  if(t.selected_rules_json){try{const p=JSON.parse(t.selected_rules_json);if(Array.isArray(p)&&p.length)ids=p}catch{}}
  if(!ids){const p=catalog.presets.find(x=>x.id===t.base_preset);ids=p?p.rules:[]}
  setCheckedRules(ids);
  document.querySelectorAll('.tpl-card').forEach(b=>b.classList.toggle('on',b.dataset.id===String(t.id)));
  $('tplDeleteBox').hidden=false;
  renderCustomRules();renderRefs();setTplDirty(!!dirty);updateVersionLabel();renderTemplatePreview();
}
function newTemplate(){
  $('tplId').value='';$('tplVersion').value='';$('tplName').value='';
  $('tplCountry').checked=true;$('tplAuto').checked=true;$('tplDefault').checked=false;
  tplCustomRules=[];lastPreset='balanced';
  document.querySelectorAll('.tpl-card').forEach(b=>b.classList.remove('on'));
  $('tplDeleteBox').hidden=true;
  renderCustomRules();setCheckedRules((catalog.presets.find(p=>p.id==='balanced')||{}).rules||[]);
  renderRefs();setTplDirty(true);updateVersionLabel();renderTemplatePreview();
}
async function saveTemplate(asNew){
  const msg=$('tplMsg');const body=tplBody();
  if(!body.name.trim()){msg.innerHTML='<span class="err-text">请填写模板名称</span>';return}
  const ids=selectedRuleIds();
  if(!ids.length){msg.innerHTML='<span class="err-text">保存前至少选择一条内置规则</span>';return}
  const id=$('tplId').value;
  if(!asNew&&id){
    const refs=refsOf(id);
    if(refs.length){
      const names=refs.map(o=>o.name).join('、');
      if(!await confirmModal('更新共享模板？','下次拉取时将更新以下出口：'+names+'。','保存修改',false))return;
    }
  }
  try{
    if(asNew||!id){
      if(asNew&&!body.name.endsWith(' 副本'))body.name=body.name+' 副本';
      const j=await api('/admin/api/templates',{method:'POST',body:JSON.stringify({...body,is_default:asNew?false:body.is_default})});
      toast('模板已保存');location.reload();
    }else{
      await api('/admin/api/templates/'+id,{method:'PUT',body:JSON.stringify({...body,version:Number($('tplVersion').value||1)})});
      toast('模板已保存');location.reload();
    }
  }catch(e){msg.innerHTML='<span class="err-text">'+esc(e.message)+'</span>'}
}
buildRuleGrid();
document.querySelectorAll('.tpl-card').forEach(b=>b.onclick=async()=>{if(tplDirty&&!await guardLeave())return;const t=templates.find(x=>String(x.id)===b.dataset.id);fillTemplate(t,false);setDirty(false)});
$('tplNewBtn').onclick=async()=>{if(tplDirty&&!await guardLeave())return;newTemplate()};
$('tplSaveBtn').onclick=()=>saveTemplate(false);
$('tplSaveAsBtn').onclick=()=>saveTemplate(true);
$('tplAddRuleBtn').onclick=()=>openGroupEditor(-1);
$('tplJsonBtn').onclick=openJsonEditor;
$('tplDeleteBtn').onclick=async()=>{
  const id=$('tplId').value;if(!id)return;
  if(templates.length<=1){toast('当前是唯一模板，无法删除');return}
  const refs=refsOf(id);
  if(refs.length){toast('此模板被 '+refs.length+' 个出口引用，无法删除');return}
  if(!await confirmModal('删除模板？','此操作无法撤销。','删除',true))return;
  try{await api('/admin/api/templates/'+id,{method:'DELETE'});location.reload()}catch(e){toast(e.message)}
};
document.querySelectorAll('#presetSeg button').forEach(b=>b.onclick=()=>{if(b.dataset.preset==='custom'){toast('直接勾选下方规则即可自定义');return}applyPreset(b.dataset.preset)});
$('ruleSelectAll').onclick=()=>{setCheckedRules(catalog.rules.map(r=>r.id));setTplDirty(true);schedulePreview()};
$('ruleClearAll').onclick=()=>{setCheckedRules([]);setTplDirty(true);schedulePreview()};
$('ruleRestore').onclick=()=>applyPreset(lastPreset);
document.querySelectorAll('#previewFormatSeg button').forEach(b=>b.onclick=()=>{document.querySelectorAll('#previewFormatSeg button').forEach(x=>x.classList.toggle('on',x===b));previewFormat=b.dataset.fmt;renderTemplatePreview()});
document.querySelectorAll('#previewKindSeg button').forEach(b=>b.onclick=()=>{document.querySelectorAll('#previewKindSeg button').forEach(x=>x.classList.toggle('on',x===b));previewKind=b.dataset.kind;renderPreviewGroups()});
['tplName','tplAuto','tplCountry','tplDefault'].forEach(id=>{const el=$(id);if(el){el.addEventListener('input',()=>{setTplDirty(true);schedulePreview()});el.addEventListener('change',()=>{setTplDirty(true);schedulePreview()})}});
const initial=templates.find(x=>Number(x.is_default)===1)||templates[0];
if(initial)fillTemplate(initial,false);else newTemplate();
setDirty(false);
`;
