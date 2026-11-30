const API = (window.YIMSTA_API_BASE || '').replace(/\/$/, '') + '/api';
const app = document.querySelector('#app');
const state = { user: null, page: 'Dashboard', health: null, songs: [], jobs: [], users: [], search: '', resolvedTracks: [], favorites: new Set(), playlists: [], activePreview: null };
const esc = (v='') => String(v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = v => v == null ? '—' : new Intl.NumberFormat().format(v);
async function api(path, options={}) {
  const response = await fetch(API + path, { credentials:'include', ...options, headers:{ ...(options.body ? {'Content-Type':'application/json'} : {}), ...(options.headers||{}) } });
  const data = response.status === 204 ? null : await response.json().catch(()=>null);
  if (!response.ok) {
    const err = new Error(data?.message || data?.error || 'Request failed (' + response.status + ')');
    err.status = response.status;
    throw err;
  }
  return data;
}
function openFolderBrowserDialog(initialPath='/media') {
  return new Promise(resolve => {
    const wrap = document.createElement('div');
    wrap.className = 'dialog-backdrop';
    wrap.innerHTML = `<div class="dialog folder-dialog" role="dialog" aria-modal="true" aria-labelledby="folder-dialog-title">
      <div class="folder-dialog-head">
        <div>
          <h2 id="folder-dialog-title">Browse server media folders</h2>
          <p class="muted" style="margin:4px 0 0;font-size:12px">Select <code>/media</code> or any available folder or mounted drive beneath <code>/media</code>. <code>/data</code> is reserved for Yimsta app data.</p>
        </div>
      </div>
      <div class="folder-nav-bar">
        <button type="button" class="pill-button" id="folder-up-btn" disabled>↑ Up</button>
        <div class="folder-path-pill" id="folder-current-path">/media</div>
      </div>
      <div id="folder-error" class="error" hidden></div>
      <div class="folder-list" id="folder-list"><div class="empty">Loading folders…</div></div>
      <div class="dialog-actions">
        <button type="button" class="pill-button" data-close>Cancel</button>
        <button type="button" class="primary" id="folder-select-btn" disabled>Select current directory</button>
      </div>
    </div>`;
    document.body.append(wrap);

    const upBtn = wrap.querySelector('#folder-up-btn');
    const pathEl = wrap.querySelector('#folder-current-path');
    const errorEl = wrap.querySelector('#folder-error');
    const listEl = wrap.querySelector('#folder-list');
    const selectBtn = wrap.querySelector('#folder-select-btn');

    let currentState = null;

    const close = (value) => {
      wrap.remove();
      resolve(value);
    };

    wrap.querySelector('[data-close]').onclick = () => close(null);
    wrap.addEventListener('click', (ev) => {
      if (ev.target === wrap) close(null);
    });
    selectBtn.onclick = () => close(currentState?.currentPath || null);
    upBtn.onclick = () => {
      if (currentState?.canGoUp && currentState?.parentPath) {
        loadFolder(currentState.parentPath);
      }
    };

    async function loadFolder(targetPath, notice='') {
      errorEl.hidden = !notice;
      errorEl.textContent = notice;
      listEl.innerHTML = '<div class="empty">Loading folders…</div>';
      selectBtn.disabled = true;
      upBtn.disabled = true;

      try {
        const query = targetPath ? '?path=' + encodeURIComponent(targetPath) : '';
        const data = await api('/setup/folders' + query);
        currentState = data;
        pathEl.textContent = data.currentPath;
        upBtn.disabled = !data.canGoUp;
        selectBtn.disabled = false;

        if (!data.directories || data.directories.length === 0) {
          listEl.innerHTML = '<div class="empty">No subfolders inside this directory. Click “Select current directory” to use this path.</div>';
          return;
        }

        listEl.innerHTML = data.directories.map((dir) => {
          const badge = dir.isMount
            ? '<span class="badge lrc">Mounted drive</span>'
            : '<span class="badge">Folder</span>';
          if (!dir.accessible) {
            return `<div class="folder-item folder-item-disabled" aria-disabled="true">
              <span class="folder-icon">📁</span>
              <span class="folder-name">${esc(dir.name)}</span>
              <span class="badge">Unavailable</span>
              <small class="muted">${esc(dir.reason || 'Unreadable or unmounted')}</small>
            </div>`;
          }
          return `<button type="button" class="folder-item" data-folder-path="${esc(dir.path)}">
            <span class="folder-icon">📁</span>
            <span class="folder-name">${esc(dir.name)}</span>
            ${badge}
          </button>`;
        }).join('');

        listEl.querySelectorAll('[data-folder-path]').forEach((btn) => {
          btn.addEventListener('click', () => loadFolder(btn.dataset.folderPath));
        });
      } catch (err) {
        if (targetPath && targetPath !== '/media') {
          await loadFolder('/media', err.message + ' Showing /media instead.');
          return;
        }
        currentState = null;
        errorEl.hidden = false;
        errorEl.textContent = err.message;
        listEl.innerHTML = '<div class="empty">Unable to browse server folders.</div>';
      }
    }

    const startPath = typeof initialPath === 'string' && initialPath.trim() ? initialPath.trim() : '/media';
    loadFolder(startPath);
  });
}

function authView(setup=false, error='') {
  app.innerHTML = `<main class="auth-wrap"><form class="auth-card" id="auth-form"><div class="auth-brand"><span class="brand-mark">Y</span><div><strong>Yimsta</strong><small>MANAGEMENT CONSOLE</small></div></div><h1>${setup?'Create your administrator':'Welcome back'}</h1><p class="sub">${setup?'Set up the first administrator and connect your music library.':'Sign in to manage your Yimsta backend.'}</p>
  ${setup?'<div class="field"><label>Administrator username</label><input name="username" minlength="2" maxlength="40" required autocomplete="username"></div>':''}
  ${setup?'':'<div class="field"><label>Username</label><input name="username" required autocomplete="username"></div>'}
  <div class="field"><label>Password</label><input name="password" type="password" minlength="${setup?6:1}" required autocomplete="${setup?'new-password':'current-password'}"></div>
  ${setup?'<div class="field"><label>Library name (optional)</label><input name="libraryName" placeholder="Main Karaoke Library (default if blank)"></div><div class="field"><label>Library folder path on the Yimsta server</label><div class="path-input-row"><input name="libraryPath" value="/media" placeholder="/media"><button type="button" class="pill-button" id="browse-folder-btn">Browse Folder</button></div><small class="muted">Defaults to <code>/media</code>. Select <code>/media</code> or any subfolder or mounted drive beneath <code>/media</code>. <code>/data</code> is reserved for Yimsta app data.</small></div>':''}
  ${error?'<div class="error">'+esc(error)+'</div>':''}<button class="primary wide" type="submit">${setup?'Create administrator':'Sign in'}</button><p class="hint">Yimsta uses its existing API authentication and secure session cookie. No separate account system is created.</p></form></main>`;
  if (setup) {
    document.querySelector('#browse-folder-btn')?.addEventListener('click', async () => {
      const pathInput = document.querySelector('input[name="libraryPath"]');
      const selected = await openFolderBrowserDialog(pathInput?.value || '/media');
      if (selected && pathInput) {
        pathInput.value = selected;
      }
    });
  }
  document.querySelector('#auth-form').addEventListener('submit', async e => {
    e.preventDefault(); const form = new FormData(e.currentTarget); const payload = Object.fromEntries(form.entries());
    const button=e.currentTarget.querySelector('button[type="submit"]'); button.disabled=true; button.textContent='Please wait…';
    try {
      await api(setup?'/setup':'/auth/login',{method:'POST',body:JSON.stringify(payload)});
      let me;
      try {
        me = await api('/auth/me');
      } catch {
        authView(false,(setup?'Administrator setup succeeded':'Sign-in succeeded')+', but the browser did not retain the session cookie. Check HTTPS, SameSite, and preview/proxy cookie settings for this origin.');
        return;
      }
      if (!me?.user) {
        authView(false,'Sign-in succeeded, but the authenticated profile could not be retrieved.');
        return;
      }
      state.user = me.user;
      state.page = 'Dashboard';
      shell();
      await renderPage();
    } catch(err){authView(setup,err.message);}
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
function songCard(s){
 const fav=state.favorites.has(s.id);
 const art=s.artworkUrl?API.replace(/\/api$/,'')+s.artworkUrl:'';
 return `<div class="song-row" data-song="${s.id}"><button class="song-preview" data-preview="${s.id}" title="Preview original audio"><img class="art" src="${esc(art)}" onerror="this.style.visibility='hidden'"></button><div class="song-main"><div class="song-title-line"><button class="song-title" data-preview="${s.id}">${esc(s.title)}</button><span class="badge ${s.hasLrc?'lrc':''}">${s.hasLrc?'LRC':'LRC —'}</span><span class="badge ${s.hasElrc?'elrc':''}">${s.hasElrc?'eLRC':'eLRC —'}</span></div><small>${esc(s.artist||'Unknown artist')}</small></div><div class="song-menu-wrap"><button class="menu-trigger" data-menu="${s.id}" aria-label="More options">⋮</button><div class="song-menu" id="menu-${s.id}" hidden><button data-action="favorite" data-id="${s.id}">${fav?'♥ Remove from Favourites':'♡ Add to Favourites'}</button><button data-action="playlist" data-id="${s.id}">▤ Add to Playlist</button><button data-action="lyrics-lrc" data-id="${s.id}">✎ Edit LRC</button><button data-action="lyrics-elrc" data-id="${s.id}">✎ Edit eLRC</button><button data-action="replace-audio" data-id="${s.id}">↻ Replace Audio</button><button data-action="replace-instrumental" data-id="${s.id}">♫ Regenerate Instrumental</button></div></div></div>`;
}
function bindSongActions(){
 document.querySelectorAll('[data-menu]').forEach(b=>b.onclick=()=>{document.querySelectorAll('.song-menu').forEach(m=>m.hidden=true);const m=document.querySelector('#menu-'+b.dataset.menu);m.hidden=!m.hidden;});
 document.querySelectorAll('[data-preview]').forEach(b=>b.onclick=()=>previewSong(Number(b.dataset.preview)));
 document.querySelectorAll('[data-action]').forEach(b=>b.onclick=()=>runSongAction(b.dataset.action,Number(b.dataset.id)));
}
async function previewSong(id){
 if(state.activePreview?.id===id){state.activePreview.audio.pause();state.activePreview=null;return;}
 if(state.activePreview){state.activePreview.audio.pause();state.activePreview=null;}
 try{
  const song=state.songs.find(s=>s.id===id);if(!song?.hasOriginal)throw new Error('Original audio is not available for preview.');
  const ticket=await api('/songs/'+id+'/stream-ticket',{method:'POST'});
  const audio=new Audio(API.replace(/\/api$/,'')+'/api/songs/'+id+'/audio?ticket='+encodeURIComponent(ticket.ticket)+'&variant=original');
  state.activePreview={id,audio};audio.addEventListener('loadedmetadata',()=>{const start=Math.max(0,(audio.duration/2)-7.5);audio.currentTime=start;});audio.addEventListener('timeupdate',()=>{if(audio.currentTime>=(audio.duration/2)+7.5){audio.pause();state.activePreview=null;}});audio.addEventListener('ended',()=>{state.activePreview=null;});await audio.play();
 }catch(e){state.activePreview=null;alert(e.message);}
}
async function runSongAction(action,id){
 const song=state.songs.find(s=>s.id===id);if(!song)return;
 try{
  if(action==='favorite'){if(state.favorites.has(id)){await api('/favorites/'+id,{method:'DELETE'});state.favorites.delete(id);}else{await api('/favorites/'+id,{method:'POST'});state.favorites.add(id);}await renderPage();return;}
  if(action==='playlist'){
   let playlists=state.playlists;if(!playlists.length){const name=prompt('Create a playlist first. Enter its name:');if(!name?.trim())return;const created=await api('/playlists',{method:'POST',body:JSON.stringify({name:name.trim()})});playlists=[created.playlist];}
   const choices=playlists.map((p,i)=>i+': '+p.name).join('\n');const selected=prompt('Choose playlist by number:\\n'+choices,'0');if(selected===null)return;const p=playlists[Number(selected)];if(!p)throw new Error('Invalid playlist selection.');await api('/playlists/'+p.id+'/songs',{method:'POST',body:JSON.stringify({songIds:[id]})});alert('Added to '+p.name);return;
  }
  if(action==='lyrics-lrc'||action==='lyrics-elrc'){
   const format=action==='lyrics-lrc'?'lrc':'elrc';const lyric=await api('/songs/'+id+'/lyrics');const content=lyric[format]||'';const edited=await editTextDialog('Edit '+format.toUpperCase()+' · '+song.title,content);if(edited===null)return;if(!edited.trim())throw new Error('Lyrics cannot be saved empty. The current API does not provide a clear-lyrics action.');await api('/songs/'+id+'/lyrics',{method:'PUT',body:JSON.stringify({format,content:edited})});await renderPage();return;
  }
  if(action==='replace-audio'){
   const url=prompt('YouTube video URL for the replacement audio:');if(!url?.trim())return;const res=await api('/songs/'+id+'/replace-audio',{method:'POST',body:JSON.stringify({youtubeUrl:url.trim(),reSeparateInstrumental:true,refetchLyrics:false})});alert('Audio replacement job queued: '+(res.job?.id||'submitted'));return;
  }
  if(action==='replace-instrumental'){
   if(!confirm('Queue a new instrumental separation for “'+song.title+'”?'))return;const res=await api('/songs/'+id+'/replace-instrumental',{method:'POST',body:JSON.stringify({refetchLyrics:false})});alert('Instrumental regeneration queued: '+(res.job?.id||'submitted'));return;
  }
 }catch(e){alert(e.message);}
}
function editTextDialog(title,initial){
 return new Promise(resolve=>{
  const wrap=document.createElement('div');wrap.className='dialog-backdrop';wrap.innerHTML=`<form class="dialog"><h2>${esc(title)}</h2><textarea class="lyrics-editor" spellcheck="false"></textarea><div class="dialog-actions"><button type="button" class="pill-button" data-close>Cancel</button><button class="primary" type="submit">Save lyrics</button></div></form>`;
  wrap.querySelector('textarea').value=initial;document.body.append(wrap);wrap.querySelector('[data-close]').onclick=()=>{wrap.remove();resolve(null);};wrap.querySelector('form').onsubmit=e=>{e.preventDefault();const value=wrap.querySelector('textarea').value;wrap.remove();resolve(value);};
 });
}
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
   const [data,favs,pls,libs]=await Promise.all([api('/songs?limit=500&sort=title&order=asc'),api('/favorites'),api('/playlists'),api('/libraries')]);
   state.songs=data.items||[]; state.favorites=new Set(favs.songIds||[]); state.playlists=pls.playlists||[];
   state.libraries=libs.libraries||[];
   target.innerHTML=`<div class="toolbar"><input class="search" id="song-search" placeholder="Search songs or artists…" value="${esc(state.search)}"><select class="search" id="library-filter"><option value="">All libraries</option>${state.libraries.map(l=>`<option value="${l.id}">${esc(l.name)}</option>`).join('')}</select><select class="search" id="song-sort"><option value="title">Title</option><option value="artist">Artist</option><option value="album">Album</option><option value="recent">Recently added</option></select><button class="pill-button" id="scan-library">↻ Scan library</button><button class="pill-button" id="new-playlist">＋ New playlist</button><span class="muted">${fmt(data.total)} songs</span></div><div class="surface" style="margin-top:14px;padding:8px 14px"><div class="list" id="song-list">${state.songs.map(s=>songCard(s)).join('')||'<div class="empty">No songs found in your library.</div>'}</div></div>`;
   const refreshList=()=>{const q=document.querySelector('#song-search').value.toLowerCase();const lib=document.querySelector('#library-filter').value;const sort=document.querySelector('#song-sort').value;let rows=state.songs.filter(s=>(!lib||String(s.libraryId)===lib)&&((s.title+' '+s.artist+' '+(s.album||'')).toLowerCase().includes(q)));rows.sort((a,b)=>{const key=sort==='recent'?'createdAt':sort;const order=String(a[key]??'').localeCompare(String(b[key]??''));return sort==='recent'?-order:order;});document.querySelector('#song-list').innerHTML=rows.map(s=>songCard(s)).join('')||'<div class="empty">No matching songs.</div>';bindSongActions();};
   ['song-search','library-filter','song-sort'].forEach(id=>document.querySelector('#'+id).addEventListener(id==='song-search'?'input':'change',refreshList));
   document.querySelector('#scan-library')?.addEventListener('click',async()=>{const id=document.querySelector('#library-filter').value;if(!id)return alert('Select a library to scan.');try{const result=await api('/libraries/'+id+'/scan',{method:'POST'});alert(result.queued?'Library scan queued.':'Library scan completed.');await renderPage();}catch(e){alert(e.message);}});
   document.querySelector('#new-playlist').addEventListener('click',async()=>{const name=prompt('Playlist name');if(!name?.trim())return;try{await api('/playlists',{method:'POST',body:JSON.stringify({name:name.trim()})});await renderPage();}catch(e){alert(e.message);}});
   bindSongActions();
  } else if(state.page==='Downloads'){
   const data=await api('/downloader/jobs');state.jobs=data.jobs||[];
   target.innerHTML=`<div class="surface"><div class="section-head" style="margin-top:0"><div><h2>Find music to download</h2><p class="muted">Search by song, artist or playlist name, or paste a supported URL.</p></div></div><form id="resolve-form" class="toolbar"><input class="search" id="resolve-query" style="flex:1" placeholder="Song, artist, playlist name or URL" required><button class="primary" type="submit">Search</button></form><div id="resolve-results"></div></div><div class="section-head"><h2>Download jobs</h2><span class="muted">${fmt(state.jobs.length)} jobs</span></div><div class="surface"><div class="list">${state.jobs.length?state.jobs.map(j=>`<div class="list-row"><div class="row-main"><strong>${esc(j.query||j.id)}</strong><small>${esc(j.status)} · ${fmt(j.progress)}% · ${esc(j.createdAt||'')}</small>${j.errorMessage?'<small class="danger">'+esc(j.errorMessage)+'</small>':''}</div>${['queued','downloading','processing','cancelling'].includes(j.status)?`<button class="pill-button" data-cancel="${esc(j.id)}">Cancel</button>`:''}</div>`).join(''):'<div class="empty">No download jobs found.</div>'}</div></div>`;
   document.querySelector('#resolve-form').onsubmit=async e=>{e.preventDefault();const q=document.querySelector('#resolve-query').value.trim();const results=document.querySelector('#resolve-results');results.innerHTML='<div class="empty">Searching…</div>';try{const resolved=await api('/downloader/resolve',{method:'POST',body:JSON.stringify({query:q,limit:20,offset:0})});state.resolvedTracks=resolved.tracks||[];results.innerHTML=state.resolvedTracks.length?`<div class="section-head"><h2>Search results</h2><button class="pill-button" id="queue-selected">Download selected</button></div><div class="list">${state.resolvedTracks.map((t,i)=>`<label class="list-row"><input type="checkbox" data-track="${i}" checked><div class="row-main"><strong>${esc(t.title)}</strong><small>${esc(t.artist)} · ${esc(t.album||'Unknown album')} · ${esc(t.source)}</small></div><span class="muted">${t.duration?Math.floor(t.duration/60)+':'+String(t.duration%60).padStart(2,'0'):''}</span></label>`).join('')}</div>`:'<div class="empty">No matching tracks found.</div>';document.querySelector('#queue-selected')?.addEventListener('click',async()=>{const selected=[...document.querySelectorAll('[data-track]:checked')].map(el=>state.resolvedTracks[Number(el.dataset.track)]);if(!selected.length)return alert('Select at least one track.');const tracks=selected.map(t=>({title:t.title,artist:t.artist,artists:t.artists||[],album:t.album||undefined,duration:t.duration||0,trackNumber:t.trackNumber||undefined,discNumber:t.discNumber||undefined,releaseYear:t.releaseYear||undefined,releaseDate:t.releaseDate||undefined,genre:t.genre||undefined,isrc:t.isrc||undefined,spotifyId:t.spotifyId||undefined,provenance:t.provenance||undefined,spotifyUrl:t.spotifyUrl,youtubeUrl:t.youtubeUrl,artworkUrl:t.artworkUrl||undefined}));try{await api('/downloader/jobs',{method:'POST',body:JSON.stringify({tracks})});alert('Download job queued.');state.resolvedTracks=[];await renderPage();}catch(err){alert(err.message);}});}catch(err){results.innerHTML='<div class="error">'+esc(err.message)+'</div>';}};
   document.querySelectorAll('[data-cancel]').forEach(b=>b.addEventListener('click',async()=>{if(!confirm('Request cancellation for this download job?'))return;try{const result=await api('/downloader/jobs/'+encodeURIComponent(b.dataset.cancel),{method:'DELETE'});alert('Cancellation requested ('+result.status+').');await renderPage();}catch(e){alert(e.message);}}));
  } else if(state.page==='Users'){
   const data=await api('/users');state.users=data.users||[];
   target.innerHTML=`<div class="section-head" style="margin-top:0"><div><h2>Accounts</h2><span class="muted">${fmt(state.users.length)} users</span></div><button class="primary" id="add-user">＋ Add user</button></div><div class="surface"><div class="list">${state.users.map(u=>`<div class="list-row"><div class="avatar">${esc((u.username||'?').slice(0,1).toUpperCase())}</div><div class="row-main"><strong>${esc(u.username)} ${u.id===state.user?.id?'<span class="badge lrc">YOU</span>':''}</strong><small>Joined ${esc(u.createdAt||'')}</small></div><span class="badge">${esc(u.role)}</span><button class="pill-button" data-edit-user="${u.id}">Edit</button>${u.id===state.user?.id?'':`<button class="pill-button danger" data-delete-user="${u.id}">Remove</button>`}</div>`).join('')||'<div class="empty">No users found.</div>'}</div></div><p class="hint">Administrator accounts are protected by the backend against removing or demoting the last administrator. Your own account cannot be removed here.</p>`;
   document.querySelector('#add-user').onclick=async()=>{const username=prompt('New username (2–40 characters):');if(!username?.trim())return;const password=prompt('Temporary password (at least 6 characters):');if(!password)return;try{await api('/users',{method:'POST',body:JSON.stringify({username:username.trim(),password,role:'user'})});await renderPage();}catch(e){alert(e.message);}};
   document.querySelectorAll('[data-edit-user]').forEach(b=>b.onclick=async()=>{const u=state.users.find(x=>x.id===Number(b.dataset.editUser));if(!u)return;const password=prompt('Set a new password for '+u.username+' (leave blank to cancel):');if(password===null||!password.trim())return;const body={password:password.trim()};try{await api('/users/'+u.id,{method:'PATCH',body:JSON.stringify(body)});await renderPage();}catch(e){alert(e.message);}});
   document.querySelectorAll('[data-delete-user]').forEach(b=>b.onclick=async()=>{const u=state.users.find(x=>x.id===Number(b.dataset.deleteUser));if(!u||!confirm('Remove user '+u.username+'? This cannot be undone.'))return;try{await api('/users/'+u.id,{method:'DELETE'});await renderPage();}catch(e){alert(e.message);}});
  } else if(state.page==='Pipelines'){
   target.innerHTML='<div class="surface empty"><div style="font-size:32px;color:var(--pink);margin-bottom:10px">⌁</div><strong style="color:white">Coming Soon</strong><p>Pipeline controls are not available in this management release.</p></div>';
  }
 } catch(e){if(e?.status===401){state.user=null;authView(false,'Your session has ended. Please sign in again.');return;}target.innerHTML=`<div class="surface"><div class="error">${esc(e.message)}</div><p class="muted">This screen only displays live API data. Check the Yimsta API connection and your administrator session.</p><button class="pill-button" id="retry">Try again</button></div>`;document.querySelector('#retry')?.addEventListener('click',renderPage);}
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
