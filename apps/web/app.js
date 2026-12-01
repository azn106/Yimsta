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

function downloadDuration(seconds){const n=Number(seconds)||0;return n?Math.floor(n/60)+':'+String(n%60).padStart(2,'0'):'—';}
function downloadArtwork(url,title){return url?'<img class="download-artwork" src="'+esc(url)+'" alt="'+esc(title||'Track artwork')+'" loading="lazy" onerror="this.outerHTML=\'<span class=&quot;download-artwork-fallback&quot;>♫</span>\'">':'<span class="download-artwork-fallback">♫</span>';}
function renderDownloadJobs(jobs){
 const host=document.querySelector('#download-job-area');if(!host)return;
 host.innerHTML=jobs.length?jobs.map(job=>{
  const tracks=Array.isArray(job.tracks)?job.tracks:[];
  const done=Number(job.job?.completedTracks??tracks.filter(t=>t.status==='ready').length)||0;
  const failed=Number(job.job?.failedTracks??tracks.filter(t=>t.status==='failed').length)||0;
  const total=Number(job.job?.totalTracks??tracks.length)||tracks.length;
  const progress=Math.max(0,Math.min(100,Number(job.progress)||0));
  const active=['queued','downloading','processing','cancelling'].includes(job.status);
  return '<article class="download-job-card"><div class="download-job-head"><div class="download-job-title"><strong>'+esc(job.query||'Download job')+'</strong><small>'+esc(job.createdAt?new Date(job.createdAt).toLocaleString():'')+' · '+esc(job.id)+'</small></div><span class="download-status status-'+esc(job.status)+'">'+esc(job.status)+'</span></div><div class="download-job-progress"><div><span>'+done+' completed'+(failed?' · '+failed+' failed':'')+' / '+total+'</span><strong>'+progress+'%</strong></div><div class="download-progress-track"><span style="width:'+progress+'%"></span></div></div>'+(tracks.length?'<div class="download-job-tracks">'+tracks.map(t=>'<div class="download-job-track"><span class="state-'+esc(t.status)+'">'+(t.status==='ready'?'✓':t.status==='failed'?'!':'•')+'</span><div><strong>'+esc(t.title||'Track')+'</strong><small>'+esc(t.artist||'')+(t.error?' · '+esc(t.error):'')+'</small></div><small class="download-track-status">'+esc(t.status||'queued')+'</small></div>').join('')+'</div>':'')+(job.errorMessage?'<p class="danger">'+esc(job.errorMessage)+'</p>':'')+(active?'<div class="download-job-actions"><button class="pill-button danger" data-cancel="'+esc(job.id)+'">Cancel job</button></div>':'')+'</article>';
 }).join(''):'<div class="empty">No download jobs yet. Search for music above to get started.</div>';
 host.querySelectorAll('[data-cancel]').forEach(b=>b.onclick=async()=>{if(!confirm('Request cancellation for this download job?'))return;b.disabled=true;try{const r=await api('/downloader/jobs/'+encodeURIComponent(b.dataset.cancel),{method:'DELETE'});await refreshDownloadJobs();alert('Cancellation requested ('+(r.status||'accepted')+').');}catch(e){b.disabled=false;alert(e.message);}});
}
async function refreshDownloadJobs(){const data=await api('/downloader/jobs');state.jobs=data.jobs||[];renderDownloadJobs(state.jobs);const count=document.querySelector('#download-job-count');if(count)count.textContent=state.jobs.length+' jobs · updates automatically';}
async function renderDownloads(target){
 if(state.downloadRefreshTimer){clearInterval(state.downloadRefreshTimer);state.downloadRefreshTimer=null;}
 const [jobsData,libsData]=await Promise.all([api('/downloader/jobs'),api('/libraries')]);state.jobs=jobsData.jobs||[];
 const libs=libsData.libraries||[];
 target.innerHTML='<div class="download-page"><section class="surface download-search-panel"><div class="download-heading"><div><span class="download-kicker">MUSIC ACQUISITION</span><h2>Find music to download</h2><p class="muted">Search by song or artist, or paste a supported Spotify or YouTube URL.</p></div><span class="download-search-icon">♫</span></div><form id="resolve-form" class="download-search-form"><input class="search" id="resolve-query" type="search" autocomplete="off" maxlength="500" placeholder="Search song, artist or paste a music URL…" required><button class="primary" id="resolve-submit" type="submit">Search music</button></form><div class="download-search-hint"><span>Artist — Song title</span><span>Spotify track / playlist URL</span><span>YouTube video / playlist URL</span></div><div id="resolve-results" aria-live="polite"></div></section><div class="section-head download-jobs-section-head"><div><h2>Download activity</h2><span class="muted" id="download-job-count">'+state.jobs.length+' jobs · updates automatically</span></div><button class="pill-button" id="refresh-download-jobs">↻ Refresh</button></div><section class="download-jobs" id="download-job-area"></section></div>';
 renderDownloadJobs(state.jobs);
 const input=document.querySelector('#resolve-query'), results=document.querySelector('#resolve-results'), submit=document.querySelector('#resolve-submit');
 let selected=new Set(),hasMore=false,nextOffset=0,currentQuery='',loadingMore=false,requestId=0;
 function renderResults(){
  if(!state.resolvedTracks.length){results.innerHTML='<div class="empty download-empty">No matching tracks found. Try a different spelling or search by artist and song title.</div>';return;}
  const total=state.resolvedTracks.length;
  results.innerHTML='<div class="download-results-head"><div><h3>Search results</h3><p class="muted">'+total+' tracks found · '+selected.size+' selected</p></div><button type="button" class="pill-button" id="toggle-select-all">'+(selected.size===total?'Deselect all':'Select all')+'</button></div><div class="download-result-list">'+state.resolvedTracks.map((t,i)=>'<label class="download-result '+(selected.has(i)?'selected':'')+'" data-result-row="'+i+'"><input type="checkbox" data-result-select="'+i+'" '+(selected.has(i)?'checked':'')+'><span class="download-result-number">'+(i+1)+'</span>'+downloadArtwork(t.artworkUrl,t.title)+'<span class="download-result-meta"><strong>'+esc(t.title||'Unknown title')+'</strong><small>'+esc(t.artist||'Unknown artist')+(t.album?' · '+esc(t.album):'')+'</small><small class="download-result-tags"><span>'+esc(t.source||'music')+'</span>'+(t.releaseYear?'<span>'+esc(t.releaseYear)+'</span>':'')+'</small></span><span class="download-result-duration">'+downloadDuration(t.duration)+'</span></label>').join('')+'</div><div class="download-results-footer"><span class="muted">'+selected.size+' of '+total+' selected</span><button type="button" class="primary" id="queue-selected" '+(!selected.size?'disabled':'')+'>⇩ Download selected ('+selected.size+')</button></div>'+(hasMore?'<div class="download-load-more-wrap"><button type="button" class="pill-button" id="load-more" '+(loadingMore?'disabled':'')+'>'+(loadingMore?'Loading more…':'Load more results')+'</button></div>':'');
  results.querySelectorAll('[data-result-select]').forEach(el=>el.onchange=()=>{const i=Number(el.dataset.resultSelect);if(el.checked)selected.add(i);else selected.delete(i);renderResults();});
  results.querySelectorAll('[data-result-row]').forEach(el=>el.onclick=ev=>{if(ev.target.closest('input'))return;const i=Number(el.dataset.resultRow);if(selected.has(i))selected.delete(i);else selected.add(i);renderResults();});
  document.querySelector('#toggle-select-all')?.addEventListener('click',()=>{if(selected.size===state.resolvedTracks.length)selected.clear();else state.resolvedTracks.forEach((_,i)=>selected.add(i));renderResults();});
  document.querySelector('#queue-selected')?.addEventListener('click',queueSelected);
  document.querySelector('#load-more')?.addEventListener('click',()=>resolveTracks(currentQuery,nextOffset,false));
 }
 async function resolveTracks(query,offset,reset){
  if(reset){currentQuery=query;nextOffset=0;hasMore=false;selected.clear();state.resolvedTracks=[];results.innerHTML='<div class="download-loading"><span class="download-spinner"></span><div><strong>Searching music catalogues…</strong><small>Finding matching recordings and artwork.</small></div></div>';}
  else{loadingMore=true;renderResults();}
  const thisRequest=++requestId;submit.disabled=true;submit.textContent='Searching…';
  try{
   const data=await api('/downloader/resolve',{method:'POST',body:JSON.stringify({query,limit:20,offset})});
   if(thisRequest!==requestId)return;
   const incoming=data.tracks||[];
   if(reset)state.resolvedTracks=incoming;
   else{const seen=new Set(state.resolvedTracks.map(t=>String(t.source||'')+'|'+String(t.id||t.title+'|'+t.artist)));for(const t of incoming){const k=String(t.source||'')+'|'+String(t.id||t.title+'|'+t.artist);if(!seen.has(k)){state.resolvedTracks.push(t);seen.add(k);}}}
   hasMore=Boolean(data.hasMore);nextOffset=Number.isInteger(data.nextOffset)?data.nextOffset:offset+incoming.length;loadingMore=false;renderResults();
  }catch(error){if(thisRequest!==requestId)return;loadingMore=false;results.innerHTML='<div class="download-search-error"><strong>Search couldn’t be completed</strong><p>'+esc(error.message)+'</p><button type="button" class="pill-button" id="retry-resolve">Try again</button></div>';document.querySelector('#retry-resolve')?.addEventListener('click',()=>resolveTracks(currentQuery,offset,reset));}
  finally{if(thisRequest===requestId){submit.disabled=false;submit.textContent='Search music';}}
 }
 async function queueSelected(){
  const tracks=[...selected].sort((a,b)=>a-b).map(i=>state.resolvedTracks[i]).filter(Boolean);if(!tracks.length)return;
  const button=document.querySelector('#queue-selected');if(button){button.disabled=true;button.textContent='Queueing downloads…';}
  const payload=tracks.map(t=>({title:t.title,artist:t.artist,artists:t.artists||[],album:t.album||undefined,albumArtist:t.albumArtist||undefined,duration:t.duration||0,trackNumber:t.trackNumber||undefined,totalTracks:t.totalTracks||undefined,discNumber:t.discNumber||undefined,releaseYear:t.releaseYear||undefined,releaseDate:t.releaseDate||undefined,genre:t.genre||undefined,isrc:t.isrc||undefined,spotifyId:t.spotifyId||undefined,provenance:t.provenance||undefined,spotifyUrl:t.spotifyUrl||undefined,youtubeUrl:t.youtubeUrl||undefined,artworkUrl:t.artworkUrl||undefined}));
  try{const libraryId=Number(document.querySelector('#download-library')?.value)||undefined;const r=await api('/downloader/jobs',{method:'POST',body:JSON.stringify({tracks,libraryId})});selected.clear();await refreshDownloadJobs();alert('Download job queued'+(r.job?.id?' · '+r.job.id:'')+'.');renderResults();}
  catch(error){if(button){button.disabled=false;button.textContent='⇩ Download selected ('+selected.size+')';}alert(error.message);}
 }
 document.querySelector('#resolve-form').onsubmit=e=>{e.preventDefault();const q=input.value.trim();if(q)resolveTracks(q,0,true);};
 document.querySelector('#refresh-download-jobs').onclick=async e=>{e.currentTarget.disabled=true;try{await refreshDownloadJobs();}catch(err){alert(err.message);}finally{e.currentTarget.disabled=false;}};
 state.downloadRefreshTimer=setInterval(()=>{if(state.page!=='Downloads'||!document.querySelector('#download-job-area')){clearInterval(state.downloadRefreshTimer);state.downloadRefreshTimer=null;return;}refreshDownloadJobs().catch(()=>{});},5000);
}

async function renderPage(){
 if(state.downloadRefreshTimer){clearInterval(state.downloadRefreshTimer);state.downloadRefreshTimer=null;}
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
   await renderDownloads(target);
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
