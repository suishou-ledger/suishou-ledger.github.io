// 隨手記帳：有人申請使用時，送通知到管理者的手機（Web Push）
// 只接受資料庫送來的呼叫：x-token 要和資料庫裡的一樣。發通知的私鑰由這裡產生，鎖在資料庫。
const te = new TextEncoder(), S = crypto.subtle, EC = { name: 'ECDH', namedCurve: 'P-256' }, SIGN = { name: 'ECDSA', namedCurve: 'P-256' };
const b64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const ub64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const hkdf = async (salt, ikm, info, n) => new Uint8Array(await S.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, await S.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), n * 8));

const BASE = Deno.env.get('SUPABASE_URL');
const KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || Object.values(JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}'))[0] || '';
const db = async (path, opt = {}) => {
  const r = await fetch(BASE + '/rest/v1/' + path, { ...opt, headers: { apikey: KEY, ...(KEY.startsWith('ey') ? { Authorization: 'Bearer ' + KEY } : {}), 'Content-Type': 'application/json', ...opt.headers } });
  if (!r.ok) throw new Error('db ' + r.status);
  return r.status === 204 || r.headers.get('content-length') === '0' ? null : r.json().catch(() => null);
};

// RFC 8291：用收件裝置的公開鑰匙加密內容，中間的推播服務看不到
async function encrypt(sub, text) {
  const ua = ub64u(sub.p256dh), auth = ub64u(sub.auth), salt = crypto.getRandomValues(new Uint8Array(16)), me = await S.generateKey(EC, true, ['deriveBits']);
  const pub = new Uint8Array(await S.exportKey('raw', me.publicKey)), sh = new Uint8Array(await S.deriveBits({ name: 'ECDH', public: await S.importKey('raw', ua, EC, false, []) }, me.privateKey, 256));
  const ikm = await hkdf(auth, sh, cat(te.encode('WebPush: info\0'), ua, pub), 32);
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16), iv = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const ct = await S.encrypt({ name: 'AES-GCM', iv }, await S.importKey('raw', cek, 'AES-GCM', false, ['encrypt']), cat(te.encode(text), new Uint8Array([2])));
  return cat(salt, new Uint8Array([0, 0, 16, 0, 65]), pub, new Uint8Array(ct));
}
async function vapid(cfg, endpoint) {
  const j = (o) => b64u(te.encode(JSON.stringify(o)));
  const t = j({ typ: 'JWT', alg: 'ES256' }) + '.' + j({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 43200, sub: 'https://suishou-ledger.github.io' });
  const s = await S.sign({ name: 'ECDSA', hash: 'SHA-256' }, await S.importKey('jwk', cfg.prv, SIGN, false, ['sign']), te.encode(t));
  return `vapid t=${t}.${b64u(s)}, k=${cfg.pub}`;
}
async function send(cfg, sub, msg) {
  const r = await fetch(sub.endpoint, { method: 'POST', headers: { Authorization: await vapid(cfg, sub.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high' }, body: await encrypt(sub, JSON.stringify(msg)) });
  await r.body?.cancel();
  if (r.status === 404 || r.status === 410) await db('push_subs?endpoint=eq.' + encodeURIComponent(sub.endpoint), { method: 'DELETE' });
  return r.status;
}

Deno.serve(async (req) => {
  try {
    if (req.method !== 'POST') return new Response('', { status: 405 });
    let [cfg] = await db('push_cfg?select=token,pub,prv');
    if (!cfg || req.headers.get('x-token') !== cfg.token) return new Response('', { status: 403 });
    const m = await req.json();
    if (!cfg.pub) {
      const k = await S.generateKey(SIGN, true, ['sign', 'verify']);
      await db('push_cfg?pub=is.null', { method: 'PATCH', body: JSON.stringify({ pub: b64u(await S.exportKey('raw', k.publicKey)), prv: await S.exportKey('jwk', k.privateKey) }) });
      [cfg] = await db('push_cfg?select=token,pub,prv');
    }
    if (m.t === 'init') return new Response('ok');
    let subs = await db('rpc/push_to', { method: 'POST', body: '{}' });
    if (m.t === 'test') subs = subs.filter((s) => s.endpoint === m.endpoint);
    const msg = m.t === 'test' ? { title: '通知開好了', body: '有人申請使用時，會像這樣通知你。', tag: 'test' }
      : { title: '有人申請使用隨手記帳', body: String(m.email || '').slice(0, 200) + '，點一下去同意或拒絕。', tag: 'ask-' + m.email, go: 'users' };
    const out = await Promise.all(subs.map((s) => send(cfg, s, msg).catch(() => 0)));
    console.log(m.t, 'sent', out.join());
    return new Response(JSON.stringify(out));
  } catch (e) {
    console.error(e.message);
    return new Response('', { status: 500 });
  }
});
