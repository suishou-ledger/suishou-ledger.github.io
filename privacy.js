/* 隱私說明的圖解。沒有這個檔案時，頁面會直接顯示完整文字 */
(()=>{
 const P=[
  ['你的個人帳會先在你的裝置上鎖，才存到網路。別人看不到。'],
  ['共同帳本和拆帳，只有一起記的人看得到。一樣先上鎖才存。'],
  ['管理者可以決定誰能登入，但看不到任何人的帳。'],
  ['這些人會看到你的 Gmail，其他人看不到。','「建立帳本的人」是指你加入或申請加入的共同帳本、拆帳活動。'],
  ['你的 Google 雲端硬碟裡，只放一把打開個人帳的鑰匙。網站不會讀你的其他檔案。'],
  ['掃描發票的照片，只在你的裝置上處理，不會上傳。','你自己把照片貼給其他 AI 時，就看那個 AI 的規定。'],
  ['刪掉的帳留 7 天，都能救回。想離開，也能自己刪除整個帳號。','你在共同帳本和拆帳裡記過的帳，會留給其他成員。'],
  ['資料庫每週自動備份一次，留最近 4 份。備份也是上鎖的。','沒有廣告，資料也不會賣給別人。']];
 const $=i=>document.getElementById(i),s=$('gs'),n=P.length;let at=0;
 s.setAttribute('aria-label',`隱私圖解，共 ${n} 張，可以左右滑`);
 P.forEach(([t,sub],i)=>{const f=document.createElement('figure'),m=new Image(320,300),c=document.createElement('figcaption');m.alt='';if(i>1)m.loading='lazy';m.src=`guide/pv-${i+1}.svg?v=037374ea`;c.textContent=t;if(sub){const e=document.createElement('small');e.textContent=sub;c.append(e)}f.append(m,c);s.append(f)});
 const draw=()=>{$('gc').textContent=`${at+1} / ${n}`;$('gp').style.visibility=at?'':'hidden';$('gx').textContent=at<n-1?'下一張':'看文字'};
 const go=i=>s.scrollTo({left:i*s.clientWidth,behavior:matchMedia('(prefers-reduced-motion:reduce)').matches?'auto':'smooth'});
 const show=pic=>{$('pic').hidden=!pic;$('txt').hidden=pic;$('bP').setAttribute('aria-pressed',pic);$('bT').setAttribute('aria-pressed',!pic);if(pic)s.scrollLeft=at*s.clientWidth};
 s.addEventListener('scroll',()=>{if(!s.clientWidth)return;const i=Math.round(s.scrollLeft/s.clientWidth);if(i!==at){at=i;draw()}},{passive:true});
 $('gp').onclick=()=>go(Math.max(0,at-1));$('gx').onclick=()=>{if(at<n-1)go(at+1);else{show(false);scrollTo(0,0)}};
 $('bP').onclick=()=>show(true);$('bT').onclick=$('gt').onclick=()=>{show(false);scrollTo(0,0)};
 $('sw').hidden=false;draw();show(true);
})();
