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
const CH='23456789ABCDEFGHJKLMNPQRSTUVWXYZ',newCode=()=>[...rnd(24)].map(x=>CH[x&31]).join(''),pretty=c=>c.match(/.{4}/g).join('-'),clean=c=>c.toUpperCase().replace(/[^0-9A-Z]/g,'');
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
 const r=await fetch(DR+path,{...opt,headers:{Authorization:'Bearer '+tok,...opt.headers}});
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
 await drive(tok,'upload/drive/v3/files?uploadType=multipart&fields=id',{method:'POST',headers:{'Content-Type':'multipart/related; boundary='+b},body});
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
 page('隨手記帳','用 Google 登入，手機和電腦看到同一本帳。',(msg?`<p class="warn" role="alert" style="margin:0 0 4px">${esc(msg)}</p>`:'')+(inApp?'<p>你正在 LINE 或其他 App 裡開這一頁，Google 不讓人在這裡登入。請按右上角選單，選「用瀏覽器開啟」。</p>':btn('gIn','用 Google 登入')+'<p class="mu" style="margin-top:12px">Google 會問能不能使用「這個 App 自己的資料」，請勾選。那裡只放打開帳本的鑰匙，看不到你的其他檔案。</p>'));
 if(g('gIn'))g('gIn').onclick=()=>{g('gIn').disabled=true;g('gIn').textContent='前往 Google…';google()};
}
const wait=(t='正在打開帳本…')=>page('隨手記帳',t,'');
const leave=async()=>{await forget();await sb.auth.signOut({scope:'local'}).catch(()=>{});location.replace(location.pathname)};
function showCode(code,first){return new Promise(done=>{
 page('收好你的救援碼','Google 裡的鑰匙不見時，要靠它打開個人帳。',`<div class="rc" id="rcT">${pretty(code).split('-').map(x=>`<span>${x}</span>`).join('')}</div>${btn('rcC','複製','btn')}<p style="margin-top:14px">請抄下來或存進密碼管理工具，不要傳給別人。鑰匙和救援碼都不見，帳就打不開，管理者也救不回來。</p>${first?`<div class="af"><label for="rcI">輸入最後 4 個字，確認你收好了</label><input id="rcI" maxlength="4" autocomplete="off" autocapitalize="characters" spellcheck="false"></div><p id="rcE" role="alert" style="color:var(--red);font-size:14px;min-height:20px"></p>`:''}${btn('rcK',first?'收好了，開始記帳':'回到帳本')}`);
 g('rcC').onclick=async()=>{try{await navigator.clipboard.writeText(pretty(code));g('rcC').textContent='已複製'}catch{g('rcC').textContent='請手動抄下'}};
 g('rcK').onclick=()=>{if(first&&clean(g('rcI').value)!==code.slice(-4)){g('rcE').textContent='和救援碼的最後 4 個字不一樣。';g('rcI').focus();return}done()};
})}
function askCode(row,uid,why){return new Promise(done=>{
 page('輸入救援碼',why,`<div class="af" style="margin-top:0"><label for="rcI">24 個字的救援碼</label><input id="rcI" maxlength="40" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-…"></div><p id="rcE" role="alert" style="color:var(--red);font-size:14px;min-height:20px"></p>${btn('rcK','打開帳本')}${btn('rcO','換一個 Google 帳號','btn')}`);
 g('rcO').onclick=leave;
 g('rcK').onclick=async()=>{const c=clean(g('rcI').value);if(c.length!==24){g('rcE').textContent=`救援碼是 24 個字，現在有 ${c.length} 個。`;return}
  g('rcK').disabled=true;try{done({raw:await unwrap(row,c,uid),code:c})}catch{g('rcE').textContent='打不開，請檢查有沒有抄錯。救援碼裡沒有 0、1、I、O。';g('rcK').disabled=false}};
})}
const oops=(t,again=()=>location.reload())=>new Promise(()=>{page('暫時打不開',esc(t),btn('rt','再試一次')+btn('lo','登出','btn'));g('rt').onclick=again;g('lo').onclick=leave});

/* ---- 拿鑰匙 ---- */
const ok=r=>{if(r.error)throw r.error;return r.data};
async function unlock(ses){
 const uid=ses.user.id,email=ses.user.email||'',tok=ses.provider_token;
 if(!ok(await sb.rpc('is_allowed'))){await new Promise(()=>{page('還沒有受邀',`${esc(email)} 不在邀請名單裡。請把這個信箱告訴邀請你的人。`,btn('lo','換一個 Google 帳號'));g('lo').onclick=leave})}
 let row=ok(await sb.from('vault_keys').select('chk,iv,wrapped').eq('user_id',uid).maybeSingle());
 const good=async raw=>{const K=await keysOf(raw);return await chkOf(K,uid)===row.chk?K:null};
 const local=row&&await recall(uid);if(local&&await chkOf(local,uid)===row.chk)return{uid,email,K:local};
 if(!tok){askLogin(row?'這台裝置還沒有鑰匙，請用 Google 再登入一次。':'');await new Promise(()=>{})}
 let have;
 try{have=await driveKeys(tok,uid)}catch(e){
  if(e.drive===401||e.drive===403&&/insufficient|scope/i.test(e.why)){await new Promise(()=>{page('還差一個勾選','剛才沒有勾選「使用這個 App 自己的資料」，所以沒地方放鑰匙。',btn('ag','再登入一次，這次要勾選'));g('ag').onclick=()=>google(true)})}
  if(e.drive===403)await oops('Google 雲端硬碟的功能還沒有開啟，請通知管理者。');
  throw e;
 }
 if(!row){
  /* 第一次：做鑰匙。先放 Google 再登記；使用者確認收好救援碼才算完成 */
  const raw=rnd(32),code=newCode(),K=await keysOf(raw),chk=await chkOf(K,uid);
  await driveSave(tok,uid,raw);if(!(await driveKeys(tok,uid)).some(k=>b64(k)===b64(raw)))throw new Error('drive verify');
  await showCode(code,true);wait();
  const r=await sb.from('vault_keys').insert({chk,...await wrap(raw,code,uid)});
  if(r.error){if(r.error.code!=='23505')throw r.error;await oops('另一台裝置剛剛已經設定好了，請重新打開。剛才那組救援碼不用留。')}
  await remember(uid,K);return{uid,email,K,code};
 }
 for(const raw of have){const K=await good(raw);if(K){await remember(uid,K);return{uid,email,K}}}
 for(let why='在你的 Google 裡找不到鑰匙，可能被刪掉了。';;why='這組救援碼不是這本帳的。'){
  const{raw,code}=await askCode(row,uid,why),K=await good(raw);if(!K)continue;wait();
  await driveSave(tok,uid,raw).catch(()=>{});await remember(uid,K);return{uid,email,K,code};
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
 const snap=p=>{const c=C.get(p);return{id:p.split('/').pop(),exists:!!c,data:()=>c&&structuredClone(c.d),metadata:{fromCache:false}}};
 const listen=(f,err)=>{subs.add(f);queueMicrotask(f);return()=>subs.delete(f)};
 const doc=p=>({get:async()=>snap(p),set:d=>write(p,d,true),update:d=>write(p,d,false),onSnapshot:f=>{let last=-1;return listen(()=>{const r=C.get(p)?.rev||0;if(r!==last){last=r;f(snap(p))}})}});
 const collection=p=>({doc:i=>doc(p+'/'+i),onSnapshot:f=>{let last=null;return listen(()=>{const l=[...C.keys()].filter(k=>k.startsWith(p+'/')).sort(),sig=l.map(k=>k+C.get(k).rev).join();if(sig!==last){last=sig;f({docs:l.map(snap),metadata:{fromCache:false}})}})}});
 return{doc,collection,sync,write,all:()=>new Map([...C].map(([k,v])=>[k,structuredClone(v.d)]))};
}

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
 const{data:{session}}=await sb.auth.getSession();
 if(url.search)history.replaceState(null,'',url.pathname);
 if(!session)return askLogin(back?'沒有完成登入，請再試一次。':'');
 wait();
 const me=await unlock(session),db=store(me),b=base(me.uid);wait();await db.sync();
 if(me.code)await db.write(b+'recovery',{code:me.code},false);
 const again=()=>{if(!document.hidden)db.sync().catch(()=>{})};document.addEventListener('visibilitychange',again);addEventListener('online',again);setInterval(again,30000);
 sb.auth.onAuthStateChange(ev=>{if(ev==='SIGNED_OUT')forget().then(()=>location.replace(location.pathname))});
 const save=({filename,data})=>{const a=document.createElement('a');a.href=URL.createObjectURL(data);a.download=filename;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),6e4);return Promise.resolve()};
 const caps={db:{doc:db.doc,collection:db.collection},user:{id:async()=>me.uid},downloads:{save}};
 window.claude={use:async n=>caps[n]||null};
 window.cloud={email:me.email,signOut:leave,backup:()=>backup(db,me.uid),restore:o=>restore(db,me.uid,o),
  code:async()=>{const c=db.all().get(b+'recovery')?.code;if(!c)return false;document.body.classList.add('locked');G.hidden=false;await showCode(c,false);G.hidden=true;G.innerHTML='';document.body.classList.remove('locked');return true}};
 await script('app.js');G.hidden=true;G.innerHTML='';document.body.classList.remove('locked');
}
boot().catch(e=>{console.error(e);oops('沒有連上帳本，請確認網路後再試一次。')});
})();
