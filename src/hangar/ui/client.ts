/**
 * Shared browser helpers injected into every admin page.
 * Pages append their own script after CLIENT_SCRIPT.
 */
export const CLIENT_SCRIPT = `
async function api(path,opts={}){const r=await fetch(path,{headers:{'Content-Type':'application/json',...(opts.headers||{})},...opts});const t=await r.text();let j=null;try{j=JSON.parse(t)}catch{j={error:t}}if(!r.ok)throw new Error((j&&j.error)||('HTTP '+r.status));return j}
function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function toast(msg){const w=document.getElementById('toastWrap');if(!w)return;const d=document.createElement('div');d.className='toast';d.textContent=msg;w.appendChild(d);setTimeout(()=>d.remove(),2900)}
function fmtBytes(n){n=Number(n||0);if(n<1024)return n+' B';if(n<1024*1024)return (n/1024).toFixed(1)+' KiB';return (n/1024/1024).toFixed(2)+' MiB'}
function timeAgo(ts){if(!ts)return '暂无';const s=Math.max(0,Math.floor(Date.now()/1000)-Number(ts));if(s<60)return '刚刚';if(s<3600)return Math.floor(s/60)+' 分钟前';if(s<86400)return Math.floor(s/3600)+' 小时前';return Math.floor(s/86400)+' 天前'}
function fmtTime(ts){if(!ts)return '暂无';return new Date(Number(ts)*1000).toLocaleString('zh-CN',{hour12:false})}
function fmtDate(ts){if(!ts)return '暂无';const d=new Date(Number(ts)*1000);const p=n=>String(n).padStart(2,'0');return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes())}
async function copyText(text,okMsg){
  try{await navigator.clipboard.writeText(text);toast(okMsg||'已复制');return true}
  catch(e){
    const ta=document.createElement('textarea');ta.value=text;ta.style.position='fixed';ta.style.opacity='0';document.body.appendChild(ta);ta.select();
    let ok=false;try{ok=document.execCommand('copy')}catch(_){ok=false}
    ta.remove();if(ok)toast(okMsg||'已复制');else toast('复制失败，请选中地址手动复制');
    return ok;
  }
}
function confirmModal(title,bodyText,confirmLabel,isDanger){
  return new Promise(resolve=>{
    const root=document.getElementById('modalRoot');if(!root){resolve(window.confirm(title));return}
    root.innerHTML='<div class="overlay"><div class="modal" role="dialog" aria-modal="true"><div class="modal-head"><h2>'+esc(title)+'</h2><button type="button" class="x-btn" data-x aria-label="关闭">✕</button></div><div class="modal-body"><p style="margin:0">'+esc(bodyText)+'</p></div><div class="modal-foot"><button type="button" class="btn" data-no>取消</button><button type="button" class="btn '+(isDanger?'solid-danger':'black')+'" data-yes>'+esc(confirmLabel||'确认')+'</button></div></div></div>';
    const done=v=>{root.innerHTML='';document.removeEventListener('keydown',onKey);resolve(v)};
    const onKey=e=>{if(e.key==='Escape')done(false)};
    document.addEventListener('keydown',onKey);
    root.querySelector('[data-x]').onclick=()=>done(false);
    root.querySelector('[data-no]').onclick=()=>done(false);
    root.querySelector('[data-yes]').onclick=()=>done(true);
    root.querySelector('.overlay').addEventListener('click',e=>{if(e.target.classList.contains('overlay'))done(false)});
    const yes=root.querySelector('[data-yes]');if(yes)yes.focus();
  });
}
function openDrawer(title,bodyHtml,footHtml){
  const root=document.getElementById('drawerRoot');if(!root)return null;
  root.innerHTML='<div class="drawer-wrap"><div class="drawer-scrim"></div><aside class="drawer" role="dialog" aria-modal="true"><div class="drawer-head"><h2>'+esc(title)+'</h2><button type="button" class="x-btn" data-x aria-label="关闭">✕</button></div><div class="drawer-body">'+bodyHtml+'</div>'+(footHtml?'<div class="drawer-foot">'+footHtml+'</div>':'')+'</aside></div>';
  const close=()=>{root.innerHTML='';document.removeEventListener('keydown',onKey)};
  const onKey=e=>{if(e.key==='Escape')close()};
  document.addEventListener('keydown',onKey);
  root.querySelector('[data-x]').onclick=close;
  const scrim=root.querySelector('.drawer-scrim');if(scrim)scrim.onclick=close;
  return {root:root.querySelector('.drawer'),close};
}
function closeDrawer(){const r=document.getElementById('drawerRoot');if(r)r.innerHTML=''}
// dirty tracking: pages call setDirty(true) on edits; navigation asks first.
let HG_dirty=false;
function setDirty(v){HG_dirty=!!v;document.querySelectorAll('[data-dirty-label]').forEach(el=>{el.innerHTML=HG_dirty?'有未保存的修改':'已保存'})}
function isDirty(){return HG_dirty}
async function guardLeave(){
  if(!HG_dirty)return true;
  const ok=await confirmModal('放弃未保存的修改？','当前页面的修改将丢失。','放弃修改',true);
  if(ok)setDirty(false);
  return ok;
}
document.addEventListener('click',async e=>{
  const a=e.target.closest?e.target.closest('a[href^="/admin"],a.brand'):null;
  if(!a||e.metaKey||e.ctrlKey||e.shiftKey)return;
  if(HG_dirty){e.preventDefault();if(await guardLeave())location.href=a.getAttribute('href')}
});
window.addEventListener('beforeunload',e=>{if(HG_dirty){e.preventDefault();e.returnValue=''}});
document.querySelectorAll('time[data-ts]').forEach(el=>{const t=Number(el.getAttribute('data-ts'));if(t)el.textContent=fmtTime(t)});
`;
