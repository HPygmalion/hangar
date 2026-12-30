/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */
import { Shell, ICONS } from '../ui/shell.js';
import { CLIENT_SCRIPT } from '../ui/client.js';
import { deriveSourceState, type OutputDiagnosis } from '../delivery.js';
import { expiryInfo, fmtBytes, fmtTime, fmtTrafficBytes, parseTraffic, trafficPct, trafficUsed, FORMAT_LABELS } from '../ui/format.js';
import { nowSeconds, type Row } from '../store.js';

export interface OverviewData {
    sources: Row[];
    outputs: Row[];
    pulls: Row[];
    statuses: Map<number, OutputDiagnosis>;
    contributions: Map<number, Array<{ sourceId: number; count: number }>>;
    budget: number;
    budgetLimit: number;
}

export function renderOverviewPage(data: OverviewData) {
    const { sources, outputs, pulls, statuses, contributions, budget, budgetLimit } = data;
    const now = nowSeconds();
    const stateOf = (s: Row) => deriveSourceState(s);
    const healthy = sources.filter(s => stateOf(s) === 'ok');
    const totalNodes = sources.reduce((sum, s) => {
        const st = stateOf(s);
        return st === 'ok' || st === 'pending_review' ? sum + Number(s.node_count ?? 0) : sum;
    }, 0);
    const deliverable = outputs.filter(o => {
        const st = statuses.get(Number(o.id))?.status;
        return st === 'ok' || st === 'prev_cache';
    });
    type Todo = { tone: string; title: string; desc: string; action: string; href: string };
    const todos: Todo[] = [];
    for (const o of outputs) {
        const d = statuses.get(Number(o.id));
        if (!d) continue;
        const href = `/admin/outputs/${o.id}`;
        if (d.status === 'quota_exceeded') todos.push({ tone: 'bad', title: String(o.name), desc: '配额耗尽，已停止下发', action: '调整配额', href: `${href}/edit?tab=quota` });
        else if (d.status === 'prev_cache') todos.push({ tone: 'warning', title: String(o.name), desc: d.detail || '待重新生成，仍可拉取', action: '查看诊断', href: `${href}?tab=overview` });
        else if (d.status !== 'ok') todos.push({ tone: 'bad', title: String(o.name), desc: d.detail || '已停止下发', action: '查看诊断', href: `${href}?tab=overview` });
        else if (d.alerts.length > 0) todos.push({ tone: 'warning', title: String(o.name), desc: '软限告警：' + d.alerts.join('；'), action: '查看诊断', href: `${href}?tab=overview` });
    }
    for (const s of sources) {
        const st = stateOf(s);
        if (st === 'pending_review') {
            let desc = '节点变化较大，等待确认';
            try {
                const diff = s.pending_diff_summary ? JSON.parse(String(s.pending_diff_summary)) as { oldCount?: number; newCount?: number } : null;
                if (diff && typeof diff.oldCount === 'number') desc = `节点从 ${diff.oldCount} 个变为 ${diff.newCount ?? '?'} 个，等待确认`;
            } catch { /* keep default */ }
            todos.push({ tone: 'warning', title: String(s.name), desc, action: '查看变化', href: `/admin/sources/${s.id}?tab=ops&snapshot=1` });
        } else if (st === 'refresh_failed') {
            todos.push({ tone: 'bad', title: String(s.name), desc: `刷新失败${s.last_error ? ' · ' + String(s.last_error) : ''}，${Number(s.node_count ?? 0) > 0 ? '仍使用旧节点' : '暂无可用节点'}`, action: '检查连接', href: `/admin/sources/${s.id}?tab=conn` });
        } else if (s.traffic_stale_at) {
            todos.push({ tone: 'warning', title: String(s.name), desc: '用量数据已过期，待核实', action: '查看', href: `/admin/sources/${s.id}?tab=conn` });
        } else if (st === 'no_nodes') {
            todos.push({ tone: 'bad', title: String(s.name), desc: '暂无可用节点', action: '检查连接', href: `/admin/sources/${s.id}?tab=conn` });
        }
    }
    const sourceIndex = new Map(sources.map((s, i) => [Number(s.id), i]));
    const flowCenter = (i: number) => i * 84 + 35;
    const flowHeight = Math.max(sources.length * 84 - 14, outputs.length * 84 - 14, 190);
    const pathNodes: Array<{ sourceId: number; outputId: number; d: string; stroke: string; width: number; dash: string | null }> = [];
    outputs.forEach((o, oi) => {
        const d = statuses.get(Number(o.id));
        const stopped = d ? !['ok', 'prev_cache'].includes(d.status) : false;
        const y2 = flowCenter(oi);
        for (const e of contributions.get(Number(o.id)) ?? []) {
            const sourceRow = sourceIndex.get(e.sourceId);
            if (sourceRow === undefined) continue;
            const y1 = flowCenter(sourceRow);
            const w = Math.max(1.5, Math.min(4, 1.2 + Math.log2(1 + e.count) * 0.7));
            pathNodes.push({
                sourceId: e.sourceId, outputId: Number(o.id),
                d: `M0 ${y1} C170 ${y1} 230 ${y2} 400 ${y2}`,
                stroke: stopped ? '#87949c' : '#ffd047', width: w, dash: stopped ? '5 4' : null,
            });
        }
    });
    const outputName = (id: unknown) => outputs.find(o => Number(o.id) === Number(id))?.name;
    const airportSources = sources.filter(s => String(s.kind) === 'airport');

    return (
        <Shell title="总览" active="overview">
            <div class="page-head">
                <div><h1>总览</h1><p class="lead">{healthy.length} 个订阅源正常，共 {totalNodes} 个可用节点。今日预计自动刷新 {Math.round(budget * 10) / 10} 次（预算 {budgetLimit} 次）。</p></div>
                <div class="page-actions">
                    <a class="btn desktop-only" href="/admin/sources">添加订阅源</a>
                    <a class="btn primary" href="/admin/outputs/new">{ICONS.plus} 新建出口</a>
                </div>
            </div>

            {sources.length === 0 ? (
                <div class="card"><div class="empty">
                    <h3>从第一个订阅源开始</h3>
                    <p>添加机场订阅地址或自建节点，生成适合你设备的订阅。</p>
                    <a class="btn primary" href="/admin/sources">添加订阅源</a>
                </div></div>
            ) : (
                <>
                    <div class="stats">
                        <div><div class="k">订阅源</div><div class="v">{healthy.length} <span class="unit">/ {sources.length} 正常</span></div></div>
                        <div><div class="k">可用节点</div><div class="v">{totalNodes} <span class="unit">个</span></div></div>
                        <div><div class="k">可下发出口</div><div class="v">{deliverable.length} <span class="unit">/ {outputs.length}</span></div></div>
                        <div><div class="k">需要处理</div><div class={todos.length > 0 ? 'v alert' : 'v'}>{todos.length} <span class="unit">项</span></div></div>
                    </div>

                    {todos.length > 0 && (
                        <div class="card" style="margin-bottom:16px">
                            {todos.map(todo => (
                                <div class="rowline">
                                    <div class="rowflex" style="flex-wrap:nowrap;align-items:flex-start;flex:1">
                                        <span class="symbol" style={todo.tone === 'bad' ? 'background:var(--bad-bg);color:var(--bad)' : 'background:var(--warn-bg);color:var(--warn)'}>{ICONS.alert}</span>
                                        <span style="flex:1;min-width:0">
                                            <strong style={todo.tone === 'bad' ? 'color:var(--bad)' : todo.tone === 'warning' ? 'color:var(--warn)' : ''}>{todo.title}</strong>
                                            <div class="muted small-text">{todo.desc}</div>
                                        </span>
                                    </div>
                                    <a class="btn small" href={todo.href}>{ICONS.chevR} {todo.action}</a>
                                </div>
                            ))}
                        </div>
                    )}

                    {totalNodes === 0 && (
                        <div class="notice warn" style="margin-bottom:16px"><div class="grow"><strong>暂无可用节点。</strong>订阅源还没有成功获取到节点，请到订阅源里刷新或检查连接。</div><a class="btn small" href="/admin/sources">查看订阅源</a></div>
                    )}
                    {totalNodes > 0 && outputs.length === 0 && (
                        <div class="card" style="margin-bottom:16px"><div class="rowline" style="border-top:0">
                            <div><strong>节点已就绪</strong><div class="muted small-text">创建一个出口，把节点下发到你的设备。</div></div>
                            <a class="btn primary" href="/admin/outputs/new">新建出口</a>
                        </div></div>
                    )}

                    {outputs.length > 0 && (
                        <div class="split" style="margin-bottom:16px">
                            <section class="flowbox" aria-label="订阅流向">
                                <div class="flow-heads"><span style="color:#fff;font-weight:700;font-size:16px">订阅流向</span><a href="/admin/outputs" style="color:#fff;text-decoration:none;font-weight:600">管理出口 →</a></div>
                                <div class="flow-heads"><span>订阅源</span><span>订阅出口</span></div>
                                <div class="flow-grid">
                                    <div class="flow-col">
                                        {sources.map(s => (
                                            <button type="button" class="route" data-flow-source={String(s.id)}>
                                                <span class="ric">{String(s.kind) === 'airport' ? ICONS.globe : ICONS.server}</span>
                                                <span><span class="nm">{String(s.name)}</span><span class="sub2">{Number(s.node_count ?? 0)} 个节点</span></span>
                                            </button>
                                        ))}
                                    </div>
                                    <div style={`min-height:${flowHeight}px;position:relative`}>
                                        <svg class="flow-lines" viewBox={`0 0 400 ${flowHeight}`} preserveAspectRatio="none" style="width:100%;height:100%" aria-hidden="true">
                                            {pathNodes.map(pn => <path class="flow-path" data-flow-source={String(pn.sourceId)} data-flow-output={String(pn.outputId)} d={pn.d} fill="none" stroke={pn.stroke} stroke-width={pn.width.toFixed(1)} stroke-dasharray={pn.dash ?? undefined} vector-effect="non-scaling-stroke" />)}
                                        </svg>
                                    </div>
                                    <div class="flow-col">
                                        {outputs.map(o => {
                                            const d = statuses.get(Number(o.id));
                                            const stopped = d ? !['ok', 'prev_cache'].includes(d.status) : false;
                                            return (
                                                <a class="fout" href={`/admin/outputs/${o.id}`} data-flow-output={String(o.id)} data-flow-sources={(contributions.get(Number(o.id)) ?? []).map(e => e.sourceId).join(',')}>
                                                    <span class="ric">{ICONS.laptop}</span>
                                                    <span><span class="nm">{String(o.name)}</span><span class={stopped ? 'sub2 bad' : 'sub2'}>{stopped ? (d?.detail ?? FORMAT_LABELS[String(o.format) as keyof typeof FORMAT_LABELS]) : FORMAT_LABELS[String(o.format) as keyof typeof FORMAT_LABELS] ?? String(o.format)}</span></span>
                                                </a>
                                            );
                                        })}
                                    </div>
                                </div>
                                <p class="muted small-text" id="flowHint" style="margin:12px 0 0">点击订阅源可高亮其流向。</p>
                            </section>

                            <section class="card" aria-label="机场用量">
                                <div class="sec-head"><h2>机场用量</h2><a class="small-text muted" href="/admin/sources" style="text-decoration:none">订阅源 →</a></div>
                                <div class="sec-body">
                                    {airportSources.length === 0 && <p class="muted" style="margin:0">仅有自建节点，暂无机场用量。</p>}
                                    {airportSources.map(s => {
                                        const t = parseTraffic(s);
                                        const pct = trafficPct(t);
                                        const ex = expiryInfo(t, now);
                                        const stale = Boolean(s.traffic_stale_at) || String(s.last_status ?? '') === 'error';
                                        return (
                                            <div style="margin-bottom:16px">
                                                <div class="usage-line"><strong>{String(s.name)}</strong><span class="r num">{t ? `${fmtTrafficBytes(trafficUsed(t))} / ${t.total !== undefined ? fmtTrafficBytes(t.total) : '—'}` : '上游未提供'}</span></div>
                                                <div class="pbar"><span class={pct >= 100 ? 'bad' : pct >= 80 ? 'warn' : ''} style={`width:${pct}%`}></span></div>
                                                <div class="usage-line" style="margin:5px 0 0"><span class="r">{stale ? '上次数据 · 待核实' : ex.label}</span><span class="r">{t?.total !== undefined ? `剩余 ${fmtTrafficBytes(Math.max(0, t.total - trafficUsed(t)))}` : ''}</span></div>
                                            </div>
                                        );
                                    })}
                                    <div class="rowline" style="margin:0 -22px -18px;padding-left:22px;padding-right:22px">
                                        <span class="muted small-text">自动刷新预算 <strong style="color:var(--ink)">{Math.round(budget * 10) / 10} / {budgetLimit} 次（每日）</strong></span>
                                        {budget > budgetLimit && <span class="tag warning">已超预算</span>}
                                    </div>
                                </div>
                            </section>
                        </div>
                    )}

                    <section class="card">
                        <div class="sec-head"><h2>最近拉取</h2><a class="small-text muted" href="/admin/pulls" style="text-decoration:none">全部记录 →</a></div>
                        <div class="sec-body" style="padding-top:6px">
                            {pulls.length === 0 && <p class="muted" style="margin:6px 0">暂无拉取记录。客户端拉取后会在这里显示。</p>}
                            {pulls.slice(0, 3).map(p => (
                                <div class="diag-row">
                                    <span>{String(outputName(p.output_id) ?? `#${p.output_id}`)} <span class="muted">· <time data-ts={String(p.ts)}>{fmtTime(p.ts)}</time></span></span>
                                    <span class="v">{p.status === 'ok' ? <span class="tag good">成功</span> : p.status === 'blocked' ? <span class="tag warning">被拦截</span> : <span class="tag bad">出错</span>} <span class="muted small-text">{fmtBytes(p.bytes)} · {String(p.cache_path ?? '')}</span></span>
                                </div>
                            ))}
                        </div>
                    </section>
                </>
            )}
            <script dangerouslySetInnerHTML={{ __html: CLIENT_SCRIPT + `
const routes=[...document.querySelectorAll('.route')];const lines=[...document.querySelectorAll('.flow-path')];const outs=[...document.querySelectorAll('.fout')];let picked=null;
routes.forEach(b=>b.onclick=()=>{const id=b.dataset.flowSource;picked=picked===id?null:id;routes.forEach(x=>x.classList.toggle('on',x.dataset.flowSource===picked));lines.forEach(p=>p.style.opacity=(!picked||p.dataset.flowSource===picked)?'1':'0.13');outs.forEach(o=>{const rel=!picked||String(o.dataset.flowSources||'').split(',').includes(picked);o.classList.toggle('dim',!!picked&&!rel)});routes.forEach(x=>x.classList.toggle('dim',!!picked&&x.dataset.flowSource!==picked))});
const flowSvg=document.querySelector('.flow-lines');const flowGrid=document.querySelector('.flow-grid');
const layoutFlow=()=>{if(!flowSvg||!flowGrid||!routes.length||!lines.length)return;flowSvg.style.width='100%';flowSvg.style.height='100%';const sr=flowSvg.getBoundingClientRect();if(sr.width<=0||sr.height<=0)return;const routeMap=new Map(routes.map(el=>[el.dataset.flowSource,el]));const outMap=new Map(outs.map(el=>[el.dataset.flowOutput,el]));flowSvg.setAttribute('viewBox','0 0 400 '+sr.height);lines.forEach(p=>{const s=routeMap.get(p.dataset.flowSource),o=outMap.get(p.dataset.flowOutput);if(!s||!o)return;const a=s.getBoundingClientRect(),b=o.getBoundingClientRect();const y1=a.top-sr.top+a.height/2,y2=b.top-sr.top+b.height/2;p.setAttribute('d','M0 '+y1+' C170 '+y1+' 230 '+y2+' 400 '+y2);});};
layoutFlow();window.addEventListener('resize',layoutFlow);if(window.ResizeObserver&&flowGrid)new ResizeObserver(layoutFlow).observe(flowGrid);if(document.fonts&&document.fonts.ready)document.fonts.ready.then(layoutFlow);
`}} />
        </Shell>
    );
}
