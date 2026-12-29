/* 登入、鑰匙、加密與同步。app.js 只透過 window.claude.use(...) 拿到「已解鎖」的資料，不碰鑰匙。 */
(()=>{
'use strict';
const CFG=window.LEDGER_CONFIG,G=document.getElementById('gate'),SCOPE='https://www.googleapis.com/auth/drive.appdata',te=new TextEncoder(),td=new TextDecoder();
const sb=supabase.createClient(CFG.url,CFG.key,{auth:{flowType:'pkce',detectSessionInUrl:true,persistSession:true,autoRefreshToken:true}});
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
const b64=b=>{const a=new Uint8Array(b);let s='';for(let i=0;i<a.length;i+=0x8000)s+=String.fromCharCode(...a.subarray(i,i+0x8000));return btoa(s)},ub64=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0)),rnd=n=>crypto.getRandomValues(new Uint8Array(n)),hex=b=>[...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,'0')).join('');
const S=crypto.subtle;

/* ---- 加密 ---- */
async function keysOf(raw){
 const h=await S.importKey('raw',raw,'HKDF',false,['deriveKey']),d=(info,alg,use)=>S.deriveKey({name:'HKDF',hash:'SHA-256',salt:new Uint8Array(32),info:te.encode('ledger/v1/'+info)},h,alg,false,use);
 return{enc:await d('enc',{name:'AES-GCM',length:256},['encrypt','decrypt']),mac:await d('mac',{name:'HMAC',hash:'SHA-256',length:256},['sign'])};
}
const chkOf=async(K,uid)=>b64(await S.sign('HMAC',K.mac,te.encode('check|'+uid)));
const idOf=async(K,path)=>hex(await S.sign('HMAC',K.mac,te.encode('path|'+path)));
const seal=async(K,aad,obj)=>{const iv=rnd(12);return{iv:b64(iv),ct:b64(await S.encrypt({name:'AES-GCM',iv,additionalData:te.encode(aad)},K.enc,te.encode(JSON.stringify(obj))))}};
const unseal=async(K,aad,r)=>JSON.parse(td.decode(await S.decrypt({name:'AES-GCM',iv:ub64(r.iv),additionalData:te.encode(aad)},K.enc,ub64(r.ct))));
/* 救援碼：24 個字，120 位元亂數 */
const CH='23456789ABCDEFGHJKLMNPQRSTUVWXYZ',newCode=()=>[...rnd(24)].map(x=>CH[x&31]).join(''),clean=c=>c.toUpperCase().replace(/[^0-9A-Z]/g,'');
const kek=async(code,uid)=>S.deriveKey({name:'HKDF',hash:'SHA-256',salt:te.encode(uid),info:te.encode('ledger/v1/recovery')},await S.importKey('raw',te.encode(code),'HKDF',false,['deriveKey']),{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
async function wrap(raw,code,uid){const iv=rnd(12);return{iv:b64(iv),wrapped:b64(await S.encrypt({name:'AES-GCM',iv},await kek(code,uid),raw))}}
async function unwrap(row,code,uid){return new Uint8Array(await S.decrypt({name:'AES-GCM',iv:ub64(row.iv)},await kek(code,uid),ub64(row.wrapped)))}

/* ---- 這台裝置記住的鑰匙（瀏覽器不讓程式把它讀出來，只能拿來用）---- */
const idb=()=>new Promise((ok,no)=>{const r=indexedDB.open('ledger',1);r.onupgradeneeded=()=>r.result.createObjectStore('k');r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error)});
const kv=async(mode,f)=>{const d=await idb();try{return await new Promise((ok,no)=>{const t=d.transaction('k',mode),q=f(t.objectStore('k'));t.oncomplete=()=>ok(q?.result);t.onerror=t.onabort=()=>no(t.error)})}finally{d.close()}};
const remember=(uid,K)=>kv('readwrite',s=>s.put(K,uid)).catch(()=>{}),recall=uid=>kv('readonly',s=>s.get(uid)).catch(()=>null),forget=()=>kv('readwrite',s=>s.clear()).catch(()=>{});

/* ---- Google 雲端硬碟的隱藏空間：只放鑰匙 ---- */
const DR='https://www.googleapis.com/';
async function drive(tok,path,opt={}){
 let r;for(let n=0;;n++){try{r=await fetch(DR+path,{...opt,headers:{Authorization:'Bearer '+tok,...opt.headers}})}catch(e){if(n>2)throw Object.assign(new Error('drive net'),{drive:0,why:''})}
  if(r&&(r.status<500&&r.status!==429||n>2))break;r=null;await new Promise(q=>setTimeout(q,700*2**n))}
 if(!r.ok){let why='';try{why=JSON.stringify(await r.json())}catch{}throw Object.assign(new Error('drive '+r.status),{drive:r.status,why})}
 return r.json();
}
async function driveKeys(tok,uid){
 const l=await drive(tok,'drive/v3/files?spaces=appDataFolder&pageSize=50&fields=files(id,name)&q='+encodeURIComponent("name='ledger-key.json' and trashed=false")),o=[];
 for(const f of l.files||[]){const j=await drive(tok,`drive/v3/files/${encodeURIComponent(f.id)}?alt=media`).catch(e=>{if(e.drive===404)return null;throw e});if(j?.uid===uid&&typeof j.k==='string')o.push(ub64(j.k))}
 return o;
}
async function driveSave(tok,uid,raw){
 const b='x'+hex(rnd(12)),body=`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({name:'ledger-key.json',parents:['appDataFolder']})}\r\n--${b}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({v:1,uid,k:b64(raw)})}\r\n--${b}--`;
 const f=await drive(tok,'upload/drive/v3/files?uploadType=multipart&fields=id',{method:'POST',headers:{'Content-Type':'multipart/related; boundary='+b},body});
 /* 直接用檔案編號讀回來核對。用清單找的話，剛存的檔案有時還沒出現 */
 const j=await drive(tok,`drive/v3/files/${encodeURIComponent(f.id)}?alt=media`);if(j?.uid!==uid||j.k!==b64(raw))throw new Error('drive verify');
}

/* ---- 畫面 ---- */
const TI=[['食','#F6C9BC'],['衣','#F3CADF'],['住','#FFDF94'],['行','#C3DAF2'],['育','#CFE5B8'],['樂','#D9D2F0']];
const page=(h,p,body)=>{G.innerHTML=`<div class="top ahero"><div class="tiles" aria-hidden="true">${TI.map(([t,c])=>`<span class="seal" style="background:${c}">${t}</span>`).join('')}</div><h1>${h}</h1><p>${p}</p></div>${body?`<section class="card">${body}</section>`:''}`;scrollTo(0,0)};
const g=id=>document.getElementById(id),btn=(id,t,c='go')=>`<button type="button" class="big ${c}" id="${id}">${t}</button>`;
async function google(force){
 const{error}=await sb.auth.signInWithOAuth({provider:'google',options:{redirectTo:location.origin+location.pathname,scopes:SCOPE,queryParams:{prompt:force?'consent select_account':'select_account'}}});
 if(error)askLogin('沒有連上 Google，請再試一次。');
}
const inApp=/\b(Line|FBAN|FBAV|Instagram|MicroMessenger)\b/i.test(navigator.userAgent);
function askLogin(msg){
 page('隨手記帳','用 Google 登入，手機和電腦看到同一本帳。',(msg?`<p class="warn" role="alert" style="margin:0 0 4px">${esc(msg)}</p>`:'')+(inApp?'<p>你正在 LINE 或其他 App 裡開這一頁，Google 不讓人在這裡登入。請按右上角選單，選「用瀏覽器開啟」。</p>':btn('gIn','用 Google 登入')+'<p class="mu" style="margin-top:12px">Google 會問能不能使用「這個 App 自己的資料」，請勾選。那裡只放打開帳本的鑰匙，看不到你的其他檔案。</p>')+'<p class="mu" style="margin-top:12px"><a href="privacy.html">這個網站存了什麼資料</a></p><p class="mu" style="margin-top:12px">請不要用無痕視窗，一關掉就會登出。</p>');
 if(g('gIn'))g('gIn').onclick=()=>{g('gIn').disabled=true;g('gIn').textContent='前往 Google…';google()};
}
const wait=(t='正在打開帳本…')=>page('隨手記帳',t,'');
/* keep：不是使用者自己要登出時，留著這台裝置的鑰匙 */
const leave=async keep=>{await Promise.race([push.off().catch(()=>{}),new Promise(r=>setTimeout(r,3000))]);if(keep!==true)await forget();await sb.auth.signOut({scope:'local'}).catch(()=>{});location.replace(location.pathname)};
function showCode(code,first,full){return new Promise(done=>{
 page('收好你的救援碼','Google 裡的鑰匙不見時，要靠它打開個人帳。',`${full?'<p class="warn" role="alert" style="margin:0 0 14px">你的 Google 雲端硬碟滿了，鑰匙存不進去。還是可以正常記帳，但換手機、換瀏覽器或登出後再登入，都要輸入這組救援碼，請一定要存好。</p>':''}<div class="rc" id="rcT">${esc(code)}</div>${btn('rcC','複製','btn')}<p style="margin-top:14px">請抄下來或存進密碼管理工具，不要傳給別人。鑰匙和救援碼都不見，帳就打不開，管理者也救不回來。</p>${first?`<div class="af"><label for="rcI">輸入最後 4 個字，確認你收好了</label><input id="rcI" maxlength="4" autocomplete="off" autocapitalize="characters" spellcheck="false"></div><p id="rcE" role="alert" style="color:var(--red);font-size:14px;min-height:20px"></p>`:''}${btn('rcK',first?'收好了，開始記帳':'回到帳本')}`);
 g('rcC').onclick=async()=>{try{await navigator.clipboard.writeText(code);g('rcC').textContent='已複製'}catch{g('rcC').textContent='請手動抄下'}};
 g('rcK').onclick=()=>{if(first&&clean(g('rcI').value)!==code.slice(-4)){g('rcE').textContent='和救援碼的最後 4 個字不一樣。';g('rcI').focus();return}done()};
})}
function askCode(row,uid,why){return new Promise(done=>{
 page('輸入救援碼',why,`<div class="af" style="margin-top:0"><label for="rcI">24 個字的救援碼</label><input id="rcI" maxlength="40" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="中間不用空格"></div><p id="rcE" role="alert" style="color:var(--red);font-size:14px;min-height:20px"></p>${btn('rcK','打開帳本')}${btn('rcO','換一個 Google 帳號','btn')}`);
 g('rcO').onclick=leave;
 g('rcK').onclick=async()=>{const c=clean(g('rcI').value);if(c.length!==24){g('rcE').textContent=`救援碼是 24 個字，現在有 ${c.length} 個。`;return}
  g('rcK').disabled=true;try{done({raw:await unwrap(row,c,uid),code:c})}catch{g('rcE').textContent='打不開，請檢查有沒有抄錯。救援碼裡沒有 0、1、I、O。';g('rcK').disabled=false}};
})}
const oops=(t,again=()=>location.reload(),why='')=>new Promise(()=>{page('暫時打不開',esc(t),btn('rt','再試一次')+btn('lo','登出，重新登入','btn')+(why?`<p class="mu" style="margin-top:12px;overflow-wrap:anywhere">一直打不開的話，把這行告訴管理者：<br>${esc(why.slice(0,160))}</p>`:''));g('rt').onclick=again;g('lo').onclick=()=>leave(true)});
const isNet=e=>e?.drive===0||/failed to fetch|load failed|networkerror|network request|timed? ?out/i.test(e?.message||'');
/* 沒網路：不要叫人重新登入，連上就自動繼續 */
function offline(){
 page('還沒連上網路','你還是登入的，連上後會自動打開。',btn('rt','再試一次'));let on=false;
 const go=async()=>{if(on)return;on=true;const r=await sb.auth.getSession().then(x=>x.data.session?sb.rpc('is_allowed'):{error:hasLogin()}).catch(()=>({error:1}));if(!r.error)location.reload();on=false};
 g('rt').onclick=async()=>{const b=g('rt');b.disabled=true;b.textContent='連線中…';await go();b.disabled=false;b.textContent='再試一次'};
 addEventListener('online',go);const t=setInterval(()=>{if(!document.hidden)go()},6000);return()=>{clearInterval(t);removeEventListener('online',go)}
}
const hasLogin=()=>{try{return!!localStorage.getItem(`sb-${new URL(CFG.url).hostname.split('.')[0]}-auth-token`)}catch{return false}};

/* ---- 拿鑰匙 ---- */
const ok=r=>{if(r.error)throw r.error;return r.data};
/* 還沒開通：可以自己申請，管理者同意後會自動進去 */
async function askIn(email){
 const ask=async send=>{const r=await sb.rpc('lg_ask',{p_send:send});return r.error?'err':r.data},m=`<p style="overflow-wrap:anywhere"><b>${esc(email)}</b></p>`,other=btn('lo','換一個 Google 帳號','btn');
 const draw=s=>{if(s==='ok')return location.reload();
  if(s==='ask')page('已送出申請','等管理者 Tim 同意，就能開始記帳。',m+'<p class="mu" style="margin-top:6px">同意後，這一頁會自動打開。你也可以先關掉，晚點再回來。</p>'+btn('rt','看看同意了沒')+other);
  else if(s==='no')page('沒有開通','管理者沒有開通這個帳號。',m+'<p class="mu" style="margin-top:6px">如果你覺得弄錯了，請直接聯絡管理者。</p>'+other);
  else page('還沒有開通','這個網站要管理者同意才能使用。',m+'<p class="mu" style="margin-top:6px">按下申請後，管理者會看到這個 Gmail，同意一次就好。</p>'+(s==='full'||s==='err'?`<p class="warn" role="alert" style="margin-top:10px">${s==='full'?'現在申請的人太多，請晚點再試，或直接聯絡管理者。':'沒有送出，請確認網路後再試一次。'}</p>`:'')+btn('as','申請使用')+other);
  g('lo').onclick=leave;if(g('rt'))g('rt').onclick=()=>location.reload();
  if(g('as'))g('as').onclick=async()=>{g('as').disabled=true;g('as').textContent='送出中…';draw(await ask(true))}};
 const first=await ask(false);draw(first==='err'?'new':first);
 setInterval(async()=>{if(!document.hidden&&(await sb.rpc('is_allowed')).data===true)location.reload()},15000);
 await new Promise(()=>{});
}
async function unlock(ses){
 const uid=ses.user.id,email=ses.user.email||'',um=ses.user.user_metadata||{},name=[...String(um.given_name||um.full_name||um.name||email.split('@')[0]||'我')].slice(0,12).join(''),tok=ses.provider_token;
 if(!ok(await sb.rpc('is_allowed')))await askIn(email);
 let row=ok(await sb.from('vault_keys').select('chk,iv,wrapped').eq('user_id',uid).maybeSingle());
 const good=async raw=>{const K=await keysOf(raw);return await chkOf(K,uid)===row.chk?K:null};
 const local=row&&await recall(uid);if(local&&await chkOf(local,uid)===row.chk)return{uid,email,name,K:local};
 if(!tok){askLogin(row?'這台裝置還沒有鑰匙，請用 Google 再登入一次。':'');await new Promise(()=>{})}
 let have;
 try{have=await driveKeys(tok,uid)}catch(e){
  if(e.drive===401||e.drive===403&&/insufficient|scope/i.test(e.why)){await new Promise(()=>{page('還差一個勾選','剛才沒有勾選「使用這個 App 自己的資料」，所以沒地方放鑰匙。',btn('ag','再登入一次，這次要勾選'));g('ag').onclick=()=>google(true)})}
  if(e.drive===403)await oops('Google 雲端硬碟不讓網站存鑰匙，請通知管理者。',undefined,e.why.replace(/\s+/g,' '));
  throw e;
 }
 if(!row){
  /* 第一次：做鑰匙。先放 Google 再登記；使用者確認收好救援碼才算完成 */
  const old=have.find(k=>k.length===32),raw=old||rnd(32),code=newCode(),K=await keysOf(raw),chk=await chkOf(K,uid);
  /* 雲端硬碟滿了就先不放鑰匙：這台裝置照常用，換裝置時改用救援碼 */
  let full=false;if(!old)try{await driveSave(tok,uid,raw)}catch(e){if(e.drive===403&&/quota/i.test(e.why))full=true;else throw e}
  await showCode(code,true,full);wait();
  const r=await sb.from('vault_keys').insert({chk,...await wrap(raw,code,uid)});
  if(r.error){if(r.error.code!=='23505')throw r.error;await oops('另一台裝置剛剛已經設定好了，請重新打開。剛才那組救援碼不用留。')}
  await remember(uid,K);return{uid,email,name,K,code};
 }
 for(const raw of have){const K=await good(raw);if(K){await remember(uid,K);return{uid,email,name,K}}}
 for(let why='在你的 Google 裡找不到鑰匙，可能被刪掉了。';;why='這組救援碼不是這本帳的。'){
  const{raw,code}=await askCode(row,uid,why),K=await good(raw);if(!K)continue;wait();
  await driveSave(tok,uid,raw).catch(()=>{});await remember(uid,K);return{uid,email,name,K,code};
 }
}

/* ---- 資料：對 app.js 來說和原本的寫法一樣 ---- */
const isO=x=>x&&typeof x==='object'&&!Array.isArray(x);
const merge=(a,b)=>{const o={...a};for(const k of Object.keys(b)){if(k==='__proto__')continue;o[k]=isO(b[k])?merge(isO(o[k])?o[k]:{},b[k]):b[k]}return o};
const fail=e=>{const m=(e?.message||'')+(e?.code||'');return Object.assign(new Error(m),{code:/53400|too many|exceed/i.test(m)?'quota_exceeded':'unavailable'})};
function store({uid,K}){
 const C=new Map,ids=new Map,subs=new Set;let dead=false; /* path → {d,rev,id} */
 const aad=id=>`v1|${uid}|${id}`,read=async r=>{const x=await unseal(K,aad(r.id),r);C.set(x.p,{d:x.d,rev:r.rev,id:r.id});ids.set(r.id,x.p);return x.p};
 const pull=async want=>{for(let i=0;i<want.length;i+=40){const rs=ok(await sb.from('vault').select('id,iv,ct,rev').eq('user_id',uid).in('id',want.slice(i,i+40)));for(const r of rs)if(!(C.get(ids.get(r.id))?.rev>=r.rev))await read(r)}};
 const tell=()=>subs.forEach(f=>{try{f()}catch(e){console.error(e)}});
 let going=null;
 const sync=()=>going??=(async()=>{try{
  const heads=[];for(let i=0;;i+=1000){const r=ok(await sb.from('vault').select('id,rev').eq('user_id',uid).order('id').range(i,i+999));heads.push(...r);if(r.length<1000)break}
  const w=heads.filter(h=>!(C.get(ids.get(h.id))?.rev>=h.rev)).map(h=>h.id);if(w.length){await pull(w);tell()}
 }finally{going=null}})();
 /* 先讀最新、合併、再寫；版本不對就重來，兩台裝置同時記也不會互相蓋掉 */
 async function write(path,patch,whole){
  const id=await idOf(K,path);
  for(let n=0;n<6;n++){
   const cur=C.get(path),d=whole&&!cur?patch:merge(cur?.d||{},patch),box=await seal(K,aad(id),{p:path,d});let r;
   r=cur?await sb.from('vault').update({...box,rev:cur.rev+1}).eq('user_id',uid).eq('id',id).eq('rev',cur.rev).select('rev'):await sb.from('vault').insert({id,...box}).select('rev');
   if(!r.error&&r.data.length){C.set(path,{d,rev:r.data[0].rev,id});ids.set(id,path);tell();return}
   if(r.error&&!['23505','40001'].includes(r.error.code))throw fail(r.error);
   try{await pull([id])}catch(e){throw fail(e)}
   await new Promise(q=>setTimeout(q,60*n+Math.random()*90));
  }
  throw fail({message:'busy'});
 }
 /* 只在還沒有的時候寫入；別台裝置先寫了就用它的 */
 async function init(path,d){const id=await idOf(K,path);if(!C.has(path)){const r=await sb.from('vault').insert({id,...await seal(K,aad(id),{p:path,d})}).select('rev');if(!r.error){C.set(path,{d,rev:1,id});ids.set(id,path)}else if(r.error.code==='23505')await pull([id]);else throw fail(r.error)}return C.get(path).d}
 const snap=p=>{const c=C.get(p);return{id:p.split('/').pop(),exists:!!c,data:()=>c&&structuredClone(c.d),metadata:{fromCache:false}}};
 const listen=(f,err)=>{subs.add(f);queueMicrotask(f);return()=>subs.delete(f)};
 const doc=p=>({get:async()=>snap(p),set:d=>write(p,d,true),update:d=>write(p,d,false),onSnapshot:f=>{let last=-1;return listen(()=>{const r=C.get(p)?.rev||0;if(r!==last){last=r;f(snap(p))}})}});
 const collection=p=>({doc:i=>doc(p+'/'+i),onSnapshot:f=>{let last=null;return listen(()=>{const l=[...C.keys()].filter(k=>k.startsWith(p+'/')).sort(),sig=l.map(k=>k+C.get(k).rev).join();if(sig!==last){last=sig;f({docs:l.map(snap),metadata:{fromCache:false}})}})}});
 return{doc,collection,sync,write,init,peek:p=>C.get(p)?.d,on:f=>{subs.add(f);return()=>subs.delete(f)},all:()=>new Map([...C].map(([k,v])=>[k,structuredClone(v.d)]))};
}

/* 共同帳本：每本一把鑰匙，用每位成員的公開鑰匙各鎖一份。app.js 只拿到解開後的帳。 */
function shared({uid,email,nick},db,b){
 const G=new Map,X=new Map,subs=new Set,EC={name:'ECDH',namedCurve:'P-256'};let inv=[],copies=[],admin=false,asks=0,prv=null,going=null,sig='',live=[],ready=false,last=null,waits=[];
 const str=(x,n)=>typeof x==='string'?x.slice(0,n):'',set=()=>db.peek(b+'settings')||{};
 const rpc=async(n,a)=>{const r=await sb.rpc('lg_'+n,a);if(r.error){const m=r.error.message||'';throw Object.assign(new Error(m),{code:/^(stale|denied|closed|no access)$/.test(m)?m:/too many/.test(m)?'quota_exceeded':'unavailable'})}return r.data};
 const tell=()=>subs.forEach(f=>{try{f()}catch(e){console.error(e)}});

 /* ---- 鑰匙 ---- */
 const wk=async(k,pub,info)=>{const bits=await S.deriveBits({name:'ECDH',public:await S.importKey('raw',ub64(pub),EC,false,[])},k,256);return S.deriveKey({name:'HKDF',hash:'SHA-256',salt:new Uint8Array(32),info:te.encode(info)},await S.importKey('raw',bits,'HKDF',false,['deriveKey']),{name:'AES-GCM',length:256},false,['encrypt','decrypt'])};
 const lock=async(raw,pub,gid,to)=>{const e=await S.generateKey(EC,true,['deriveBits']),p=b64(await S.exportKey('raw',e.publicKey)),iv=rnd(12);return{p,iv:b64(iv),ct:b64(await S.encrypt({name:'AES-GCM',iv},await wk(e.privateKey,pub,`ledger/g1|${gid}|${to}|${p}`),raw))}};
 const open=async(k,gid)=>new Uint8Array(await S.decrypt({name:'AES-GCM',iv:ub64(k.iv)},await wk(prv,k.p,`ledger/g1|${gid}|${uid}|${k.p}`),ub64(k.ct)));
 let myPub='';
 async function start(){
  let d=db.peek(b+'pair');
  if(!d){const e=await S.generateKey(EC,true,['deriveBits']);d=await db.init(b+'pair',{pub:b64(await S.exportKey('raw',e.publicKey)),prv:b64(await S.exportKey('pkcs8',e.privateKey))})}
  prv=await S.importKey('pkcs8',ub64(d.prv),EC,false,['deriveBits']);myPub=d.pub;await rpc('me',{p_pub:d.pub});ready=true;
 }
 const mAad=(g,x)=>`g1|${g}|${x}`,eAad=(g,i)=>`g1|${g}|e|${i}`;
 const cleanM=m=>({n:str(m?.n,12)||'共同帳本',s:str(m?.s,12)||'共',c:Number.isInteger(m?.c)?m.c:3}),cleanN=m=>({n:str(m?.n,12)||'成員',c:Number.isInteger(m?.c)?m.c:3});
 /* 別人寫進來的內容一律先檢查格式，不合的不顯示 */
 const num=x=>typeof x==='number'&&isFinite(x);
 const wire=d=>{if(d.k!=='fund')return d;const{d:on,k,n,c,my,t,...r}=d;return{y:'f',on,...r}};
 const cleanE=d=>{if(isO(d)&&d.y==='f')d={...d,d:d.on,k:'fund'};if(!isO(d)||!/^\d{4}-\d\d-\d\d$/.test(d.d)||!num(d.a))return null;
  const o={d:d.d,t:/^\d\d:\d\d$/.test(d.t)?d.t:'',n:str(d.n,60),a:d.a,c:str(d.c,40),k:d.k==='in'?'in':'out',my:num(d.my)?d.my:null,at:num(d.at)?d.at:0};
  /* 共同基金：存入的一筆，或是由基金付的帳 */
  if(d.k==='fund'){if(!(d.a>0&&d.a<1e10))return null;Object.assign(o,{k:'fund',n:'存入共同基金',c:'',my:0});if(/^[0-9a-f-]{36}$/i.test(d.w||''))o.w=d.w;else if(typeof d.wn==='string'&&d.wn)o.wn=str(d.wn,12);if(typeof d.bn==='string'&&d.bn)o.bn=str(d.bn,12);return o}
  if(d.f===1){o.f=1;o.my=0}
  if(typeof d.iv==='string')o.iv=str(d.iv,20);if(typeof d.bn==='string'&&d.bn)o.bn=str(d.bn,12);
  if(Array.isArray(d.it)){const it=d.it.slice(0,300).filter(x=>isO(x)&&num(x.a)).map(x=>({n:str(x.n,60),a:x.a,c:str(x.c,40),...(x.m?{m:str(x.m,60)}:{})}));if(it.length)o.it=it}return o};

 /* 拆帳活動：名單、採買、已收到的錢 */
 const pid=x=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,40}$/.test(x)&&x!=='me'?x:'';
 const cleanX=m=>{const S=new Set;return{n:str(m?.n,20)||'拆帳活動',d:/^\d{4}-\d\d-\d\d$/.test(m?.d)?m.d:'2026-01-01',at:num(m?.at)?m.at:0,ps:(Array.isArray(m?.ps)?m.ps:[]).slice(0,50).filter(p=>pid(p?.id)&&!S.has(p.id)&&S.add(p.id)).map(p=>({id:p.id,n:str(p.n,12)||'？'}))}};
 const cleanB=d=>{if(!isO(d)||!num(d.a)||d.a<=0||d.a>=1e10)return null;const a=Math.round(d.a*100)/100,at=num(d.at)?d.at:0;
  if(d.y==='p')return pid(d.f)&&pid(d.t)&&d.f!==d.t?{y:'p',f:d.f,t:d.t,a,at}:null;
  const w=Array.isArray(d.w)?[...new Set(d.w.slice(0,50).map(pid).filter(Boolean))]:[];return pid(d.p)?{y:'b',p:d.p,n:str(d.n,30),a,w:w.length?w:null,at}:null};
 const metaC=k=>k==='split'?cleanX:cleanM,rowC=o=>o.split?cleanB:cleanE;

 /* ---- 同步 ---- */
 async function pull(o){for(;;){const l=await rpc('pull',{p_gid:o.id,p_after:o.have});for(const r of l){
   if(r.gone)o.E.set(r.id,{gone:true,rev:r.rev});else{let d=null;try{d=rowC(o)(await unseal(o.K,eAad(o.id,r.id),r))}catch{}o.E.set(r.id,{d,u:r.u,rev:r.rev,del:r.del?Date.parse(r.del):0})}
   o.have=Math.max(o.have,r.seq)}if(l.length<500)return}}
 const sync=()=>going??=(async()=>{try{
  if(!ready)await start();
  const z=await rpc('sync',{p_have:last?.sig||''}),s=z.same?last:last=z,seen=new Set;admin=!!s.admin;asks=s.asks||0;
  waits=s.wait||[];
  for(const g of s.groups){seen.add(g.id);const Z=g.kind==='split'?X:G;let o=Z.get(g.id);if(!o)Z.set(g.id,o={id:g.id,split:g.kind==='split',E:new Map,have:0,N:new Map,names:new Map});
   Object.assign(o,{owner:g.owner,rev:g.rev,arch:g.arch,gone:g.gone?Date.parse(g.gone):0,k:g.k,mem:g.mem,inv:g.inv,code:g.code||null,asks:g.asks||[]});
   if(!o.K&&g.k)try{o.K=await keysOf(await open(g.k,g.id))}catch(e){console.error(e)}
   if(!o.K)continue;
   if(o.mct!==g.ct){const C=metaC(g.kind);try{o.meta=C(await unseal(o.K,mAad(g.id,'meta'),g))}catch{o.meta=C()}o.mct=g.ct}
   for(const m of g.mem)if(m.ct&&o.N.get(m.u)!==m.ct){try{o.names.set(m.u,cleanN(await unseal(o.K,mAad(g.id,m.u),m)))}catch{}o.N.set(m.u,m.ct)}
   if(o.have<g.seq)await pull(o);
   for(const m of g.mem)if(!m.key&&!m.left&&m.pub)try{await rpc('give',{p_gid:g.id,p_uid:m.u,p_k:await lock(await open(g.k,g.id),m.pub,g.id,m.u)});m.key=true}catch(e){console.error(e)}
   const w=cleanN(nick()),h=o.names.get(uid);if(!h||h.n!==w.n||h.c!==w.c)try{const x=await seal(o.K,mAad(g.id,uid),w);await rpc('nick',{p_gid:g.id,p_iv:x.iv,p_ct:x.ct});o.names.set(uid,w);o.N.set(uid,x.ct)}catch(e){console.error(e)}}
  for(const Z of[G,X])for(const k of[...Z.keys()])if(!seen.has(k))Z.delete(k);
  for(const o of X.values())if(o.K&&o.owner===uid&&!o.gone){const old=[...o.E].filter(([,x])=>x.d?.y==='b'&&x.del&&Date.now()-x.del>7*864e5).map(x=>x[0]);if(old.length)await purge(o,old).catch(e=>console.error(e))}
  const look=async x=>{if(!x.k)return null;try{return metaC(x.kind)(await unseal(await keysOf(await open(x.k,x.gid)),mAad(x.gid,'meta'),x))}catch{return null}};
  inv=await Promise.all(s.inv.map(async i=>({gid:i.gid,kind:i.kind==='split'?'split':'book',from:str(i.from,200),meta:await look(i)})));
  copies=await Promise.all(s.copies.map(async c=>({gid:c.gid,k:c.k,until:Date.parse(c.until),meta:await look(c)||cleanM()})));
  const q=JSON.stringify([s,[...G.values(),...X.values()].map(o=>[o.have,!!o.K,[...o.names]]),nick()]);if(q!==sig){sig=q;fresh();tell()}
 }finally{going=null}})();
 /* 剛做完一個動作：如果有同步正在跑，等它跑完再同步一次，才會看到最新的 */
 const resync=async()=>{if(going)await going.catch(()=>{});return sync()};

 /* ---- 給 app.js 看的帳本清單 ---- */
 const nameOf=(o,u)=>o.names.get(u)||cleanN();
 function fresh(){const gp=set().gp||{};live=[...G.values()].map(o=>({id:o.id,g:true,...(o.meta||{n:'共同帳本',s:'共',c:3}),mem:o.mem.filter(m=>m.u!==uid&&!m.left).map(m=>nameOf(o,m.u).n),p:gp[o.id]?.p??100,pf:!!gp[o.id]?.f,o:gp[o.id]?.o,h:!!(o.arch||o.gone||!o.K),own:o.owner===uid,note:!o.K?'（等鑰匙）':o.gone?'（已刪除，7 天內能救回）':o.arch?'（已封存）':''}))}
 const alias=id=>set().moved?.[id]||id;

 /* ---- 帳：把共同帳本的帳混進每個月，存的時候再分回去 ---- */
 const P=b+'ledger/months/';
 const show=(o,id,x)=>({...x.d,...(x.d.w?{wn:nameOf(o,x.d.w).n}:{}),sh:true,b:o.id,by:x.u,...(x.u!==uid?{ot:true,my:0}:{}),...(o.owner===uid?{ow:true}:{}),...(o.arch?{lk:true}:{})});
 function months(){const M=new Map;for(const[p,d]of db.all())if(p.startsWith(P))M.set(p.slice(P.length),{e:{...d.e},x:{...d.x}});
  for(const o of G.values()){if(!o.K||o.gone)continue;for(const[id,x]of o.E){if(!x.d)continue;const m=x.d.d.slice(0,7),t=M.get(m)||M.set(m,{e:{},x:{}}).get(m);if(!x.del){t.e[id]=show(o,id,x);delete t.x[id]}else if(x.u===uid||o.owner===uid){t.x[id]={...show(o,id,x),del:x.del};if(t.e[id])delete t.e[id]}}}
  return M}
 const strip=v=>{const{sh,b:_,by,ot,ow,lk,del,id,sub,whole,...d}=v;return d};
 async function gput(o,ops){
  const L=[...ops];for(let at=0;at<L.length;at+=200)for(let n=0;;n++){
   const rows=[],aft=[];for(const[id,f]of L.slice(at,at+200)){const cur=o.E.get(id),r=f(cur&&!cur.gone?cur:null);if(!r)continue;const d=rowC(o)(r.d);if(!d)throw fail({message:'bad'});rows.push({id,...await seal(o.K,eAad(o.id,id),wire(d)),rev:cur?.rev||0,...(r.del?{del:true}:{})});aft.push([id,{d,u:cur&&!cur.gone?cur.u:uid,rev:(cur?.rev||0)+1,del:r.del?cur?.del||Date.now():0}])}
   if(!rows.length)break;
   try{await rpc('put',{p_gid:o.id,p_rows:rows})}catch(e){if(e.code!=='stale'||n>5)throw e;await pull(o);continue}
   for(const[id,x]of aft)o.E.set(id,x);break}
 }
 async function purge(o,ids){if(!ids.length)return;await rpc('purge',{p_gid:o.id,p_ids:ids});for(const i of ids){const c=o.E.get(i);if(c&&!c.gone&&(c.u===uid||o.owner===uid||Date.now()-c.del>7*864e5))o.E.set(i,{gone:true,rev:c.rev+1})}}
 const where=id=>{for(const o of G.values()){const x=o.E.get(id);if(x?.d)return o}return null};
 async function write(m,patch){
  const pe=db.peek(P+m)||{},per={},ops=new Map,kill=new Map,put=(o,id,f)=>(ops.get(o)||ops.set(o,new Map).get(o)).set(id,f),rm=(o,id)=>(kill.get(o)||kill.set(o,[]).get(o)).push(id),mine=(k,id,v)=>(per[k]??={})[id]=v;
  const e=patch.e||{},x=patch.x||{};
  for(const id of new Set([...Object.keys(e),...Object.keys(x)])){
   const v=e[id],w=x[id],at=where(id),has=k=>pe[k]?.[id];
   if(v){
    const to=v.sh===undefined?at:v.sh&&v.b?G.get(alias(v.b))||null:null;
    if(to&&to.K){const from=has('e')||has('x');
     put(to,id,cur=>{const d=merge(cur?cur.d:from?strip(from):{},strip(v));if(cur&&cur.u!==uid){d.my=cur.d.my;d.f=cur.d.f}if(num(d.my)&&d.my>d.a)d.my=null;return{d}});
     if(has('e'))mine('e',id,null);if(has('x'))mine('x',id,null);if(at&&at!==to)rm(at,id)}
    else{const{by,ot,ow,lk,...c}=v;mine('e',id,at?{...strip(show(at,id,at.E.get(id))),...c}:c);if(id in x&&has('x'))mine('x',id,null);if(at)rm(at,id)}
   }else if(w){if(at){if(at.E.get(id).d.d.slice(0,7)===m)put(at,id,cur=>cur&&{d:cur.d,del:true})}else{mine('e',id,null);const{by,ot,ow,lk,...c}=w;mine('x',id,c)}}
   else{const c=at?.E.get(id);if(c&&c.d.d.slice(0,7)===m&&(id in e?!c.del:!!c.del))rm(at,id);if(id in e&&has('e'))mine('e',id,null);if(id in x&&has('x'))mine('x',id,null)}
  }
  try{
   for(const[o,l]of ops)await gput(o,l);
   if(Object.keys(per).length)await db.write(P+m,per,false);
   for(const[o,l]of kill){const n=l.filter(i=>!o.E.get(i)?.del);if(n.length)await gput(o,new Map(n.map(i=>[i,cur=>cur&&{d:cur.d,del:true}])));await purge(o,l)}
  }finally{tell()}
 }
 /* 原本只有自己用的帳本改成共同的以後，把裡面的帳搬過去 */
 async function tidy(){const mv=set().moved||{};for(const[p,d]of db.all()){if(!p.startsWith(P))continue;const l=Object.entries(d.e||{}).filter(([,v])=>v&&v.sh&&mv[v.b]&&G.get(mv[v.b])?.K&&!G.get(mv[v.b]).arch&&!G.get(mv[v.b]).gone);if(l.length)await write(p.slice(P.length),{e:Object.fromEntries(l)})}}

 /* ---- 給 app.js 的三個入口 ---- */
 const on=f=>{subs.add(f);const u=db.on(f);queueMicrotask(f);return()=>{subs.delete(f);u()}},S1=(id,d)=>({id,exists:true,data:()=>structuredClone(d),metadata:{fromCache:false}});
 const setW=async d=>{if(d.books){const gp={};for(const x of d.books)if(x.g)gp[x.id]={p:x.p,f:x.pf?1:null,...(x.o===undefined?{}:{o:x.o})};d={...d,books:d.books.filter(x=>!x.g).map(({note,...x})=>x),gp}}await db.write(b+'settings',d,false);fresh();tell();if(d.me)resync().catch(()=>{})};
 const settings={get:async()=>S1('settings',set()),set:setW,update:setW,onSnapshot:f=>{let l;return on(()=>{const d=set(),q=JSON.stringify(d)+sig;if(q!==l){l=q;fresh();f(S1('settings',d))}})}};
 const col={doc:m=>({get:async()=>S1(m,{}),set:d=>write(m,d),update:d=>write(m,d)}),onSnapshot:f=>{let l;return on(()=>{const M=[...months()].sort((a,z)=>a[0]<z[0]?-1:1),q=JSON.stringify(M);if(q!==l){l=q;f({docs:M.map(([m,d])=>S1(m,d)),metadata:{fromCache:false}})}})}};

 /* ---- 動作 ---- */
 const get=gid=>{const o=G.get(gid)||X.get(gid);if(!o)throw Object.assign(new Error('denied'),{code:'denied'});return o};
 async function make(meta){const id=crypto.randomUUID(),raw=rnd(32),K=await keysOf(raw),m=await seal(K,mAad(id,'meta'),cleanM(meta)),n=await seal(K,mAad(id,uid),cleanN(nick()));
  await rpc('new',{p_gid:id,p_iv:m.iv,p_ct:m.ct,p_k:await lock(raw,myPub,id,uid),p_miv:n.iv,p_mct:n.ct});return id}
 const act=async(n,a)=>{const r=await rpc(n,a);await resync().catch(()=>{});return r};
 const listOf=(o)=>[...o.E].filter(([,x])=>x.d&&!x.del).map(([id,x])=>({...x.d,...(x.d.w?{wn:nameOf(o,x.d.w).n}:{}),by:x.u,who:x.d.bn||nameOf(o,x.u).n,mine:x.u===uid}));
 /* ---- 拆帳：給 app.js 的樣子和「只有自己用」的活動一樣，自己的編號換成 me ---- */
 const SE=b+'split/events/',mine=()=>db.peek(b+'split/mine')||{},seatOf=(o,u)=>o.mem.find(m=>m.u===u&&!m.left)?.seat||'';
 const xget=gid=>{const o=X.get(gid);if(!o)throw Object.assign(new Error('denied'),{code:'denied'});return o};
 const evOf=o=>{
  const own=o.owner===uid,base={g:true,own,ok:!!o.K,x:!!o.gone,gone:o.gone,code:own&&o.code?{c:o.code.c,until:Date.parse(o.code.until)}:null,asks:o.asks.map(a=>({u:a.u,email:a.email})),inv:o.inv};
  if(!o.K)return{...base,n:'拆帳活動',d:'2026-01-01',at:0,ps:[],it:{},pay:{},rec:null,mem:[]};
  const my=seatOf(o,uid),f=x=>x===my?'me':x,ps=o.meta.ps.map(p=>({id:f(p.id),n:p.n})),it={},pay={},seen=new Set(ps.map(p=>p.id)),need=l=>l.forEach(i=>{if(!seen.has(i)){seen.add(i);ps.push({id:i,n:'已移除的人'})}});
  for(const[id,x]of o.E){if(!x.d||x.del)continue;const{y,...d}=x.d,k={by:x.u,ed:own||x.u===uid,at:d.at};
   if(y==='p'){pay[id]={f:f(d.f),t:f(d.t),a:d.a,...k};need([f(d.f),f(d.t)])}else{it[id]={p:f(d.p),n:d.n,a:d.a,w:d.w&&d.w.map(f),...k};need([f(d.p),...(d.w||[]).map(f)])}}
  return{...base,n:o.meta.n,d:o.meta.d,at:o.meta.at,ps,it,pay,rec:mine()[o.id]||null,seat:ps.some(p=>p.id==='me'),
   mem:o.mem.filter(m=>!m.left).map(m=>({u:m.u,n:nameOf(o,m.u).n,me:m.u===uid,own:m.u===o.owner,seat:m.seat?f(m.seat):'',email:m.email||'',key:m.key}))}};
 const split={
  list:()=>Object.fromEntries([...X.values()].map(o=>[o.id,evOf(o)])),wait:()=>waits,
  /* 自己用的活動變成可以一起記。中途斷線再按一次，會接著做完，不會變成兩場 */
  share:async id=>{const e=db.peek(SE+id);if(!e||e.x&&!e.to)throw fail({message:'gone'});let gid=e.to&&X.has(e.to)?e.to:'';
   if(!gid){const seat='s'+hex(rnd(6)),me=cleanN(nick()).n;gid=crypto.randomUUID();
    const meta=cleanX({n:e.n,d:e.d,at:e.at||Date.now(),ps:e.ps.map(p=>p.id==='me'?{id:seat,n:e.ps.some(q=>q.id!=='me'&&q.n===me)?[...me].slice(0,9).join('')+'(建)':me}:p)}),raw=rnd(32),K=await keysOf(raw),m=await seal(K,mAad(gid,'meta'),meta),n=await seal(K,mAad(gid,uid),cleanN(nick()));
    await db.write(SE+id,{to:gid},false);
    await rpc('split',{p_gid:gid,p_iv:m.iv,p_ct:m.ct,p_k:await lock(raw,myPub,gid,uid),p_miv:n.iv,p_mct:n.ct,p_seat:seat});await resync()}
   const o=xget(gid),my=seatOf(o,uid),f=x=>x==='me'?my:x,ops=new Map,add=(i,d)=>ops.set(i,cur=>cur?null:{d});
   for(const[i,x]of Object.entries(e.it||{}))if(x)add(i,{y:'b',p:f(x.p),n:x.n,a:x.a,w:x.w&&x.w.map(f),at:x.at});
   for(const[i,x]of Object.entries(e.pay||{}))if(x)add(i,{y:'p',f:f(x.f),t:f(x.t),a:x.a,at:x.at});
   if(ops.size)await gput(o,ops);if(e.rec)await db.write(b+'split/mine',{[gid]:e.rec},false);await db.write(SE+id,{x:true},false);await resync().catch(()=>{});tell();return gid},
  write:async(gid,p)=>{const o=xget(gid),my=seatOf(o,uid),f=x=>x==='me'?my:x,ops=new Map;
   if('x'in p)return act('state',{p_gid:gid,p_to:p.x?'gone':'back'});
   if('rec'in p)await db.write(b+'split/mine',{[gid]:p.rec},false);
   if(p.ps||p.n||p.d)for(let n=0;;n++){const m=cleanX({...o.meta,...(p.n?{n:p.n}:{}),...(p.d?{d:p.d}:{}),...(p.ps?{ps:p.ps.map(q=>q.id==='me'?{id:my,n:o.meta.ps.find(z=>z.id===my)?.n}:q)}:{})}),x=await seal(o.K,mAad(gid,'meta'),m);
    try{await rpc('edit',{p_gid:gid,p_iv:x.iv,p_ct:x.ct,p_rev:o.rev});break}catch(e){if(e.code!=='stale'||n>2)throw e;await resync()}}
   for(const[k,y]of[['it','b'],['pay','p']])for(const[i,x]of Object.entries(p[k]||{}))ops.set(i,x===null?cur=>cur&&{d:cur.d,del:true}:y==='p'?cur=>cur&&!cur.del?null:{d:{y,f:f(x.f),t:f(x.t),a:x.a,at:x.at}}:()=>({d:{y,p:f(x.p),n:x.n,a:x.a,w:x.w&&x.w.map(f),at:x.at}}));
   if(ops.size)await gput(o,ops);tell();if(p.ps||p.n||p.d)await resync().catch(()=>{})},
  /* 兩個人同時按「確認收到」時，編號會一樣，所以只會記一次 */
  payId:(gid,f,t)=>{const o=xget(gid),my=seatOf(o,uid),q=x=>x==='me'?my:x,a=q(f),c=q(t);let n=0;for(const x of o.E.values())if(x.d?.y==='p'&&x.d.f===a&&x.d.t===c)n++;let h=2166136261,z=5381;for(const ch of`${a}|${c}|${n}`){h=Math.imul(h^ch.charCodeAt(0),16777619)>>>0;z=Math.imul(z,33)+ch.charCodeAt(0)>>>0}return'y'+h.toString(36)+z.toString(36)},
  code:(gid,on)=>act('code',{p_gid:gid,p_on:on}),join:c=>act('join',{p_code:c}),unask:gid=>act('unask',{p_gid:gid}),seat:(gid,i)=>act('seat',{p_gid:gid,p_seat:i}),
  let:async(gid,u,yes)=>{const o=xget(gid),a=o.asks.find(q=>q.u===u);if(!a)throw Object.assign(new Error('denied'),{code:'denied'});return act('let',{p_gid:gid,p_uid:u,p_k:yes?await lock(await open(o.k,gid),a.pub,gid,u):null,p_yes:yes})}
 };
 const api={
  books:()=>live,alias,uid,inv:()=>inv,copies:()=>copies,admin:()=>admin,asks:()=>asks,ready:()=>ready,
  who:(gid,u)=>{const o=G.get(gid);return o?nameOf(o,u).n:'成員'},many:gid=>(G.get(gid)?.mem.length||0)>1,
  info:gid=>{const o=G.get(gid);return o&&{id:gid,meta:o.meta,own:o.owner===uid,ok:!!o.K,arch:o.arch,gone:o.gone,inv:o.inv,mem:o.mem.filter(m=>!m.left).map(m=>({u:m.u,...nameOf(o,m.u),me:m.u===uid,own:m.u===o.owner,email:m.email||'',at:m.at,key:m.key}))}},
  upgrade:async(x,rest)=>{const id=await make(x),s=set();await db.write(b+'settings',{books:rest.filter(q=>!q.g).map(({note,...q})=>q),moved:{[x.id]:id},gp:{[id]:{p:x.p,o:x.o!==false,...(x.pf?{f:1}:{})}},...((s.book||'home')===x.id?{book:id}:{})},false);await resync();await tidy();return id},
  invite:async(gid,mail,ask)=>{const o=get(gid),r=await rpc('invite',{p_gid:gid,p_email:mail,p_ask:!!ask});if(r.s==='ok'&&r.pub)await rpc('invite_key',{p_gid:gid,p_email:mail,p_k:await lock(await open(o.k,gid),r.pub,gid,r.uid)});await resync().catch(()=>{});return r.s},
  uninvite:(gid,mail)=>act('uninvite',{p_gid:gid,p_email:mail}),
  answer:async(gid,yes)=>{const sp=inv.find(i=>i.gid===gid)?.kind==='split';await act('answer',{p_gid:gid,p_yes:yes});if(yes&&!sp){const own=[...db.all()].some(([p,d])=>p.startsWith(P)&&Object.values(d.e||{}).some(v=>v?.sh));await setW({book:gid,...(!set().books&&!own?{books:[]}:{})})}},
  leave:(gid,u)=>act('leave',{p_gid:gid,p_uid:u}),owner:(gid,u)=>act('owner',{p_gid:gid,p_uid:u}),state:(gid,to)=>act('state',{p_gid:gid,p_to:to}),
  rename:async(gid,m)=>{const o=get(gid),n=cleanM(m);if(JSON.stringify(n)===JSON.stringify(o.meta))return;const x=await seal(o.K,mAad(gid,'meta'),n);await act('edit',{p_gid:gid,p_iv:x.iv,p_ct:x.ct,p_rev:o.rev})},
  log:async gid=>{const o=get(gid),l=await rpc('log',{p_gid:gid}),un=async(r,i,c)=>{if(!r[c])return null;try{return r.eid?cleanE(await unseal(o.K,eAad(gid,r.eid),{iv:r[i],ct:r[c]})):cleanM(await unseal(o.K,mAad(gid,'meta'),{iv:r[i],ct:r[c]}))}catch{return null}};
   return Promise.all(l.map(async r=>({at:Date.parse(r.at),kind:r.kind,by:nameOf(o,r.actor).n,who:r.who?nameOf(o,r.who).n:'',now:await un(r,'iv','ct'),old:await un(r,'oiv','oct')})))},
  list:gid=>listOf(get(gid)),
  copy:async gid=>{const c=copies.find(x=>x.gid===gid),K=await keysOf(await open(c.k,gid)),d=await rpc('copy',{p_gid:gid}),N=new Map,out=[];for(const m of d.m)if(m.ct)try{N.set(m.u,cleanN(await unseal(K,mAad(gid,m.u),m)).n)}catch{}
   for(const e of d.e)try{const x=cleanE(await unseal(K,eAad(gid,e.id),e));if(x)out.push({...x,...(x.w?{wn:N.get(x.w)||'成員'}:{}),by:e.u,who:x.bn||N.get(e.u)||'成員',mine:e.u===uid})}catch{}return out},
  copyDrop:gid=>act('copy_drop',{p_gid:gid}),
  /* 存成新的帳本：別人記的保留名字，不算進自己的支出 */
  adopt:async(l,meta)=>{const id=await make(meta);await resync();const o=get(id);await gput(o,new Map(l.map(({by,who,mine,w,...d})=>['c'+hex(rnd(10)),()=>({d:mine?d:{...d,my:0,bn:who,...(d.k==='fund'?{wn:d.wn||who}:{})}})])));tell();return id},
  health:()=>rpc('health'),backup:()=>rpc('backup'),bye:go=>rpc('bye',{p_go:go}),
  backupGet:async(id,say)=>{const out=[];for(let at=0;;){const l=await rpc('backup_get',{p_bid:id,p_after:at});if(!l.length)return out;out.push(...l.map(x=>[x.t,x.r]));at=l[l.length-1].i;say?.(out.length)}},
  users:()=>rpc('users'),user:async(m,to)=>{await rpc('user',{p_email:m,p_to:to});await resync().catch(()=>{})},
  split,tidy,sync:resync,on:f=>{subs.add(f)}
 };
 return{sync,settings,col,api,fresh};
}
/* 通知：只有管理者用得到。網站沒開也能收到 */
const push={
 can:()=>'serviceWorker'in navigator&&'PushManager'in window&&'Notification'in window,
 ios:()=>/iPad|iPhone|iPod/.test(navigator.userAgent)||/Mac/.test(navigator.userAgent)&&navigator.maxTouchPoints>1,
 reg:()=>navigator.serviceWorker.register('sw.js').then(()=>navigator.serviceWorker.ready),
 rpc:async(n,a)=>ok(await sb.rpc('lg_push_'+n,a)),
 key:'',
 async getKey(){for(let i=0;i<12&&!this.key;i++){this.key=await this.rpc('key')||'';if(!this.key)await new Promise(r=>setTimeout(r,1500))}if(!this.key)throw new Error('no key');return this.key},
 async save(s){const j=s.toJSON();await this.rpc('on',{p_endpoint:s.endpoint,p_p256dh:j.keys.p256dh,p_auth:j.keys.auth})},
 async state(){
  if(!this.can())return this.ios()&&!navigator.standalone?'home':'none';
  if(Notification.permission==='denied')return'denied';
  const s=await(await this.reg()).pushManager.getSubscription();
  if(s&&Notification.permission==='granted'){await this.save(s);return'on'}return'off'},
 async on(){ /* 要在按下按鈕的當下就問，不然 iPhone 不會跳出詢問 */
  if(await Notification.requestPermission()!=='granted')return Notification.permission==='denied'?'denied':'off';
  const k=await this.getKey(),r=await this.reg(),b=Uint8Array.from(atob(k.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
  let s;try{s=await r.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:b})}catch(e){if(e.name!=='InvalidStateError')throw e;await(await r.pushManager.getSubscription())?.unsubscribe();s=await r.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:b})}
  await this.save(s);await this.rpc('test',{p_endpoint:s.endpoint});return'on'},
 sub:async()=>push.can()?(await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription():null,
 async off(){const s=await this.sub();if(s){await this.rpc('off',{p_endpoint:s.endpoint});await s.unsubscribe()}return'off'},
 async test(){const s=await this.sub();if(!s)throw new Error('no sub');await this.rpc('test',{p_endpoint:s.endpoint})}
};
/* ---- 備份與匯入（同一種檔案）---- */
const MON=/^\d{4}-(0[1-9]|1[0-2])$/;
const base=uid=>'data/users/'+uid+'/';
function backup(db,uid){const o={app:'ledger',v:1,at:new Date().toISOString(),settings:{},months:{},splits:{}},b=base(uid);for(const[k,d]of db.all()){const r=k.slice(b.length);if(r==='settings')o.settings=d;else if(r.startsWith('ledger/months/'))o.months[r.slice(14)]=d;else if(r.startsWith('split/events/'))o.splits[r.slice(13)]=d}return o}
const tally=ms=>Object.entries(ms).sort().map(([m,x])=>{const l=Object.values(x.e||{}).filter(Boolean),s=k=>Math.round(l.filter(e=>e.k===k).reduce((a,e)=>a+e.a,0)*100)/100;return{m,n:l.length,out:s('out'),in:s('in')}});
async function restore(db,uid,o){
 if(o?.app!=='ledger'||o.v!==1||!isO(o.months))throw new Error('這不是隨手記帳的備份檔。');
 const b=base(uid);if(Object.keys(o.months).some(m=>!MON.test(m)))throw new Error('備份檔裡的月份不對。');
 for(const[m,d]of Object.entries(o.months))await db.write(b+'ledger/months/'+m,d,true);
 for(const[i,d]of Object.entries(o.splits||{}))if(/^[\w-]{1,40}$/.test(i))await db.write(b+'split/events/'+i,d,true);
 if(isO(o.settings)&&Object.keys(o.settings).length)await db.write(b+'settings',o.settings,true);
 const now=Object.fromEntries(Object.entries(backup(db,uid).months).filter(([m])=>m in o.months));
 return{want:tally(o.months),got:tally(now)};
}

/* ---- 開始 ---- */
const script=src=>new Promise((y,n)=>{const e=document.createElement('script');e.src=src;e.onload=y;e.onerror=()=>n(new Error('load '+src));document.body.append(e)});
async function boot(){
 const url=new URL(location.href),back=url.searchParams.get('error_description')||url.searchParams.get('error');
 const had=hasLogin()&&!url.searchParams.get('code');let slow=null,stop=null;
 if(had){wait();slow=setTimeout(()=>{stop=offline()},5000)}
 const{data:{session}}=await sb.auth.getSession();clearTimeout(slow);
 if(!session&&hasLogin()){if(!stop)offline();return}
 stop?.();
 const go=url.searchParams.get('go')==='users'?'users':'';
 if(url.search)history.replaceState(null,'',url.pathname);
 if(!session){let bye='';try{if(sessionStorage.getItem('ledger-bye')){sessionStorage.removeItem('ledger-bye');bye='你的帳號和個人的帳都已經刪除。想再使用的話，登入後要重新申請。'}}catch{}return askLogin(back?'沒有完成登入，請再試一次。':bye)}
 wait();
 const me=await unlock(session),db=store(me),b=base(me.uid);wait();await db.sync();
 const sh=shared({uid:me.uid,email:me.email,nick:()=>({n:me.name,c:3,...(db.peek(b+'settings')?.me||{})})},db,b);
 if(me.code)await db.write(b+'recovery',{code:me.code},false);
 sh.fresh();await sh.sync().then(()=>sh.api.tidy()).catch(e=>console.error(e));
 const again=()=>{if(!document.hidden){db.sync().catch(()=>{});sh.sync().catch(e=>{if(e.code==='no access')location.reload()})}};document.addEventListener('visibilitychange',again);addEventListener('online',again);setInterval(again,30000);
 sb.auth.onAuthStateChange(ev=>{if(ev==='SIGNED_OUT')location.replace(location.pathname)});
 const save=({filename,data})=>{const a=document.createElement('a');a.href=URL.createObjectURL(data);a.download=filename;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),6e4);return Promise.resolve()};
 const caps={db:{doc:p=>p===b+'settings'?sh.settings:db.doc(p),collection:p=>p===b+'ledger/months'?sh.col:db.collection(p)},user:{id:async()=>me.uid},downloads:{save}};
 window.claude={use:async n=>caps[n]||null};
 window.cloud={...sh.api,byeDone:async()=>{try{sessionStorage.setItem('ledger-bye','1')}catch{}await leave()},go,push,email:me.email,name:me.name,signOut:leave,file:()=>backup(db,me.uid),restore:async o=>{const r=await restore(db,me.uid,o);await sh.api.tidy().catch(()=>{});return r},
  code:async()=>{const c=db.all().get(b+'recovery')?.code;if(!c)return false;document.body.classList.add('locked');G.hidden=false;await showCode(c,false);G.hidden=true;G.innerHTML='';document.body.classList.remove('locked');return true}};
 navigator.storage?.persist?.().catch(()=>{});
 await script('app.js?v=4672f49987');G.hidden=true;G.innerHTML='';document.body.classList.remove('locked');
}
boot().catch(e=>{console.error(e);if(isNet(e))return offline();oops('沒有連上帳本，請確認網路後再試一次。',undefined,`${e?.message||e}${e?.code?' '+e.code:''}${e?.why?' '+(/"(?:reason|status)":"(\w+)"/.exec(e.why)?.[1]||''):''}`)});
})();
