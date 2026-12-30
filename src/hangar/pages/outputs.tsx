/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */
import { Shell, ICONS } from '../ui/shell.js';
import { CLIENT_SCRIPT } from '../ui/client.js';
import type { OutputDiagnosis } from '../delivery.js';
import { fmtTime, FORMAT_LABELS } from '../ui/format.js';
import type { Row } from '../store.js';

export interface OutputListData {
    outputs: Row[];
    statuses: Map<number, OutputDiagnosis>;
    sourceNames: Map<number, string>;
    quotaInfo: Map<number, { text: string; pct: number | null }>;
}

export function outputStateOf(d: OutputDiagnosis | undefined): { label: string; tone: string; kind: 'ok' | 'todo' | 'disabled' } {
    if (!d) return { label: '未知', tone: 'neutral', kind: 'todo' };
    switch (d.status) {
        case 'ok': return d.alerts.length > 0 ? { label: '告警', tone: 'warning', kind: 'todo' } : { label: '正常', tone: 'good', kind: 'ok' };
        case 'prev_cache': return { label: '上一版缓存', tone: 'warning', kind: 'todo' };
        case 'disabled': return { label: '已停用', tone: 'neutral', kind: 'disabled' };
        case 'quota_exceeded': return { label: '配额耗尽', tone: 'bad', kind: 'todo' };
        case 'no_nodes': return { label: '无可用节点', tone: 'bad', kind: 'todo' };
        case 'over_limit': return { label: '节点超限', tone: 'bad', kind: 'todo' };
        case 'misconfigured': return { label: '配置异常', tone: 'bad', kind: 'todo' };
        case 'unavailable': return { label: '暂不可用', tone: 'bad', kind: 'todo' };
    }
}

export function renderOutputsPage(data: OutputListData) {
    const { outputs, statuses, sourceNames, quotaInfo } = data;
    const counts = { all: outputs.length, ok: 0, todo: 0, disabled: 0 };
    for (const o of outputs) counts[outputStateOf(statuses.get(Number(o.id))).kind] += 1;

    return (
        <Shell title="订阅出口" active="outputs">
            <div class="page-head">
                <div><h1>订阅出口</h1><p class="lead">每个出口对应一条客户端订阅链接。</p></div>
                <div class="page-actions"><a class="btn primary" href="/admin/outputs/new">{ICONS.plus} 新建出口</a></div>
            </div>

            <div class="list-tabs">
                <div class="seg" id="outFilterSeg">
                    <button type="button" data-filter="all" class="on">全部 {counts.all}</button>
                    <button type="button" data-filter="ok">正常 {counts.ok}</button>
                    <button type="button" data-filter="todo">需要处理 {counts.todo}</button>
                    <button type="button" data-filter="disabled">已停用 {counts.disabled}</button>
                </div>
            </div>

            {outputs.length === 0 && (
                <div class="card"><div class="empty"><h3>暂无出口</h3><p>创建出口后，可以在这里查看状态和配额。</p><a class="btn primary" href="/admin/outputs/new">{ICONS.plus} 新建出口</a></div></div>
            )}

            <div id="outList">
                {outputs.map(o => {
                    const id = Number(o.id);
                    const d = statuses.get(id);
                    const st = outputStateOf(d);
                    const q = quotaInfo.get(id);
                    const formatLabel = FORMAT_LABELS[String(o.format) as keyof typeof FORMAT_LABELS] ?? String(o.format);
                    const tpl = String(o.format) === 'v2ray' ? '仅节点' : String(o.template_name ?? '未绑定模板');
                    let sourceIds: unknown[] = [];
                    try { const sel = JSON.parse(String(o.selection_json ?? '{}')) as { sources?: unknown[] }; sourceIds = Array.isArray(sel.sources) ? sel.sources : []; } catch { sourceIds = []; }
                    const sourceText = sourceIds.map(sid => sourceNames.get(Number(sid)) ?? `#${sid}`).join('、') || '未选择来源';
                    const icon = String(o.format) === 'surge' ? ICONS.phone : String(o.format) === 'v2ray' ? ICONS.network : ICONS.laptop;
                    return (
                        <article class="entity-card" data-state={st.kind}>
                            <div class="entity-top">
                                <span class="symbol">{icon}</span>
                                <div class="grow">
                                    <h2 class="entity-name">{String(o.name)}</h2>{' '}
                                    <span class={`tag ${st.tone}`}>{st.label}</span>
                                    <div class="entity-meta">{formatLabel} · {tpl} · {d?.status === 'quota_exceeded' ? '节点数未计算（配额已耗尽）' : `${d?.nodeCount ?? 0} 个节点`}</div>
                                </div>
                                <div class="entity-actions">
                                    <a class="btn small" href={`/admin/outputs/${id}`}>查看详情</a>
                                    <a class="btn small black" href={`/admin/outputs/${id}/edit`}>编辑</a>
                                    <button type="button" class="btn small danger" data-delete-output={String(id)} data-output-name={String(o.name)}>删除</button>
                                </div>
                            </div>
                            <div class="entity-grid">
                                <div class="meta-stack">
                                    <span>来源：<strong>{sourceText}</strong></span>
                                    <span>最近成功拉取：{o.last_pull_at ? <time data-ts={String(o.last_pull_at)}>{fmtTime(o.last_pull_at)}</time> : '暂无'}</span>
                                    {st.kind === 'todo' && d?.detail ? <span class="err-text">{d.detail}</span> : null}
                                </div>
                                <div>
                                    <div class="usage-line"><span>{q?.text ?? '不限制拉取'}</span>{q?.pct !== null && q?.pct !== undefined ? <span class="r num">{q.pct}%</span> : null}</div>
                                    {q?.pct !== null && q?.pct !== undefined ? <div class="pbar"><span class={q.pct >= 100 ? 'bad' : q.pct >= 80 ? 'warn' : ''} style={`width:${q.pct}%`}></span></div> : null}
                                </div>
                                <div class="entity-actions">
                                    <a class="link-btn" href={`/admin/outputs/${id}?tab=preview`}>配置预览</a>
                                    <a class="link-btn" href={`/admin/outputs/${id}?tab=overview&diag=1`}>诊断</a>
                                </div>
                            </div>
                        </article>
                    );
                })}
            </div>
            <p class="muted small-text" id="outEmpty" hidden>暂无匹配的出口。</p>
            <p class="muted small-text">订阅链接只在创建或重新生成时显示一次。丢失后请重新生成；7 天内访问已轮换的旧链接会收到「已轮换」提示 (410)，之后失效。</p>

            <script dangerouslySetInnerHTML={{ __html: CLIENT_SCRIPT + `
const seg=document.getElementById('outFilterSeg');
if(seg)seg.querySelectorAll('button').forEach(b=>b.onclick=()=>{
  seg.querySelectorAll('button').forEach(x=>x.classList.toggle('on',x===b));
  const f=b.dataset.filter;let visible=0;
  document.querySelectorAll('#outList .entity-card').forEach(c=>{const show=f==='all'||c.dataset.state===f;c.hidden=!show;if(show)visible++});
  const em=document.getElementById('outEmpty');if(em)em.hidden=visible>0;
});
document.querySelectorAll('[data-delete-output]').forEach(btn=>btn.onclick=async()=>{
  const id=btn.dataset.deleteOutput;const name=btn.dataset.outputName||'';
  if(!await confirmModal('删除出口？','将删除「'+name+'」并停止下发，已有拉取记录仍保留。此操作无法撤销。','删除',true))return;
  try{await api('/admin/api/outputs/'+id,{method:'DELETE'});toast('已删除出口「'+name+'」');location.reload()}catch(err){toast(err.message)}
});
`}} />
        </Shell>
    );
}
