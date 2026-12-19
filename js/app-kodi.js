async function loadKodiSnapshot(){
 try{
  const snapshot=await window.VideothequeDB.getSetting('kodiMovies');
  kodiMoviesSnapshot=Array.isArray(snapshot?.movies)?snapshot.movies:[];
  kodiTmdbIds=new Set(kodiMoviesSnapshot.map(m=>m.tmdbId==null?'':String(m.tmdbId)).filter(Boolean));
  kodiSnapshotSyncedAt=snapshot?.syncedAt||null;
 }catch(error){kodiMoviesSnapshot=[];kodiTmdbIds=new Set();kodiSnapshotSyncedAt=null}
}
let kodiPageQuery='',kodiPageSort='lastplayed',kodiPageDirection=-1,kodiPageNumber=1;
const KODI_PAGE_SIZE=50;
let kodiHideWatched=false,kodiPrimeFilter=false,kodiPrimeLoading=false,kodiPrimeProgress={done:0,total:0,errors:0},kodiPrimeRun=0;
let kodiPageFilters={rmin:'',rmax:'',mmin:'',mmax:'',dfrom:'',dto:'',genre:''};
const kodiPrimeAvailability=new Map(),KODI_PRIME_CACHE_TTL=7*24*60*60*1000;
const kodiPosterCache=new Map(),kodiPosterPending=new Set(),kodiRuntimeByMovie=new Map(),kodiMetaPending=new Map();
let kodiPosterObserver,kodiSagaLoadStarted=false;
let kodiSagaLoadErrors=0;
async function loadKodiMovieMeta(movie){
 const id=String(movie.tmdbId||'');
 if(!/^\\d+$/.test(id)||kodiRuntimeByMovie.has(id)||kodiMetaPending.has(id))return kodiMetaPending.get(id);
 const task=(async()=>{
  try{
   const local=ALL.find(f=>String(f.id).replace(/^t/,'')===id);
   let runtime=null;
   if(local){const record=await getFilmRecord(local.id);runtime=Number(record.tmdb?.runtime)>0?Number(record.tmdb.runtime):null}
   const cached=await window.VideothequeDB.getSetting('kodiMeta:'+id);
   if(runtime==null&&Number(cached?.runtime)>0)runtime=Number(cached.runtime);
   if(runtime==null){
    if(!quickTmdb)await quickTokenState();
    if(quickTmdb){
     const detail=await quickTmdbApi('/movie/'+encodeURIComponent(id),{language:'fr-FR'});
     if(Number(detail.runtime)>0)runtime=Number(detail.runtime);
     await window.VideothequeDB.setSetting('kodiMeta:'+id,{runtime});
    }
   }
   if(runtime!=null)kodiRuntimeByMovie.set(id,runtime);
  }catch(error){kodiSagaLoadErrors++}
 })();
 kodiMetaPending.set(id,task);
 try{await task}finally{kodiMetaPending.delete(id)}
}

async function loadAllKodiRuntimeMetadata(){
 if(kodiSagaLoadStarted)return;
 kodiSagaLoadStarted=true;
 const queue=kodiMoviesSnapshot.filter(m=>m.tmdbId&&/^\\d+$/.test(String(m.tmdbId)));
 let next=0;
 await Promise.all(Array.from({length:Math.min(4,queue.length)},async()=>{
  while(next<queue.length){const movie=queue[next++];await loadKodiMovieMeta(movie)}
 }));
 renderKodiMovies();
 const summary=$('#kodiPageCount');
 if(summary&&kodiSagaLoadErrors)summary.textContent+=' · '+kodiSagaLoadErrors+' durée(s) TMDB non récupérée(s) — vérifie le jeton TMDB ou réessaie';
}

async function loadKodiPoster(id){
 if(!/^\d+$/.test(String(id))||kodiPosterPending.has(String(id)))return;
 const key=String(id),selector='[data-kodi-poster="'+key+'"]';
 kodiPosterPending.add(key);
 try{
  let path=kodiPosterCache.get(key);
  if(path===undefined){
   path=await window.VideothequeDB.getSetting('kodiPoster:'+key);
   if(path===undefined||path===null){
    const movie=await quickTmdbApi('/movie/'+encodeURIComponent(key),{language:'fr-FR'});
    path=typeof movie.poster_path==='string'&&/^\/[A-Za-z0-9._-]+$/.test(movie.poster_path)?movie.poster_path:'';
    await window.VideothequeDB.setSetting('kodiPoster:'+key,path);
   }
   kodiPosterCache.set(key,path);
  }
  const target=document.querySelector(selector);
  if(target&&path)target.innerHTML='<img loading="lazy" decoding="async" src="https://image.tmdb.org/t/p/w342'+esc(path)+'" alt="">';
 }catch(error){/* L’affiche reste remplacée par les initiales si TMDB est indisponible. */}
 finally{kodiPosterPending.delete(key)}
}
function observeKodiPosters(){
 const elements=document.querySelectorAll('[data-kodi-poster]');
 if(!('IntersectionObserver' in window)){elements.forEach(el=>loadKodiPoster(el.dataset.kodiPoster));return}
 if(kodiPosterObserver)kodiPosterObserver.disconnect();
 kodiPosterObserver=new IntersectionObserver(entries=>{
  entries.forEach(entry=>{if(entry.isIntersecting){kodiPosterObserver.unobserve(entry.target);loadKodiPoster(entry.target.dataset.kodiPoster)}})
 },{rootMargin:'220px'});
 elements.forEach(el=>kodiPosterObserver.observe(el));
}
async function loadKodiPrimeAvailability(){
 const run=++kodiPrimeRun,ids=[...new Set(kodiMoviesSnapshot.map(m=>String(m.tmdbId||'')).filter(id=>/^\d+$/.test(id)))];
 kodiPrimeLoading=true;kodiPrimeProgress={done:0,total:ids.length,errors:0};
 const status=$('#kodiPrimeStatus');
 if(status)status.textContent='Préparation du filtre Prime Video…';
 try{
  if(!await quickTokenState())throw new Error('Configure ton jeton TMDB dans Outils → Jeton TMDB pour vérifier les disponibilités Prime Video.');
  const now=Date.now(),pending=[];
  await Promise.all(ids.map(async id=>{
   try{
    const cached=await window.VideothequeDB.getSetting('kodiPrimeFR:'+id);
    if(cached&&typeof cached.available==='boolean'&&Number.isFinite(cached.checkedAt)&&now-cached.checkedAt<KODI_PRIME_CACHE_TTL){kodiPrimeAvailability.set(id,cached.available);kodiPrimeProgress.done++;}
    else pending.push(id);
   }catch(error){pending.push(id)}
  }));
  renderKodiMovies();
  let next=0;
  await Promise.all(Array.from({length:Math.min(4,pending.length)},async()=>{
   while(next<pending.length&&run===kodiPrimeRun){
    const id=pending[next++];
    try{
     const data=await quickTmdbApi('/movie/'+encodeURIComponent(id)+'/watch/providers');
     const providers=data?.results?.FR?.flatrate||[];
     const available=providers.some(provider=>/^(?:amazon )?prime video$/i.test(String(provider.provider_name||'').trim()));
     kodiPrimeAvailability.set(id,available);
     await window.VideothequeDB.setSetting('kodiPrimeFR:'+id,{available,checkedAt:Date.now()});
    }catch(error){kodiPrimeProgress.errors++}
    kodiPrimeProgress.done++;
    if(run===kodiPrimeRun){if(status)status.textContent='Vérification Prime Video : '+kodiPrimeProgress.done+' / '+kodiPrimeProgress.total+' films';renderKodiMovies()}
   }
  }));
 }catch(error){if(run===kodiPrimeRun&&status)status.textContent=error.message||String(error)}
 finally{
  if(run===kodiPrimeRun){
   kodiPrimeLoading=false;
   if(status){const found=ids.filter(id=>kodiPrimeAvailability.get(id)===true).length;status.textContent=kodiPrimeProgress.errors?found+' film(s) Prime Video confirmé(s) · '+kodiPrimeProgress.errors+' disponibilité(s) non vérifiée(s) — désactive puis réactive le filtre pour réessayer':found+' film(s) inclus dans Prime Video France'}
   renderKodiMovies();
  }
 }
}
function renderKodiPagination(totalPages){
 const controls=['#kodiPaginationTop','#kodiPaginationBottom'];
 const html=totalPages>1?'<button class="btn alt kodi-page-nav" type="button" data-kodi-page="'+Math.max(1,kodiPageNumber-1)+'" '+(kodiPageNumber===1?'disabled':'')+'>← Précédent</button>'+Array.from({length:totalPages},(_,i)=>i+1).filter(page=>page===1||page===totalPages||Math.abs(page-kodiPageNumber)<=2).map((page,index,visible)=>'<button class="btn '+(page===kodiPageNumber?'kodi-page-current':'alt')+' kodi-page-number" type="button" data-kodi-page="'+page+'" aria-current="'+(page===kodiPageNumber?'page':'false')+'">'+(index&&page-visible[index-1]>1?'… ':'')+page+'</button>').join('')+'<button class="btn alt kodi-page-nav" type="button" data-kodi-page="'+Math.min(totalPages,kodiPageNumber+1)+'" '+(kodiPageNumber===totalPages?'disabled':'')+'>Suivant →</button>':'';
 controls.forEach(selector=>{const el=$(selector);if(el){el.innerHTML=html;el.classList.toggle('hide',totalPages<=1)}});
}
function renderKodiMovies(){
 const root=$('#kodiPage'),query=norm(kodiPageQuery.trim());
 const compare=(a,b)=>String(a||'').localeCompare(String(b||''),'fr',{numeric:true,sensitivity:'base'});
 const localFor=m=>m.tmdbId?ALL.find(f=>String(f.id).replace(/^t/,'')===String(m.tmdbId)):null;
 const rmin=kodiPageFilters.rmin===''?null:Number(kodiPageFilters.rmin),rmax=kodiPageFilters.rmax===''?null:Number(kodiPageFilters.rmax),mmin=kodiPageFilters.mmin===''?null:Number(kodiPageFilters.mmin),mmax=kodiPageFilters.mmax===''?null:Number(kodiPageFilters.mmax);
 const movies=kodiMoviesSnapshot.filter(m=>{
  if(query&&!norm([m.title,m.year,m.tmdbId].join(' ')).includes(query))return false;
  if(kodiPrimeFilter&&kodiPrimeAvailability.get(String(m.tmdbId||''))!==true)return false;
  const local=localFor(m);
  if(kodiHideWatched&&local?.w)return false;
  const runtime=local?.m??kodiRuntimeByMovie.get(String(m.tmdbId||''));
  if(mmin!=null&&(runtime==null||Number(runtime)<mmin))return false;
  if(mmax!=null&&(runtime==null||Number(runtime)>mmax))return false;
  if(kodiPageFilters.genre&&!(local?.g||[]).includes(kodiPageFilters.genre))return false;
  return true;
 });
 movies.sort((a,b)=>{
  const la=localFor(a),lb=localFor(b);
  let result=0;
  if(kodiPageSort==='size'){
   const av=Number.isFinite(Number(a.fileSize))&&Number(a.fileSize)>0?Number(a.fileSize):null,bv=Number.isFinite(Number(b.fileSize))&&Number(b.fileSize)>0?Number(b.fileSize):null;
   if(av==null&&bv!=null)return 1;
   if(bv==null&&av!=null)return -1;
   result=av==null?0:av-bv;
  }
  else if(kodiPageSort==='playcount')result=(Number(a.playcount)||0)-(Number(b.playcount)||0);
  else if(kodiPageSort==='lastplayed')result=compare(a.sortDate||a.lastplayed||'',b.sortDate||b.lastplayed||'');
  else if(kodiPageSort==='dateadded')result=compare(a.dateAdded||'',b.dateAdded||'');
  else if(kodiPageSort==='rating'){
   const av=la?.r==null?null:Number(la.r),bv=lb?.r==null?null:Number(lb.r);
   if(av==null&&bv!=null)return 1;
   if(bv==null&&av!=null)return -1;
   result=av==null?0:av-bv;
  }else if(kodiPageSort==='watched'){
   if(!la?.w&&lb?.w)return 1;
   if(!lb?.w&&la?.w)return -1;
   result=compare(la?.w||'',lb?.w||'');
  }else result=compare(a.title||'',b.title||'');
  return result*kodiPageDirection||compare(a.title||'',b.title||'');
 });
 const count=movies.length,totalPages=Math.max(1,Math.ceil(count/KODI_PAGE_SIZE));
 kodiPageNumber=Math.min(Math.max(1,kodiPageNumber),totalPages);
 const pageMovies=movies.slice((kodiPageNumber-1)*KODI_PAGE_SIZE,kodiPageNumber*KODI_PAGE_SIZE);
 const cards=pageMovies.map(m=>{
  const tmdbId=String(m.tmdbId||''),local=tmdbId?ALL.find(f=>String(f.id).replace(/^t/,'')===tmdbId):null;
  const poster=local&&local.p?'<img loading="lazy" decoding="async" src="https://image.tmdb.org/t/p/w342'+esc(local.p)+'" alt="">':tmdbId?'<div class="noimg" data-kodi-poster="'+esc(tmdbId)+'">'+esc(String(m.title||'?').slice(0,2))+'</div>':'<div class="noimg">'+esc(String(m.title||'?').slice(0,2))+'</div>';
  const personal=local&&local.r!=null?'<span class="badge personal-rating poster-personal-rating '+rcls(Number(local.r))+'">'+fmtR(local.r)+'<small>/10</small></span>':'';
  const rating=local&&tmdbRatings.has(local.id)?'<span class="badge tmdb">'+fmtR(tmdbRatings.get(local.id))+'</span>':'';
  const watched=local&&local.w?'<span class="poster-date">'+EYE+'<span>Vu le '+fmtD(local.w)+'</span></span>':'';
  const fileSize=Number.isFinite(Number(m.fileSize))&&Number(m.fileSize)>0?formatKodiFileSize(Number(m.fileSize)):'Taille inconnue';
  const body='<div class="poster">'+poster+rating+personal+watched+'</div><div class="card-heading"><h2>'+esc(m.title||'Titre inconnu')+'</h2></div>'+(m.fileName?'<div class="meta kodi-filename" title="'+esc(m.fileName)+'">'+esc(m.fileName)+'</div>':'')+'<div class="meta">'+fileSize+'</div>';
  return tmdbId?'<a class="kodi-card" href="'+esc(filmHref('t'+tmdbId,local&&local.t||m.title))+'">'+body+'</a>':'<article class="kodi-card">'+body+'<div class="meta">Identifiant TMDB absent</div></article>';
 }).join('');
 const empty=kodiMoviesSnapshot.length===0,first=count?(kodiPageNumber-1)*KODI_PAGE_SIZE+1:0,last=Math.min(count,kodiPageNumber*KODI_PAGE_SIZE);
 $('#kodiPageCount').textContent=(count?first+'–'+last+' sur ':'')+count+' film(s)'+(kodiPrimeFilter&&kodiPrimeLoading?' · vérification Prime en cours':'');
 $('#kodiGrid').innerHTML=cards||(empty?'<p class="mute">Aucune liste enregistrée. Lance une comparaison avec Kodi dans Outils pour synchroniser les films présents dans sa bibliothèque.</p>':'<p class="mute">Aucun film ne correspond à cette recherche.</p>');
 renderKodiPagination(totalPages);
 observeKodiPosters();
}
let kodiPageSyncSocket=null,kodiPageSyncRequestId=0,kodiPageSyncPending=new Map(),kodiPageSyncBusy=false;
function kodiPageSyncDisconnect(){
 if(kodiPageSyncSocket){try{kodiPageSyncSocket.close()}catch{}}
 kodiPageSyncSocket=null;
 for(const [,pending] of kodiPageSyncPending)pending.reject(new Error('Connexion Kodi interrompue.'));
 kodiPageSyncPending.clear();
}
function kodiPageSyncRpc(method,params={},timeoutMs=15000){
 return new Promise((resolve,reject)=>{
  if(!kodiPageSyncSocket||kodiPageSyncSocket.readyState!==WebSocket.OPEN){reject(new Error('Aucune connexion Kodi active.'));return}
  const id=++kodiPageSyncRequestId,timer=setTimeout(()=>{kodiPageSyncPending.delete(id);reject(new Error('Kodi ne répond pas à '+method+' après '+Math.round(timeoutMs/1000)+' s.'))},timeoutMs);
  kodiPageSyncPending.set(id,{resolve:value=>{clearTimeout(timer);resolve(value)},reject:error=>{clearTimeout(timer);reject(error)}});
  try{kodiPageSyncSocket.send(JSON.stringify({jsonrpc:'2.0',id,method,params}))}catch(error){clearTimeout(timer);kodiPageSyncPending.delete(id);reject(error)}
 });
}
async function kodiPageSyncConnect(host,port){
 kodiPageSyncDisconnect();
 return new Promise((resolve,reject)=>{
  let settled=false;
  const fail=error=>{if(settled)return;settled=true;clearTimeout(timer);kodiPageSyncDisconnect();reject(error)};
  try{kodiPageSyncSocket=new WebSocket('ws://'+host+':'+port+'/jsonrpc')}catch(error){reject(new Error('Impossible de démarrer la connexion : '+error.message));return}
  const timer=setTimeout(()=>fail(new Error('Délai dépassé. Vérifie l’adresse Kodi, le port et le contrôle à distance.')),10000);
  kodiPageSyncSocket.onopen=async()=>{try{const pong=await kodiPageSyncRpc('JSONRPC.Ping');if(pong!=='pong')throw new Error('Réponse inattendue de Kodi.');if(!settled){settled=true;clearTimeout(timer);resolve()}}catch(error){fail(error)}};
  kodiPageSyncSocket.onmessage=event=>{let data;try{data=JSON.parse(event.data)}catch{return}if(data.id!==undefined&&kodiPageSyncPending.has(data.id)){const pending=kodiPageSyncPending.get(data.id);kodiPageSyncPending.delete(data.id);if(data.error)pending.reject(new Error(data.error.message||'Erreur JSON-RPC Kodi.'));else pending.resolve(data.result)}};
  kodiPageSyncSocket.onerror=()=>fail(new Error('Connexion refusée ou bloquée. Vérifie le réglage de contrôle à distance et le port.'));
  kodiPageSyncSocket.onclose=()=>{if(!settled)fail(new Error('Kodi a fermé la connexion.'))};
 });
}
function formatKodiFileSize(bytes){
 const units=['o','Ko','Mo','Go','To'];let value=bytes,index=0;
 while(value>=1024&&index<units.length-1){value/=1024;index++}
 return new Intl.NumberFormat('fr-FR',{maximumFractionDigits:index===0?0:1}).format(value)+' '+units[index];
}
async function kodiPageSyncFetchFileSizes(movies){
 const byDirectory=new Map();
 let updatedCount=0,missingCount=0;
 movies.forEach(movie=>{
  movie.fileSize=null;
  const file=String(movie.file||'');if(!file){missingCount++;return}
  const slash=Math.max(file.lastIndexOf('/'),file.lastIndexOf(String.fromCharCode(92)));
  if(slash<0){missingCount++;return}
  const directory=file.slice(0,slash+1);
  if(!byDirectory.has(directory))byDirectory.set(directory,[]);
  byDirectory.get(directory).push(movie);
 });
 const status=document.querySelector('#kodiSyncStatus');
 const normalizePath=value=>{let path=String(value||'').split(String.fromCharCode(92)).join('/');while(path.endsWith('/'))path=path.slice(0,-1);return path};
 const directories=[...byDirectory.entries()];
 if(status)status.textContent='Lecture des tailles dans '+directories.length+' dossier(s)…';
 for(let index=0;index<directories.length;index++){
  const [directory,group]=directories[index];
  if(status)status.textContent='Lecture du dossier '+(index+1)+' / '+directories.length+' ('+group.length+' film(s))…';
  try{
   const result=await kodiPageSyncRpc('Files.GetDirectory',{directory,media:'video',properties:['size']},90000);
   const entries=Array.isArray(result?.files)?result.files:[];
   const sizes=new Map(entries.filter(entry=>entry?.file).map(entry=>[normalizePath(entry.file),entry]));
   for(const movie of group){
    const entry=sizes.get(normalizePath(movie.file)),size=Number(entry?.size);
    if(entry&&Number.isFinite(size)&&size>0){movie.fileSize=size;updatedCount++}
    else missingCount++;
   }
  }catch(error){missingCount+=group.length}
 }
 if(status)status.textContent=updatedCount+' taille(s) actualisée(s) · '+missingCount+' fichier(s) sans taille (absent(s) du dossier Kodi ou erreur de lecture).';
}
async function kodiPageSyncFetchMovies(){
 const all=[];let start=0,total=Infinity;const pageSize=200;
 while(start<total){
  const result=await kodiPageSyncRpc('VideoLibrary.GetMovies',{properties:['title','originaltitle','year','playcount','uniqueid','imdbnumber','lastplayed','dateadded','file'],limits:{start,end:start+pageSize},sort:{method:'title',order:'ascending'}});
  const movies=result.movies||[],limits=result.limits||{};all.push(...movies);total=Number(limits.total??all.length);
  if(!movies.length)break;start+=movies.length;if(movies.length<pageSize)break;
  const status=document.querySelector('#kodiSyncStatus');if(status)status.textContent='Récupération des films Kodi : '+Math.min(all.length,total)+' / '+total+'…';
 }
 return all;
}
async function kodiPageSyncCurrentMovie(){
 try{
  const players=await kodiPageSyncRpc('Player.GetActivePlayers'),player=Array.isArray(players)?players.find(item=>item.type==='video'):null;
  if(!player)return null;
  const result=await kodiPageSyncRpc('Player.GetItem',{playerid:player.playerid,properties:['title','year','uniqueid','file']});
  const item=result?.item;if(!item||item.type!=='movie')return null;
  const ids=item.uniqueid||{},raw=ids.tmdb??ids.tmdbid??ids.themoviedb,value=raw&&typeof raw==='object'?(raw.value??raw.id):raw,match=String(value??'').match(/^\s*(\d+)\s*$/);
  return {tmdbId:match?match[1]:null,movieId:Number(item.id)||null,file:String(item.file||'')};
 }catch(error){return null}
}
function kodiPageLocalDate(){const now=new Date();return now.getFullYear()+'-'+String(now.getMonth()+1).padStart(2,'0')+'-'+String(now.getDate()).padStart(2,'0')}
async function syncKodiPage(){
 if(kodiPageSyncBusy)return;
 const button=document.querySelector('#kodiPageSync'),status=document.querySelector('#kodiSyncStatus');
 if(button)button.disabled=true;kodiPageSyncBusy=true;
 try{
  const [host,savedPort]=await Promise.all([window.VideothequeDB.getSetting('kodiIp'),window.VideothequeDB.getSetting('kodiPort')]);
  const port=Number(savedPort||9090);
  if(!host)throw new Error('Aucune adresse Kodi enregistrée. Configure-la une fois dans Outils → Comparer avec Kodi.');
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('Le port Kodi enregistré est invalide. Vérifie-le dans Outils.');
  if(status)status.textContent='Connexion à Kodi…';
  await kodiPageSyncConnect(String(host),port);
  if(status)status.textContent='Synchronisation de la bibliothèque Kodi…';
  const [movies,currentPlaying]=await Promise.all([kodiPageSyncFetchMovies(),kodiPageSyncCurrentMovie()]);
  if(status)status.textContent='Récupération des tailles des fichiers vidéo…';
  await kodiPageSyncFetchFileSizes(movies);
  const currentFile=currentPlaying?.file||'',currentDate=currentPlaying?kodiPageLocalDate():null;
  const snapshot={syncedAt:new Date().toISOString(),movies:movies.map(movie=>{
   const ids=movie.uniqueid||{},raw=ids.tmdb??ids.tmdbid??ids.themoviedb,value=raw&&typeof raw==='object'?(raw.value??raw.id):raw,match=String(value??'').match(/^\s*(\d+)\s*$/),tmdbId=match?match[1]:null,movieId=Number(movie.movieid)||null,file=String(movie.file||'');
   const isPlaying=Boolean(currentPlaying&&((currentPlaying.tmdbId&&tmdbId===currentPlaying.tmdbId)||(currentPlaying.movieId&&movieId===currentPlaying.movieId)||(currentFile&&file===currentFile)));
   return {movieId,tmdbId,title:String(movie.title||movie.originaltitle||'Titre inconnu'),year:Number(movie.year)||null,fileSize:Number.isFinite(Number(movie.fileSize))&&Number(movie.fileSize)>0?Number(movie.fileSize):null,playcount:Number(movie.playcount)||0,lastplayed:movie.lastplayed||null,sortDate:isPlaying?currentDate:(movie.lastplayed||null),dateAdded:movie.dateadded||null,fileName:(file.split(/[?#]/,1)[0].split(/[\\\\/]/).pop()||'')};
  }).sort((a,b)=>a.title.localeCompare(b.title,'fr',{sensitivity:'base'}))};
  await window.VideothequeDB.setSetting('kodiMovies',snapshot);
  await loadKodiSnapshot();
  renderKodiMovies();
  const date=document.querySelector('#kodiLastSyncDate');if(date)date.textContent=new Date(snapshot.syncedAt).toLocaleString('fr-FR');
  if(status)status.textContent=snapshot.movies.length+' film(s) synchronisé(s) depuis Kodi.';
 }catch(error){
  if(status){let message=error.message||String(error);if(/Failed to fetch|NetworkError|WebSocket/i.test(message))message+=' Chrome peut bloquer l’accès au réseau local : autorise-le pour ce site.';status.textContent=message;}
 }finally{
  kodiPageSyncDisconnect();kodiPageSyncBusy=false;if(button)button.disabled=false;
 }
}
function renderKodiPage(){
 document.title='Films sur Kodi · Ma vidéothèque';
 const root=$('#kodiPage');
 const date=kodiSnapshotSyncedAt?new Date(kodiSnapshotSyncedAt).toLocaleString('fr-FR'):'';
 kodiPageQuery='';kodiPageSort='lastplayed';kodiPageDirection=-1;
 root.innerHTML='<div class="topbar"><button class="btn alt" id="kodiPageBack" type="button">← Ma vidéothèque</button></div><h1>Films présents sur Kodi</h1><input class="kodi-page-search" id="kodiPageSearch" type="search" placeholder="Rechercher un film…" aria-label="Rechercher dans les films Kodi"><div class="kodi-page-controls"><button class="btn alt kodi-filter-toggle" id="kodiPageFilterToggle" type="button" aria-expanded="false">Filtres</button><select id="kodiPageSort" aria-label="Trier les films Kodi"><option value="dateadded">Date d’ajout</option><option value="title">Titre</option><option value="size">Taille du fichier</option><option value="rating">Note personnelle</option><option value="watched">Date de visionnage</option><option value="playcount">Nombre de lectures Kodi</option><option value="lastplayed">Dernière lecture Kodi</option></select><button class="btn alt sort-direction" id="kodiPageDirection" type="button" aria-label="Tri décroissant">↓</button></div><div class="mute kodi-page-summary"><span>Dernière synchronisation : <span id="kodiLastSyncDate">'+(date?esc(date):'aucune')+'</span></span><button class="kodi-sync-button" id="kodiPageSync" type="button" aria-label="Synchroniser avec Kodi" title="Synchroniser avec Kodi"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5"/><path d="M5.6 9A7 7 0 0 1 18 6l2 6M4 12l2 6a7 7 0 0 0 12.4-3"/></svg></button></div><p class="mute kodi-sync-status" id="kodiSyncStatus" role="status" aria-live="polite"></p><div id="kodiPageFilters" class="kodi-page-filters hide"><div class="kodi-filter-fields"><label>Durée (minutes)<span class="two"><input id="kodiMmin" type="number" min="0" placeholder="min"><input id="kodiMmax" type="number" min="0" placeholder="max"></span></label><label>Genre<select id="kodiGenre"><option value="">Tous</option></select></label></div><label class="kodi-hide-watched-filter"><input id="kodiHideWatched" type="checkbox"><span>Non vus</span></label><label class="kodi-prime-filter"><input id="kodiPrimeFilter" type="checkbox"><span>Prime Video</span></label><p class="mute kodi-prime-status" id="kodiPrimeStatus" role="status" aria-live="polite"></p><button class="btn alt" id="kodiResetFilters" type="button">Réinitialiser les filtres</button></div><p class="mute kodi-page-count" id="kodiPageCount" aria-live="polite"></p><nav class="kodi-pagination" id="kodiPaginationTop" aria-label="Pagination des films Kodi"></nav><div id="kodiGrid"></div><nav class="kodi-pagination" id="kodiPaginationBottom" aria-label="Pagination des films Kodi"></nav><p class="mute kodi-prime-attribution">Données de disponibilité fournies par <a href="https://www.justwatch.com/fr" target="_blank" rel="noopener noreferrer">JustWatch</a> via TMDB.</p>';
 $('#kodiPageBack').onclick=()=>{location.hash=''};
 $('#kodiPageSync').onclick=syncKodiPage;
 $('#kodiPageSearch').addEventListener('input',e=>{kodiPageQuery=e.target.value;kodiPageNumber=1;renderKodiMovies()});
 $('#kodiPageFilterToggle').addEventListener('click',()=>{const hidden=$('#kodiPageFilters').classList.toggle('hide');$('#kodiPageFilterToggle').setAttribute('aria-expanded',String(!hidden))});
 const filterInputs={mmin:'#kodiMmin',mmax:'#kodiMmax',genre:'#kodiGenre'};
 Object.entries(filterInputs).forEach(([key,selector])=>$(selector).addEventListener('input',e=>{kodiPageFilters[key]=e.target.value;kodiPageNumber=1;renderKodiMovies()}));
 $('#kodiResetFilters').addEventListener('click',()=>{kodiPageQuery='';$('#kodiPageSearch').value='';kodiHideWatched=false;$('#kodiHideWatched').checked=false;kodiPageFilters={mmin:'',mmax:'',genre:''};kodiPageNumber=1;Object.values(filterInputs).forEach(selector=>$(selector).value='');renderKodiMovies()});
 $('#kodiPageSort').addEventListener('change',e=>{kodiPageSort=e.target.value;kodiPageNumber=1;renderKodiMovies()});
 $('#kodiHideWatched').addEventListener('change',e=>{kodiHideWatched=e.target.checked;kodiPageNumber=1;renderKodiMovies()});
 $('#kodiPrimeFilter').addEventListener('change',e=>{kodiPrimeFilter=e.target.checked;kodiPageNumber=1;if(kodiPrimeFilter){renderKodiMovies();loadKodiPrimeAvailability()}else{++kodiPrimeRun;kodiPrimeLoading=false;$('#kodiPrimeStatus').textContent='';renderKodiMovies()}});
 $('#kodiPageDirection').addEventListener('click',()=>{kodiPageDirection*=-1;kodiPageNumber=1;$('#kodiPageDirection').textContent=kodiPageDirection===1?'↑':'↓';$('#kodiPageDirection').setAttribute('aria-label',kodiPageDirection===1?'Tri croissant':'Tri décroissant');renderKodiMovies()});
 const changeKodiPage=e=>{const button=e.target.closest('[data-kodi-page]');if(!button||button.disabled)return;kodiPageNumber=Number(button.dataset.kodiPage)||1;renderKodiMovies();$('#kodiGrid').scrollIntoView({behavior:'smooth',block:'start'})};
 $('#kodiPaginationTop').addEventListener('click',changeKodiPage);
 $('#kodiPaginationBottom').addEventListener('click',changeKodiPage);
 kodiHideWatched=false;kodiPrimeFilter=false;kodiPrimeLoading=false;++kodiPrimeRun;kodiPageNumber=1;kodiPageFilters={mmin:'',mmax:'',genre:''};
 const kodiGenres=[...new Set(kodiMoviesSnapshot.flatMap(movie=>{const local=movie.tmdbId?ALL.find(f=>String(f.id).replace(/^t/,'')===String(movie.tmdbId)):null;return local?.g||[]}))].sort((a,b)=>a.localeCompare(b,'fr',{sensitivity:'base'}));
 $('#kodiGenre').innerHTML='<option value="">Tous</option>'+kodiGenres.map(genre=>'<option value="'+esc(genre)+'">'+esc(genre)+'</option>').join('');
 renderKodiMovies();loadAllKodiRuntimeMetadata();
}
let restoringHistoryNavigation=false,routeSequence=0;
if('scrollRestoration' in history)history.scrollRestoration='manual';
window.addEventListener('scroll',()=>{
  history.replaceState({...history.state,vtScrollY:window.scrollY},'',location.href);
},{passive:true});
window.addEventListener('popstate',()=>{restoringHistoryNavigation=true});
function route(){
  const sequence=++routeSequence;
  const m=location.hash.match(/^#film\/([\w-]+?)(?:-[a-z0-9-]+)?$/i),s=location.hash.match(/^#saga\/(\d+)(?:-[a-z0-9-]+)?$/i),isWishlist=location.hash==='#wishlist',isDiscover=location.hash==='#discover'||location.hash.startsWith('#discover?'),isKodi=location.hash==='#kodi',discoverQuery=new URLSearchParams(location.hash.split('?')[1]||''),was=document.body.classList.contains('indetail');
  const fromHistory=restoringHistoryNavigation;
  restoringHistoryNavigation=false;
  let pageTask=null,restoreY=0;
  if(m||s||isWishlist||isDiscover||isKodi){
    if(!was)gridScroll=window.scrollY;
    restoreY=fromHistory?Math.max(0,Number(history.state&&history.state.vtScrollY)||0):0;
    document.body.classList.add('indetail');
    $('#detail').classList.toggle('hide',!(m||s||isWishlist));$('#discover').classList.toggle('hide',!isDiscover);$('#kodiPage').classList.toggle('hide',!isKodi);
    if(m)pageTask=showDetail(m[1]);else if(s)pageTask=showSaga(s[1]);else if(isWishlist)pageTask=showWishlist();else if(isDiscover)pageTask=showDiscover(discoverQuery.get('keyword'),discoverQuery.get('name'));else pageTask=renderKodiPage();
    window.scrollTo(0,0);
  }else{
    document.body.classList.remove('indetail');$('#detail').classList.add('hide');$('#discover').classList.add('hide');$('#kodiPage').classList.add('hide');document.title='Ma vidéothèque';
    restoreY=fromHistory?Math.max(0,Number(history.state&&history.state.vtScrollY)||0):(was?gridScroll:0);
  }
  return Promise.resolve(pageTask).catch(e=>console.error('Erreur de navigation',e)).then(()=>{
    if(sequence!==routeSequence)return;
    window.scrollTo(0,restoreY);
    document.documentElement.classList.remove('app-booting');
  });
}
window.addEventListener('hashchange',route);
window.addEventListener('hashchange',route);
