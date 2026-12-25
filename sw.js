/* 只負責顯示通知，不攔截網頁、不存帳 */
self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('push',e=>{let m={};try{m=e.data.json()}catch{}e.waitUntil(self.registration.showNotification(m.title||'隨手記帳',{body:m.body||'打開看看有什麼新消息。',tag:m.tag||'ledger',icon:'icons/icon-192.png',badge:'icons/favicon-48.png',lang:'zh-Hant',data:{go:m.go||''}}))});
self.addEventListener('notificationclick',e=>{e.notification.close();const go=e.notification.data?.go==='users'?'users':'';e.waitUntil((async()=>{
 const l=await self.clients.matchAll({type:'window',includeUncontrolled:true}),c=l.find(x=>new URL(x.url).pathname===new URL('./',self.registration.scope).pathname);
 if(c){if(go)c.postMessage({go});try{await c.focus();return}catch{}}
 await self.clients.openWindow('./'+(go?'?go='+go:''))})())});
