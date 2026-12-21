/** Single-file web console: no build step, no external assets. */
export function dashboardHtml(): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Vigil</title>
<style>
:root{--bg:#0b0d12;--card:#141821;--line:#232a38;--tx:#e6e9ef;--mut:#8b93a7;--ok:#30a46c;--warn:#f5a524;--bad:#e5484d;--acc:#6e56cf}
*{box-sizing:border-box}body{margin:0;font:14px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--tx)}
header{display:flex;gap:16px;align-items:center;padding:12px 20px;border-bottom:1px solid var(--line)}header b{font-size:17px}
nav button{background:none;border:0;color:var(--mut);padding:6px 10px;cursor:pointer;font:inherit;border-radius:6px}nav button.on{color:var(--tx);background:var(--card)}
main{max-width:1000px;margin:0 auto;padding:20px}.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px;margin-bottom:10px}
.row{display:flex;gap:10px;align-items:center;justify-content:space-between}.dot{width:10px;height:10px;border-radius:50%;display:inline-block;margin-right:8px;background:#555}
.up{background:var(--ok)}.down{background:var(--bad)}.degraded,.maintenance{background:var(--warn)}.mut{color:var(--mut);font-size:12px}
input,select,button.p{background:#0f131b;border:1px solid var(--line);color:var(--tx);padding:7px 10px;border-radius:6px;font:inherit}button.p{background:var(--acc);border-color:var(--acc);cursor:pointer}
button.s{background:none;border:1px solid var(--line);color:var(--tx);border-radius:6px;padding:4px 9px;cursor:pointer}form{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}.big{font-size:26px;font-weight:700}#feed div{font:12px ui-monospace,monospace;color:var(--mut);padding:2px 0}
</style></head><body><header><b>◉ Vigil</b><nav id="nav"></nav><span style="flex:1"></span><select id="org"></select><button class="s" id="out">Sign out</button></header>
<main id="m"></main>
<script>
const $=s=>document.querySelector(s);let T=localStorage.vt,ORG=localStorage.vo,TAB='overview',ctl;
const api=async(p,o={})=>{const r=await fetch('/api/v1'+p,{...o,headers:{'content-type':'application/json',authorization:'Bearer '+T},body:o.body&&JSON.stringify(o.body)});
 if(r.status===401){logout();throw 0}const j=r.status===204?{}:await r.json();if(!r.ok)throw alert(j.error?.message||'Error');return j};
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const ago=t=>t?Math.round((Date.now()-t)/1000)+'s ago':'never';
function logout(){localStorage.removeItem('vt');T=null;ctl?.abort();auth()}
function auth(){$('#nav').innerHTML='';$('#org').style.display=$('#out').style.display='none';$('#m').innerHTML=\`<div class="card" style="max-width:380px;margin:60px auto"><h3>Sign in</h3>
<form id="f" style="flex-direction:column"><input name="name" placeholder="Name (register only)"><input name="email" type="email" placeholder="Email" required><input name="password" type="password" placeholder="Password" required>
<button class="p" name="login">Sign in</button><button class="s" type="button" id="reg">Create account</button></form></div>\`;
 const go=async path=>{const d=Object.fromEntries(new FormData($('#f')));const r=await fetch('/api/v1/auth/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(d)});const j=await r.json();
  if(!r.ok)return alert(j.error?.message);T=localStorage.vt=j.token;boot()};
 $('#f').onsubmit=e=>{e.preventDefault();go('login')};$('#reg').onclick=()=>go('register')}
async function boot(){if(!T)return auth();const me=await api('/me');$('#org').style.display=$('#out').style.display='';$('#org').innerHTML=me.orgs.map(o=>\`<option value="\${o.id}">\${esc(o.name)}</option>\`).join('');
 if(!me.orgs.find(o=>o.id===ORG))ORG=me.orgs[0].id;$('#org').value=ORG;$('#org').onchange=e=>{ORG=localStorage.vo=e.target.value;show()};$('#out').onclick=logout;
 $('#nav').innerHTML=['overview','monitors','incidents','live'].map(t=>\`<button data-t="\${t}">\${t}</button>\`).join('');$('#nav').onclick=e=>{if(e.target.dataset.t){TAB=e.target.dataset.t;show()}};show()}
const o=p=>\`/orgs/\${ORG}\${p}\`;
async function show(){ctl?.abort();document.querySelectorAll('nav button').forEach(b=>b.classList.toggle('on',b.dataset.t===TAB));
 if(TAB==='overview'){const v=await api(o('/overview')),s=await api(o('/incident-stats'));$('#m').innerHTML=\`<div class="grid">
 <div class="card"><div class="mut">Monitors</div><div class="big">\${v.monitors.total}</div></div><div class="card"><div class="mut">Down</div><div class="big" style="color:var(--bad)">\${v.monitors.byStatus.down||0}</div></div>
 <div class="card"><div class="mut">Open incidents</div><div class="big">\${v.openIncidents}</div></div><div class="card"><div class="mut">24h uptime</div><div class="big">\${v.avgUptime24h??'–'}%</div></div>
 <div class="card"><div class="mut">MTTR (30d)</div><div class="big">\${s.mttrMs?Math.round(s.mttrMs/60000)+'m':'–'}</div></div></div>\`}
 if(TAB==='monitors'){const l=await api(o('/monitors?limit=200'));$('#m').innerHTML=\`<form id="nf"><input name="name" placeholder="Name" required><select name="type"><option>http</option><option>tcp</option><option>dns</option><option>tls</option><option>heartbeat</option></select>
 <input name="target" placeholder="https://example.com" size="30"><input name="intervalS" type="number" value="60" style="width:80px"><button class="p">Add monitor</button></form>\`+
 l.items.map(m=>\`<div class="card row"><div><span class="dot \${m.status}"></span><b>\${esc(m.name)}</b> <span class="mut">\${m.type} · \${esc(m.target)} · every \${m.intervalS}s</span><div class="mut">\${esc(m.lastMessage||'no data yet')} · checked \${ago(m.lastCheckedAt)}\${m.heartbeatUrl?' · '+esc(m.heartbeatUrl):''}</div></div>
 <div><button class="s" data-c="\${m.id}">Check now</button> <button class="s" data-d="\${m.id}">Delete</button></div></div>\`).join('')||'<p class="mut">No monitors yet.</p>';
 $('#nf').onsubmit=async e=>{e.preventDefault();const d=Object.fromEntries(new FormData(e.target));d.intervalS=+d.intervalS;await api(o('/monitors'),{method:'POST',body:d});show()};
 $('#m').onclick=async e=>{if(e.target.dataset.c){await api(o('/monitors/'+e.target.dataset.c+'/check'),{method:'POST'});show()}if(e.target.dataset.d&&confirm('Delete monitor?')){await api(o('/monitors/'+e.target.dataset.d),{method:'DELETE'});show()}}}
 if(TAB==='incidents'){const l=await api(o('/incidents?limit=50'));$('#m').innerHTML=l.items.map(i=>\`<div class="card row"><div><span class="dot \${i.status==='resolved'?'up':'down'}"></span><b>\${esc(i.title)}</b> <span class="mut">\${i.severity} · \${i.status} · \${ago(i.createdAt)}</span></div>
 <div>\${i.status==='open'?\`<button class="s" data-a="\${i.id}">Acknowledge</button> \`:''}\${i.status!=='resolved'?\`<button class="s" data-r="\${i.id}">Resolve</button>\`:''}</div></div>\`).join('')||'<p class="mut">No incidents. 🎉</p>';
 $('#m').onclick=async e=>{const d=e.target.dataset;if(d.a){await api(o('/incidents/'+d.a+'/acknowledge'),{method:'POST'});show()}if(d.r){await api(o('/incidents/'+d.r+'/resolve'),{method:'POST',body:{}});show()}}}
 if(TAB==='live'){$('#m').innerHTML='<div class="card"><b>Live events</b><div id="feed"></div></div>';ctl=new AbortController();
  try{const r=await fetch('/api/v1'+o('/stream'),{headers:{authorization:'Bearer '+T},signal:ctl.signal});const rd=r.body.getReader(),dec=new TextDecoder();let b='';
  for(;;){const{value,done}=await rd.read();if(done)break;b+=dec.decode(value);let i;while((i=b.indexOf('\\n\\n'))>=0){const blk=b.slice(0,i);b=b.slice(i+2);const ev=/event: (.*)/.exec(blk)?.[1];if(ev){const d=document.createElement('div');d.textContent=new Date().toLocaleTimeString()+'  '+ev+'  '+(/data: (.*)/.exec(blk)?.[1]||'');$('#feed')?.prepend(d)}}}}catch{}}}
boot();
</script></body></html>`;
}
