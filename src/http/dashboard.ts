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
 const go=async path=>{const f=$('#f');const n=f.elements.name;n.required=path==='register';if(!f.reportValidity())return;
  const d=Object.fromEntries(new FormData(f));if(path==='login')delete d.name;else if(d.name)d.orgName=d.name+"'s workspace";
  try{const r=await fetch('/api/v1/auth/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(d)});const j=await r.json();
  if(!r.ok){const det=(j.error?.details||[]).map(x=>x.path+': '+x.message).join('\\n');return alert((j.error?.message||'Request failed')+(det?'\\n'+det:''))}
  T=localStorage.vt=j.token;boot()}catch(e){alert('Cannot reach server')}};
 $('#f').onsubmit=e=>{e.preventDefault();go('login')};$('#reg').onclick=()=>go('register')}
async function boot(){if(!T)return auth();const me=await api('/me');$('#org').style.display=$('#out').style.display='';$('#org').innerHTML=me.orgs.map(o=>\`<option value="\${o.id}">\${esc(o.name)}</option>\`).join('');
 if(!me.orgs.find(o=>o.id===ORG))ORG=me.orgs[0].id;$('#org').value=ORG;$('#org').onchange=e=>{ORG=localStorage.vo=e.target.value;show()};$('#out').onclick=logout;
 $('#nav').innerHTML=['overview','alerts','incidents','services','monitors','oncall','insights','live'].map(t=>\`<button data-t="\${t}">\${t}</button>\`).join('');$('#nav').onclick=e=>{if(e.target.dataset.t){TAB=e.target.dataset.t;show()}};show()}
const o=p=>\`/orgs/\${ORG}\${p}\`;
async function show(){ctl?.abort();document.querySelectorAll('nav button').forEach(b=>b.classList.toggle('on',b.dataset.t===TAB));
 if(TAB==='overview'){const v=await api(o('/overview')),s=await api(o('/incident-stats')),al=await api(o('/alert-stats?days=7')),cv=await api(o('/catalog/overview'));$('#m').innerHTML=\`<div class="grid">
 <div class="card"><div class="mut">Monitors</div><div class="big">\${v.monitors.total}</div></div><div class="card"><div class="mut">Down</div><div class="big" style="color:var(--bad)">\${v.monitors.byStatus.down||0}</div></div>
 <div class="card"><div class="mut">Open incidents</div><div class="big">\${v.openIncidents}</div></div><div class="card"><div class="mut">24h uptime</div><div class="big">\${v.avgUptime24h??'–'}%</div></div>
 <div class="card"><div class="mut">MTTR (30d)</div><div class="big">\${s.mttrMs?Math.round(s.mttrMs/60000)+'m':'–'}</div></div>
 <div class="card"><div class="mut">Alerts (7d)</div><div class="big">\${al.alerts}</div></div><div class="card"><div class="mut">Noise cut</div><div class="big">\${al.noiseReductionPct}%</div></div>
 <div class="card"><div class="mut">Services in outage</div><div class="big" style="color:var(--bad)">\${cv.outage}</div></div></div>\`}
 if(TAB==='monitors'){const l=await api(o('/monitors?limit=200'));$('#m').innerHTML=\`<form id="nf"><input name="name" placeholder="Name" required><select name="type"><option>http</option><option>tcp</option><option>dns</option><option>tls</option><option>heartbeat</option></select>
 <input name="target" placeholder="https://example.com" size="30"><input name="intervalS" type="number" value="60" style="width:80px"><button class="p">Add monitor</button></form>\`+
 l.items.map(m=>\`<div class="card row"><div><span class="dot \${m.status}"></span><b>\${esc(m.name)}</b> <span class="mut">\${m.type} · \${esc(m.target)} · every \${m.intervalS}s</span><div class="mut">\${esc(m.lastMessage||'no data yet')} · checked \${ago(m.lastCheckedAt)}\${m.heartbeatUrl?' · '+esc(m.heartbeatUrl):''}</div></div>
 <div><button class="s" data-c="\${m.id}">Check now</button> <button class="s" data-d="\${m.id}">Delete</button></div></div>\`).join('')||'<p class="mut">No monitors yet.</p>';
 $('#nf').onsubmit=async e=>{e.preventDefault();const d=Object.fromEntries(new FormData(e.target));d.intervalS=+d.intervalS;await api(o('/monitors'),{method:'POST',body:d});show()};
 $('#m').onclick=async e=>{if(e.target.dataset.c){await api(o('/monitors/'+e.target.dataset.c+'/check'),{method:'POST'});show()}if(e.target.dataset.d&&confirm('Delete monitor?')){await api(o('/monitors/'+e.target.dataset.d),{method:'DELETE'});show()}}}
 if(TAB==='incidents'){const l=await api(o('/incidents?limit=50'));$('#m').innerHTML=l.items.map(i=>\`<div class="card row"><div><span class="dot \${i.status==='resolved'?'up':'down'}"></span><b>\${esc(i.title)}</b> <span class="mut">\${i.severity} · \${i.status} · \${ago(i.createdAt)}</span></div>
 <div><button class="s" data-x="\${i.id}">Details</button> \${i.status==='open'?\`<button class="s" data-a="\${i.id}">Acknowledge</button> \`:''}\${i.status!=='resolved'?\`<button class="s" data-r="\${i.id}">Resolve</button>\`:''}</div></div>\`).join('')||'<p class="mut">No incidents. 🎉</p>';
 $('#m').onclick=async e=>{const d=e.target.dataset;if(d.a){await api(o('/incidents/'+d.a+'/acknowledge'),{method:'POST'});show()}if(d.r){await api(o('/incidents/'+d.r+'/resolve'),{method:'POST',body:{}});show()}
 if(d.t){await api(o('/incidents/'+d.i+'/tasks/'+d.t),{method:'PATCH',body:{done:d.done==='0'}});d.x=d.i}
 if(d.x){const x=await api(o('/incidents/'+d.x+'/detail'));let box=document.getElementById('dx');if(box)box.remove();box=document.createElement('div');box.id='dx';box.className='card';
  box.innerHTML='<b>'+esc(x.title)+'</b> <span class="mut">'+x.severity+' · '+x.publicState+(x.service?' · service '+esc(x.service.name):'')+'</span>'+
  (x.upstreamIssues.length?'<div style="color:var(--warn)">Possible upstream cause: '+x.upstreamIssues.map(function(u){return esc(u.name)}).join(', ')+'</div>':'')+
  (x.tasks.length?'<h4>Checklist</h4>'+x.tasks.map(function(t){return '<div><button class="s" data-i="'+x.id+'" data-t="'+t.id+'" data-done="'+(t.doneAt?1:0)+'">'+(t.doneAt?'[x]':'[ ]')+'</button> '+esc(t.title)+'</div>'}).join(''):'')+
  (x.runbooks.length?'<h4>Runbooks</h4>'+x.runbooks.map(function(r){return '<div>'+esc(r.title)+'</div>'}).join(''):'')+
  (x.recentDeployments.length?'<h4>Recent deployments</h4>'+x.recentDeployments.map(function(p){return '<div class="mut">'+new Date(p.ts).toLocaleTimeString()+' '+esc(p.service)+' '+esc(p.version)+' ('+p.status+')</div>'}).join(''):'')+
  (x.alerts.length?'<h4>Alerts</h4>'+x.alerts.map(function(a){return '<div class="mut">'+esc(a.title)+' x'+a.count+'</div>'}).join(''):'')+
  '<h4>Timeline</h4>'+x.updates.map(function(u){return '<div class="mut">'+new Date(u.ts).toLocaleTimeString()+' '+esc(u.author)+': '+esc(u.message)+(u.internal?' [internal]':'')+'</div>'}).join('');
  e.target.closest('.card').after(box)}}}

 if(TAB==='alerts'){const[l,sl]=await Promise.all([api(o('/alerts?limit=100')),api(o('/silences?state=active'))]);
  $('#m').innerHTML='<form id="sf"><input name="m" placeholder="silence matchers, e.g. env=staging, team=~web.*" size="44" required><input name="min" type="number" value="60" style="width:80px" title="minutes"><button class="p">Silence</button></form>'+
  (sl.length?'<div class="card"><b>Active silences</b>'+sl.map(function(x){return '<div class="row"><span class="mut">'+esc(x.matchers.join(', '))+' · until '+new Date(x.endsAt).toLocaleTimeString()+'</span><button class="s" data-xs="'+x.id+'">Expire</button></div>'}).join('')+'</div>':'')+
  (l.items.map(function(a){return '<div class="card row"><div><span class="dot '+(a.status==='firing'?'down':a.status==='suppressed'?'degraded':'up')+'"></span><b>'+esc(a.title)+'</b> <span class="mut">'+a.severity+' · '+a.source+' · x'+a.count+' · '+a.status+(a.note?' ('+esc(a.note)+')':'')+'</span><div class="mut">'+esc(Object.entries(a.labels).map(function(e){return e[0]+'='+e[1]}).join(' '))+'</div></div><div>'+(a.status!=='resolved'?'<button class="s" data-ra="'+a.id+'">Resolve</button>':'')+'</div></div>'}).join('')||'<p class="mut">No alerts yet. Point Alertmanager, Grafana, Datadog, CloudWatch or Sentry at an integration URL (POST /api/v1/orgs/:org/integrations).</p>');
  $('#sf').onsubmit=async function(e){e.preventDefault();var d=Object.fromEntries(new FormData(e.target));await api(o('/silences'),{method:'POST',body:{matchers:d.m.split(',').map(function(x){return x.trim()}).filter(Boolean),durationMin:+d.min}});show()};
  $('#m').onclick=async function(e){var d=e.target.dataset;if(d.ra){await api(o('/alerts/'+d.ra+'/resolve'),{method:'POST'});show()}if(d.xs){await api(o('/silences/'+d.xs),{method:'DELETE'});show()}}}
 if(TAB==='services'){const ov=await api(o('/catalog/overview'));
  $('#m').innerHTML='<form id="svf"><input name="name" placeholder="Service name" required><select name="tier"><option value="1">Tier 1</option><option value="2">Tier 2</option><option value="3" selected>Tier 3</option><option value="4">Tier 4</option></select><button class="p">Add service</button></form>'+
  '<div class="grid" style="margin-bottom:12px"><div class="card"><div class="mut">Operational</div><div class="big" style="color:var(--ok)">'+ov.operational+'</div></div><div class="card"><div class="mut">Degraded</div><div class="big" style="color:var(--warn)">'+ov.degraded+'</div></div><div class="card"><div class="mut">Outage</div><div class="big" style="color:var(--bad)">'+ov.outage+'</div></div><div class="card"><div class="mut">Impacted by deps</div><div class="big">'+ov.impacted+'</div></div></div>'+
  (ov.services.map(function(x){var c=x.status==='operational'?'up':x.status==='degraded'?'degraded':'down';return '<div class="card row"><div><span class="dot '+c+'"></span><b>'+esc(x.name)+'</b> <span class="mut">tier '+x.tier+' · '+x.openIncidents+' open incident(s) · '+x.firingAlerts+' firing alert(s)'+(x.impactedByDependency?' · <span style="color:var(--warn)">impacted by '+esc(x.upstreamIssues.map(function(u){return u.name}).join(', '))+'</span>':'')+'</span></div><div><button class="s" data-bl="'+x.id+'">Blast radius</button></div></div>'}).join('')||'<p class="mut">No services yet. Register what you run, who owns it and what it depends on.</p>')+'<div id="bl"></div>';
  $('#svf').onsubmit=async function(e){e.preventDefault();var d=Object.fromEntries(new FormData(e.target));await api(o('/services'),{method:'POST',body:{name:d.name,tier:+d.tier}});show()};
  $('#m').onclick=async function(e){if(e.target.dataset.bl){var b=await api(o('/services/'+e.target.dataset.bl+'/blast-radius'));$('#bl').innerHTML='<div class="card"><b>Blast radius of '+esc(b.service.name)+'</b>: '+(b.count?b.affected.map(function(a){return esc(a.name)+' (T'+a.tier+')'}).join(', '):'nothing depends on it')+'</div>'}}}
 if(TAB==='oncall'){const[nw,ld]=await Promise.all([api(o('/oncall/now')),api(o('/oncall/load?days=30'))]);
  $('#m').innerHTML=(nw.map(function(x){return '<div class="card"><div class="row"><b>'+esc(x.schedule)+'</b><span>'+(x.user?esc(x.user.name)+' <span class="mut">'+esc(x.user.email)+'</span>':'<span style="color:var(--bad)">nobody on call</span>')+'</span></div>'+(x.until?'<div class="mut">hands over '+new Date(x.until).toLocaleString()+'</div>':'')+(x.handoffNote?'<div class="mut">Hand-off note: '+esc(x.handoffNote.message)+'</div>':'')+'</div>'}).join('')||'<p class="mut">No schedules yet.</p>')+
  '<div class="card"><b>On-call load (30 days)</b> <span class="mut">fairness '+ld.fairnessScore+'/100</span>'+ld.users.map(function(u){return '<div class="row"><span>'+esc(u.name)+'</span><span class="mut">'+u.shiftHours+'h on call · '+u.pages+' page(s) · '+u.offHoursPages+' off-hours</span></div>'}).join('')+'</div>'}
 if(TAB==='insights'){const[d,r,al]=await Promise.all([api(o('/dora?days=30')),api(o('/reports/ops?days=7')),api(o('/alert-stats?days=7'))]);var m=function(v){return v===null||v===undefined?'–':Math.round(v/60000)+'m'};
  $('#m').innerHTML='<h3>DORA (30 days)</h3><div class="grid"><div class="card"><div class="mut">Deploys / day</div><div class="big">'+d.deploymentFrequency.perDay+'</div><div class="mut">'+d.deploymentFrequency.rating+'</div></div><div class="card"><div class="mut">Change failure rate</div><div class="big">'+(d.changeFailureRate.pct===null?'–':d.changeFailureRate.pct+'%')+'</div><div class="mut">'+d.changeFailureRate.rating+'</div></div><div class="card"><div class="mut">Time to restore</div><div class="big">'+m(d.meanTimeToRestoreMs.value)+'</div><div class="mut">'+d.meanTimeToRestoreMs.rating+'</div></div><div class="card"><div class="mut">Lead time</div><div class="big">'+m(d.leadTimeForChangesMs.median)+'</div><div class="mut">'+d.leadTimeForChangesMs.rating+'</div></div></div>'+
  '<h3>Last 7 days</h3><div class="grid"><div class="card"><div class="mut">Incidents</div><div class="big">'+r.incidents.total+'</div><div class="mut">'+r.incidents.critical+' critical · '+r.incidents.offHours+' off-hours</div></div><div class="card"><div class="mut">Alerts to incidents</div><div class="big">'+al.alerts+' to '+al.incidents+'</div><div class="mut">'+al.noiseReductionPct+'% noise removed</div></div><div class="card"><div class="mut">Action items</div><div class="big">'+r.actionItems.open+'</div><div class="mut">'+r.actionItems.overdue+' overdue</div></div></div>'+
  (r.topServices.length?'<div class="card"><b>Noisiest services</b>'+r.topServices.map(function(x){return '<div class="row"><span>'+esc(x.name)+'</span><span class="mut">'+x.count+' incident(s)</span></div>'}).join('')+'</div>':'')+(al.topNoisy.length?'<div class="card"><b>Noisiest alerts</b>'+al.topNoisy.map(function(x){return '<div class="row"><span>'+esc(x.title)+'</span><span class="mut">'+x.events+' events</span></div>'}).join('')+'</div>':'')}
 if(TAB==='live'){$('#m').innerHTML='<div class="card"><b>Live events</b><div id="feed"></div></div>';ctl=new AbortController();
  try{const r=await fetch('/api/v1'+o('/stream'),{headers:{authorization:'Bearer '+T},signal:ctl.signal});const rd=r.body.getReader(),dec=new TextDecoder();let b='';
  for(;;){const{value,done}=await rd.read();if(done)break;b+=dec.decode(value);let i;while((i=b.indexOf('\\n\\n'))>=0){const blk=b.slice(0,i);b=b.slice(i+2);const ev=/event: (.*)/.exec(blk)?.[1];if(ev){const d=document.createElement('div');d.textContent=new Date().toLocaleTimeString()+'  '+ev+'  '+(/data: (.*)/.exec(blk)?.[1]||'');$('#feed')?.prepend(d)}}}}catch{}}}
boot();
</script></body></html>`;
}
