const API = (window.YIMSTA_API_BASE || '').replace(/\/$/, '') + '/api';
const app = document.querySelector('#app');
const state = { user: null, page: 'Dashboard', health: null, songs: [], jobs: [], users: [], search: '' };
const esc = (v='') => String(v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = v => v == null ? '—' : new Intl.NumberFormat().format(v);
async function api(path, options={}) {
  const response = await fetch(API + path, { credentials:'include', ...options, headers:{ ...(options.body ? {'Content-Type':'application/json'} : {}), ...(options.headers||{}) } });
  const data = response.status === 204 ? null : await response.json().catch(()=>null);
  if (!response.ok) throw new Error(data?.message || data?.error || 'Request failed (' + response.status + ')');
  return data;
}
function authView(setup=false, error='') {
  app.innerHTML = `<main class="auth-wrap"><form class="auth-card" id="auth-form"><div class="auth-brand"><span class="brand-mark">Y</span><div><strong>Yimsta</strong><small>MANAGEMENT CONSOLE</small></div></div><h1>${setup?'Create your administrator':'Welcome back'}</h1><p class="sub">${setup?'Set up the first administrator and connect your music library.':'Sign in to manage your Yimsta backend.'}</p>
  ${setup?'<div class="field"><label>Administrator username</label><input name="username" minlength="2" maxlength="40" required autocomplete="username"></div>':''}
  ${setup?'':'<div class="field"><label>Username</label><input name="username" required autocomplete="username"></div>'}
  <div class="field"><label>Password</label><input name="password" type="password" minlength="${setup?6:1}" required autocomplete="${setup?'new-password':'current-password'}"></div>
  ${setup?'<div class="field"><label>Library name</label><input name="libraryName" value="Main Karaoke Library" required></div><div class="field"><label>Library folder path on the Yimsta server</label><input name="libraryPath" placeholder="/media/music" required><small class="muted">This is a server-side path visible to the Yimsta container, not a path on this device.</small></div>':''}
  ${error?'<div class="error">'+esc(error)+'</div>':''}<button class="primary wide" type="submit">${setup?'Create administrator':'Sign in'}</button><p class="hint">Yimsta uses its existing API authentication and secure session cookie. No separate account system is created.</p></form></main>`;
  document.querySelector('#auth-form').addEventListener('submit', async e => {
    e.preventDefault(); const form = new FormData(e.currentTarget); const payload = Object.fromEntries(form.entries());
    const button=e.currentTarget.querySelector('button'); button.disabled=true; button.textContent='Please wait…';
    try { await api(setup?'/setup':'/auth/login',{method:'POST',body:JSON.stringify(payload)}); await boot(); }
    catch(err){authView(setup,err.message);}
  });
}
const navItems=[['Dashboard','◫'],['Library','♫'],['Downloads','⇩'],['Pipelines','⌁'],['Users','♙']];
function shell() {
  app.innerHTML = `<div class="layout"><aside class="sidebar" id="sidebar"><div class="brand"><span class="brand-mark">Y</span><div class="brand-name">Yimsta<small>MANAGEMENT</small></div></div><div class="nav-label">WORKSPACE</div><nav class="nav">${navItems.map(([name,icon])=>`<button data-page="${name}" class="${state.page===name?'active':''}"><span class="nav-icon">${icon}</span><span class="nav-text">${name}</span></button>`).join('')}</nav><div class="side-bottom"><div class="profile"><div class="avatar">${esc((state.user?.username||'A').slice(0,1).toUpperCase())}</div><div class="profile-meta"><strong>${esc(state.user?.username||'Administrator')}</strong><small>Administrator</small></div><button class="ghost" id="logout" title="Sign out">↪</button></div></div></aside><div class="drawer-backdrop" id="backdrop"></div><main class="main"><header class="topbar"><div><button class="ghost sidebar-toggle" id="menu" aria-label="Toggle sidebar">☰</button><div class="eyebrow">YIMSTA / MANAGEMENT</div><h1 class="page-title">${state.page}</h1><p class="page-desc">${pageDescription()}</p></div><button class="ghost" id="refresh">↻ Refresh</button></header><section id="page-content"><div class="empty">Loading…</div></section></main></div>`;
  document.querySelectorAll('[data-page]').forEach(b=>b.addEventListener('click',()=>{state.page=b.dataset.page; shell(); renderPage(); closeDrawer();}));
  document.querySelector('#logout').addEventListener('click',async()=>{try{await api('/auth/logout',{method:'POST'});}finally{state.user=null;boot();}});
  document.querySelector('#refresh').addEventListener('click',renderPage);
  document.querySelector('#menu').addEventListener('click',()=>{if(window.matchMedia('(max-width:720px)').matches){document.querySelector('#sidebar').classList.add('open');document.querySelector('#backdrop').classList.add('show');}else{document.querySelector('.layout').classList.toggle('collapsed');}});
  document.querySelector('#backdrop').addEventListener('click',closeDrawer);
}
function closeDrawer(){document.querySelector('#sidebar')?.classList.remove('open');document.querySelector('#backdrop')?.classList.remove('show');}
function pageDescription(){return ({Dashboard:'Live overview of your Yimsta services.',Library:'Browse and manage the music catalogue.',Downloads:'Monitor downloads and request supported cancellations.',Pipelines:'Processing pipeline management.',Users:'Manage Yimsta user accounts.'})[state.page]||'';}
function stat(label,value,note){return `<article class="stat"><div class="stat-top">${label}</div><div class="stat-value">${esc(value)}</div><div class="stat-note">${note}</div></article>`;}
function healthItem(name,ok,detail=''){return `<div class="health-item"><div><div class="health-name">${esc(name)}</div><small class="muted">${esc(detail)}</small></div><span class="status ${ok?'ok':''}">${ok?'Healthy':'Unavailable'}</span></div>`;}
async function renderPage(){
 const target=document.querySelector('#page-content'); if(!target)return; target.innerHTML='<div class="empty">Loading live data…</div>';
 try {
  if(state.page==='Dashboard'){
   const h=await api('/health'); state.health=h; const d=h.dependencies||{};
   target.innerHTML=`<div class="grid">${stat('API status',h.ok?'Online':'Degraded',h.service||'Yimsta API')}${stat('Runtime mode',h.mode||'—','Current backend mode')}${stat('Pending outbox',fmt(h.outbox?.pendingCount),'Events awaiting dispatch')}${stat('Dead letters',fmt(h.outbox?.deadLetterCount),'Events requiring attention')}</div><div class="section-head"><h2>Service health</h2><span class="muted">Updated ${esc(new Date(h.timestamp||Date.now()).toLocaleTimeString())}</span></div><div class="surface"><div class="health-list">${healthItem('Database',d.database?.ok,d.database?.error||'PostgreSQL connectivity')}${healthItem('Redis',d.redis?.ok,d.redis?.mode||'Coordination')}${healthItem('Media storage',d.storage?.ok,'Writable media directory')}${healthItem('Audio engine',d.audioEngine?.ok,d.audioEngine?.status||'Audio processing service')}</div></div><div class="section-head"><h2>Management</h2></div><div class="surface"><p class="muted">Use the left navigation to manage the catalogue, download jobs and user accounts. Status above is read live from <code>/api/health</code>; no sample metrics are shown.</p></div>`;
  } else if(state.page==='Library'){
   const data=await api('/songs?limit=100&sort=title&order=asc'); state.songs=data.songs||data.items||[];
   target.innerHTML=`<div class="toolbar"><input class="search" id="song-search" placeholder="Search songs…" value="${esc(state.search)}"><span class="muted">${fmt(state.songs.length)} songs loaded</span></div><div class="surface" style="margin-top:14px"><div class="list">${state.songs.length?state.songs.map(s=>`<div class="list-row"><img class="art" src="${esc(s.artworkUrl||'')}" onerror="this.style.visibility='hidden'"><div class="row-main"><strong>${esc(s.title)} <span class="badge ${s.hasLrc?'lrc':''}">LRC</span><span class="badge ${s.hasElrc?'elrc':''}">eLRC</span></strong><small>${esc(s.artist||'Unknown artist')}</small></div><span class="muted">${s.duration?Math.floor(s.duration/60)+':'+String(s.duration%60).padStart(2,'0'):''}</span></div>`).join(''):'<div class="empty">No songs returned by the catalogue API.</div>'}</div></div>`;
   document.querySelector('#song-search').addEventListener('input',e=>{state.search=e.target.value;document.querySelectorAll('.list-row').forEach((row,i)=>row.hidden=!((state.songs[i]?.title+' '+state.songs[i]?.artist).toLowerCase().includes(state.search.toLowerCase())));});
  } else if(state.page==='Downloads'){
   const data=await api('/downloader/jobs'); state.jobs=data.jobs||[];
   target.innerHTML=`<div class="surface"><div class="section-head" style="margin-top:0"><h2>Download jobs</h2><span class="muted">${fmt(state.jobs.length)} jobs</span></div><div class="list">${state.jobs.length?state.jobs.map(j=>`<div class="list-row"><div class="row-main"><strong>${esc(j.query||j.id)}</strong><small>${esc(j.status)} · ${fmt(j.progress)}% · ${esc(j.createdAt||'')}</small></div>${['queued','running','processing','cancelling'].includes(j.status)?`<button class="pill-button" data-cancel="${esc(j.id)}">Cancel</button>`:''}</div>`).join(''):'<div class="empty">No download jobs found.</div>'}</div></div>`;
   document.querySelectorAll('[data-cancel]').forEach(b=>b.addEventListener('click',async()=>{if(!confirm('Request cancellation for this download job?'))return;try{await api('/downloader/jobs/'+encodeURIComponent(b.dataset.cancel),{method:'DELETE'});await renderPage();}catch(e){alert(e.message);}}));
  } else if(state.page==='Users'){
   const data=await api('/users'); state.users=data.users||[];
   target.innerHTML=`<div class="surface"><div class="section-head" style="margin-top:0"><h2>Accounts</h2><span class="muted">${fmt(state.users.length)} users</span></div><div class="list">${state.users.map(u=>`<div class="list-row"><div class="avatar">${esc((u.username||'?').slice(0,1).toUpperCase())}</div><div class="row-main"><strong>${esc(u.username)}</strong><small>${esc(u.role)} · joined ${esc(u.createdAt||'')}</small></div><span class="badge">${esc(u.role)}</span></div>`).join('')||'<div class="empty">No users returned.</div>'}</div></div><p class="hint">User creation, role changes and password updates will be added against the verified admin API contract in the Users implementation step.</p>`;
  } else if(state.page==='Pipelines'){
   target.innerHTML='<div class="surface empty"><div style="font-size:32px;color:var(--pink);margin-bottom:10px">⌁</div><strong style="color:white">Coming Soon</strong><p>Pipeline controls are not available in this management release.</p></div>';
  }
 } catch(e){target.innerHTML=`<div class="surface"><div class="error">${esc(e.message)}</div><p class="muted">This screen only displays live API data. Check the Yimsta API connection and your administrator session.</p><button class="pill-button" id="retry">Try again</button></div>`;document.querySelector('#retry')?.addEventListener('click',renderPage);}
}
async function boot(){
 try{
  const status=await api('/setup/status');
  if(status.needsSetup){authView(true);return;}
  try{const me=await api('/auth/me');state.user=me.user;}catch{authView(false);return;}
  shell(); await renderPage();
 }catch(e){authView(false,'Cannot reach the Yimsta API. '+e.message);}
}
boot();
