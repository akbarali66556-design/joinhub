// JoinHub — multi-client Meta ads → landing → Telegram join tracker.
// Sirf REAL channel joins Meta ko (Conversions API) bheje jate hain, taaki Meta
// real joins ke liye optimize kare. Har client ka apna pixel + token + channel.
// Zero dependencies: Node.js 18+ chahiye.
'use strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadEnv(path.join(__dirname, '.env'));

const CFG = {
  port: Number(process.env.PORT || 3000),
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/$/, ''),
  adminKey: process.env.ADMIN_PASSWORD || process.env.DASHBOARD_KEY || 'change-me-123',
  tgToken: process.env.TELEGRAM_BOT_TOKEN || '',
  linkTtlMin: Number(process.env.INVITE_LINK_TTL_MINUTES || 120),
  autoApprove: (process.env.AUTO_APPROVE || 'true') === 'true',
  welcome: process.env.WELCOME_MESSAGE || '',
  metaVersion: process.env.META_API_VERSION || 'v23.0',
  // ---- Agency branding (landing page footer) ----
  agencyName: process.env.AGENCY_NAME || 'King Ads Agency',   // "Ad setup by ..."
  agencyBrand: process.env.AGENCY_BRAND || 'King',            // "Made with ..."
  agencyTg: process.env.AGENCY_TELEGRAM || 'https://t.me/+AaudMs8NJT43OTk1', // aapki agency ka Telegram channel link
  autoRedirectSec: Number(process.env.AUTO_REDIRECT_SEC ?? 3), // landing khulne ke itne sec baad channel apne aap khul jaye (0 = off)
};
const DEMO = !CFG.tgToken;

// ---------- Licensing (resale lock + remote kill-switch) ----------
// NOTE: Ye do BAKED constants sirf "buyer build" me true/URL set hote hain (phir file obfuscate ki jaati hai).
// Aapka apna master (kingadds.tech) in dono ko default (false / '') rakhta hai -> is par kabhi lock nahi lagta,
// aur yahi instance license authority (keys manage) ban jaata hai. ENV sirf license ON kar sakta hai, OFF nahi.
const BAKED_REQUIRE_LICENSE = false;         // buyer build me: true
const BAKED_LICENSE_SERVER  = '';            // buyer build me: 'https://kingadds.tech'
const REQUIRE_LICENSE = BAKED_REQUIRE_LICENSE || process.env.REQUIRE_LICENSE === 'true';
const LICENSE_SERVER  = (BAKED_LICENSE_SERVER || process.env.LICENSE_SERVER || '').replace(/\/$/, '');
const LICENSE_KEY     = (process.env.LICENSE_KEY || '').trim();
const IS_BUYER_COPY   = REQUIRE_LICENSE && !!LICENSE_SERVER;  // ye copy license-check karegi
const LIC_GRACE_MS    = 7 * 24 * 3600e3;     // license server down ho to last-OK ke baad itni der chalti rahe
const LIC_BOOT_GRACE  = 24 * 3600e3;         // pehli baar kabhi connect na hua ho to itni der chhoot

const ROOT = __dirname;                      // sab files flat root me (landing1..6.html, dashboard.html)
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
// Optional free persistent DB (Upstash Redis REST) — taaki Render sleep/redeploy par data na jaye
const UP_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, '');
const UP_TOK = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const useUpstash = !!(UP_URL && UP_TOK);
async function upstash(cmd) {
  const r = await fetch(UP_URL, { method: 'POST', headers: { Authorization: `Bearer ${UP_TOK}`, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  const j = await r.json(); if (j.error) throw new Error(j.error); return j.result;
}
async function loadDbRemote() { try { const v = await upstash(['GET', 'joinhub_db']); if (v) { db = { ...db, ...JSON.parse(v) }; console.log('  DB: Upstash se load hua'); } } catch (e) { console.error('upstash load:', e.message); } }
async function saveDbRemote() { try { await upstash(['SET', 'joinhub_db', JSON.stringify(db)]); } catch (e) { console.error('upstash save:', e.message); } }

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

// ---------- tiny JSON database ----------
let db = { clients: {}, visitors: {}, variantShown: {}, tgOffset: 0, tgUsers: {}, channels: {}, settings: {}, pending: {}, otherJoins: {}, licenses: {} };
try { if (fs.existsSync(DB_FILE)) db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }; } catch (e) { console.error('db read failed', e.message); }
let saveTimer = null, lastRemote = 0, remotePending = false;
const REMOTE_MIN_MS = 20000; // Upstash bandwidth bachane ke liye: remote save zyada se zyada har 20s me ek baar
function flushRemote() { lastRemote = Date.now(); remotePending = false; saveDbRemote(); }
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try { fs.mkdirSync(DATA_DIR, { recursive: true }); const tmp = DB_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(db)); fs.renameSync(tmp, DB_FILE); } catch (e) {}
    if (useUpstash) {
      const elapsed = Date.now() - lastRemote;
      if (elapsed >= REMOTE_MIN_MS) flushRemote();
      else if (!remotePending) { remotePending = true; setTimeout(flushRemote, REMOTE_MIN_MS - elapsed); }
    }
  }, 1000);
}
setInterval(() => {
  const cutoff = Date.now() - 30 * 864e5;
  for (const [id, v] of Object.entries(db.visitors)) if (!v.joinedAt && v.createdAt < cutoff) delete db.visitors[id];
  save();
}, 6 * 3600e3).unref();

// ---------- license client (buyer copies) ----------
const LIC_FILE = path.join(DATA_DIR, 'license.json');
let LIC = { locked: false, reason: '', lastOkAt: 0, firstAt: Date.now() };
try { if (fs.existsSync(LIC_FILE)) LIC = { ...LIC, ...JSON.parse(fs.readFileSync(LIC_FILE, 'utf8')) }; } catch {}
function saveLic() { try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(LIC_FILE, JSON.stringify(LIC)); } catch {} }
function myHost() { return (CFG.publicUrl || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase() || os.hostname().toLowerCase(); }
// Remote config (seller kingadds.tech se per-buyer control bhejta hai): branding, settings, custom landings
const REMOTE_FILE = path.join(DATA_DIR, 'remote.json');
let REMOTE = {};
try { if (fs.existsSync(REMOTE_FILE)) REMOTE = JSON.parse(fs.readFileSync(REMOTE_FILE, 'utf8')) || {}; } catch {}
function saveRemote() { try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(REMOTE_FILE, JSON.stringify(REMOTE)); } catch {} }
// Agency branding: remote override > env/default
function brand() {
  return {
    name: (REMOTE.agencyName || CFG.agencyName),
    brand: (REMOTE.agencyBrand || CFG.agencyBrand),
    tg: (REMOTE.agencyTg || CFG.agencyTg),
  };
}
async function licenseCheck() {
  if (!IS_BUYER_COPY) return;
  try {
    const r = await fetch(LICENSE_SERVER + '/api/license/check', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: LICENSE_KEY, host: myHost() }),
    });
    const j = await r.json().catch(() => ({}));
    if (j && j.ok) {
      LIC.locked = false; LIC.reason = ''; LIC.lastOkAt = Date.now();
      if (j.config && typeof j.config === 'object') { REMOTE = j.config; saveRemote(); }
    }
    else { LIC.locked = true; LIC.reason = (j && j.reason) || 'License invalid'; }
  } catch (e) {
    // server se baat nahi ho pa rahi -> grace period ke andar chalne do, warna lock
    const base = LIC.lastOkAt || LIC.firstAt || Date.now();
    const grace = LIC.lastOkAt ? LIC_GRACE_MS : LIC_BOOT_GRACE;
    if (Date.now() - base > grace) { LIC.locked = true; LIC.reason = 'License server se connect nahi ho pa raha'; }
  }
  saveLic();
}
function lockedPage() {
  return `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><body style="font:16px system-ui;max-width:460px;margin:60px auto;padding:0 20px;text-align:center;color:#222">
    <div style="font-size:52px">🔒</div><h2>Software locked</h2>
    <p>Ye software abhi active nahi hai.${LIC.reason ? '<br><small style="color:#999">' + esc(LIC.reason) + '</small>' : ''}</p>
    <p>Kripya apne provider se sampark karein.</p></body>`;
}
function genLicenseKey() {
  const seg = () => crypto.randomBytes(3).toString('hex').toUpperCase().slice(0, 4);
  let k; do { k = `KING-${seg()}-${seg()}`; } while (db.licenses && db.licenses[k]);
  return k;
}
function licenseAdminPage() {
  return `<!doctype html><html><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Licenses — JoinHub</title>
<style>
body{font:15px system-ui;margin:0;background:#0f1220;color:#e8eaf3}
.wrap{max-width:940px;margin:0 auto;padding:22px}
h1{font-size:22px;margin:0 0 4px}.sub{color:#8b90a7;margin:0 0 18px;font-size:13px}
.bar{display:flex;gap:10px;margin-bottom:16px;flex-wrap:wrap}
input,button{font:14px system-ui;border-radius:9px;border:1px solid #2a2f45;background:#171b2e;color:#e8eaf3;padding:9px 12px}
button{cursor:pointer;background:#6366f1;border-color:#6366f1;font-weight:600}
button.sec{background:#171b2e;color:#c7cbe0}button.danger{background:#7f1d1d;border-color:#7f1d1d}button.warn{background:#92400e;border-color:#92400e}
table{width:100%;border-collapse:collapse;background:#141828;border-radius:12px;overflow:hidden}
th,td{padding:11px 12px;text-align:left;border-bottom:1px solid #222842;font-size:13px;vertical-align:middle}
th{color:#8b90a7;font-weight:600}tr:last-child td{border-bottom:0}
.k{font-family:ui-monospace,monospace;font-weight:700}
.pill{display:inline-block;padding:3px 9px;border-radius:999px;font-size:12px;font-weight:700}
.on{background:#064e3b;color:#6ee7b7}.off{background:#450a0a;color:#fca5a5}
.muted{color:#6b7190;font-size:12px}
</style></head><body><div class=wrap>
<h1>🔑 License Manager</h1>
<p class=sub>Buyer copies yahan check-in karti hain. <b>Lock</b> = us buyer ka software 15 min ke andar band. Key ek hi domain se bandh hoti hai (resale rukta hai).</p>
<div class=bar>
  <input id=note placeholder="Buyer ka naam (optional)" style="flex:1;min-width:200px">
  <button onclick=addKey()>+ New license key</button>
  <button class=sec onclick=load()>&#8635; Refresh</button>
</div>
<table><thead><tr><th>Key</th><th>Status</th><th>Buyer</th><th>Domain (bound)</th><th>Last seen</th><th>Actions</th></tr></thead><tbody id=tb></tbody></table>
<p class=muted id=msg></p>
<script>
var KEY=new URLSearchParams(location.search).get('key')||'';
function api(opt){return fetch('/api/license?key='+encodeURIComponent(KEY),opt).then(function(r){return r.json()})}
function msg(t){document.getElementById('msg').textContent=t}
function fmt(t){return t?new Date(t).toLocaleString():'—'}
function btn(t,cls,fn){var b=document.createElement('button');b.textContent=t;b.className=cls;b.style.marginRight='6px';b.style.padding='6px 10px';b.onclick=fn;return b}
function load(){api({}).then(function(d){
  if(d.error){msg('Galat key. URL me ?key=<ADMIN_PASSWORD> lagao.');return}
  var L=d.licenses||{},tb=document.getElementById('tb');tb.innerHTML='';
  var keys=Object.keys(L);
  if(!keys.length){tb.innerHTML='<tr><td colspan=6 class=muted>Abhi koi key nahi. Upar "New license key" se banao.</td></tr>';return}
  keys.sort(function(a,b){return (L[b].created||0)-(L[a].created||0)});
  keys.forEach(function(k){var c=L[k];var tr=document.createElement('tr');
    tr.innerHTML='<td class=k>'+k+'</td>'+
    '<td><span class="pill '+(c.active?'on':'off')+'">'+(c.active?'ACTIVE':'LOCKED')+'</span></td>'+
    '<td>'+(c.note||'—')+'</td>'+
    '<td class=muted>'+(c.boundHost||'—')+'</td>'+
    '<td class=muted>'+fmt(c.lastSeen)+'</td><td></td>';
    var td=tr.lastChild;
    td.appendChild(btn(c.active?'Lock':'Unlock',c.active?'warn':'',function(){act(c.active?'lock':'unlock',k)}));
    td.appendChild(btn('Unbind','sec',function(){act('unbind',k)}));
    td.appendChild(btn('Delete','danger',function(){if(confirm('Delete '+k+'?'))act('delete',k)}));
    tb.appendChild(tr);
  });
})}
function addKey(){var n=document.getElementById('note').value;
  api({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'add',note:n})}).then(function(d){
    if(d.key){document.getElementById('note').value='';msg('Nayi key bani: '+d.key+' — buyer ko ye do.');load()}else msg(d.error||'error')})}
function act(a,k){api({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:a,key:k})}).then(function(d){
  if(d.ok){msg('Done: '+a+' '+k);load()}else msg(d.error||'error')})}
if(!KEY){msg('URL me ?key=<ADMIN_PASSWORD> lagao.')}else load();
</script></div></body></html>`;
}
if (IS_BUYER_COPY) setInterval(licenseCheck, 15 * 60e3).unref();

// ---------- helpers ----------
const BOT_UA = /bot|crawl|spider|slurp|facebookexternalhit|facebookcatalog|meta-externalagent|preview|headless|phantom|selenium|puppeteer|playwright|python|curl|wget|axios|node-fetch|go-http|okhttp|java\/|libwww|httpclient/i;
const sha256 = (s) => crypto.createHash('sha256').update(String(s).trim().toLowerCase()).digest('hex');
const newId = () => crypto.randomBytes(9).toString('base64url').replace(/[-_]/g, 'x').slice(0, 12);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 24) || ('c' + Date.now().toString(36));
const SOURCES = ['instagram', 'facebook', 'other'];
const normSource = (s) => { s = (s || 'other').toLowerCase(); if (s.includes('insta') || s === 'ig') return 'instagram'; if (s.includes('face') || s === 'fb') return 'facebook'; return SOURCES.includes(s) ? s : 'other'; };
// utm_source ho to wahi; warna referer (Instagram/Facebook) se auto-detect — taaki chhota link bhi source pakde
function detectSource(url, req) {
  let s = normSource(url.searchParams.get('utm_source'));
  if (s === 'other') {
    const r = (req.headers['referer'] || req.headers['referrer'] || '').toLowerCase();
    if (r.includes('instagram') || r.includes('ig.')) s = 'instagram';
    else if (r.includes('facebook') || r.includes('fb.') || r.includes('fb_')) s = 'facebook';
  }
  return s;
}

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) { const i = part.indexOf('='); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); }
  return out;
}
function clientIp(req) {
  return (req.headers['cf-connecting-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket.remoteAddress || '').trim().replace(/^::ffff:/, '');
}
function send(res, code, body, headers = {}) { res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...headers }); res.end(body); }
function json(res, code, obj) { send(res, code, JSON.stringify(obj), { 'Content-Type': 'application/json' }); }
function readBody(req) { return new Promise((resolve) => { let d = ''; req.on('data', (c) => { d += c; if (d.length > 2e5) req.destroy(); }); req.on('end', () => resolve(d)); }); }
const okKey = (url) => (url.searchParams.get('key') || '') === CFG.adminKey;
const baseUrl = (req) => CFG.publicUrl || (`${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host}`);
// editable settings (dashboard se badalti hain, warna env/default)
function settings() {
  const s = db.settings || {}; const R = REMOTE || {};
  // priority: REMOTE (seller control) > local dashboard > env/default
  const pick = (k, d) => (R[k] !== undefined ? R[k] : (s[k] !== undefined ? s[k] : d));
  return {
    welcome: pick('welcome', CFG.welcome),
    autoApprove: !!pick('autoApprove', CFG.autoApprove),
    linkTtlMin: Number(pick('linkTtlMin', CFG.linkTtlMin)),
    autoRedirectSec: Number(pick('autoRedirectSec', CFG.autoRedirectSec)),
  };
}

// ---------- landing rotation ----------
// Seller ki bheji hui custom landings (remote config se): [{name, html}]
function remoteLandings() { return Array.isArray(REMOTE.landings) ? REMOTE.landings.filter((l) => l && l.name && l.html) : []; }
function variants() {
  let files = [];
  try { files = fs.readdirSync(ROOT).filter((f) => /^landing\d+\.html$/.test(f)).map((f) => f.replace(/\.html$/, '')).sort(); } catch {}
  const rem = remoteLandings().map((l) => 'r_' + l.name);
  if (REMOTE.useOnlyRemote && rem.length) return rem;   // seller: sirf apni remote landings dikhao
  return [...files, ...rem];
}
function pickVariant(clientId) {
  const list = variants(); if (!list.length) return null;
  const shown = db.variantShown[clientId] || (db.variantShown[clientId] = {});
  list.sort((a, b) => (shown[a] || 0) - (shown[b] || 0));
  return list[0];
}
function renderLanding(variant, vid, client, cid) {
  let html;
  if (variant && variant.startsWith('r_')) {
    const rl = remoteLandings().find((l) => ('r_' + l.name) === variant);
    html = (rl && rl.html) || '';
    if (!html) { const f0 = variants().find((v) => !v.startsWith('r_')); html = f0 ? fs.readFileSync(path.join(ROOT, f0 + '.html'), 'utf8') : '<!doctype html><body>No landing</body>'; }
  } else {
    html = fs.readFileSync(path.join(ROOT, variant + '.html'), 'utf8');
  }
  const joinUrl = vid ? `/join?vid=${vid}` : '#';
  const title = client?.landingTitle || client?.channelTitle || client?.name || 'हमारा Telegram चैनल';
  html = html.replaceAll('{{JOIN_URL}}', joinUrl).replaceAll('{{CHANNEL_TITLE}}', esc(title));
  // DP: manual URL > channel ki apni photo (auto, /dp proxy se — token hidden)
  const manualDp = (client?.dpUrl && /^https:\/\/[^'"()\s<>]+$/i.test(client.dpUrl)) ? client.dpUrl : '';
  const dpSrc = manualDp || ((client?.photoFileId && cid && !DEMO) ? `/dp?c=${encodeURIComponent(cid)}` : '');
  const dp = dpSrc ? `<style>.logo{background-image:url("${dpSrc}")!important;background-size:cover!important;background-position:center!important;color:transparent!important;font-size:0!important}</style>` : '';
  html = html.replace('</head>', dp + '</head>');
  const pixel = client?.pixel ? `<script>!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');fbq('init','${esc(client.pixel)}');fbq('track','PageView');</script>` : '';
  const redirSec = vid ? Number(settings().autoRedirectSec) || 0 : 0;
  const tracker = vid ? `<script>(function(){var vid=${JSON.stringify(vid)},t0=Date.now(),sent=false,gone=false;
function ping(k){try{navigator.sendBeacon('/api/seen',JSON.stringify({vid:vid,k:k,ms:Date.now()-t0}))}catch(e){}}
setTimeout(function(){ping('js')},1500);
function act(){if(sent)return;sent=true;ping('act')}
['scroll','touchstart','mousemove','keydown'].forEach(function(e){addEventListener(e,act,{once:true,passive:true})});
var rs=${redirSec};
if(rs>0){setTimeout(function(){if(gone)return;gone=true;try{location.href=${JSON.stringify(joinUrl)}}catch(e){}},rs*1000);}
var jb=document.querySelector('a[href=${JSON.stringify(joinUrl)}]');if(jb){jb.addEventListener('click',function(){gone=true;});}
})();</script>` : '';
  // ---- Agency branding footer (sab designs pe apne aap; remote config se override ho sakta hai) ----
  const AG = brand();
  const agTg = (AG.tg && /^https:\/\/[^'"()\s<>]+$/i.test(AG.tg)) ? AG.tg : '';
  const ini = esc((AG.brand || 'K').trim()[0] || 'K');
  const aO = agTg ? `<a href="${agTg}" target="_blank" rel="noopener noreferrer"` : '<span';
  const aC = agTg ? '</a>' : '</span>';
  const footer = `<style>
body{flex-direction:column!important}
.jhaf{width:100%;max-width:420px;margin:18px auto 6px;text-align:center;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.jhaf-badge{display:inline-flex;align-items:center;gap:8px;background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.2);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border-radius:999px;padding:9px 15px;font-size:13px;font-weight:600;color:#fff;text-decoration:none;cursor:${agTg ? 'pointer' : 'default'}}
.jhaf-ini{width:22px;height:22px;border-radius:50%;background:linear-gradient(135deg,#8b5cf6,#6366f1);display:grid;place-items:center;font-size:12px;font-weight:800;color:#fff}
.jhaf-disc{margin:16px auto 0;max-width:420px;font-size:11px;line-height:1.55;color:rgba(255,255,255,.5);padding:0 8px}
.jhaf-made{display:inline-flex;align-items:center;gap:7px;margin-top:14px;background:rgba(0,0,0,.3);border:1px solid rgba(255,255,255,.16);border-radius:999px;padding:7px 13px;font-size:12px;font-weight:600;color:rgba(255,255,255,.88);text-decoration:none}
.jhaf-made .jhaf-ini{width:20px;height:20px;border-radius:6px;font-size:11px}
</style>
<div class="jhaf">
  ${aO} class="jhaf-badge"><span class="jhaf-ini">${ini}</span>&nbsp;Ad setup by&nbsp;<b>${esc(AG.name)}</b>${aC}
  <p class="jhaf-disc">18+ only. This site is not a part of the Facebook website or Meta Platforms, Inc. This site is NOT endorsed by Facebook, Instagram or Telegram in any way. FACEBOOK and INSTAGRAM are trademarks of Meta Platforms, Inc. TELEGRAM is a trademark of its owner. We cannot and do not make any guarantees about your ability to get results or earn any money. Participate responsibly.</p>
  <div>${aO} class="jhaf-made"><span class="jhaf-ini">${ini}</span>&nbsp;Made with&nbsp;<b>${esc(AG.brand)}</b>${aC}</div>
</div>`;
  return html.replace('</body>', `${footer}${pixel}${tracker}</body>`);
}

// ---------- Telegram ----------
async function tg(method, params = {}) {
  const r = await fetch(`https://api.telegram.org/bot${CFG.tgToken}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params) });
  const j = await r.json();
  if (!j.ok) throw new Error(`${method}: ${j.description}`);
  return j.result;
}
const DP_CACHE = new Map(); // clientId -> { fileId, buf, ctype, at } (channel DP image memory cache)
let BOT = { ok: false, username: '', message: DEMO ? 'DEMO मोड (TELEGRAM_BOT_TOKEN नहीं डाला)' : 'जाँच हो रही है…' };
async function checkBot() {
  if (DEMO) return;
  try { const me = await tg('getMe'); BOT = { ok: true, id: me.id, username: me.username, message: `@${me.username} जुड़ा है` }; }
  catch (e) { BOT = { ok: false, message: e.message }; }
}
// Har client ke channel ke total members (Telegram se)
async function refreshMemberCounts() {
  if (DEMO) return;
  for (const [id, c] of Object.entries(db.clients)) {
    const chat = c.chatId || c.tgChannel; if (!chat) continue;
    try { const n = await tg('getChatMemberCount', { chat_id: chat }); c.memberCount = n; c.memberCountAt = Date.now(); } catch (e) {}
    // Channel ki apni photo + title time-time pe refresh (auto-DP ke liye)
    try {
      const chat2 = await tg('getChat', { chat_id: chat });
      const pf = chat2.photo?.small_file_id || chat2.photo?.big_file_id || '';
      if (pf) c.photoFileId = pf;
      if (chat2.title) c.channelTitle = chat2.title;
    } catch (e) {}
  }
  save();
}
setInterval(refreshMemberCounts, 10 * 60e3).unref();
// Render free instance ko jagaye rakho — landing hamesha super-fast khule (cold-start na ho)
const SELF_URL = (process.env.RENDER_EXTERNAL_URL || CFG.publicUrl || '').replace(/\/$/, '');
if (SELF_URL) setInterval(() => { fetch(SELF_URL + '/favicon.ico').catch(() => {}); }, 12 * 60e3).unref();
// bot ko client ke channel me admin verify karo + title le lo
async function verifyChannel(chan) {
  if (DEMO) return { ok: false, title: '', error: 'DEMO मोड: bot token नहीं डाला' };
  try {
    const chat = await tg('getChat', { chat_id: chan });
    const m = await tg('getChatMember', { chat_id: chat.id, user_id: BOT.id });
    if (m.status !== 'administrator') return { ok: false, title: chat.title, error: 'Bot channel में Admin नहीं है' };
    if (!m.can_invite_users) return { ok: false, title: chat.title, error: 'Bot को "Invite via link" permission नहीं है' };
    return { ok: true, title: chat.title, chatId: chat.id, photoFileId: chat.photo?.small_file_id || chat.photo?.big_file_id || '' };
  } catch (e) { return { ok: false, title: '', error: e.message }; }
}
async function inviteLinkFor(v, client) {
  if (v.invite && v.inviteExpires > Date.now() / 1000 + 60) return v.invite;
  const expire = Math.floor(Date.now() / 1000) + settings().linkTtlMin * 60;
  const link = await tg('createChatInviteLink', { chat_id: client.chatId || client.tgChannel, name: `v_${v.id}`, expire_date: expire, creates_join_request: true });
  v.invite = link.invite_link; v.inviteExpires = expire; save();
  return v.invite;
}
async function pollTelegram() {
  if (DEMO) return;
  try { await tg('deleteWebhook'); } catch {}
  for (;;) {
    if (IS_BUYER_COPY && LIC.locked) { await new Promise((r) => setTimeout(r, 60000)); continue; }
    try {
      const updates = await tg('getUpdates', { offset: db.tgOffset, timeout: 25, allowed_updates: ['chat_join_request', 'chat_member', 'my_chat_member'] });
      for (const u of updates) { db.tgOffset = u.update_id + 1; if (u.chat_join_request) await onJoinRequest(u.chat_join_request); if (u.chat_member) onMemberChange(u.chat_member); if (u.my_chat_member) onMyChatMember(u.my_chat_member); }
      if (updates.length) save();
    } catch (e) { console.error('telegram poll:', e.message); await new Promise((r) => setTimeout(r, 5000)); }
  }
}
async function onJoinRequest(req) {
  const name = req.invite_link?.name || '';
  const vid = name.startsWith('v_') ? name.slice(2) : null;
  const v = vid && db.visitors[vid];
  const S = settings();
  const u = req.from;
  const usr = { id: u.id, username: u.username, name: [u.first_name, u.last_name].filter(Boolean).join(' ') };
  // Per-client approve mode: client ka apna 'auto'/'manual' set hai to wahi, warna global setting
  const clientFor = (c) => (c && c.approveMode ? c.approveMode === 'auto' : S.autoApprove);
  if (!v) {
    // "Not our invite" — kis client ke channel me aaya, chat.id se match
    const cid = Object.keys(db.clients).find((id) => String(db.clients[id].chatId) === String(req.chat.id));
    if (cid) (db.otherJoins ||= {})[cid] = (db.otherJoins[cid] || 0) + 1;
    if (clientFor(cid && db.clients[cid])) { try { await tg('approveChatJoinRequest', { chat_id: req.chat.id, user_id: u.id }); } catch {} }
    save(); return;
  }
  v.requestAt = v.requestAt || Date.now();
  (db.pending ||= {})[String(u.id)] = { vid, chat: req.user_chat_id || u.id };
  const autoApp = clientFor(db.clients[v.clientId]);
  // Bot auto-approve ON ho to turant approve (manual ho to admin baad me Telegram se karega)
  if (autoApp) {
    try { await tg('approveChatJoinRequest', { chat_id: req.chat.id, user_id: u.id }); v.approvedBy = 'bot'; } catch (e) { console.error('approve:', e.message); }
    if (S.welcome) tg('sendMessage', { chat_id: req.user_chat_id || u.id, text: S.welcome }).catch(() => {});
  }
  // REQUEST aate hi Meta ko event bhejo — approve karo ya na karo, fire ho jayega
  await markJoined(v, usr);
  save();
}
function onMemberChange(m) {
  const user = m.new_chat_member.user, status = m.new_chat_member.status;
  // user asli me channel ka member ban gaya (approve hone par) -> tabhi Meta event
  if (['member', 'administrator', 'creator'].includes(status)) {
    const p = db.pending && db.pending[String(user.id)];
    if (p) {
      const v = db.visitors[p.vid];
      if (v) {
        if (!v.approvedBy) v.approvedBy = 'you';   // manual approve (admin ne khud kiya)
        v.memberConfirmed = true; v.confirmedAt = v.confirmedAt || Date.now();
        if (!v.joinedAt) { if (settings().welcome) tg('sendMessage', { chat_id: p.chat || user.id, text: settings().welcome }).catch(() => {}); markJoined(v, { id: user.id, username: user.username, name: [user.first_name, user.last_name].filter(Boolean).join(' ') }); }
      }
      delete db.pending[String(user.id)]; save();
    }
  }
  const vid = db.tgUsers[user.id]; const v2 = vid && db.visitors[vid];
  if (v2 && ['left', 'kicked'].includes(status) && v2.joinedAt && !v2.leftAt) { v2.leftAt = Date.now(); save(); }
}
// Bot ko jab kisi channel me admin banaya/hataया jaata hai — us channel ko yaad rakho
function onMyChatMember(m) {
  const chat = m.chat, st = m.new_chat_member; if (!chat || !st) return;
  if (st.status === 'administrator') {
    db.channels[String(chat.id)] = { id: chat.id, title: chat.title || chat.username || String(chat.id), username: chat.username || '', type: chat.type, canInvite: !!st.can_invite_users, updated: Date.now() };
  } else { delete db.channels[String(chat.id)]; }
  save();
}
async function markJoined(v, user) {
  if (v.joinedAt) return; // isi visit ke liye pehle hi bhej diya (ek join = ek event)
  // Note: agar yahi Telegram user pehle bhi aaya tha, use block NAHI karte —
  // naya click/join = naya asli conversion, naya event_id (join_<vid>) se Meta khud dedupe karta hai.
  const prev = db.tgUsers[user.id];
  if (prev && prev !== v.id) v.rejoinOf = prev; // sirf info ke liye (ye banda dobara aaya)
  v.joinedAt = Date.now(); v.tgUser = user; db.tgUsers[user.id] = v.id;
  if (db.pending) delete db.pending[String(user.id)];
  save();
  const client = db.clients[v.clientId];
  if (client) await sendMetaEvent(v, client);
}

// ---------- Meta Conversions API (per client) ----------
async function sendMetaEvent(v, client, attempt = 1) {
  if (!client.pixel || !client.metaToken) { v.meta = 'skipped (pixel/token खाली)'; save(); return; }
  const user_data = { client_ip_address: v.ip, client_user_agent: v.ua, external_id: [sha256(v.tgUser?.id ?? v.id)] };
  if (v.fbc) user_data.fbc = v.fbc;
  if (v.fbp) user_data.fbp = v.fbp;
  // Ek join par ek ya kai event — "Subscribe+Lead" = dono jaayenge (Sales aur Leads dono campaign chalein)
  const names = String(client.metaEvent || 'Lead').split(/[+,]/).map((s) => s.trim()).filter(Boolean);
  if (!names.length) names.push('Lead');
  const base = {
    event_time: Math.floor(v.joinedAt / 1000),
    action_source: 'website',
    event_source_url: v.url || CFG.publicUrl,
    user_data,
    custom_data: { content_name: client.channelTitle || client.name, content_category: 'telegram_join', source: v.source, landing_variant: v.variant },
  };
  const body = { data: names.map((name) => ({
    ...base,
    event_name: name,
    event_id: names.length > 1 ? `join_${v.id}_${name.toLowerCase()}` : `join_${v.id}`,
  })) };
  if (client.metaTestCode) body.test_event_code = client.metaTestCode;
  try {
    const r = await fetch(`https://graph.facebook.com/${CFG.metaVersion}/${client.pixel}/events?access_token=${encodeURIComponent(client.metaToken)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error?.message || r.status);
    v.meta = 'sent';
  } catch (e) { v.meta = `error: ${e.message}`; if (attempt < 4) setTimeout(() => sendMetaEvent(v, client, attempt + 1), attempt * 60e3); }
  save();
}

// ---------- stats (dashboard shape) ----------
function emptyAgg() { const bySource = {}; for (const s of SOURCES) bySource[s] = { real: 0, fake: 0 }; return { total: 0, real: 0, fake: 0, capiSent: 0, capiErr: 0, lastCapiErr: '', bySource, byDay: {}, recent: [] }; }
function aggFor(clientId) {
  const a = emptyAgg();
  const list = Object.values(db.visitors).filter((v) => v.clientId === clientId);
  for (const v of list) {
    const src = normSource(v.source);
    const isReal = !!v.joinedAt;                 // verified channel join
    const isBot = !v.joinedAt && (v.bot || v.suspicious); // filtered bot/suspicious
    if (v.clickedAt || v.joinedAt) a.total++;    // total = join-button clicks
    if (isReal) { a.real++; a.bySource[src].real++; }
    if (v.meta === 'sent') a.capiSent++; else if (v.meta && String(v.meta).startsWith('error')) { a.capiErr++; a.lastCapiErr = String(v.meta); }
    if (isBot) { a.fake++; a.bySource[src].fake++; }
    const day = new Date(v.joinedAt || v.createdAt).toISOString().slice(0, 10);
    if (isReal || isBot) { (a.byDay[day] ||= { real: 0, fake: 0 }); if (isReal) a.byDay[day].real++; if (isBot) a.byDay[day].fake++; }
  }
  a.recent = list.filter((v) => v.joinedAt).sort((x, y) => y.joinedAt - x.joinedAt).slice(0, 50)
    .map((v) => ({ t: v.joinedAt, result: 'real', source: normSource(v.source), reason: (v.tgUser?.username ? '@' + v.tgUser.username : 'verified') + (v.meta === 'sent' ? ' • Meta ✓' : '') }));
  return a;
}
const DAY = 24 * 3600e3;
// Poora master analytics — platform, placements, telegram members, CAPI, traffic
function richStats(clientId) {
  const all = clientId == null;
  const list = all ? Object.values(db.visitors) : Object.values(db.visitors).filter((v) => v.clientId === clientId);
  const c = all ? {} : (db.clients[clientId] || {});
  const chMembers = all ? Object.values(db.clients).reduce((s, x) => s + (x.memberCount || 0), 0) : (c.memberCount ?? null);
  const notOur = all ? Object.values(db.otherJoins || {}).reduce((s, n) => s + n, 0) : ((db.otherJoins || {})[clientId] || 0);
  const platform = {}; for (const s of SOURCES) platform[s] = { visits: 0, clicks: 0, joins: 0, pct: 0 };
  const placeMap = {};
  let visits = 0, clicks = 0, joins = 0, fromAds = 0, left = 0, stayed = 0, requests = 0, approvedYou = 0, approvedBot = 0, capiSent = 0, capiErr = 0, withFbc = 0;
  const byDay = {}, ipCount = {};
  for (const v of list) {
    const s = normSource(v.source), paid = v.fbc ? 'paid' : 'organic';
    visits++; platform[s].visits++;
    if (v.ip) ipCount[v.ip] = (ipCount[v.ip] || 0) + 1;
    if (v.fbc) withFbc++;
    if (v.clickedAt) { clicks++; platform[s].clicks++; }
    if (v.requestAt) requests++;
    const pk = s + '|' + paid; (placeMap[pk] ||= { platform: s, placement: paid, visits: 0, clicks: 0, joins: 0 }); placeMap[pk].visits++;
    if (v.clickedAt) placeMap[pk].clicks++;
    if (v.joinedAt) {
      joins++; platform[s].joins++; placeMap[pk].joins++;
      if (v.fbc) fromAds++;
      if (v.approvedBy === 'you') approvedYou++; else if (v.approvedBy === 'bot') approvedBot++;
      if (v.meta === 'sent') capiSent++; else if (v.meta && String(v.meta).startsWith('error')) capiErr++;
      if (v.leftAt) left++;
      const stayMs = (v.leftAt || Date.now()) - (v.confirmedAt || v.joinedAt);
      if (stayMs > DAY) stayed++;
      const d = new Date(v.joinedAt).toISOString().slice(0, 10); (byDay[d] ||= { real: 0, fake: 0 }).real++;
    } else if (v.bot || v.suspicious) {
      const d = new Date(v.createdAt).toISOString().slice(0, 10); (byDay[d] ||= { real: 0, fake: 0 }).fake++;
    }
  }
  const pct = (a, b) => (b ? Math.round(a / b * 100) : 0);
  for (const s of SOURCES) platform[s].pct = pct(platform[s].joins, joins);
  const pending = Object.values(db.pending || {}).filter((p) => { const v = db.visitors[p.vid]; return v && (all || v.clientId === clientId); }).length;
  const ips4 = Object.values(ipCount).filter((n) => n >= 4).length;
  const fake = list.filter((v) => !v.joinedAt && (v.bot || v.suspicious)).length;
  const inCh = Math.max(0, joins - left);
  const funnel = { visits, clicks, joins, inChannel: inCh, clickRate: pct(clicks, visits), joinRate: pct(joins, clicks), stayRate: pct(inCh, joins) };
  const vmap = {};
  for (const v of list) { const n = v.variant || '?'; (vmap[n] ||= { visits: 0, joins: 0 }); vmap[n].visits++; if (v.joinedAt) vmap[n].joins++; }
  const designPerf = Object.entries(vmap).map(([name, x]) => ({ name, visits: x.visits, joins: x.joins, rate: pct(x.joins, x.visits) })).sort((a, b) => b.joins - a.joins);
  // Unique insights: bot block reasons + avg time-to-join
  const blockReasons = {}; let ttjSum = 0, ttjN = 0;
  for (const v of list) {
    if (!v.joinedAt && (v.bot || v.suspicious)) { const rn = v.botReason || (v.suspicious ? 'suspicious-ip' : 'bot'); blockReasons[rn] = (blockReasons[rn] || 0) + 1; }
    if (v.joinedAt && v.createdAt) { ttjSum += (v.joinedAt - v.createdAt); ttjN++; }
  }
  const avgJoinSec = ttjN ? Math.round(ttjSum / ttjN / 1000) : 0;
  return {
    total: clicks, real: joins, fake, funnel, designPerf, blockReasons, avgJoinSec,
    channel: { title: all ? 'All channels' : (c.channelTitle || c.name), members: chMembers, membersAt: c.memberCountAt || null },
    platform,
    placements: Object.values(placeMap).sort((a, b) => b.joins - a.joins),
    members: { joins, fromAds, left, stay24h: pct(stayed, joins), pending, requests, approvedYou, approvedBot, capiAtRequest: capiSent },
    capi: { sent: capiSent, errors: capiErr, notOurInvite: notOur },
    traffic: { visitClickGap: pct(visits - clicks, visits), withFbclid: pct(withFbc, visits), ips4plus: ips4 },
    bySource: { instagram: { real: platform.instagram.joins, fake: 0 }, facebook: { real: platform.facebook.joins, fake: 0 }, other: { real: platform.other.joins, fake: 0 } },
    byDay, visits,
  };
}
// Har subscriber ki A-Z detail
function subscriberList(clientId) {
  return Object.values(db.visitors).filter((v) => (clientId == null || v.clientId === clientId) && v.joinedAt)
    .sort((a, b) => b.joinedAt - a.joinedAt).slice(0, 300)
    .map((v) => {
      const inChannel = !v.leftAt;
      const stayMs = (v.leftAt || Date.now()) - (v.confirmedAt || v.joinedAt);
      return {
        username: v.tgUser?.username ? '@' + v.tgUser.username : 'Unknown',
        name: v.tgUser?.name || '',
        joinedAt: v.joinedAt, leftAt: v.leftAt || null, inChannel,
        stayMin: Math.max(0, Math.round(stayMs / 60000)),
        source: normSource(v.source), fromAd: !!v.fbc,
        approvedBy: v.approvedBy || '-', meta: v.meta || '-',
      };
    });
}
function publicClients() { const out = {}; for (const [id, c] of Object.entries(db.clients)) out[id] = { name: c.name, pixel: c.pixel, join: `/?c=${id}` }; return out; }

// ---------- HTTP ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    // ----- license lock (sirf buyer copy par) -----
    if (IS_BUYER_COPY && LIC.locked) {
      if (p.startsWith('/api/')) return json(res, 403, { error: 'license locked', reason: LIC.reason });
      return send(res, 403, lockedPage());
    }
    // ----- landing (short link /<clientId> ya /?c=<clientId>) -----
    const seg = p.slice(1);
    const RESERVED = new Set(['go', 'dp', 'join', 'seen', 'favicon.ico', 'robots.txt', 'dashboard.html', 'licenses', 'api']);
    const pathCid = (req.method === 'GET' && !RESERVED.has(seg) && /^[a-z0-9_-]{1,24}$/i.test(seg) && db.clients[seg]) ? seg : null;
    if (req.method === 'GET' && (p === '/' || p === '/go' || pathCid)) {
      const cid = pathCid || url.searchParams.get('c');
      const client = cid && db.clients[cid];
      if (!client) {
        const ids = Object.keys(db.clients);
        return send(res, 200, `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><body style="font:16px system-ui;max-width:460px;margin:50px auto;padding:0 18px;color:#222">
          <h2>JoinHub</h2><p>Is link me client id (<code>?c=...</code>) nahi hai ya galat hai.</p>
          ${ids.length ? '<p>Dashboard se client ka landing link lo.</p>' : '<p>Pehle <a href="/dashboard.html">dashboard</a> me client add karo.</p>'}</body>`);
      }
      const ua = req.headers['user-agent'] || '';
      const c = cookies(req);
      let v = c.jh_vid && db.visitors[c.jh_vid];
      if (v && v.clientId !== cid) v = null; // naya client = naya visitor
      if (BOT_UA.test(ua) || !ua) { const variant = (v && v.variant) || variants()[0]; if (!variant) return send(res, 500, 'landings/ me koi page nahi'); return send(res, 200, renderLanding(variant, null, client, cid)); }
      if (!v) {
        const variant = pickVariant(cid); if (!variant) return send(res, 500, 'landings/ me koi page nahi');
        const ip = clientIp(req); const hourAgo = Date.now() - 3600e3;
        const sameIp = Object.values(db.visitors).filter((x) => x.ip === ip && x.createdAt > hourAgo).length;
        const fbclid = url.searchParams.get('fbclid');
        v = { id: newId(), clientId: cid, variant, createdAt: Date.now(), ip, ua, url: baseUrl(req) + req.url,
          source: detectSource(url, req),
          fbc: c._fbc || (fbclid ? `fb.1.${Date.now()}.${fbclid}` : undefined), fbp: c._fbp,
          suspicious: sameIp >= 5 || undefined };
        db.visitors[v.id] = v; (db.variantShown[cid] ||= {})[variant] = ((db.variantShown[cid] || {})[variant] || 0) + 1; save();
      }
      if (!variants().includes(v.variant)) v.variant = pickVariant(cid);
      // Invite link pehle hi background me bana lo — taaki Join dabate hi turant (super-fast) khule
      if (!DEMO && (client.chatId || client.tgChannel)) inviteLinkFor(v, client).catch(() => {});
      return send(res, 200, renderLanding(v.variant, v.id, client, cid), { 'Set-Cookie': `jh_vid=${v.id}; Path=/; Max-Age=2592000; SameSite=Lax` });
    }

    // ----- channel DP proxy (token server-side hi rehta hai) -----
    if (req.method === 'GET' && p === '/dp') {
      const cid = url.searchParams.get('c');
      const client = cid && db.clients[cid];
      if (DEMO || !client || !client.photoFileId) { res.writeHead(404); return res.end('no dp'); }
      try {
        const cached = DP_CACHE.get(cid);
        if (cached && cached.fileId === client.photoFileId && Date.now() - cached.at < 6 * 3600e3) {
          res.writeHead(200, { 'Content-Type': cached.ctype, 'Cache-Control': 'public, max-age=21600' });
          return res.end(cached.buf);
        }
        const f = await tg('getFile', { file_id: client.photoFileId });
        const fr = await fetch(`https://api.telegram.org/file/bot${CFG.tgToken}/${f.file_path}`);
        if (!fr.ok) { res.writeHead(404); return res.end('no dp'); }
        const ctype = fr.headers.get('content-type') || 'image/jpeg';
        const buf = Buffer.from(await fr.arrayBuffer());
        DP_CACHE.set(cid, { fileId: client.photoFileId, buf, ctype, at: Date.now() });
        res.writeHead(200, { 'Content-Type': ctype, 'Cache-Control': 'public, max-age=21600' });
        return res.end(buf);
      } catch { res.writeHead(404); return res.end('no dp'); }
    }

    // ----- human beacon -----
    if (req.method === 'POST' && p === '/api/seen') {
      try { const { vid, k } = JSON.parse(await readBody(req)); const v = db.visitors[vid]; if (v) { if (k === 'js') v.human = true; if (k === 'act') { v.human = true; v.interacted = true; } save(); } } catch {}
      return send(res, 204, '');
    }

    // ----- join button -----
    if (req.method === 'GET' && p === '/join') {
      const v = db.visitors[url.searchParams.get('vid')]; if (!v) return send(res, 302, '', { Location: '/' });
      const client = db.clients[v.clientId]; if (!client) return send(res, 302, '', { Location: '/' });
      if (!v.clickedAt) { v.clickedAt = Date.now(); if (!v.human) { v.bot = true; v.botReason = v.botReason || 'no-js'; } }
      if (BOT_UA.test(v.ua) || !v.ua) { v.bot = true; v.botReason = 'bot-ua'; }
      const c = cookies(req); if (c._fbp) v.fbp = c._fbp; if (c._fbc && !v.fbc) v.fbc = c._fbc;
      save();
      if (DEMO) return send(res, 302, '', { Location: `/demo-join?vid=${v.id}` });
      try { return send(res, 302, '', { Location: await inviteLinkFor(v, client) }); }
      catch (e) { console.error('invite:', e.message); return send(res, 500, `<p style="font:16px sans-serif;padding:24px">Abhi link nahi bana, thodi der baad try karein.</p>`); }
    }

    // ----- DEMO: fake telegram to test without a bot -----
    if (DEMO && p === '/demo-join') {
      const v = db.visitors[url.searchParams.get('vid')]; if (!v) return send(res, 302, '', { Location: '/' });
      if (req.method === 'POST') { await markJoined(v, { id: 900000000 + Math.floor(Math.random() * 1e8), username: 'demo_user', name: 'Demo User' }); return send(res, 302, '', { Location: `/demo-join?vid=${v.id}&done=1` }); }
      const done = url.searchParams.get('done');
      return send(res, 200, `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><body style="font:16px system-ui;max-width:430px;margin:44px auto;padding:0 16px">
        <h2>🧪 DEMO Telegram</h2><p>Asli Telegram ki jagah ye nakli page hai (bot token nahi daala).</p>
        ${done ? '<p style="color:#17994f"><b>✔ Join ho gaya.</b> Ab dashboard dekho: <a href="/dashboard.html">/dashboard.html</a></p>' : `<form method=post><button style="font-size:18px;padding:12px 22px;border:0;border-radius:10px;background:#229ED9;color:#fff">Channel Join karein (simulate)</button></form>`}</body>`);
    }

    // ----- admin API -----
    if (p === '/api/clients') {
      if (req.method === 'GET' && !url.searchParams.get('admin')) return json(res, 200, publicClients());
      if (!okKey(url)) return json(res, 401, { error: 'unauthorized' });
      if (req.method === 'GET') return json(res, 200, { clients: db.clients, bot: BOT });
      if (req.method === 'POST' || req.method === 'PUT') {
        let b; try { b = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'bad json' }); }
        const name = String(b.name || '').trim(); if (!name) return json(res, 400, { error: 'name required' });
        const id = (b.id && String(b.id).trim()) || slug(name);
        const prev = db.clients[id] || {};
        const client = { name, pixel: String(b.pixel || '').trim(), metaToken: String(b.metaToken || '').trim(),
          metaTestCode: String(b.metaTestCode || '').trim(), metaEvent: String(b.metaEvent || 'Lead').trim() || 'Lead',
          tgChannel: String(b.tgChannel || '').trim(), chatId: prev.chatId, channelTitle: prev.channelTitle, photoFileId: prev.photoFileId,
          dpUrl: String(b.dpUrl || '').trim(), landingTitle: String(b.landingTitle || '').trim(),
          approveMode: (b.approveMode === 'auto' || b.approveMode === 'manual') ? b.approveMode : '',
          created: prev.created || Date.now(), updated: Date.now() };
        // bot ko channel me verify karo (agar token + channel diya hai)
        let verify = null;
        if (client.tgChannel && !DEMO) { verify = await verifyChannel(client.tgChannel); if (verify.ok) { client.chatId = verify.chatId; client.channelTitle = verify.title; if (verify.photoFileId) client.photoFileId = verify.photoFileId; } }
        db.clients[id] = client; save();
        return json(res, 200, { ok: true, id, client, verify });
      }
      if (req.method === 'DELETE') { const id = url.searchParams.get('id'); if (id && db.clients[id]) { delete db.clients[id]; delete db.variantShown[id]; save(); } return json(res, 200, { ok: true }); }
      return json(res, 405, { error: 'method not allowed' });
    }
    // ----- Test event: dashboard se ek click me Meta ko test Subscribe bheje (asli join ki zaroorat nahi) -----
    if (p === '/api/clients/test-event' && req.method === 'POST') {
      if (!okKey(url)) return json(res, 401, { error: 'unauthorized' });
      let b; try { b = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'bad json' }); }
      const cid = String(b.id || '').trim(); const client = db.clients[cid];
      if (!client) return json(res, 404, { error: 'client not found' });
      if (!client.pixel || !client.metaToken) return json(res, 400, { error: 'Pehle Meta Pixel + Access Token daalo' });
      const names = String(client.metaEvent || 'Lead').split(/[+,]/).map((s) => s.trim()).filter(Boolean); if (!names.length) names.push('Lead');
      const eid = 'test_' + Date.now();
      const user_data = { client_ip_address: '66.102.0.1', client_user_agent: 'Mozilla/5.0 (JoinHub Test)', external_id: [sha256(eid)] };
      const base = { event_time: Math.floor(Date.now() / 1000), action_source: 'website', event_source_url: baseUrl(req) + '/?c=' + cid, user_data,
        custom_data: { content_name: client.channelTitle || client.name, content_category: 'telegram_join', source: 'test' } };
      const body = { data: names.map((name) => ({ ...base, event_name: name, event_id: eid + '_' + name.toLowerCase() })) };
      if (client.metaTestCode) body.test_event_code = client.metaTestCode;
      try {
        const r = await fetch(`https://graph.facebook.com/${CFG.metaVersion}/${client.pixel}/events?access_token=${encodeURIComponent(client.metaToken)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const j = await r.json();
        if (!r.ok) throw new Error(j.error?.message || ('HTTP ' + r.status));
        return json(res, 200, { ok: true, sent: names, isTest: !!client.metaTestCode, received: (j.events_received ?? null) });
      } catch (e) { return json(res, 500, { error: String(e.message || e) }); }
    }
    if (p === '/api/stats') {
      if (!okKey(url)) return json(res, 401, { error: 'unauthorized' });
      const cid = url.searchParams.get('clientId');
      if (cid) { if (!db.clients[cid]) return json(res, 400, { error: 'unknown client' }); return json(res, 200, { clientId: cid, client: db.clients[cid], agg: aggFor(cid), rich: richStats(cid) }); }
      const out = {}; for (const id of Object.keys(db.clients)) { const a = aggFor(id); const c = db.clients[id];
        const hasToken = !!(c.pixel && c.pixel.length >= 6 && c.metaToken && c.metaToken.length > 8);
        const health = !hasToken ? 'off' : (a.capiErr > 0 && a.capiSent === 0 ? 'error' : (a.capiErr > 0 ? 'warn' : 'ok'));
        out[id] = { name: c.name, total: a.total, real: a.real, fake: a.fake, capiSent: a.capiSent, capiErr: a.capiErr, lastCapiErr: a.lastCapiErr, health };
      }
      return json(res, 200, { clients: out, bot: BOT, demo: DEMO, master: !IS_BUYER_COPY, rich: richStats(null) });
    }
    if (p === '/api/subscribers') {
      if (!okKey(url)) return json(res, 401, { error: 'unauthorized' });
      const cid = url.searchParams.get('clientId');
      if (cid && !db.clients[cid]) return json(res, 400, { error: 'unknown client' });
      return json(res, 200, { subscribers: subscriberList(cid || null) });
    }
    // Subscribers ko CSV (Excel) me download karo
    if (p === '/api/subscribers.csv') {
      if (!okKey(url)) return json(res, 401, { error: 'unauthorized' });
      const cid = url.searchParams.get('clientId');
      if (cid && !db.clients[cid]) return json(res, 400, { error: 'unknown client' });
      const rows = subscriberList(cid || null);
      const q = (s) => `"${String(s == null ? '' : s).replace(/"/g, '""')}"`;
      const head = ['Username', 'Name', 'Source', 'From Ad', 'Joined', 'Left', 'In Channel', 'Stay (min)', 'Approved By', 'Meta'];
      const lines = [head.join(',')];
      for (const r of rows) {
        lines.push([q(r.username), q(r.name), q(r.source), q(r.fromAd ? 'yes' : 'no'),
          q(r.joinedAt ? new Date(r.joinedAt).toISOString() : ''), q(r.leftAt ? new Date(r.leftAt).toISOString() : ''),
          q(r.inChannel ? 'yes' : 'no'), q(r.stayMin), q(r.approvedBy), q(r.meta)].join(','));
      }
      const csv = '﻿' + lines.join('\r\n'); // BOM taaki Excel me Hindi/emoji sahi dikhe
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="subscribers-${cid || 'all'}.csv"`, 'Cache-Control': 'no-store' });
      return res.end(csv);
    }
    if (p === '/api/channels') {
      if (!okKey(url)) return json(res, 401, { error: 'unauthorized' });
      return json(res, 200, { channels: Object.values(db.channels || {}) });
    }
    if (p === '/api/settings') {
      if (!okKey(url)) return json(res, 401, { error: 'unauthorized' });
      if (req.method === 'GET') return json(res, 200, { settings: settings(), bot: BOT, demo: DEMO, designs: variants().length });
      if (req.method === 'POST' || req.method === 'PUT') {
        let b; try { b = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'bad json' }); }
        if (b.welcome !== undefined) db.settings.welcome = String(b.welcome).slice(0, 500);
        if (b.autoApprove !== undefined) db.settings.autoApprove = !!b.autoApprove;
        if (b.linkTtlMin !== undefined) db.settings.linkTtlMin = Math.max(5, Math.min(10080, Number(b.linkTtlMin) || 120));
        if (b.autoRedirectSec !== undefined) db.settings.autoRedirectSec = Math.max(0, Math.min(30, Number(b.autoRedirectSec) || 0));
        save();
        return json(res, 200, { ok: true, settings: settings() });
      }
      return json(res, 405, { error: 'method not allowed' });
    }

    // ----- Licensing: buyer copies yahan check-in karti hain (public) -----
    if (p === '/api/license/check' && req.method === 'POST') {
      let b; try { b = JSON.parse(await readBody(req)); } catch { return json(res, 400, { ok: false, reason: 'bad json' }); }
      const key = String(b.key || '').trim(); const host = String(b.host || '').trim().toLowerCase();
      db.licenses ||= {};
      const lic = db.licenses[key];
      if (!lic) return json(res, 200, { ok: false, reason: 'Invalid license key' });
      if (!lic.active) return json(res, 200, { ok: false, reason: 'License locked' });
      if (lic.boundHost && host && lic.boundHost !== host) return json(res, 200, { ok: false, reason: 'Key kisi aur domain par use ho rahi hai' });
      if (!lic.boundHost && host) lic.boundHost = host;   // pehli baar jis domain se aaye, usi se bandh
      lic.lastSeen = Date.now(); lic.lastHost = host || lic.lastHost || ''; save();
      return json(res, 200, { ok: true, config: lic.config || {} });   // per-buyer remote config
    }
    // ----- Licensing admin API (aapke liye, admin key chahiye) -----
    if (p === '/api/license') {
      if (!okKey(url)) return json(res, 401, { error: 'unauthorized' });
      db.licenses ||= {};
      if (req.method === 'GET') return json(res, 200, { licenses: db.licenses });
      if (req.method === 'POST') {
        let b; try { b = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'bad json' }); }
        const action = b.action;
        if (action === 'add') {
          const key = genLicenseKey();
          db.licenses[key] = { active: true, note: String(b.note || '').trim(), boundHost: '', created: Date.now(), lastSeen: 0, lastHost: '' };
          save(); return json(res, 200, { ok: true, key });
        }
        const key = String(b.key || '').trim(); const lic = db.licenses[key];
        if (!lic) return json(res, 404, { error: 'unknown key' });
        if (action === 'lock') lic.active = false;
        else if (action === 'unlock') lic.active = true;
        else if (action === 'unbind') lic.boundHost = '';
        else if (action === 'note') lic.note = String(b.note || '').trim();
        else if (action === 'config') { lic.config = Object.assign(lic.config || {}, (b.config && typeof b.config === 'object') ? b.config : {}); }
        else if (action === 'delete') { delete db.licenses[key]; save(); return json(res, 200, { ok: true }); }
        else return json(res, 400, { error: 'bad action' });
        save(); return json(res, 200, { ok: true, license: lic });
      }
      return json(res, 405, { error: 'method not allowed' });
    }
    // ----- Licensing admin page -----
    if (p === '/licenses' && req.method === 'GET') return send(res, 200, licenseAdminPage());

    // ----- Buyer auto-installer: single command se poora setup (GitHub ki zaroorat nahi) -----
    if (p === '/install.sh' && req.method === 'GET') {
      const sh = `#!/usr/bin/env bash
set -e
echo ""
echo "==================================="
echo "   JoinHub Auto Installer"
echo "==================================="
echo ""
read -p "1) Domain (jaise joinhub.tech): " DOMAIN
read -p "2) Telegram Bot Token: " BOT
read -p "3) Admin Password (koi bhi banao): " ADMPASS
read -p "4) License Key (KING-XXXX-XXXX): " LICKEY
echo ""
echo ">> Node + pm2 install ho raha hai..."
apt-get update -y
curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
apt-get install -y nodejs unzip
npm install -g pm2
echo ">> Software download ho raha hai..."
mkdir -p /opt/joinhub && cd /opt/joinhub
curl -fsSL "https://kingadds.tech/get/joinhub.zip?key=$LICKEY" -o joinhub.zip
if ! unzip -o joinhub.zip >/dev/null 2>&1; then echo "!! Fail: License key galat ya locked ho sakti hai. Provider se sampark karein."; exit 1; fi
rm -f joinhub.zip
echo ">> Settings (.env) ban rahi hai..."
cat > /opt/joinhub/.env <<EOF
TELEGRAM_BOT_TOKEN=$BOT
ADMIN_PASSWORD=$ADMPASS
PORT=3000
PUBLIC_URL=https://$DOMAIN
LICENSE_KEY=$LICKEY
EOF
echo ">> Caddy (HTTPS) install ho raha hai..."
apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gnupg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
apt-get update -y && apt-get install -y caddy
cat > /etc/caddy/Caddyfile <<EOF
$DOMAIN {
    reverse_proxy localhost:3000
}
EOF
systemctl reload caddy || systemctl restart caddy
echo ">> JoinHub chalu ho raha hai..."
cd /opt/joinhub
pm2 delete joinhub >/dev/null 2>&1 || true
pm2 start server.mjs --name joinhub
pm2 save
pm2 startup systemd -u root --hp /root >/dev/null 2>&1 || true
pm2 save
echo ""
echo "==================================="
echo "   HO GAYA!"
echo "   Dashboard: https://$DOMAIN/dashboard.html"
echo "   Password : $ADMPASS"
echo ""
echo "   ZAROORI: domain ki DNS me A record banao:"
echo "   @  ->  is VPS ka IP"
echo "==================================="
`;
      res.writeHead(200, { 'Content-Type': 'text/x-shellscript; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(sh);
    }
    if (p === '/get/joinhub.zip' && req.method === 'GET') {
      const key = (url.searchParams.get('key') || '').trim();
      const lic = db.licenses[key];
      if (!lic || lic.active === false) return json(res, 403, { error: 'invalid or locked license key' });
      const zp = path.join(ROOT, 'JoinHub-Buyer-Copy.zip');
      if (!fs.existsSync(zp)) return json(res, 404, { error: 'package not available' });
      const buf = fs.readFileSync(zp);
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="joinhub.zip"', 'Cache-Control': 'no-store' });
      return res.end(buf);
    }

    // ----- static (sirf dashboard.html — baaki files kabhi serve nahi) -----
    if (req.method === 'GET') {
      if (p === '/admin') return send(res, 302, '', { Location: '/dashboard.html' });
      if (p === '/dashboard.html') { const f = path.join(ROOT, 'dashboard.html'); if (fs.existsSync(f)) return send(res, 200, fs.readFileSync(f), { 'Content-Type': 'text/html; charset=utf-8' }); }
    }
    if (p === '/favicon.ico') return send(res, 204, '');
    send(res, 404, 'Not found');
  } catch (e) { console.error(e); send(res, 500, 'Server error'); }
});

async function boot() {
  if (useUpstash) await loadDbRemote();
  if (IS_BUYER_COPY) await licenseCheck();
  server.listen(CFG.port, onListen);
}
async function onListen() {
  console.log(`\n  JoinHub chal raha hai:`);
  console.log(`  Dashboard : ${CFG.publicUrl || 'http://localhost:' + CFG.port}/dashboard.html   (key: ${CFG.adminKey})`);
  console.log(`  Landing   : /<clientId>  (short)  ya  /?c=<clientId>`);
  console.log(`  Designs   : ${variants().join(', ') || '(koi nahi)'}`);
  console.log(`  Storage   : ${useUpstash ? 'Upstash (permanent) ✓' : 'local file (data/db.json)'}`);
  console.log(`  License   : ${IS_BUYER_COPY ? `BUYER copy (server: ${LICENSE_SERVER}) ${LIC.locked ? '🔒 LOCKED' : '✓ active'}` : 'MASTER (authority, no self-lock)'}`);
  if (DEMO) console.log('  ⚠ DEMO mode: .env me TELEGRAM_BOT_TOKEN daalo for real joins.');
  await checkBot();
  console.log(`  Telegram  : ${BOT.message}\n`);
  refreshMemberCounts();
  pollTelegram();
}
boot();
