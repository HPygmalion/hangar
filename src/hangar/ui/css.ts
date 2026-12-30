/**
 * Hangar design system. Tokens and component styles follow the approved
 * Hangar-Prototype.html visual language: light gray shell, white content
 * cards, dark preview panels, signal-yellow primary actions.
 * Served verbatim at /hangar.css and linked by every page (Shell).
 */
export const CSS = `
:root{
  --bg:#eef0f2; --card:#ffffff; --ink:#1d262e; --dark:#202a33; --dark2:#2b3641; --dark-line:#414b54;
  --line:#dfe4e8; --line2:#cfd7dd; --muted:#62707d; --yellow:#ffce19; --yellow-border:#e3b800;
  --good-bg:#e4f6ee; --good:#116948; --warn-bg:#fff4d8; --warn:#895200; --bad-bg:#ffebe7; --bad:#b03825;
  --neutral-bg:#edf1f5; --neutral:#52606d; --focus:#3985c6; --bar-ok:#358673; --bar-warn:#efa922; --bar-bad:#bc4135;
  --radius:14px; --radius-s:8px; --shadow:0 1px 2px rgba(35,48,65,.05);
}
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei","Segoe UI",Roboto,sans-serif;font-size:14px;line-height:1.55}
a{color:var(--ink)}
button{font:inherit}
:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
.num{font-variant-numeric:tabular-nums}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all}
.muted{color:var(--muted)}
.small-text{font-size:13px}
.err-text{color:var(--bad)}
.ok-text{color:var(--good)}
.warn-text{color:var(--warn)}

/* ---------- shell ---------- */
.shell{display:block;min-height:100vh}
.side{position:fixed;inset:0 auto 0 0;width:208px;background:#fafbfc;border-right:1px solid var(--line);padding:18px 14px;display:flex;flex-direction:column;gap:2px;z-index:40}
.brand{display:flex;align-items:center;gap:10px;font-weight:750;font-size:20px;letter-spacing:-.02em;text-decoration:none;margin:2px 6px 20px}
.brand img{width:30px;height:30px}
.nav{display:flex;flex-direction:column;gap:2px}
.nav a{display:flex;align-items:center;gap:10px;padding:9px 10px;border-radius:8px;text-decoration:none;color:var(--ink);font-weight:550}
.nav a svg{flex:0 0 auto;color:var(--muted)}
.nav a:hover{background:#eef1f4}
.nav a.on{background:var(--dark);color:#fff}
.nav a.on svg{color:var(--yellow)}
.nav .sep{height:1px;background:var(--line);margin:10px 4px}
.side-foot{margin-top:auto;display:flex;flex-direction:column;gap:2px}
.side-foot a,.side-foot button{display:flex;align-items:center;gap:10px;padding:9px 10px;border-radius:8px;text-decoration:none;color:var(--ink);font-weight:550;background:none;border:0;cursor:pointer;text-align:left;width:100%}
.side-foot a:hover,.side-foot button:hover{background:#eef1f4}
.topbar{display:none}
.scrim{position:fixed;inset:0;background:rgba(16,27,40,.45);z-index:39}
.main{margin-left:208px;padding:30px clamp(20px,3vw,54px) 60px;max-width:1740px}
.page-head{display:flex;flex-wrap:wrap;gap:14px;align-items:flex-end;justify-content:space-between;margin-bottom:20px}
.page-head h1{font-size:27px;letter-spacing:-.02em;margin:0;font-weight:750}
.page-head .lead{color:var(--muted);margin:4px 0 0;max-width:52em}
.page-actions{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.back-link{display:inline-flex;align-items:center;gap:4px;color:var(--muted);text-decoration:none;font-weight:550;margin-bottom:8px}
.back-link:hover{color:var(--ink)}

/* ---------- buttons / tags / forms ---------- */
.btn{display:inline-flex;align-items:center;gap:7px;background:var(--card);color:var(--ink);border:1px solid #d9dfe3;border-radius:var(--radius-s);padding:8px 14px;font-size:14px;font-weight:550;cursor:pointer;text-decoration:none;white-space:nowrap;transition:background .15s,border-color .15s}
.btn:hover{background:#edf0f2;border-color:#bac4cd}
.btn:active{transform:translateY(1px)}
.btn.primary{background:var(--yellow);border-color:#f4c517;font-weight:650;color:#171e23}
.btn.primary:hover{background:#ffd83d}
.btn.black{background:var(--dark);border-color:var(--dark);color:#fff}
.btn.danger{background:var(--card);border-color:#e5b7ae;color:var(--bad)}
.btn.danger:hover{background:var(--bad-bg)}
.btn.solid-danger{background:#b23628;border-color:#b23628;color:#fff}
.btn.ghost{background:transparent;border-color:transparent;color:var(--muted)}
.btn.ghost:hover{background:#eef1f4;color:var(--ink)}
.btn.small{padding:5px 10px;font-size:13px}
.btn[disabled]{opacity:.45;cursor:not-allowed;transform:none}
.link-btn{background:none;border:0;padding:2px 0;color:var(--ink);font-weight:600;cursor:pointer;text-decoration:underline;text-underline-offset:4px;text-decoration-color:#9aa7b1}
.link-btn:hover{color:#000}
.link-btn.danger{color:var(--bad)}
.tag{display:inline-flex;align-items:center;gap:6px;border-radius:6px;padding:3px 9px;font-size:12px;font-weight:600;line-height:1.4;white-space:nowrap}
.tag::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor;flex:0 0 auto}
.tag.good{background:var(--good-bg);color:var(--good)}
.tag.warning{background:var(--warn-bg);color:var(--warn)}
.tag.bad{background:var(--bad-bg);color:var(--bad)}
.tag.neutral{background:var(--neutral-bg);color:var(--neutral)}
.badge{display:inline-block;background:#dde2e5;border-radius:4px;padding:1px 6px;font-size:12px;font-weight:650;margin-right:4px}
input[type=text],input[type=number],input[type=password],input[type=search],input[type=url],select,textarea{width:100%;padding:9px 12px;border:1px solid var(--line2);border-radius:var(--radius-s);font:inherit;background:#fff;color:var(--ink)}
textarea{resize:vertical}
input:focus,select:focus,textarea:focus{border-color:var(--focus);box-shadow:0 0 0 3px rgba(57,133,198,.18);outline:none}
input[type=checkbox],input[type=radio]{width:17px;height:17px;accent-color:#23333e;flex:0 0 auto}
label.flabel{display:block;font-size:13px;color:var(--muted);margin:14px 0 5px;font-weight:550}
label.flabel:first-child{margin-top:0}
.hint{color:var(--muted);font-size:13px;margin-top:4px}
.checkline{display:flex;align-items:center;gap:9px;font-weight:550;cursor:pointer}
.notice{border-radius:10px;padding:12px 16px;font-size:13.5px;display:flex;gap:10px;align-items:flex-start}
.notice.warn{background:var(--warn-bg);color:#6d4500}
.notice.bad{background:var(--bad-bg);color:#8c2817}
.notice.ok{background:var(--good-bg);color:#0d5741}
.notice.info{background:var(--neutral-bg);color:var(--neutral)}
.notice .grow{flex:1}
.seg{display:inline-flex;background:#e5eaee;border-radius:9px;padding:3px;gap:2px;flex-wrap:wrap}
.seg button{border:0;background:transparent;padding:6px 14px;border-radius:7px;cursor:pointer;font-weight:550;color:var(--ink)}
.seg button.on{background:#fff;box-shadow:0 1px 3px rgba(16,27,40,.18);font-weight:700}
.seg button[disabled]{opacity:.45;cursor:not-allowed}

/* ---------- surfaces ---------- */
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow)}
.card .sec-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 22px 0;flex-wrap:wrap}
.card .sec-head h2{margin:0;font-size:16px}
.card .sec-body{padding:14px 22px 18px}
.card .rowline{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:13px 22px;border-top:1px solid var(--line)}
.dark{background:var(--dark);color:#fff;border-color:var(--dark)}
.dark .muted{color:#b3c0cb}
.dark-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 20px 4px;flex-wrap:wrap}
.dark-head h2{margin:0;font-size:16px}
.dark-body{padding:10px 20px 18px}
.stack{display:flex;flex-direction:column;gap:16px}
.stack-tight{display:flex;flex-direction:column;gap:8px}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:16px}
.split{display:grid;grid-template-columns:minmax(0,1.9fr) minmax(300px,1fr);gap:18px;align-items:start}
.rowflex{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.rowflex>*{flex:1}
.spacer{flex:1}
.symbol{width:38px;height:38px;border-radius:10px;background:#eef2f5;color:#475665;display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto}
pre.code{background:#171f27;color:#e8eef2;padding:16px;border-radius:10px;overflow:auto;max-height:460px;font-size:12.5px;line-height:1.65;margin:0;white-space:pre}
pre.code.wrap{white-space:pre-wrap;word-break:break-all}
.pbar{height:7px;border-radius:4px;background:#e9edf0;overflow:hidden}
.pbar>span{display:block;height:100%;background:var(--bar-ok);border-radius:4px}
.pbar>span.warn{background:var(--bar-warn)}
.pbar>span.bad{background:var(--bar-bad)}
.kv{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:14px 18px;margin:0}
.kv dt{color:var(--muted);font-size:13px}
.kv dd{margin:2px 0 0;font-weight:600;word-break:break-word}
.empty{text-align:center;padding:38px 22px;color:var(--muted)}
.empty h3{color:var(--ink);margin:10px 0 4px;font-size:16px}
.empty p{margin:0 auto 16px;max-width:34em}

/* ---------- stats / flow ---------- */
.stats{display:grid;grid-template-columns:repeat(4,1fr);background:var(--card);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow);margin-bottom:16px}
.stats>div{padding:16px 22px}
.stats>div+div{border-left:1px solid var(--line)}
.stats .v{font-size:30px;font-weight:750;letter-spacing:-.02em;line-height:1.1}
.stats .v .unit{font-size:14px;color:var(--muted);font-weight:550}
.stats .k{color:var(--muted);font-size:13px}
.stats .v.alert{color:var(--warn)}
.flowbox{background:var(--dark);color:#fff;border-radius:var(--radius);padding:18px 22px 16px;position:relative;overflow:hidden}
.flow-grid{display:grid;grid-template-columns:minmax(0,35%) minmax(0,1fr) minmax(0,38%);gap:0;position:relative}
.flow-col{display:flex;flex-direction:column;gap:14px;z-index:1}
.flow-lines{position:absolute;inset:0;width:100%;height:100%;display:block;z-index:0;pointer-events:none}
.route{text-align:left;background:#303c47;border:1px solid #3d4a56;color:#fff;border-radius:10px;padding:13px 16px;cursor:pointer;display:flex;gap:12px;align-items:center;font:inherit;width:100%}
.route:hover,.route.on{border-color:var(--yellow)}
.route .nm{font-weight:650;display:block}
.route .sub2{color:#b3c0cb;font-size:13px;display:block}
.route.dim,.outnode.dim{opacity:.35}
.fout{text-align:left;background:#303c47;border:1px solid #3d4a56;color:#fff;border-radius:10px;padding:13px 16px;display:flex;gap:12px;align-items:center;font:inherit;width:100%;cursor:pointer;text-decoration:none}
.fout:hover{border-color:#5b6b78}
.fout .nm{font-weight:650;display:block;color:#fff}
.fout .sub2{color:#b3c0cb;font-size:13px;display:block}
.fout .sub2.bad{color:#ff9e85}
.flow-heads{display:flex;justify-content:space-between;color:#b3c0cb;font-size:13px;margin:2px 0 12px}

/* ---------- tabs / savebar / footer ---------- */
.utabs{display:flex;gap:24px;border-bottom:1px solid #c5ccd0;margin:0 0 18px;overflow-x:auto}
.utabs button,.utabs a{min-height:42px;padding:0 2px;border:0;background:none;color:var(--ink);font-weight:550;cursor:pointer;border-bottom:3px solid transparent;text-decoration:none;display:inline-flex;align-items:center;white-space:nowrap}
.utabs .on{font-weight:750;border-bottom-color:var(--ink)}
.savebar{position:sticky;bottom:10px;background:var(--card);border:1px solid var(--line);border-radius:12px;box-shadow:0 4px 20px rgba(27,41,53,.12);padding:12px 16px;display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:18px;z-index:5}
.savebar .st{font-weight:600}
.sticky-side{position:sticky;top:18px}

/* ---------- lists: sources / outputs ---------- */
.list-tabs{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:14px}
.list-tabs .seg button{padding:6px 12px}
.searchbox{max-width:280px}
.entity-card{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow);padding:16px 20px;margin-bottom:12px}
.entity-top{display:flex;gap:14px;align-items:flex-start;flex-wrap:wrap}
.entity-top .grow{flex:1;min-width:200px}
.entity-name{font-size:16.5px;font-weight:700;margin:0;display:inline}
.entity-meta{color:var(--muted);font-size:13.5px;margin-top:2px}
.entity-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.entity-grid{display:grid;grid-template-columns:1.4fr 1fr auto;gap:18px;margin-top:13px;padding-top:13px;border-top:1px solid var(--line);align-items:start}
.usage-line{display:flex;justify-content:space-between;gap:12px;font-size:13.5px;margin-bottom:6px}
.usage-line .r{color:var(--muted)}
.meta-stack{font-size:13.5px;color:var(--muted);display:flex;flex-direction:column;gap:3px}
.meta-stack strong{color:var(--ink)}

/* ---------- tables ---------- */
.tbl-wrap{overflow-x:auto}
table.data{width:100%;border-collapse:collapse;background:var(--card);font-size:13.5px}
table.data th{background:#f7f9fa;text-align:left;font-weight:600;padding:10px 14px;border-bottom:1px solid var(--line);font-size:13px;color:var(--muted);white-space:nowrap}
table.data td{padding:10px 14px;border-bottom:1px solid var(--line);vertical-align:top}
table.data tr:last-child td{border-bottom:none}
table.data tbody tr.clickable{cursor:pointer}
table.data tbody tr.clickable:hover{background:#f7fafc}

/* ---------- modal / drawer / toast ---------- */
.overlay{position:fixed;inset:0;background:rgba(16,27,40,.5);z-index:80;display:flex;align-items:flex-start;justify-content:center;padding:8vh 16px 16px;overflow-y:auto}
.modal{background:#fff;border-radius:14px;max-width:480px;width:100%;box-shadow:0 20px 60px rgba(0,0,0,.25);max-height:86vh;display:flex;flex-direction:column}
.modal.wide{max-width:640px}
.modal-head{padding:18px 22px 0;display:flex;align-items:flex-start;gap:12px}
.modal-head h2{margin:0;font-size:17px;flex:1}
.modal-body{padding:12px 22px 18px;overflow-y:auto}
.modal-foot{padding:0 22px 18px;display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap}
.drawer-wrap{position:fixed;inset:0;z-index:60}
.drawer-scrim{position:absolute;inset:0;background:rgba(16,27,40,.5)}
.drawer{position:absolute;top:0;right:0;bottom:0;width:min(560px,100%);background:#fff;border-radius:16px 0 0 16px;box-shadow:0 20px 60px rgba(0,0,0,.3);display:flex;flex-direction:column}
.drawer-head{padding:18px 22px 10px;display:flex;align-items:flex-start;gap:12px;border-bottom:1px solid var(--line)}
.drawer-head h2{margin:0;font-size:17px;flex:1}
.drawer-body{padding:16px 22px 22px;overflow-y:auto;flex:1}
.drawer-foot{padding:12px 22px;border-top:1px solid var(--line);display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap;background:#fff}
.toast-wrap{position:fixed;left:50%;transform:translateX(-50%);bottom:22px;z-index:90;display:flex;flex-direction:column;gap:8px;align-items:center;pointer-events:none;width:max-content;max-width:92vw}
.toast{background:#17232c;color:#fff;border-radius:9px;padding:11px 18px;font-size:13.5px;box-shadow:0 8px 24px rgba(0,0,0,.3);max-width:92vw}
.x-btn{border:1px solid var(--line2);background:#fff;border-radius:8px;width:32px;height:32px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex:0 0 auto;color:var(--muted)}
.x-btn:hover{background:#eef1f4;color:var(--ink)}
[hidden]{display:none!important}

/* ---------- wizard ---------- */
.steps{display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap}
.steps .step{padding:8px 14px;border-radius:99px;border:1px solid var(--line2);background:#fff;font-weight:600;color:var(--muted)}
.steps .step.on{background:var(--dark);color:#fff;border-color:var(--dark)}
.steps .step.done{background:var(--yellow);color:#171e23;border-color:#f4c517}
.wiz-layout{display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:18px;align-items:start}
.opt-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.opt-card{text-align:left;background:#fff;border:2px solid var(--line);border-radius:12px;padding:14px 16px;cursor:pointer;font:inherit;display:block;width:100%}
.opt-card:hover{border-color:#b7c2ca}
.opt-card.on{border-color:#171e23;background:#fff9df}
.opt-card strong{font-size:15px;display:block}
.opt-card .d{color:var(--muted);font-size:13px;display:block;margin-top:2px}
.src-pick{display:flex;flex-direction:column;gap:10px}
.src-pick .sp{display:flex;gap:12px;align-items:flex-start;background:#fff;border:1px solid var(--line);border-radius:10px;padding:12px 14px;cursor:pointer}
.src-pick .sp.on{border-color:#171e23;background:#fff9df}
.node-list{border:1px solid var(--line);border-radius:10px;max-height:340px;overflow:auto;background:#fff}
.node-row{display:flex;gap:10px;align-items:center;padding:9px 14px;border-bottom:1px solid #eef1f4;cursor:pointer}
.node-row:last-child{border-bottom:none}
.node-row:hover{background:#f7fafc}
.node-row .grow{flex:1;min-width:0}
.chiprow{display:flex;gap:6px;flex-wrap:wrap}
.chip{background:var(--neutral-bg);color:var(--neutral);border-radius:99px;padding:3px 10px;font-size:12.5px;font-weight:600}
.summary-row{display:flex;justify-content:space-between;gap:14px;padding:7px 0;border-top:1px solid var(--dark-line);font-size:13.5px}
.summary-row:first-of-type{border-top:0}
.summary-row .k{color:#b3c0cb}
.summary-row .v{font-weight:650;text-align:right}

/* ---------- templates ---------- */
.tpl-layout{display:grid;grid-template-columns:200px minmax(0,1fr) minmax(260px,26%);gap:18px;align-items:start}
.tpl-lib{position:sticky;top:18px;display:flex;flex-direction:column;gap:10px}
.tpl-card{text-align:left;background:#fff;border:2px solid transparent;border-radius:12px;padding:13px 16px;cursor:pointer;font:inherit;box-shadow:var(--shadow);border-color:var(--line)}
.tpl-card:hover{border-color:#b7c2ca}
.tpl-card.on{background:#fff9df;border-color:#e3b800}
.tpl-card strong{display:block;font-size:15px}
.tpl-card .d{color:var(--muted);font-size:13px}
.rule-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px}
.rule-card{display:flex;gap:10px;align-items:flex-start;background:#fff;border:1px solid var(--line);border-radius:10px;padding:11px 13px;cursor:pointer}
.rule-card.on{border-color:#e3b800;background:#fff9df}
.rule-card.locked{background:#f3f5f7;border-style:dashed;border-color:#b7c2ca;cursor:not-allowed}
.rule-card .nm{font-weight:650;font-size:13.5px;display:block}
.rule-card .df{font-size:12px;color:var(--muted);display:block}
.dark .seg{background:#161d24}
.dark .seg button{color:#aebbc7;padding:5px 8px;font-size:12.5px}
.dark .seg button.on{background:#34414e;color:#fff;box-shadow:none}
.preview-kind-seg button{flex:1}
.seg-cnt{display:inline-block;margin-left:4px;padding:0 5px;border-radius:99px;font-size:11px;background:rgba(255,255,255,.12);color:#d7e1ea;font-variant-numeric:tabular-nums}
.dark .seg button.on .seg-cnt{background:rgba(255,206,25,.22);color:var(--yellow)}
.grp-prev-head{display:flex;justify-content:space-between;align-items:center;font-size:11.5px;font-weight:700;color:#8fa0af;padding:6px 0 4px;border-bottom:1px solid #35404b}
.grp-prev-row{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 0;border-bottom:1px solid var(--dark-line);font-size:13px}
.grp-prev-row:last-child{border-bottom:none}
.grp-prev-left{display:flex;align-items:center;gap:6px;min-width:0}
.grp-prev-nm{font-weight:600;color:#f1f5f9;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.grp-prev-right{display:flex;align-items:center;gap:6px;flex:0 0 auto}
.grp-badge{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;padding:1px 6px;border-radius:5px;background:#313f4b;color:#cbd5e1;font-weight:600;flex:0 0 auto}
.grp-badge.node{background:#2d4a44;color:#6ee7b7}
.grp-badge.fb{background:#473d28;color:#fcd34d}
.grp-prev-def{font-size:11.5px;color:#aebbc7;white-space:nowrap}
.grp-prev-def.direct{color:#6ee7b7;font-weight:600}
.grp-prev-def.reject{color:#fda4af;font-weight:600}
.switch-row{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.switch-card{display:flex;gap:10px;align-items:center;background:#fff9df;border:1px solid #ecd24f;border-radius:10px;padding:12px 14px;font-weight:600;cursor:pointer}
.group-row{display:flex;align-items:center;gap:12px;background:#fff;border:1px solid var(--line);border-radius:10px;padding:11px 14px}
.diag-row{display:flex;justify-content:space-between;gap:14px;padding:10px 0;border-top:1px solid var(--line);font-size:13.5px}
.diag-row:first-child{border-top:0}
.diag-row .k{color:var(--muted)}
.diag-row .v{font-weight:600;text-align:right}

/* ---------- ops editor ---------- */
.op-card{background:#fff;border:1px solid var(--line);border-radius:10px;padding:13px 15px;margin-bottom:10px}
.op-card.locked{opacity:.75}
.ops-add-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:12px 0}

/* ---------- auth ---------- */
.auth-split{min-height:100vh;display:grid;grid-template-columns:1.15fr 1fr;background:#fff}
.auth-visual{background:var(--dark);color:#fff;position:relative;overflow:hidden;display:flex;align-items:flex-end;padding:44px}
.auth-visual p{position:relative;margin:0;font-size:30px;line-height:1.4;font-weight:720;max-width:13em}
.auth-visual svg{position:absolute;inset:0;width:100%;height:100%}
.auth-form{display:flex;align-items:center;justify-content:center;padding:28px;background:#fff}
.auth-card{width:100%;max-width:390px}
.auth-card h1{font-size:24px;margin:14px 0 4px}
.landing{min-height:100vh;display:flex;align-items:center;justify-content:center;text-align:center;padding:24px}
.landing h1{font-size:44px;margin:12px 0 8px;letter-spacing:-.03em}

/* ---------- success / qr ---------- */
.link-panel{max-width:570px;margin:4vh auto}
.qr-box{display:flex;justify-content:center;padding:10px 0 4px}
.qr-box canvas{width:186px;height:186px;image-rendering:pixelated}
.link-code{background:#171f27;color:#ffe27a;border-radius:10px;padding:14px 16px;font-size:12.5px;word-break:break-all;user-select:all}

/* ---------- settings ---------- */
.set-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(300px,420px);gap:18px;align-items:start}
.info-row{display:flex;justify-content:space-between;gap:14px;padding:9px 0;border-top:1px solid var(--line);font-size:13.5px}
.info-row:first-child{border-top:0}
.info-row .k{color:var(--muted)}
.info-row .v{font-weight:650}

.desktop-only{display:revert}
.mobile-only{display:none!important}

@media(max-width:1230px){
  .tpl-layout{grid-template-columns:minmax(0,1fr) minmax(260px,34%)}
  .tpl-lib{position:static;flex-direction:row;overflow-x:auto;grid-column:1/-1}
  .tpl-card{min-width:170px}
  .split{grid-template-columns:minmax(0,1.6fr) minmax(270px,1fr)}
}
@media(max-width:1060px){
  .side{transform:translateX(-100%);transition:transform .2s;box-shadow:0 0 40px rgba(0,0,0,.25)}
  .side.open{transform:none}
  .main{margin-left:0;padding-top:16px}
  .topbar{display:flex;align-items:center;gap:12px;background:#fafbfc;border-bottom:1px solid var(--line);padding:10px 16px;position:sticky;top:0;z-index:30}
  .topbar .brand{margin:0;font-size:18px}
  .topbar .spacer{flex:1}
  .split{grid-template-columns:minmax(0,1.6fr) minmax(250px,1fr)}
}
@media(max-width:820px){
  .split,.wiz-layout,.tpl-layout,.set-grid,.grid2{grid-template-columns:1fr}
  .sticky-side{position:static}
  .auth-split{grid-template-columns:1fr}
  .auth-visual{display:none}
  .stats{grid-template-columns:1fr 1fr}
  .stats>div:nth-child(3){border-left:none}
  .stats>div:nth-child(n+3){border-top:1px solid var(--line)}
  .entity-grid{grid-template-columns:1fr}
  .flow-grid{grid-template-columns:1fr}
  .flow-lines{display:none}
  table.src-desktop{display:none}
  .out-inner{min-width:0}
  .out-list{overflow-x:visible}
  .rebind-item{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
  .rebind-info{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}
  .desktop-only{display:none!important}
  .mobile-only{display:revert!important}
  .drawer{border-radius:0;width:100%}
}
@media(max-width:620px){
  .main{padding:16px 13px 44px}
  .page-head h1{font-size:22px}
  .stats .v{font-size:24px}
  .card .sec-head,.card .sec-body,.card .rowline{padding-left:15px;padding-right:15px}
  .btn{font-size:13px;padding:7px 11px}
  .switch-row{grid-template-columns:1fr}
  .rule-grid{grid-template-columns:1fr 1fr}
  .searchbox{max-width:none}
  .savebar{bottom:6px}
  .overlay{padding:12px}
  .route .ric,.fout .ric{display:none}
}
`;
