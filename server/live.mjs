/* ══════════════════════════════════════════════════════════
   한 하늘 — 모두가 같은 소식을 보는 자리
   ──────────────────────────────────────────────────────────
   하는 일은 둘뿐이다.

     GET  /live   지금 걸려 있는 것을 알려 준다 (누구나)
     POST /cast   그것을 고쳐 쓴다 (열쇠를 아는 이만)

   암호를 게임 안에 적으면 누구나 뜯어 간다. 그래서 맞춰 보는
   일은 여기서만 한다. 게임은 열쇠를 보내기만 하고, 맞는지 아는
   것은 이쪽이다.

   적어 두는 곳
     Key Value(레디스)가 있으면 거기에, 없으면 이 기계의 기억에.
     기억뿐이면 서버가 다시 설 때 소식이 지워진다 — 그때는
     관리자가 다시 걸면 된다.

   필요한 것
     비밀  CAST_CODE   퍼뜨릴 수 있는 열쇠
     설정  REDIS_URL   적어 둘 곳 (없어도 돈다)
   ══════════════════════════════════════════════════════════ */
import http from 'http';
import zlib from 'zlib';
import { AsyncLocalStorage } from 'async_hooks';
const SERVER_VER = '69';                /* 판 번호 — /health 에 보인다 */

const PORT = process.env.PORT || 10000;
const CODE = process.env.CAST_CODE || '';
const KEY = 'baekgwi:live';
/* 한 번에 넣을 수 있는 몫 — 혼자 두드려 끝내지 못하게 막는다 */
const HIT_CAP = 5000;
/* 모든 일은 셋 분 산다 — 그 시각에 와 있던 사람만 받는다(로블록스처럼).
   때는 서버가 잰다. 폰 시계가 틀려도 모두가 같은 셋 분을 겪는다. */
const EV_MS = +process.env.EV_MS || 3 * 60 * 1000;   /* 시험할 때만 줄인다 */
/* 하늘을 가르는 것은 다섯 분 — 이벤트 때만 서 있다가 사라진다 */
const BOSS_MS = +process.env.BOSS_MS || 5 * 60 * 1000;
/* 끝난(거둔·달아난) 적은 이만큼 뒤에 소식에서 아예 걷는다 — 보상을 받으러 올 틈만 남긴다 */
const BOSS_KEEP = 30 * 60 * 1000;
/* ── 행운의 진열 (판 73) ──────────────────────────────────
   백야가 부적(하나 또는 여럿) · 당첨 인원 · 확률 · 최소 참여 인원 · 값 · 참여 시간을 정한다.
   그 시간 동안 「참여」한 사람을 서버가 적어 두고, 시간이 끝나면 서버가 굴린다(crypto) —
   한 사람마다 정한 확률로, 당첨 인원까지만. 최소 인원에 못 미치면 추첨이 없다.
   당첨된 사람의 일일상점에 그 부적이 「재고」로 들어간다(사흘 안에 산다).
   누가 참여했는지 · 누구에게 무엇이 갔는지는 소식(/live)에 싣지 않는다 — 몇 명인지와 당첨자 닉네임만 */
const LUCKY_MIN_MS = +process.env.LUCKY_MIN_MS || 60000;   /* 참여 시간 한 분 — 시험할 때만 줄인다 */
function luckyStep(now) {
  const L = live.lucky; let ch = false;
  if (L && !L.drawn && now > L.until) {
    const P = live.luckyP || { join: {} }, ids = Object.keys(P.join || {});
    const hits = [];
    if (ids.length >= (L.need || 0)) for (const id of ids) if (crypto.randomInt(0, 1000000) < Math.round(L.pct * 10000)) hits.push(id);
    for (let i = hits.length - 1; i > 0; i--) { const j = crypto.randomInt(0, i + 1); [hits[i], hits[j]] = [hits[j], hits[i]]; }
    const win = hits.slice(0, L.qty);
    live.luckyOwed = live.luckyOwed || {};
    for (const id of win) { const card = L.cards[crypto.randomInt(0, L.cards.length)];
      (live.luckyOwed[id] = live.luckyOwed[id] || []).push({ lid: L.id, card, up: !!L.up, price: L.price, at: now }); }
    Object.assign(L, { drawn: true, end: now, n: ids.length, w: win.length, short: ids.length < (L.need || 0), nicks: win.map(id => P.join[id]).slice(0, 20) });
    console.log('행운의 진열 — 추첨:', ids.length, '명 중', win.length, '명');
    ch = true;
  }
  if (L && L.drawn && now > L.end + 15 * 60000) { live.lucky = null; live.luckyP = null; ch = true; }
  /* 받지 못한 당첨은 사흘 */
  if (live.luckyOwed) for (const [id, xs] of Object.entries(live.luckyOwed)) { const keep2 = xs.filter(x => now - x.at < 3 * 86400000); if (keep2.length !== xs.length) { ch = true; if (keep2.length) live.luckyOwed[id] = keep2; else delete live.luckyOwed[id]; } }
  return ch;
}
/* ── 溫 온정의 밤 — 등불 나눔 (판 78) ─────────────────────────
   백야가 퍼뜨리면 정한 시간 동안, 퇴마사가 격려 한 줄(정해 둔 말 가운데 하나)을 실은 등불을 띄우고
   남이 띄운 등불을 받는다. 등불은 먼저 뜬 것부터 — 제 등불은 받지 않는다.
   띄운 사람의 닉네임과 말은 소식(/live)에 남고(모두가 본다), 누가 받았는지는 띄운 사람에게만(warmThx).
   웅덩이(warmP) · 고마움(warmThx)은 소식에 싣지 않는다. 끝나면 서른 분 동안 결과를 보이고 걷는다. */
const WARM_MIN_MS = +process.env.WARM_MIN_MS || 60000;   /* 한 분 — 시험할 때만 줄인다 */
const WARM_WORDS = 8, WARM_GIVE = 5, WARM_FRESH = 3, WARM_POOL = 3000;
function warmStep(now) {
  const W = live.warm; let ch = false;
  if (W && !W.done && now > W.until) { W.done = true; W.end = now; ch = true; }
  if (W && W.done && now > W.end + 30 * 60000) { live.warm = null; live.warmP = null; ch = true; }
  if (live.warmThx) for (const [id, xs] of Object.entries(live.warmThx)) { const k2 = xs.filter(x => now - x.at < 3 * 86400000);
    if (k2.length !== xs.length) { ch = true; if (k2.length) live.warmThx[id] = k2; else delete live.warmThx[id]; } }
  return ch;
}
/* 때가 지난 것을 거둔다 — 읽을 때마다 한 번씩 */
function expire(now) {
  let changed = false;
  if (live.event && live.eventUntil && now > live.eventUntil) { live.event = ''; changed = true; }
  if (live.rain && live.rain.until && now > live.rain.until) { live.rain = null; changed = true; }
  if (live.gift && live.gift.until && now > live.gift.until) { live.gift = null; changed = true; }
  if (live.music && live.music.until && now > live.music.until) { live.music = null; changed = true; }
  if (live.cut && now - live.cut.at > 120000) { live.cut = null; changed = true; }
  if (live.autofree && now > live.autofree.until) { live.autofree = null; changed = true; }
  if (live.count && now > live.count.until + 15000) { live.count = null; changed = true; }
  if (live.devjoin && now - live.devjoin.at > 3 * 60 * 1000) { live.devjoin = null; changed = true; }
  if (live.egg && now > live.egg.until) { live.egg = null; changed = true; }
  if (live.buff && now > live.buff.until) { live.buff = null; changed = true; }
  if (live.fx && now > live.fx.until) { live.fx = null; changed = true; }
  if (live.scode && now > live.scode.until) { live.scode = null; changed = true; }
  if (live.cpn && now > live.cpn.until) { live.cpn = null; changed = true; }
  if (live.sale && now > live.sale.until) { live.sale = null; changed = true; }
  if (live.deckx && now > live.deckx.until) { live.deckx = null; changed = true; }
  if (live.dspawn && now > live.dspawn.until) { live.dspawn = null; changed = true; }
  if (luckyStep(now)) changed = true;                                     /* 행운의 진열 — 추첨 · 걷기 (판 73) */
  if (warmStep(now)) changed = true;                                      /* 온정의 밤 — 끝 · 걷기 (판 78) */
  if (live.wheel && live.wheel.done && now > live.wheel.landAt + 25000) { live.wheel = null; live.wheelP = null; changed = true; }
  if (live.mails && live.mails.some(m => now > m.until)) { live.mails = live.mails.filter(m => now <= m.until); changed = true; }
  if (live.hbForce && now > live.hbForce.until) { live.hbForce = null; changed = true; }
  if (live.ndForce && now > live.ndForce.until) { live.ndForce = null; changed = true; }
  if (live.trial && now > live.trial.until) { live.trial = null; changed = true; }
  if (live.maint && now > live.maint.until) { live.maint = null; changed = true; }
  if (live.devboss && now > live.devboss.until + 2 * 60000) { live.devboss = null; changed = true; }
  if (live.shadow && !live.shadow.done && now > live.shadow.until) { Object.assign(live.shadow, { done: true, end: now }); changed = true; }
  if (live.shadow && live.shadow.done && now - (live.shadow.end || now) > 5 * 60000) { live.shadow = null; changed = true; }
  if (bombStep(now)) changed = true;
  /* 백귀야행 — 카드 대전 동안은 시간이 멈춘다. 때가 다하면 끝(못 채웠다), 끝난 뒤 두 분 지나 걷는다 */
  const mc = live.march;
  if (mc) {
    const rainOn = !!(live.rain && now < (+live.rain.until || 0));
    if (!mc.done && rainOn) { if (!mc.pauseAt) { mc.pauseAt = now; changed = true; } }
    else if (mc.pauseAt) { mc.until += now - mc.pauseAt; mc.pauseAt = 0; changed = true; }
    if (!mc.done && !mc.pauseAt && now > mc.until) { mc.done = true; mc.win = false; mc.end = now; changed = true; }
    if (mc.done && now - (mc.end || now) > 2 * 60 * 1000) { live.march = null; changed = true; }
  }
  /* 숨은 부적 — 때가 지나고 한 분 뒤 걷는다 */
  if (live.hunt && now > live.hunt.until + 60000) { live.hunt = null; changed = true; }
  /* 투표 — 때가 되면 마감하고, 열 분 뒤 걷는다(결과를 볼 틈) */
  if (live.poll && !live.poll.done && now > live.poll.until) { pollFinish(now); changed = true; }
  if (live.poll && live.poll.done && now - live.poll.until > 10 * 60 * 1000) { live.poll = null; changed = true; }
  const b = live.boss;
  if (b && !b.done && !b.fled) {
    /* 끝나는 때(until)가 생기기 전에 세운 적은 until 이 없어 영원히 서 있었다.
       세운 때(at)부터 BOSS_MS 가 지나면 무엇이든 거둔다 — 더 길게 적혀 있어도 줄인다 */
    const born = +b.born || +b.at || 0;
    const end = Math.min(+b.until || Infinity, born ? born + BOSS_MS + (+b.ext || 0) : Infinity);
    if (!born && !b.until) { b.fled = true; b.end = now; changed = true; }
    else if (now > end) { b.fled = true; b.end = now; changed = true;
      console.log('달아났다:', b.n, '· 남은', b.hp); }
    else if (b.until !== end) { b.until = end; changed = true; }
  }
  /* 끝난 지 오래된 적은 소식에서 걷는다 */
  if (b && (b.done || b.fled) && now - (+b.end || +b.at || 0) > BOSS_KEEP) { live.boss = null; changed = true; }
  return changed;
}

/* 소식 한 장 — 이것이 전부다
     gift  이벤트에 온 이에게 뿌리는 것. id 가 바뀌면 새 선물이다.
     boss  모두가 함께 치는 적. hp 가 0 이 되면 끝난 것이고,
           친 사람들(who)만 보상을 받는다. */
let live = {
  notice: '', noticeAt: 0, event: '', eventAt: 0, version: 0, apk: '', at: 0,
  gift: null,          /* { id, cards:[], say, at } */
  boss: null,          /* { id, n, g, hp, max, reward, done, at, hits } */
  sched: []            /* 예약 { id, at, label, patch, done } */
};
const WHO_KEY = 'baekgwi:boss:who';   /* 친 사람들 — 보스마다 따로 */

/* ── 적어 두는 곳 ───────────────────────────────────────── */
let redis = null;
async function store() {
  if (redis !== null) return redis;
  if (!process.env.REDIS_URL) { redis = false; return false; }
  try {
    const { createClient } = await import('redis');
    const c = createClient({ url: process.env.REDIS_URL });
    c.on('error', e => console.error('적어 두는 곳:', e.message));
    await c.connect();
    redis = c;
    const s = await c.get(KEY);
    if (s) { live = Object.assign(live, JSON.parse(s)); console.log('지난 소식을 되살렸다'); }
  } catch (e) {
    console.error('적어 두는 곳을 못 열었다 —  기억으로만 간다:', e.message);
    redis = false;
  }
  return redis;
}
async function keep() {
  const c = await store();
  if (c) { try { await c.set(KEY, JSON.stringify(live)); } catch (e) { console.error('적기', e.message); } }
}

/* ══════════════════════════════════════════════════════════
   장부 — 이름을 걸어 두고, 걸어 둔 것을 찾아 준다
   ──────────────────────────────────────────────────────────
   어디에 적는가
     DATABASE_URL 이 있으면 Postgres 에 (오래 간다)
     없으면 Key Value 에 (서버가 다시 서도 남는다)
     그것도 없으면 이 기계의 기억에 (다시 서면 지워진다)

   두 벌을 두는 까닭
     게임은 제 기계에도 늘 저장한다. 장부는 그것을 옮겨 주는
     다리일 뿐이다. 그러니 장부가 비어도 아무도 제 판을 잃지
     않는다 — 다른 기계로 못 옮길 뿐이다.

   암호는 그대로 적지 않는다
     사람마다 다른 소금을 치고 scrypt 로 갈아 둔다. 장부를
     통째로 가져가도 암호는 되살릴 수 없다.
   ══════════════════════════════════════════════════════════ */
import crypto from 'crypto';

let pg = null;
async function db() {
  if (pg !== null) return pg;
  if (!process.env.DATABASE_URL) { pg = false; return false; }
  try {
    const { default: pgmod } = await import('pg');
    const p = new pgmod.Pool({ connectionString: process.env.DATABASE_URL,
                               ssl: { rejectUnauthorized: false }, max: 3 });
    await p.query(`create table if not exists souls(
      id text primary key, salt text not null, hash text not null,
      made bigint not null, save text, saved bigint default 0)`);
    await p.query(`create table if not exists tokens(
      tok text primary key, id text not null, made bigint not null)`);
    pg = p;
    console.log('장부를 Postgres 에 둔다');
  } catch (e) {
    console.error('Postgres 를 못 열었다 — 다른 곳에 적는다:', e.message);
    pg = false;
  }
  return pg;
}

/* 세 곳 가운데 있는 곳에 적는다 */
const mem = new Map();
async function put(k, v) {
  const c = await store();
  if (c) { await c.set(k, JSON.stringify(v)); return; }
  mem.set(k, JSON.stringify(v));
}
async function get(k) {
  const c = await store();
  const s = c ? await c.get(k) : mem.get(k);
  try { return s ? JSON.parse(s) : null; } catch (e) { return null; }
}

const scrypt = (pw, salt) => new Promise((ok, no) =>
  crypto.scrypt(pw, salt, 32, (e, b) => e ? no(e) : ok(b.toString('hex'))));

/* 이름은 짧고 눈에 보이는 글자만 — 헷갈리는 이름을 막는다 */
function nameOk(s) { return typeof s === 'string' && /^[a-zA-Z0-9가-힣_.-]{2,20}$/.test(s); }

/* ── 닉네임 ─────────────────────────────────────────────────
   아이디(로그인용)와 따로, 남에게 보이는 이름. 채팅·멀티·랭킹에 이것이 뜬다.
   겹치지 않는다(대소문자 무시). 「백야」는 관리자(퍼뜨리기 열쇠를 쥔 사람)만 쓴다 —
   그 밖에 백야·관리자·운영 따위가 섞인 이름과 거친 말은 못 쓴다.
     nick:<아이디> → 닉네임      nk:<닉네임 소문자> → 아이디
   ────────────────────────────────────────────────────────── */
const NICK_RE = /^[a-zA-Z0-9가-힣_]{2,12}$/;
const NICK_BAN = /백야|baekya|백\s*야|백사|baeksa|관리자|운영|개발자|admin|^gm$|씨발|시발|병신|좆|존나|개새|fuck|shit|bitch/i;
const nickMem = new Map();
async function nickOf(id) {
  if (!id) return '';
  if (nickMem.has(id)) return nickMem.get(id);
  const n = (await get('nick:' + id)) || '';
  if (nickMem.size > 50000) nickMem.clear();
  nickMem.set(id, n);
  return n;
}
async function nickFree(nick, id) { const o = await get('nk:' + nick.toLowerCase()); return !o || o === id; }
function nickWhy(nick, dev) {
  if (!NICK_RE.test(nick)) return '닉네임은 2~12 글자, 한글·영문·숫자·_ 만';
  if (NICK_BAN.test(nick) && !(dev && (nick === '백야' || nick === '백사'))) return '쓸 수 없는 닉네임이다 (백야·관리자·운영 따위, 거친 말)';
  return '';
}
/* 닉네임은 두 달에 한 번 바꾼다 — 처음 정하는 것(가입·옛 계정)은 세지 않는다. 관리자는 매이지 않는다 */
const NICK_GAP = 60 * 86400000;
async function nickSet(id, nick, dev) {
  const why = nickWhy(nick, dev); if (why) return why;
  if (!(await nickFree(nick, id))) return '이미 누가 쓰는 닉네임이다';
  const old = await nickOf(id);
  const change = old && old.toLowerCase() !== nick.toLowerCase();
  if (change && !dev) {
    const at = +(await get('nkat:' + id)) || 0, left = at + NICK_GAP - Date.now();
    if (left > 0) return `닉네임은 두 달에 한 번 바꿀 수 있다 — ${Math.ceil(left / 86400000)}일 뒤에`;
  }
  if (change) await put('nkat:' + id, Date.now());
  if (old && old.toLowerCase() !== nick.toLowerCase()) await put('nk:' + old.toLowerCase(), null);
  await put('nk:' + nick.toLowerCase(), id);
  await put('nick:' + id, nick);
  nickMem.set(id, nick);
  return '';
}
/* 판 74 — 잠금 장부가 넘칠 때 통째로 비우지 않는다(남의 키를 잔뜩 넣어 잠금을 풀던 길).
   지난 것부터 걷고, 그래도 넘치면 가장 오래 손대지 않은 것부터. 걸린 것은 손댈 때마다 뒤로 옮긴다 */
function mapTrim(m, max, ttl, now, atOf) {
  if (m.size <= max) return;
  for (const [k, v] of m) if (now - (atOf(v) || 0) > ttl) m.delete(k);
  if (m.size <= max) return;
  let drop = m.size - Math.floor(max * .9);
  for (const k of m.keys()) { if (drop-- <= 0) break; m.delete(k); }
}
const lastAt = v => Array.isArray(v) ? v[v.length - 1] : v && v.at;
/* 로그인을 거듭 틀리면 그 아이디는 잠시 잠근다 — 비밀번호를 하나씩 대 보는 것을 막는다 */
const loginFail = new Map();
const LOGIN_TRIES = 8, LOGIN_LOCK = 10 * 60 * 1000;
/* 찾기 암호 두드리기 — 서른 분에 정해 둔 수까지 */
const RC_FAIL = new Map(), RC_LOCK = 30 * 60 * 1000;
function rcLocked(k, now, n) { const f = RC_FAIL.get(k); return f && f.n >= n && now - f.at < RC_LOCK ? Math.ceil((RC_LOCK - (now - f.at)) / 60000) : 0; }
function rcMiss(k, now) { const f = RC_FAIL.get(k) || { n: 0, at: now }; if (now - f.at > RC_LOCK) f.n = 0; f.n++; f.at = now; RC_FAIL.delete(k); RC_FAIL.set(k, f); mapTrim(RC_FAIL, 50000, RC_LOCK, now, lastAt); }
function loginLocked(id, now) { const f = loginFail.get(id); return f && f.n >= LOGIN_TRIES && now - f.at < LOGIN_LOCK ? Math.ceil((LOGIN_LOCK - (now - f.at)) / 60000) : 0; }
function loginMiss(id, now) { const f = loginFail.get(id) || { n: 0, at: now }; if (now - f.at > LOGIN_LOCK) { f.n = 0; } f.n++; f.at = now; loginFail.delete(id); loginFail.set(id, f); mapTrim(loginFail, 50000, LOGIN_LOCK, now, lastAt); }
/* 너무 흔한 비밀번호는 새로 만들 때 받지 않는다 */
const PW_WEAK = /^(1234567?8?9?0?|12345678|123456789|1234567890|password\d*|qwerty\w*|asdf\w*|111111+|000000+|abc123\w*|iloveyou|a123456)$/i;
function pwWhy(pw, id) {
  if (pw.length < 8) return '비밀번호는 8자 이상';
  if (pw.length > 60) return '비밀번호가 너무 길다';
  if (PW_WEAK.test(pw) || /^(.)\1+$/.test(pw)) return '너무 쉬운 비밀번호다 — 남이 맞히기 쉽다';
  if (id && pw.toLowerCase().includes(id.toLowerCase())) return '비밀번호에 아이디를 넣지 마시오';
  return '';
}

async function soulGet(id) {
  const p = await db();
  if (p) { const r = await p.query('select * from souls where id=$1', [id]);
           return r.rows[0] || null; }
  return await get('u:' + id);
}
async function soulPut(s) {
  const p = await db();
  if (p) { await p.query(
    `insert into souls(id,salt,hash,made,save,saved) values($1,$2,$3,$4,$5,$6)
     on conflict(id) do update set salt=$2,hash=$3,save=$5,saved=$6`,
    [s.id, s.salt, s.hash, s.made, s.save || null, s.saved || 0]); return; }
  await put('u:' + s.id, s);
}
async function tokMake(id) {
  const tok = crypto.randomBytes(24).toString('hex');
  const p = await db();
  if (p) await p.query('insert into tokens(tok,id,made) values($1,$2,$3)', [tok, id, Date.now()]);
  else await put('t:' + tok, { id, made: Date.now() });
  return tok;
}
async function tokWho(tok) {
  if (typeof tok !== 'string' || !/^[0-9a-f]{48}$/.test(tok)) return null;
  const p = await db(); let id = null, made = 0;
  if (p) { const r = await p.query('select id, made from tokens where tok=$1', [tok]);
           if (r.rows[0]) { id = r.rows[0].id; made = +r.rows[0].made || 0; } }
  else { const t = await get('t:' + tok); if (t) { id = t.id; made = +t.made || 0; } }
  if (!id) return null;
  /* 판 69 — 한 해 묵은 표는 다시 들어오게 · 비밀번호를 바꾸기 전에 낸 표는 풀린다 · 지운 계정의 표는 없는 것 */
  if (made && Date.now() - made > TOK_TTL) return null;
  const ua = await uaGet(id);
  if (ua.gone) return null;
  if (ua.pwAt && made && made < ua.pwAt) return null;
  return id;
}
/* 계정의 표 상태 — { pwAt 비밀번호 바꾼 때, delUntil 지우기로 한 때, gone 지운 때 } · 한 분 동안 기억 */
const TOK_TTL = 365 * 86400000;
const uaMem = new Map();
async function uaGet(id) {
  const c = uaMem.get(id); if (c && Date.now() - c.at < 60000) return c.v;
  const v = (await get('ua:' + id)) || {};
  if (uaMem.size > 50000) uaMem.clear();
  uaMem.set(id, { v, at: Date.now() }); return v;
}
async function uaSet(id, patch) { const v = Object.assign({}, await uaGet(id), patch); await put('ua:' + id, v); uaMem.set(id, { v, at: Date.now() }); return v; }


/* ══════════════════════════════════════════════════════════
   밴 · 회원 관리 — 백야만
   ──────────────────────────────────────────────────────────
   앱마다 제 기계의 표(meId — 「기기 번호」)를 지닌다. 로그인·저장 때
   그 번호를 아이디와 함께 적어 두었다가(ud:<아이디>), 백야가 아이디를
   밴하면 그 아이디가 쓰던 기기를 모두 함께 막는다. 막힌 기기는
   소식(/live)부터 「이용 정지」만 받고, 로그인·가입·저장·채팅이 모두 막힌다.
   밴한 뒤에 그 아이디로 다른 기기에서 들어오려 하면 그 기기도 막는다.
     bans        { acct: {아이디: {at, why}}, dev: {기기: {at, id}} }
     ud:<아이디>  그 아이디가 쓴 기기들 (최근 20)
     um:<아이디>  { made, last } — 회원 목록에 보이는 때
   ══════════════════════════════════════════════════════════ */
let bans = null;
async function banLoad() {
  if (!bans) { bans = (await get('bans')) || {}; bans.acct = bans.acct || {}; bans.dev = bans.dev || {}; }
  return bans;
}
async function banKeep() { await put('bans', bans); }
const DEV_RE = /^[\w-]{4,64}$/;
const BAN_SAY = '이 기기는 이용이 정지되었습니다';
async function banWhy(id, d) {
  const b = await banLoad();
  if (id && b.acct[id]) return b.acct[id].why || BAN_SAY;
  if (d && b.dev[d]) return (b.dev[d].id && b.acct[b.dev[d].id] && b.acct[b.dev[d].id].why) || BAN_SAY;
  return '';
}
const udMem = new Map();
async function devsOf(id) {
  let s = udMem.get(id);
  if (!s) { s = new Set((await get('ud:' + id)) || []); if (udMem.size > 20000) udMem.clear(); udMem.set(id, s); }
  return s;
}
/* 이 아이디가 이 기기에서 들어왔다 — 이미 밴된 아이디면 이 기기도 막는다 */
async function devLink(id, d) {
  if (!id || !DEV_RE.test(d || '')) return;
  const s = await devsOf(id);
  if (!s.has(d)) { s.add(d); const arr = [...s].slice(-20); udMem.set(id, new Set(arr)); await put('ud:' + id, arr); }
  const b = await banLoad();
  if (b.acct[id] && !b.dev[d]) { b.dev[d] = { at: Date.now(), id }; await banKeep(); }
}
/* ══ 계정 지우기 (판 69) — 신청하고 이레가 지나면 장부에서 지운다. 그 사이 다시 들어오면 신청을 무른다
     지우는 것: 계정 · 표 · 닉네임 · 프로필 · 벗 · 암자 · 방명록 · 우편 · 찾기 암호 · 기기 · 대전 기록 · 이모티콘 · 길드 자리 ══ */
const DEL_WAIT = +process.env.DEL_WAIT_MS || 7 * 86400000;       /* 시험할 때만 줄인다 */
async function delList() { return (await get('dellist')) || []; }
async function acctPurge(id) {
  const nick = await nickOf(id);
  const p = await db();
  if (p) { await p.query('delete from souls where id=$1', [id]); await p.query('delete from tokens where id=$1', [id]); }
  else await put('u:' + id, null);
  if (nick) await put('nk:' + nick.toLowerCase(), null);
  for (const k of ['nick:', 'nkat:', 'pf:', 'fr:', 'hm:', 'hg:', 'ml:', 'mlc:', 'rc:', 'ud:', 'um:', 'mp:', 'gc:', 'gleft:', 'emo:', 'dl:'])
    await put(k + id, null);
  nickMem.delete(id); udMem.delete(id);
  const gid = await get('gm:' + id);
  if (gid) {
    const g = await get('gd:' + gid);
    if (g) {
      g.members = (g.members || []).filter(x => x !== id); g.officers = (g.officers || []).filter(x => x !== id);
      if (!g.members.length) { await put('gd:' + gid, null); await put('gname:' + String(g.name || '').toLowerCase(), null); await put('gdlist', ((await get('gdlist')) || []).filter(x => x !== gid)); }
      else { if (g.owner === id) g.owner = g.members[0]; await put('gd:' + gid, g); }
    }
    await put('gm:' + id, null);
  }
  await uaSet(id, { gone: Date.now(), delUntil: 0 });
  console.log('계정을 지웠다:', id);
}
async function delSweep() {
  try {
    await store(); const now = Date.now(), L = await delList(), keep0 = [];
    for (const x of L) {
      const ua = await uaGet(x.id);
      if (!ua.delUntil) continue;                         /* 무른 것 */
      if (ua.delUntil <= now) { try { await acctPurge(x.id); } catch (e) { console.error('지우기', x.id, e.message); keep0.push(x); } }
      else keep0.push(x);
    }
    if (keep0.length !== L.length) await put('dellist', keep0);
  } catch (e) { console.error('지우기 돌기', e.message); }
}
setInterval(delSweep, +process.env.DEL_SWEEP_MS || 30 * 60000).unref();
setTimeout(delSweep, +process.env.DEL_SWEEP_MS || 60000).unref();

/* ══ 오류 알림 (판 69) — 앱에서 터진 오류를 묶어 센다. 기기마다 한 시간에 서른 · 하루 삼천까지. 백야 · 백사만 본다 ══ */
const ERR_KEEP = 300, errDev = new Map();
let errs = null, errDayN = { d: '', n: 0 }, _errT = 0;
async function errLoad() { if (!errs) errs = (await get('errs')) || {}; return errs; }
function errSaveSoon() { if (_errT) return; _errT = setTimeout(async () => { _errT = 0; try { await put('errs', errs); } catch (e) {} }, 5000); }

const umTouched = new Map();
async function umTouch(id, made) {
  const now = Date.now();
  if (!made && now - (umTouched.get(id) || 0) < 10 * 60 * 1000) return;   /* 열 분에 한 번만 적는다 */
  umTouched.set(id, now); if (umTouched.size > 50000) umTouched.clear();
  const m = (await get('um:' + id)) || {};
  if (made) m.made = made;
  m.last = now;
  await put('um:' + id, m);
}
/* 모든 아이디 — 장부가 어디 있든 */
async function soulIds() {
  const ids = new Set(), made = {};
  const p = await db();
  if (p) for (const r of (await p.query('select id, made from souls')).rows) { ids.add(r.id); made[r.id] = +r.made; }
  const c = await store();
  if (c) { for await (const k of c.scanIterator({ MATCH: 'u:*', COUNT: 500 })) for (const kk of (Array.isArray(k) ? k : [k])) ids.add(kk.slice(2)); }
  else for (const k of mem.keys()) if (k.startsWith('u:')) ids.add(k.slice(2));
  return { ids: [...ids], made };
}

/* ══════════════════════════════════════════════════════════
   뒷받침(백업) — 무료 서버가 지워져도 장부는 살아남게
   ──────────────────────────────────────────────────────────
   Key Value(무료)는 디스크에 적지 않는다 — 다시 서면 비어 버린다.
   Postgres(무료)는 한 달 뒤 사라진다. 그래서 장부 전체를 잠가(AES-256-GCM)
   /backup 으로 내어 주고, GitHub 이 주기적으로 받아 릴리스 「backup」에 걸어 둔다.
   서버가 빈 채로 서면(계정이 하나도 없으면) BACKUP_FROM 에서 받아 되살린다.
     BACKUP_PASS   잠그는 열쇠 — 이것 없이는 아무도 풀 수 없다(잃으면 되살릴 수 없다)
     BACKUP_FROM   되살릴 때 받아 올 곳 (릴리스의 latest.bin)
   ══════════════════════════════════════════════════════════ */
function bkKey() { return crypto.scryptSync(process.env.BACKUP_PASS, 'baekgwi-backup-v1', 32); }
function bkSeal(obj) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', bkKey(), iv);
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([Buffer.from('BGB1'), iv, c.getAuthTag(), ct]).toString('base64');
}
function bkOpen(b64) {
  const buf = Buffer.from(String(b64).trim(), 'base64');
  if (buf.slice(0, 4).toString() !== 'BGB1') throw new Error('뒷받침 모양이 아니다');
  const iv = buf.slice(4, 16), tag = buf.slice(16, 32), ct = buf.slice(32);
  const d = crypto.createDecipheriv('aes-256-gcm', bkKey(), iv); d.setAuthTag(tag);
  return JSON.parse(Buffer.concat([d.update(ct), d.final()]).toString('utf8'));
}
/* 적어 둔 것을 모두 모은다 — 계정(u:) · 들어와 있는 표(t:) · 결제(pay:) · 소식 */
async function bkCollect() {
  const out = { v: 1, at: Date.now(), live, kv: {}, pg: null };
  const c = await store();
  if (c) {
    for (const pat of ['u:*', 't:*', 'pay:*', 'g:*', 'mp:*', 'mptop', 'nick:*', 'nk:*', 'bans', 'ud:*', 'um:*', 'clears', 'ht:*', 'hbw:*', 'ml:*', 'mlc:*', 'pf:*', 'fr:*', 'rk:*', 'rkv:*', 'scc:*', 'rc:*', 'nkat:*', 'emo:*', 'mpseason', 'mphall', 'gd:*', 'gm:*', 'gname:*', 'gdlist']) {
      for await (const k of c.scanIterator({ MATCH: pat, COUNT: 500 })) {
        const keys = Array.isArray(k) ? k : [k];
        for (const kk of keys) { const v = await c.get(kk); if (v != null) out.kv[kk] = v; }
      }
    }
  } else for (const [k, v] of mem) if (/^(u|t|pay|g|mp|nick|nk|ud|um|ht|hbw|ml|mlc|pf|fr|rk|rkv):|^(mptop|bans|clears)$/.test(k)) out.kv[k] = v;
  const p = await db();
  if (p) out.pg = { souls: (await p.query('select * from souls')).rows, tokens: (await p.query('select * from tokens')).rows };
  return out;
}
async function bkCount() {
  const c = await store();
  if (c) { for await (const k of c.scanIterator({ MATCH: 'u:*', COUNT: 100 })) return (Array.isArray(k) ? k.length : 1); return 0; }
  let n = 0; for (const k of mem.keys()) if (k.startsWith('u:')) n++;
  const p = await db();
  if (p) n += +(await p.query('select count(*) n from souls')).rows[0].n;
  return n;
}
/* 빈 채로 섰으면 되살린다 — 계정이 하나라도 있으면 건드리지 않는다 */
async function bkRestore() {
  if (!process.env.BACKUP_PASS || !process.env.BACKUP_FROM) return;
  try {
    if (await bkCount() > 0) return;
    const r = await fetch(process.env.BACKUP_FROM, { redirect: 'follow' });
    if (!r.ok) { console.log('되살릴 뒷받침이 없다 (' + r.status + ')'); return; }
    const d = bkOpen(await r.text());
    const c = await store();
    let n = 0;
    for (const [k, v] of Object.entries(d.kv || {})) { if (c) await c.set(k, v); else mem.set(k, v); n++; }
    const p = await db();
    if (p && d.pg) {
      for (const x of d.pg.souls || []) await p.query(`insert into souls(id,salt,hash,made,save,saved) values($1,$2,$3,$4,$5,$6)
        on conflict(id) do nothing`, [x.id, x.salt, x.hash, x.made, x.save, x.saved]);
      for (const x of d.pg.tokens || []) await p.query(`insert into tokens(tok,id,made) values($1,$2,$3) on conflict(tok) do nothing`, [x.tok, x.id, x.made]);
    }
    /* 예약·보스 같은 소식도 — 지금 소식이 비어 있을 때만 */
    if (d.live && !live.at) { live = Object.assign(live, d.live); await keep(); }
    console.log(`뒷받침에서 되살렸다 — ${n}개 · ${new Date(d.at).toISOString()} 의 것`);
  } catch (e) { console.error('되살리지 못했다:', e.message); }
}
setTimeout(() => { bkRestore(); }, 1500);
/* 서버는 그대로인데 Key Value 만 다시 서 비는 일도 있다 — 열 분마다 살핀다 */
setInterval(() => { bkRestore(); }, 10 * 60 * 1000);

/* 같은 곳에서 너무 자주 두드리면 잠시 물린다 */
const knocks = new Map();
/* 판 69 — 한 곳에서 계정을 마구 만들지 못하게: 한 시간에 여섯 · 한 기기에서 하루 셋 (scrypt 는 무겁다) */
const signupLog = new Map();
function signupTooMany(ip, dev, now) {
  const hit = (k, win, max) => { const l = (signupLog.get(k) || []).filter(t => now - t < win); if (l.length >= max) { signupLog.set(k, l); return true; } l.push(now); signupLog.set(k, l); return false; };
  mapTrim(signupLog, 50000, 86400000, now, lastAt);
  return hit('ip|' + ip, 3600000, 6) || (DEV_RE.test(dev || '') && hit('dv|' + dev, 86400000, 3));
}
const signingUp = new Set();                       /* 같은 아이디를 동시에 두 번 만들지 못하게 */
function tooMany(ip) {
  const now = Date.now(), w = knocks.get(ip) || [];
  const recent = w.filter(t => now - t < 60000);
  recent.push(now);
  knocks.set(ip, recent);
  mapTrim(knocks, 20000, 60000, now, lastAt);
  return recent.length > 20;
}


/* ══════════════════════════════════════════════════════════
   값 치른 것을 확인한다 — 게임이 스스로 믿지 않게
   ──────────────────────────────────────────────────────────
   예전에는 결제창에서 돌아온 주소(order_id·request_id)만 보고
   게임이 VIP·스킨을 내주었다. 주소는 누구나 손으로 적을 수 있다.
   이제 서버가 결제 회사에 직접 물어 「정말 치렀는가」를 보고,
   한 번 쓴 결제는 적어 두어 두 번 받지 못하게 한다.

   설정 (Render 의 Environment 에서)
     CREEM_API_KEY     Creem 대시보드의 API 키 (웹판 결제)
     CREEM_TEST=1      시험 결제를 확인할 때
     GOOGLE_PLAY_SA    Play 결제 — 구글 서비스 계정 JSON 한 덩어리
   설정이 없으면 확인하지 않고 「준비 중」이라고만 답한다(내주지 않는다).
   ══════════════════════════════════════════════════════════ */
const PAY_PRODUCTS = {                                  /* 결제 회사의 상품 → 게임 속 물건 */
  prod_1yYgNhC1QxUEf5YmAeqdPR: 'vip', prod_6KWjViSKaLkvPLOYjkhirx: 'skin',
  vip_package: 'vip', skin_box: 'skin'
};
const PLAY_PKG = process.env.PLAY_PACKAGE || 'kr.baekgwi.game';
/* 한 결제는 한 사람에게 한 번 — 누가 받았는지 적어 둔다 */
async function payClaim(ref, who) {
  const k = 'pay:' + ref, had = await get(k);
  if (had && had.who && who && had.who !== who) return false;
  if (!had) await put(k, { who: who || '', at: Date.now() });
  return true;
}
async function creemCheck(checkoutId) {
  const key = process.env.CREEM_API_KEY;
  if (!key) return { ok: false, code: 503, why: '결제 확인이 아직 준비되지 않았다' };
  const base = process.env.CREEM_BASE || (process.env.CREEM_TEST === '1' ? 'https://test-api.creem.io' : 'https://api.creem.io');
  const r = await fetch(base + '/v1/checkouts?checkout_id=' + encodeURIComponent(checkoutId),
                        { headers: { 'x-api-key': key } });
  if (!r.ok) return { ok: false, code: 402, why: '그런 결제를 찾지 못했다 (' + r.status + ')' };
  const c = await r.json();
  const pid = c.product && typeof c.product === 'object' ? c.product.id : c.product;
  const item = PAY_PRODUCTS[pid];
  const paid = c.status === 'completed' || (c.order && (c.order.status === 'paid' || c.order.status === 'completed'));
  if (!paid) return { ok: false, code: 402, why: '아직 값이 치러지지 않았다' };
  if (!item) return { ok: false, code: 402, why: '모르는 물건이다' };
  return { ok: true, item, qty: Math.max(1, Math.min(11, parseInt(c.units, 10) || 1)) };
}
/* 구글 — 서비스 계정으로 잠깐 쓰는 출입증을 받는다 */
let _gTok = null;
async function googleToken() {
  if (_gTok && _gTok.exp > Date.now() + 60000) return _gTok.tok;
  const sa = JSON.parse(process.env.GOOGLE_PLAY_SA);
  const now = Math.floor(Date.now() / 1000);
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = b64({ alg: 'RS256', typ: 'JWT' });
  const body = b64({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/androidpublisher',
                     aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  const sig = crypto.createSign('RSA-SHA256').update(head + '.' + body).sign(sa.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + head + '.' + body + '.' + sig });
  const j = await r.json();
  if (!j.access_token) throw new Error('구글 출입증을 못 받았다');
  _gTok = { tok: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return _gTok.tok;
}
async function playCheck(productId, token) {
  if (!process.env.GOOGLE_PLAY_SA) return { ok: false, code: 503, why: 'Play 결제 확인이 아직 준비되지 않았다' };
  const t = await googleToken();
  const u = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PLAY_PKG}` +
            `/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(token)}`;
  const r = await fetch(u, { headers: { authorization: 'Bearer ' + t } });
  if (!r.ok) return { ok: false, code: 402, why: '구글이 그런 결제를 모른다 (' + r.status + ')' };
  const p = await r.json();
  if (p.purchaseState !== 0) return { ok: false, code: 402, why: '값이 치러지지 않았다' };
  const item = PAY_PRODUCTS[productId];
  if (!item) return { ok: false, code: 402, why: '모르는 물건이다' };
  return { ok: true, item, qty: 1 };
}

/* 모두의 적을 치는 손은 따로 센다.
   폰은 통신사 하나 아래 수많은 사람이 IP 하나를 나눠 쓴다(학교·집
   와이파이도 그렇다). 장부처럼 IP 로 분에 스무 번만 받으면 함께 치는
   사람들이 서로를 막는다. 한 사람(who)은 한 셈 반에 한 번, 한 IP 는
   분에 육백 번까지 받는다. 한 번에 넣는 몫은 HIT_CAP 이 막는다. */
const hitWho = new Map(), hitIp = new Map();
function hitTooFast(who, ip) {
  const now = Date.now();
  if (hitWho.size > 50000) hitWho.clear();
  if (hitIp.size > 5000) hitIp.clear();
  if (who) {
    if (now - (hitWho.get(who) || 0) < 1500) return true;
    hitWho.set(who, now);
  }
  const w = (hitIp.get(ip) || []).filter(t => now - t < 60000);
  w.push(now);
  hitIp.set(ip, w);
  return w.length > 600;
}

/* ── 퍼뜨린다 — 관리자가 누른 것도, 예약한 것이 때가 된 것도 이 길로 ── */
const CAST_KEYS = ['notice', 'noticeAt', 'event', 'eventAt', 'version', 'apk', 'gift', 'boss', 'music', 'bossExtend', 'hunt', 'poll', 'pollClose', 'cut', 'hack', 'autofree', 'count', 'march', 'devjoin', 'egg', 'bomb', 'buff', 'hb', 'shadow', 'devboss', 'fx', 'mail', 'scode', 'wheel', 'cpn', 'bot', 'sale', 'deckx', 'dspawn', 'lucky', 'dsroll', 'pvpfix', 'nd', 'trial', 'maint', 'warm', 'w3inv'];
const BOSS_EXT_MAX = 30 * 60 * 1000;
const COUNT_LEAD = 13000;
const BUFF_KEYS = ['pow', 'morph', 'ward', 'regen', 'qi', 'hand', 'crit', 'drain', 'hex', 'undying', 'gold', 'thorn'];
/* ── 해킹 보스 — 매시 정각부터 10분, 사람마다 따로 카드로 싸운다. 이기면 해킹 토큰(서버에 적는다) ── */
const HB_EVERY = 3600000, HB_OPEN = 10 * 60000, HB_PAY = 5, HB_MIN_FIGHT = 3000, HB_SESS_MAX = 45 * 60000;
const HB_SHOP = { stone: 30, box: 20, qi: 25, dia: 8, hp: 6, gold: 5 };      /* 해킹상점 값(토큰) — 앱과 같아야 한다 */
const hbSess = new Map();                                                    /* 아이디 → 지금 싸우는 판 */
const hbRoom = new Map();                 /* 백야의 방에 든 사람 — 열 분 동안 반값 */
/* ── 자연재해 (판 62) — 한 시간에 한 번, 그 시간의 아무 분(5~54분)에 3분 동안. 무엇이 오는지는 앱이 제 막에 맞춰 고른다.
   서버는 씨앗(seed)과 흉 · 길(sign)만 준다. 백야 · 백사는 /cast {nd:{k,sign}} 로 지금 일으킨다 ── */
const ND_EVERY = 3600000, ND_OPEN = 3 * 60000;
function ndHash(n) { let h = (n * 2654435761) >>> 0; h ^= h >>> 16; h = Math.imul(h, 0x45d9f3b) >>> 0; h ^= h >>> 16; h = Math.imul(h, 0x45d9f3b) >>> 0; return (h ^ (h >>> 16)) >>> 0; }
function ndWin(now) {
  const f = live.ndForce;
  if (f && now < f.until) return { id: 'f' + f.id, at: f.at, until: f.until, seed: f.seed, sign: f.sign, k: f.k || '', forced: true };
  const hr = Math.floor(now / ND_EVERY), h = ndHash(hr), at = hr * ND_EVERY + (5 + h % 50) * 60000;
  if (now >= at && now < at + ND_OPEN) return { id: 'h' + hr, at, until: at + ND_OPEN, seed: h, sign: (h >>> 9) % 2 ? 1 : -1, k: '', forced: false };
  return null;
}
/* ── 낮과 밤 (판 64) — 서버의 시계로 5분마다. 짝수 칸 낮 · 홀수 칸 밤. 앱은 every 와 서버 시각으로 같은 때에 바꾼다 ── */
const DN_EVERY = 5 * 60000;
function dnNow(now) { const slot = Math.floor(now / DN_EVERY); return { night: slot % 2 === 1, at: slot * DN_EVERY, until: (slot + 1) * DN_EVERY, every: DN_EVERY }; }
function hbWin(now) {
  const f = live.hbForce;
  if (f && now < f.until) return { slot: 'f' + f.id, at: f.at, until: f.until, forced: true, cut: !!f.cut };
  const base = Math.floor(now / HB_EVERY) * HB_EVERY;
  if (now - base < HB_OPEN) return { slot: 'h' + base, at: base, until: base + HB_OPEN, forced: false };
  return null;
}
/* ── 합성소 — 둘이 돌연변이 재료를 하나씩 놓고 합친다 ──
   방: invite(초대) → pick(재료를 고른다) → fuse(합성 — fuseAt 에 두 앱이 함께 연출) / gone(누가 나갔다)
   재료는 앱에 있다 — 서버는 무엇을 놓았는지와 준비만 맞춘다. 결과는 두 재료를 이름순으로 묶은 것(star+chaos …) */
const FUSE_MATS = ['star', 'chaos', 'gold', 'aurora', 'moon'];
/* 놓을 수 있는 것 — 홑 재료, 또는 이미 합친 융합 원료(두 갈래). 융합 원료 + 다른 재료 = 세 갈래(서로 다른 셋) */
const fuseOk = m => m.split('+').length <= 2 && m.split('+').every(x => FUSE_MATS.indexOf(x) >= 0);
const fuseRooms = new Map(), fuseInbox = new Map();
function fusePrune(now) { for (const [k, r] of fuseRooms) if (now - r.at > 20 * 60000) { fuseRooms.delete(k); if (fuseInbox.get(r.b) === k) fuseInbox.delete(r.b); } }
function fuseView(r, id, now) {
  const me = r.a === id ? 'a' : 'b', ot = me === 'a' ? 'b' : 'a';
  return { rid: r.id, state: r.state, me, my: { nick: r[me + 'Nick'], mat: r[me + 'Mat'], ready: r[me + 'Ready'] },
    other: { nick: r[ot + 'Nick'], mat: r[ot + 'Mat'], ready: r[ot + 'Ready'] }, fuseAt: r.fuseAt || 0, result: r.result || '', now };
}
/* ── 부적 거래 (판 73) — 둘이 지금 모험의 부적을 내놓고 바꾼다 ──
   방: invite(청) → pick(내놓는다) → done(바꿨다 — 두 앱이 각자 덱에서 빼고 넣는다) / gone(거절 · 나감 · 받지 않음)
   부적은 앱에 있다 — 서버는 무엇을 내놓았는지와 준비만 맞춘다.
   내놓은 것이 바뀌면 둘 다 준비가 풀리고 차례 수(seq)가 오른다 — 「이대로 바꾼다」는 본 차례 수와 같아야 한다(바꿔치기 막기) */
const TRADE_MAX = 5, TRADE_MUT = ['mutS', 'mutC', 'mutG', 'mutH', 'mutK', 'mutM', 'mutX', 'mutF', 'mutA', 'mutL'];
const tradeRooms = new Map(), tradeInbox = new Map(), tradeRate = new Map();
function tradePrune(now) {
  for (const [k, r] of tradeRooms) if (now - r.at > (r.state === 'pick' ? 20 : 10) * 60000) { tradeRooms.delete(k); if (tradeInbox.get(r.b) === k) tradeInbox.delete(r.b); }
  for (const [k, v] of tradeRate) if (!v.some(t => now - t < 600000)) tradeRate.delete(k);
}
/* 내놓은 부적 하나 — 이름 · 강화 · 벼림 · 특성만. 나머지는 버린다 */
function tradeCard(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return null;
  const id = str(c.id, 40); if (!/^[a-zA-Z0-9_]+$/.test(id)) return null;
  const o = { id, up: c.up === true, fg: Math.max(0, Math.min(5, Math.floor(+c.fg) || 0)) };
  const m = Array.isArray(c.m) ? [...new Set(c.m.filter(k => TRADE_MUT.includes(k)))] : []; if (m.length) o.m = m;
  const fu = str(c.fu, 40), ps = fu.split('+');
  if (fu && ps.length >= 2 && ps.length <= 3 && ps.every(x => FUSE_MATS.includes(x))) o.fu = fu;
  return o;
}
function tradeView(r, id, now) {
  const me = r.a === id ? 'a' : 'b', ot = me === 'a' ? 'b' : 'a';
  const side = s => ({ id: r[s], nick: r[s + 'Nick'], cards: r[s + 'Cards'], ready: r[s + 'Ready'], busy: !!r[s + 'Busy'] });
  return { rid: r.id, state: r.state, me, my: side(me), other: side(ot), seq: r.seq, why: r.why || '', exp: r.state === 'invite' ? r.at0 + 180000 : 0, doneAt: r.doneAt || 0, now };
}
/* ── 백야의 시험 — 누가 도전했고 누가 이겼는지 ── */
let devbossWho = { tried: new Set(), won: new Set() };
/* ── 그림자 침공 — 싸움마다 내 덱을 베낀 그림자가 끼어든다. 누가 많이 베었는지 순위 ── */
let shadowWho = new Map();                /* 아이디 → { n, at, nick } */
function shadowTop() {
  return [...shadowWho.values()].sort((a, b) => b.n - a.n || a.first - b.first).slice(0, 10).map(x => ({ nick: x.nick, n: x.n }));
}
/* ── 폭탄 돌리기 ── */
const BOMB_JOIN = 20000, BOMB_FUSE = [45000, 90000], BOMB_KEEP = 90000;
let BOMB = { ppl: new Map(), fuseAt: 0, heldAt: 0, prev: '' };
function bombGive(b, now, except) {
  const ids = [...BOMB.ppl.keys()].filter(id => id !== except && (BOMB.ppl.size <= 3 || id !== BOMB.prev));
  const id = ids[Math.floor(Math.random() * ids.length)] || [...BOMB.ppl.keys()][0];
  BOMB.prev = except || ''; b.holder = id; b.holderNick = BOMB.ppl.get(id) || id; BOMB.heldAt = now;
}
function bombStep(now) {
  const b = live.bomb; if (!b) return false;
  if (b.phase === 'join' && now >= b.joinUntil) {
    if (BOMB.ppl.size < 2) { Object.assign(b, { phase: 'done', end: now, cancel: true }); return true; }
    b.phase = 'run'; b.n = BOMB.ppl.size; b.startAt = now;
    BOMB.fuseAt = now + BOMB_FUSE[0] + Math.random() * (BOMB_FUSE[1] - BOMB_FUSE[0]);
    bombGive(b, now, ''); return true;
  }
  if (b.phase === 'run' && now >= BOMB.fuseAt) {
    Object.assign(b, { phase: 'done', end: now, loser: b.holder, loserNick: b.holderNick });
    console.log('폭탄이 터졌다:', b.holder, '· 넘긴 횟수', b.passes); return true;
  }
  if (b.phase === 'done' && now - (b.end || now) > BOMB_KEEP) { live.bomb = null; return true; }
  return false;
}
let marchWho = new Map();                 /* 백귀야행 — 이번 행렬에서 아이디마다 잡은 수 · 마지막으로 친 때 */
const bossLive = () => !!(live.boss && !live.boss.done && !live.boss.fled);
const marchLive = () => !!(live.march && !live.march.done);                 /* 카운트다운이 0 이 되기까지 적어도 이만큼 — 모든 앱이 한 번은 묻게 */      /* 모두의 적은 모두 합쳐 서른 분까지 늘린다 */
const num = (v, hi) => Math.max(0, Math.min(hi, parseInt(v, 10) || 0));
/* ── 우편 — 모두에게(live.mails) · 한 사람에게(ml:아이디). 받은 것은 mlc:아이디 에 적는다 ── */
const MAIL_MAX = 30, MAIL_ONE_MAX = 50;
/* 할인권 — 10 · 30 · 50% (다이아로 사는 것에 한 장씩) */
const CPN_KEYS = ['c10', 'c30', 'c50'];
const cpnClean = o => { const r = {}; if (o && typeof o === 'object') for (const k of CPN_KEYS) { const n = num(o[k], 99); if (n) r[k] = n; } return r; };
function mailMake(m) {
  const now = Date.now(), days = Math.max(1, Math.min(30, parseInt(m.days, 10) || 7));
  const cards = Array.isArray(m.cards) ? m.cards.slice(0, 8).map(c => str(c, 40)).filter(Boolean) : [];
  const mats = {};
  if (m.mats && typeof m.mats === 'object') for (const k of FUSE_MATS) { const n = num(m.mats[k], 99); if (n) mats[k] = n; }
  return { id: str(m.id, 40) || ('m' + now + Math.floor(Math.random() * 1000)), at: now, until: now + days * 86400000,
           title: str(m.title, 40) || '우편', say: str(m.say, 300), from: str(m.from, 20) || '백야',
           gold: num(m.gold, 1000000), dia: num(m.dia, 100000), jp: num(m.jp, 100000), cards, mats, cpn: cpnClean(m.cpn),
           emo: Array.isArray(m.emo) ? m.emo.filter(x => EMO_PACKS.includes(x) && !EMO_FREE.includes(x)).slice(0, 4) : [], legend: num(m.legend, 5) };
}
function mailAdd(m) {
  const one = mailMake(m);
  live.mails = (live.mails || []).filter(x => x.id !== one.id).concat(one).slice(-MAIL_MAX);
  live.mailAt = one.at;
  return one;
}
/* ── 컷씬 공방 — 백야가 손수 지은 컷씬. 공방 열쇠(지문만 둔다)까지 맞아야 모두에게 튼다 ──
   짓는 법(def)은 장면 열둘 · 마흔 초까지. 낱말은 영문·숫자만 받고, 글은 길이만 자른다(게임이 다시 거른다) */
const CUT_SHA = 'ca91a20e0af77c5c05e2f8511242e64fc2ea314972cc59ed2e06f6ec641c8f02';
const cutKeyOk = k => typeof k === 'string' && k.length < 80 && same(sha(k.trim().toLowerCase()), CUT_SHA);
/* 판 87 — 공식 개발자 계정. 아이디의 지문만 둔다 (DEV_ACCTS 환경 변수로 아이디를 더 얹을 수 있다 · 쉼표로).
   이 계정으로 들어온 기계는 /auth/dev 에서 백야의 열쇠를 받아 모든 개발자 기능을 연다 */
const DEV_ACCT_SHA = ['ca08d527f36c432d117ba7110618b994d12d2b83dc03d7513b8041f75221773b'].concat(String(process.env.DEV_ACCTS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean).map(x => crypto.createHash('sha256').update(x).digest('hex')));
const devAcct = id => !!id && DEV_ACCT_SHA.includes(crypto.createHash('sha256').update(String(id).trim().toLowerCase()).digest('hex'));
const CUTW = /^[a-zA-Z0-9]{1,12}$/;
function cutDefClean(d) {
  if (!d || typeof d !== 'object' || !Array.isArray(d.sc)) return null;
  const w = v => (typeof v === 'string' && CUTW.test(v) ? v : '');
  const sc = []; let tot = 0;
  for (const s0 of d.sc.slice(0, 12)) {
    const s = s0 && typeof s0 === 'object' ? s0 : {};
    const ms = Math.max(1500, Math.min(8000, parseInt(s.ms, 10) || 4000));
    if (tot + ms > 40000) break;
    tot += ms;
    sc.push({ ms, bg: w(s.bg), tr: w(s.tr), cam: w(s.cam), sfx: w(s.sfx),
      who: (Array.isArray(s.who) ? s.who : []).slice(0, 3).filter(x => x && typeof x === 'object' && w(x.k))
        .map(x => ({ k: w(x.k), p: w(x.p), m: w(x.m), g: str(x.g, 2), c: /^#[0-9a-fA-F]{6}$/.test(String(x.c || '')) ? x.c : '' })),
      fx: (Array.isArray(s.fx) ? s.fx : []).slice(0, 8).map(w).filter(Boolean),
      sp: str(s.sp, 16), say: (Array.isArray(s.say) ? s.say : []).slice(0, 3).map(t => str(t, 80)).filter(Boolean),
      tt: str(s.tt, 12), ts: str(s.ts, 40) });
  }
  return sc.length ? { n: str(d.n, 40), sc } : null;
}
/* ── 비밀 코드 — 백야가 적은(또는 지은) 코드를 정한 때 동안 푼다 ──
   코드는 받자마자 지문으로 바꾼다 — 서버 기록·로그 어디에도 원문이 남지 않게.
   「모두에게 보이기」로 연 것만 원문(plain)을 싣는다. 한 아이디에 한 번 · 먼저 온 max 명(0 은 끝없이) */
const SCODE_RE = /^[0-9A-Za-z가-힣_-]{3,24}$/;
const scodeKey = c => sha('sc|' + String(c || '').trim().toLowerCase());
function scodePrep(x) {
  if (!x || typeof x !== 'object' || !('code' in x)) return x;
  const code = String(x.code || '').trim();
  if (!SCODE_RE.test(code)) return { bad: '코드는 3~24자 — 한글·영문·숫자·- · _ 만' };
  const o = Object.assign({}, x, { h: scodeKey(code) });
  delete o.code;
  if (x.show) o.plain = code;
  return o;
}
const scodeView = () => live.scode ? Object.assign({}, live.scode, { h: undefined }) : null;
const SC_TRY = new Map(), SC_MEM = new Set();
/* ── 運 운명의 바퀴 — 백야가 고른 이벤트들을 한 바퀴에 단다 ──
   카운트다운(lead) 동안 모두가 함성을 지르고, 바퀴가 spin 초 돌다 멈춘다. 멈춘 칸의 일이 그대로 모두에게 걸린다.
   칸마다 무게(w)가 있어 잘 걸리는 칸 · 드문 칸을 정할 수 있다. 함성이 목표(goal)를 넘으면 모두의 우편함에 함성의 선물.
   칸의 일(patch)은 /live 로 내보내지 않는다 — 비밀 코드 칸의 지문이 새지 않게 */
const WHEEL_CHEER_MAX = 60, WH_WHO = new Map();
let _whKeep = 0;
async function wheelStep(now) {
  const w = live.wheel;
  if (!w || w.done || now < w.landAt) return false;
  w.done = true;
  if (now - w.landAt > 5 * 60000) { w.missed = true; live.at = now; await keep(); return true; }   /* 서버가 오래 잠들었다 — 늦게 걸지 않는다 */
  const p = (live.wheelP || [])[w.pick] || {};
  if (Object.keys(p).length) { const patch = Object.assign({}, p); if ('notice' in patch) patch.noticeAt = now; await applyCast(patch); }
  const b = w.bonus || {};
  if (w.goal && (w.cheer || 0) >= w.goal && (b.gold || b.dia || b.jp)) {
    mailAdd({ title: '함성의 선물', say: `운명의 바퀴에 ${w.ppl || 0}명이 함께 ${w.cheer}번 외쳤다.`, from: '백야', gold: b.gold, dia: b.dia, jp: b.jp, days: 3 });
    w.won = true;
  }
  live.at = now; await keep();
  statAdd('wheel').catch(() => {});
  console.log('운명의 바퀴 —', (w.slices[w.pick] || {}).n, '· 함성', w.cheer);
  return true;
}
/* ══ 守 관리 봇 — 백야가 없어도, 켜 두면 정해 준 때와 테두리 안에서 스스로 일을 연다 ══════
   · 활동 시간(from~to 시, 한국 시각) 안에서 every 분마다, 하루 maxDay 번까지, 접속이 minOn 명 이상이고
     다른 일이 걸려 있지 않을 때 — 허락한 일(acts) 가운데 하나를 연다 (보상은 caps 를 넘지 않는다)
   · 정시 일정(daily: [{t:'21:00', act}]) · 아침 9시 · 밤 9시 인사 · 공지 돌림(msgs, msgEvery 분)
   · 월요일 주간 우편(weekly 다이아 + 할인권) · 오늘의 특가(sale %, 하루 한 번)
   한 일은 botLog 에 적는다. 설정 · 기록은 /live 로 내보내지 않는다 */
const BOT_ACTS = ['ev', 'fx', 'wheel', 'scode', 'cpn', 'egg', 'buff', 'hunt'];
const BOT_DEF = { on: false, from: 18, to: 24, every: 120, maxDay: 4, minOn: 1,
  acts: { ev: 1, fx: 1, wheel: 1, scode: 1, cpn: 1, egg: 1, buff: 1, hunt: 0 },
  caps: { gold: 500, dia: 50, jp: 20, cpn: 'c10' }, greet: 1, msgs: [], msgEvery: 180, daily: [], weekly: 0, sale: 0 };
const kstOf = t => { const d = new Date(t + 9 * 3600e3); return { day: d.toISOString().slice(0, 10), h: d.getUTCHours(), m: d.getUTCMinutes(), dow: d.getUTCDay() }; };
function botClean(b) {
  const o = b && typeof b === 'object' ? b : {}, n = (v, lo, hi, df) => Math.max(lo, Math.min(hi, Number.isFinite(+v) ? Math.floor(+v) : df));
  const acts = {}; for (const k of BOT_ACTS) acts[k] = o.acts && o.acts[k] ? 1 : 0;
  const c = o.caps || {};
  return { on: !!o.on, from: n(o.from, 0, 24, 18), to: n(o.to, 0, 24, 24), every: n(o.every, 15, 1440, 120), maxDay: n(o.maxDay, 0, 24, 4), minOn: n(o.minOn, 0, 500, 1),
    acts, caps: { gold: n(c.gold, 0, 5000, 500), dia: n(c.dia, 0, 500, 50), jp: n(c.jp, 0, 200, 20), cpn: CPN_KEYS.includes(c.cpn) ? c.cpn : 'c10' },
    greet: o.greet ? 1 : 0, msgs: (Array.isArray(o.msgs) ? o.msgs : []).map(x => str(x, 120).trim()).filter(Boolean).slice(0, 10), msgEvery: n(o.msgEvery, 30, 1440, 180),
    daily: (Array.isArray(o.daily) ? o.daily : []).filter(x => x && /^\d{1,2}:\d{2}$/.test(String(x.t || '')) && BOT_ACTS.includes(x.act)).slice(0, 12).map(x => ({ t: str(x.t, 5), act: x.act })),
    weekly: n(o.weekly, 0, 500, 0), sale: n(o.sale, 0, 30, 0) };
}
const botCfg = () => botClean(Object.assign({}, BOT_DEF, live.bot || {}, { acts: Object.assign({}, BOT_DEF.acts, (live.bot || {}).acts || {}), caps: Object.assign({}, BOT_DEF.caps, (live.bot || {}).caps || {}) }));
function botLog(what) { live.botLog = (live.botLog || []).concat({ at: Date.now(), what: str(what, 140) }).slice(-40); }
const rpick = a => a[Math.floor(Math.random() * a.length)];
const BOT_EVN = { star: '슈팅 스타', gold: '풍년', chaos: '혼돈', joy: '긍정 혼란', aurora: '극광의 밤' }, BOT_FXN = { coin: '금화 소나기', fire: '불꽃놀이', talis: '부적비', heal: '치유의 비' };
const CPN_N = { c10: '10% 할인권', c30: '30% 할인권', c50: '50% 할인권' };
function botBusy(now) {
  return !!(live.event && now < (live.eventUntil || 0)) || !!(live.wheel && !live.wheel.done) || !!(live.count && now < live.count.until) || bossLive() || marchLive()
    || !!(live.fx && now < live.fx.until) || !!(live.scode && now < live.scode.until) || !!(live.egg && now < live.egg.until) || !!(live.hunt && now < (live.hunt.until || 0));
}
function botCode() { const A = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; let s0 = 'BOT-'; for (let i = 0; i < 5; i++) s0 += A[Math.floor(Math.random() * A.length)]; return s0; }
function botPatch(act, B) {
  const c = B.caps, now = Date.now();
  switch (act) {
    case 'ev': { const k = rpick(Object.keys(BOT_EVN)); return { patch: { event: k, eventAt: now }, what: BOT_EVN[k] }; }
    case 'fx': { const k = rpick(Object.keys(BOT_FXN)); return { patch: { fx: { k } }, what: BOT_FXN[k] }; }
    case 'egg': return { patch: { egg: { n: 6, s: 1, min: 10 } }, what: '비밀의 계란' };
    case 'buff': { const ks = rpick([{ pow: 2 }, { gold: 1 }, { regen: 1, ward: 1 }]); return { patch: { buff: { ks, min: 10 } }, what: '버프 10분' }; }
    case 'hunt': return { patch: { hunt: { max: 10, min: 5, gold: c.gold, dia: c.dia, jp: 0, cards: [] } }, what: '숨은 부적 찾기' };
    case 'cpn': return { patch: { cpn: { ks: { [c.cpn]: 1 }, min: 10, say: '관리 봇이 할인권을 뿌렸다' } }, what: CPN_N[c.cpn] + ' 뿌리기' };
    case 'scode': { const code = botCode(); return { patch: { scode: scodePrep({ code, title: '관리 봇의 깜짝 코드', min: 10, show: true, gold: c.gold, dia: c.dia, jp: c.jp }) }, what: '비밀 코드 ' + code }; }
    case 'wheel': {
      const S = [['슈팅 스타', '星', '#9fd8ff', { event: 'star', eventAt: now }], ['풍년', '豊', '#e8c86a', { event: 'gold', eventAt: now }], ['금화 소나기', '錢', '#ffd76a', { fx: { k: 'coin', sec: 60 } }],
        ['부적비', '符', '#f0d890', { fx: { k: 'talis', sec: 45 } }], [CPN_N[c.cpn], '券', '#ffb0d0', { cpn: { ks: { [c.cpn]: 1 }, min: 10, say: '바퀴가 할인권을 골랐다' } }], ['꽝', '笑', '#6a6058', { notice: '꽝! 다음 바퀴를 기다리시오', noticeAt: now }]];
      return { patch: { wheel: { title: '관리 봇의 바퀴', lead: 25, spin: 9, goal: 30, bonus: { gold: c.gold, dia: Math.min(c.dia, 30) }, slices: S.map(([n, g, col, patch]) => ({ n, g, c: col, w: 1, patch })) } }, what: '운명의 바퀴' };
    }
  }
  return null;
}
async function botSay(text) { live.notice = str(text, 300); live.noticeAt = Date.now(); live.noticeBy = '관리 봇'; }
async function botDo(act, B, why) {
  const x = botPatch(act, B); if (!x) return false;
  await applyCast(x.patch);
  const tail = { scode: ' — 秘 를 눌러 받으시오', wheel: ' — 함성을 모으시오', cpn: ' — 지금 들어와 있으면 한 장씩 받는다', buff: ' — 모두에게 걸렸다', hunt: ' — 지도에서 찾으시오', egg: ' — 지도에 흩어졌다' }[act] || ' — 시작!';
  await botSay(`🤖 관리 봇 — ${x.what}${tail}`);
  botLog(`${why} · ${x.what}`);
  statAdd('bot').catch(() => {});
  return true;
}
let _botBusy = false;
async function botStep(now) {
  const B0 = live.bot; if (!B0 || !B0.on || _botBusy) return false;
  _botBusy = true;
  try {
    const B = botCfg(), k = kstOf(now), mins = k.h * 60 + k.m;
    const st = live.botSt = live.botSt || {};
    let did = false;
    if (st.day !== k.day) { Object.assign(st, { day: k.day, n: 0, ran: {}, greet: {} }); did = true; }
    const inHours = B.from === B.to ? true : B.from < B.to ? (k.h >= B.from && k.h < B.to) : (k.h >= B.from || k.h < B.to);
    /* 정시 일정 — 그 때부터 15분 안에 한 번 */
    for (let i = 0; i < B.daily.length; i++) {
      const d = B.daily[i], [hh, mm] = d.t.split(':').map(Number), t0 = hh * 60 + mm;
      if (!st.ran[i] && mins >= t0 && mins < t0 + 15) { st.ran[i] = 1; await botDo(d.act, B, '정시 ' + d.t); did = true; }
    }
    /* 인사 */
    if (B.greet) {
      if (k.h === 9 && !st.greet.m) { st.greet.m = 1; await botSay('🤖 관리 봇 — 좋은 아침. 일일상점이 새로 바뀌었다 · 오늘의 임무도 새로 걸렸다'); botLog('아침 인사'); did = true; }
      if (k.h === 21 && !st.greet.n) { st.greet.n = 1; await botSay('🤖 관리 봇 — 밤 아홉 시, 산이 깨어난다. 오늘도 무사히 돌아오시오'); botLog('밤 인사'); did = true; }
    }
    /* 공지 돌림 */
    if (B.msgs.length && inHours && now - (st.msgAt || 0) >= B.msgEvery * 60000) {
      st.msgAt = now; const m = B.msgs[(st.msgI || 0) % B.msgs.length]; st.msgI = (st.msgI || 0) + 1;
      await botSay('🤖 ' + m); botLog('공지 — ' + m.slice(0, 30)); did = true;
    }
    /* 월요일 주간 우편 */
    if (B.weekly && k.dow === 1 && st.week !== k.day) {
      st.week = k.day; mailAdd({ title: '주간 선물', say: '한 주도 무사히 — 관리 봇이 전한다.', from: '관리 봇', dia: B.weekly, days: 7, cpn: { [B.caps.cpn]: 1 } });
      live.mailAt = now; botLog(`주간 우편 — 다이아 ${B.weekly} · ${CPN_N[B.caps.cpn]}`); did = true;
    }
    /* 오늘의 특가 — 하루 한 번 */
    if (B.sale && st.saleDay !== k.day) {
      st.saleDay = k.day; const pct = Math.min(B.sale, rpick([10, 15, 20, 25, 30]));
      const end = now + (24 * 60 - mins) * 60000;
      live.sale = { pct, at: now, until: end, by: '관리 봇' }; botLog(`오늘의 특가 — 일일상점 ${pct}%`); did = true;
    }
    /* 자동 이벤트 */
    if (inHours && st.n < B.maxDay && now - (st.last || 0) >= B.every * 60000 && !botBusy(now) && seenCount(now).n >= B.minOn) {
      const acts = BOT_ACTS.filter(a => B.acts[a]);
      if (acts.length) { st.n = (st.n || 0) + 1; st.last = now; await botDo(rpick(acts), B, '자동'); did = true; }
    }
    if (did) { live.at = now; await keep(); }
    return did;
  } catch (e) { console.error('관리 봇', e.message); return false; }
  finally { _botBusy = false; }
}
/* ── 순위 — rk:이름 에 위 백 명, rkv:이름:아이디 에 그 사람의 값. add 는 쌓고 min 은 가장 작은 값 ── */
async function rankBump(key, id, val, mode) {
  let v = val;
  if (mode === 'add') { v = ((+(await get(`rkv:${key}:${id}`))) || 0) + val; await put(`rkv:${key}:${id}`, v); }
  else if (mode === 'max') { const old = await get(`rkv:${key}:${id}`); if (old != null && +old >= val) return; await put(`rkv:${key}:${id}`, v); }
  else { const old = await get(`rkv:${key}:${id}`); if (old != null && +old <= val) return; await put(`rkv:${key}:${id}`, v); }
  const top = (await get('rk:' + key)) || [], i = top.findIndex(x => x.id === id);
  const row = { id, nick: (await nickOf(id)) || id, v, at: Date.now() };
  if (i >= 0) top[i] = row; else top.push(row);
  top.sort((a, b) => mode === 'min' ? a.v - b.v : b.v - a.v);
  await put('rk:' + key, top.slice(0, 100));
}
/* 누가 언제 켜 두었나 — 벗 목록의 접속 표시 (아이디로) */
const acctSeen = new Map(), noteLast = new Map();
/* ── 관리자 대시보드 · 지급 로그 ──
   STAT — 오늘(한국 날짜)의 셈 · STAT_HIST — 다섯 분마다 접속자 수(하루치) · alog — 누가 무엇을 받았나(삼백 줄) */
let STAT = null, STAT_HIST = null;
async function statLoad() { if (!STAT) { STAT = (await get('stat:today')) || {}; STAT_HIST = (await get('stat:hist')) || []; } }
async function statAdd(k, n = 1) {
  await statLoad(); const d = kstDay(Date.now());
  if (STAT.day !== d) STAT = { day: d };
  STAT[k] = (STAT[k] || 0) + n; await put('stat:today', STAT).catch(() => {});
}
async function alog(id, what) {
  const list = (await get('alog')) || [];
  list.unshift({ at: Date.now(), id: id || '', nick: id ? ((await nickOf(id)) || id) : '', what: str(what, 120) });
  await put('alog', list.slice(0, 300)).catch(() => {});
}
setInterval(async () => {
  try { await store(); await statLoad(); const now = Date.now(); const c = seenCount(now);
    STAT_HIST.push({ t: now, n: c.n }); STAT_HIST = STAT_HIST.filter(x => now - x.t <= 24 * 3600e3).slice(-300);
    await put('stat:hist', STAT_HIST); } catch (e) {}
}, 5 * 60000);
/* 한바탕(fx) — 이름과 기본 길이(초) */
const FX_KINDS = { fire: 40, coin: 45, heal: 180, bounty: 600, talis: 45 };
function pickCast(q) { const o = {}; for (const k of CAST_KEYS) if (k in q) o[k] = q[k]; return o; }
async function applyCast(q) {
  /* 보내 온 것만 고친다 — 안 보낸 것은 그대로 둔다.
     관리자의 말에는 이름을 달지 않는다(게임이 「백야」로 보인다) — 게스트의 말만 noticeBy 가 붙는다 */
  if ('notice'  in q) { live.notice  = str(q.notice, 300); live.noticeAt = +q.noticeAt || Date.now(); live.noticeBy = ''; }
  /* 일은 두 자리 — 슈팅 스타·혼돈·풍년은 한 자리를 나눠 쓰고(한 번에 하나),
     카드 대전은 제 자리가 따로 있어 그 셋 가운데 하나와 함께 걸릴 수 있다.
     빈 이름('')은 둘 다 끈다. */
  if ('event' in q) {
    const e = str(q.event, 24);
    if (e === 'rain') live.rain = { at: Date.now(), until: Date.now() + EV_MS };
    else if (e === 'rainoff') live.rain = null;
    else {
      live.event = e; live.eventAt = Date.now(); live.eventUntil = e ? Date.now() + EV_MS : 0;
      if (!e) live.rain = null;
    }
  }
  if ('version' in q) live.version = Math.max(0, Math.min(9999, parseInt(q.version, 10) || 0));
  if ('apk'     in q) live.apk = str(q.apk, 300);
  /* 선물 — 카드 이름과 재화(골드·다이아·정진). 무엇이 있는 이름인지는 게임이 안다. */
  if ('gift' in q) {
    if (!q.gift) live.gift = null;
    else {
      const cards = Array.isArray(q.gift.cards)
        ? q.gift.cards.slice(0, 8).map(c => str(c, 40)).filter(Boolean) : [];
      const gold = num(q.gift.gold, 1000000), dia = num(q.gift.dia, 100000), jp = num(q.gift.jp, 100000);
      live.gift = cards.length || gold || dia || jp
        ? { id: Date.now(), cards, gold, dia, jp, say: str(q.gift.say, 120), at: Date.now(),
            until: Date.now() + EV_MS }
        : null;
      /* 우편함에도 — 그때 없던 사람도 기한 안에는 받는다 */
      if (live.gift) mailAdd({ id: 'g' + live.gift.id, title: str(q.gift.title, 40) || '백야의 선물', say: live.gift.say,
                               cards, gold, dia, jp, days: q.gift.days });
    }
  }
  /* 노래 — 모든 앱에서 같은 곡이 나온다. 정한 분이 지나면 저절로 멎는다 */
  if ('music' in q) {
    if (!q.music || !q.music.k) live.music = null;
    else { const min = Math.max(1, Math.min(120, parseInt(q.music.min, 10) || 10));
           live.music = { k: str(q.music.k, 12), at: Date.now(), until: Date.now() + min * 60000 }; }
  }
  /* 자동 플레이 맛보기 — 정한 분 동안 모든 사람이 자동 플레이를 쓴다 */
  if ('autofree' in q) {
    if (!q.autofree) live.autofree = null;
    else { const min = Math.max(1, Math.min(240, parseInt(q.autofree.min, 10) || 30));
           live.autofree = { at: Date.now(), until: Date.now() + min * 60000 }; }
  }
  /* [해킹] 특수 이벤트 — 켜기·끄기, 해킹상점 여닫기, 해킹맵으로 끌고 가기(go).
     백야만 누른다. 켜 두는 동안 모든 앱에 띠가 서고 ≡ 메뉴에 해킹상점이 선다 */
  if ('hack' in q) {
    const h = q.hack || {}, cur = live.hack || { on: false, shop: false, go: null };
    if ('on' in h) { cur.on = !!h.on; if (!cur.on) { cur.shop = false; cur.go = null; } else cur.at = Date.now(); }
    if ('shop' in h) cur.shop = !!h.shop && cur.on;
    if (h.go && cur.on) cur.go = { id: Date.now(), at: Date.now() };
    live.hack = cur.on ? cur : null;
  }
  /* 카운트다운 — 모든 앱에 5·4·3·2·1·0 이 뜨고, 0 이 되는 때에 then(이벤트)을 건다.
     앱은 열두 셈마다 소식을 물으니, 숫자가 짧으면 모두에게 닿도록 앞에 틈(COUNT_LEAD)을 둔다 */
  if ('count' in q) {
    live.sched = (live.sched || []).filter(x => !x.cd || x.done);
    if (!q.count) live.count = null;
    else {
      const now = Date.now(), sec = Math.max(3, Math.min(60, parseInt(q.count.sec, 10) || 5));
      const at = now + Math.max(0, COUNT_LEAD - sec * 1000), until = at + sec * 1000;
      const label = str(q.count.label, 40);
      const then = pickCast(q.count.then && typeof q.count.then === 'object' ? q.count.then : {});
      delete then.count;                                  /* 카운트다운 안에 카운트다운은 없다 */
      live.count = { id: now, at, sec, until, label };
      if (Object.keys(then).length) {
        live.sched.push({ id: now + Math.floor(Math.random() * 1000), at: until, cd: true,
                          label: '카운트다운' + (label ? ' — ' + label : ''), steps: [{ after: 0, label: '', patch: then }] });
        live.sched.sort((x, y) => x.at - y.at);
        /* 두 셈마다 도는 예약 바퀴를 기다리지 않고 0 에 맞춰 건다 */
        setTimeout(() => { store().then(() => runSchedule(Date.now())).catch(() => {}); }, until - now + 30);
      }
    }
  }
  /* 한바탕 — 불꽃놀이 · 금화 소나기 · 치유의 비 · 현상금 · 부적비. 모두의 화면에 한동안 */
  /* 우편 — 모두에게 한 통 (mail:null 은 모두 거둔다, {del:id} 는 한 통만) */
  if ('mail' in q) {
    if (!q.mail) live.mails = [];
    else if (q.mail.del) live.mails = (live.mails || []).filter(x => x.id !== q.mail.del);
    else mailAdd(q.mail);
  }
  if ('wheel' in q) {
    const w = q.wheel, now = Date.now();
    if (!w || typeof w !== 'object') { live.wheel = null; live.wheelP = null; }
    else {
      const sl = (Array.isArray(w.slices) ? w.slices : []).slice(0, 10).filter(x => x && typeof x === 'object');
      if (sl.length >= 2) {
        const P = sl.map(x => { const p = pickCast(x.patch && typeof x.patch === 'object' ? x.patch : {}); delete p.wheel; return p; });
        const S = sl.map(x => ({ n: str(x.n, 16) || '?', g: str(x.g, 2) || '?', c: /^#[0-9a-fA-F]{6}$/.test(String(x.c || '')) ? x.c : '#e8c86a',
                                 w: Math.max(1, Math.min(10, parseInt(x.w, 10) || 1)) }));
        const tot = S.reduce((a, x) => a + x.w, 0);
        let r = Math.random() * tot, pick = S.length - 1;
        for (let i = 0; i < S.length; i++) { r -= S[i].w; if (r < 0) { pick = i; break; } }
        const lead = Math.max(5, Math.min(30, parseInt(w.lead, 10) || 10)), spin = Math.max(5, Math.min(15, parseInt(w.spin, 10) || 9));
        const bn = w.bonus && typeof w.bonus === 'object' ? w.bonus : {};
        live.wheel = { id: now, at: now, spinAt: now + lead * 1000, landAt: now + (lead + spin) * 1000, pick, slices: S, title: str(w.title, 30) || '운명의 바퀴',
          cheer: 0, ppl: 0, goal: num(w.goal, 100000), bonus: { gold: num(bn.gold, 100000), dia: num(bn.dia, 10000), jp: num(bn.jp, 10000) }, done: false };
        live.wheelP = P;
      }
    }
  }
  if ('scode' in q) {
    const x = q.scode, now = Date.now();
    if (!x || !x.h || x.bad) live.scode = null;
    else {
      const min = Math.max(1, Math.min(7 * 1440, parseInt(x.min, 10) || 30));
      const mats = {};
      if (x.mats && typeof x.mats === 'object') for (const k of FUSE_MATS) { const n = num(x.mats[k], 99); if (n) mats[k] = n; }
      live.scode = { id: now, at: now, until: now + min * 60000, h: str(x.h, 64), title: str(x.title, 40) || '비밀 코드', hint: str(x.hint, 120),
        plain: x.plain ? str(x.plain, 24) : '', max: num(x.max, 100000), n: 0,
        pay: { gold: num(x.gold, 1000000), dia: num(x.dia, 100000), jp: num(x.jp, 100000),
               cards: Array.isArray(x.cards) ? x.cards.slice(0, 8).map(c => str(c, 40)).filter(Boolean) : [], mats, cpn: cpnClean(x.cpn) } };
    }
  }
  /* 할인권 뿌리기 — 정한 때 안에 들어와 있는 사람은 저절로 받는다(앱이 한 번씩) */
  if ('cpn' in q) {
    const x = q.cpn, now = Date.now(), ks = cpnClean(x && x.ks);
    live.cpn = x && Object.keys(ks).length ? { id: now, at: now, until: now + Math.max(1, Math.min(1440, parseInt(x.min, 10) || 10)) * 60000, ks, say: str(x.say, 80) } : null;
  }
  /* 오늘의 특가 — 일일상점 값을 더 깎는다 */
  /* 덱 바꾸기 — 모두의 덱을 한동안 ?X급(qx) 또는 ?급(unknown)으로. 끄거나 때가 지나면 제 덱으로 돌아간다 */
  if ('deckx' in q) {
    const x = q.deckx, now = Date.now();
    live.deckx = x && (x.k === 'qx' || x.k === 'unknown') ? { id: now, k: x.k, at: now, until: now + Math.max(1, Math.min(720, parseInt(x.min, 10) || 30)) * 60000, by: str(x.by, 12) } : null;
  }
  /* 백야의 진열 — 모두의 일일상점 맨 위에 부적 한 장을 3분 동안 (한 사람 한 번) */
  if ('dspawn' in q) {
    const x = q.dspawn, now = Date.now();
    live.dspawn = x && x.card ? { id: now, card: str(x.card, 40), up: !!x.up, price: num(x.price, 100000), at: now, until: now + 3 * 60000, by: str(x.by, 12) } : null;
  }
  /* 행운의 진열 — 참여한 사람 중 정한 확률로 정한 인원까지, 일일상점 재고로 (판 73) */
  if ('lucky' in q) {
    const x = q.lucky, now = Date.now();
    const cards = x && Array.isArray(x.cards) ? [...new Set(x.cards.map(c => str(c, 40)).filter(c => /^[a-zA-Z0-9_]+$/.test(c)))].slice(0, 10) : [];
    const pct = x ? Math.max(.0001, Math.min(100, +x.pct || 0)) : 0;
    if (x && cards.length && pct > 0) {
      live.lucky = { id: now, cards, up: !!x.up, qty: Math.max(1, Math.min(50, parseInt(x.qty, 10) || 1)), pct: Math.round(pct * 10000) / 10000,
        need: Math.max(0, Math.min(1000, parseInt(x.need, 10) || 0)), price: num(x.price, 100000), at: now,
        until: now + Math.max(1, Math.min(30, parseInt(x.min, 10) || 3)) * LUCKY_MIN_MS, by: str(x.by, 12), n: 0, drawn: false };
      live.luckyP = { lid: now, join: {} };
    } else { live.lucky = null; live.luckyP = null; }
  }
  /* 백야의 놀이터 — 초대 명단 (판 84). 아이디나 닉네임으로 넣고(add) · 빼고(del) · 비운다(clear). 명단은 소식에 싣지 않는다 */
  if ('w3inv' in q) {
    const x = q.w3inv && typeof q.w3inv === 'object' ? q.w3inv : {};
    live.w3P = live.w3P && typeof live.w3P === 'object' ? live.w3P : { ids: {} }; live.w3P.ids = live.w3P.ids || {}; live.w3P.miss = '';
    if (x.add) {
      let to = str(x.add, 20);
      if (!(await soulGet(to)) && (await soulGet(to.toLowerCase()))) to = to.toLowerCase();
      if (!(await soulGet(to))) { const byNick = await get('nk:' + to.toLowerCase()); if (byNick) to = byNick; }
      if (await soulGet(to)) live.w3P.ids[to] = { nick: str((await nickOf(to)) || to, 12), at: Date.now(), by: str(x.by, 12) };
      else live.w3P.miss = str(x.add, 20);
    }
    if (x.del) delete live.w3P.ids[str(x.del, 40)];
    if (x.clear) live.w3P.ids = {};
    const ks = Object.keys(live.w3P.ids); if (ks.length > 500) for (const k of ks.slice(0, ks.length - 500)) delete live.w3P.ids[k];
  }
  /* 온정의 밤 — 등불 나눔 (판 78) */
  if ('warm' in q) {
    const x = q.warm, now = Date.now();
    if (x && typeof x === 'object') {
      const g = (Array.isArray(x.goals) ? x.goals : []).map(v => Math.max(0, Math.min(100000, parseInt(v, 10) || 0))).filter(v => v > 0).sort((a, b) => a - b).slice(0, 3);
      live.warm = { id: now, at: now, until: now + Math.max(1, Math.min(1440, parseInt(x.min, 10) || 120)) * WARM_MIN_MS, by: str(x.by, 12),
        goals: g.length ? [...new Set(g)] : [20, 60, 150], n: 0, took: 0, lit: [] };
      live.warmP = { wid: now, pool: [], gave: {}, took: {} };
    } else { live.warm = null; live.warmP = null; }
  }
  /* 모두의 일일상점을 한 번 새로 진열 */
  if ('dsroll' in q) live.dsroll = q.dsroll ? { id: Date.now(), by: str(q.dsroll.by, 12) } : null;
  /* 대전 선공 보정 — 두 번째부터 첫 차례에 받는 몫 */
  if ('pvpfix' in q) {
    const x = q.pvpfix, n = (v, hi) => Math.max(0, Math.min(hi, parseInt(v, 10) || 0));
    live.pvpfix = x && typeof x === 'object' ? { qi: n(x.qi, 3), draw: n(x.draw, 3), blk: n(x.blk, 30) } : null;
  }
  if ('sale' in q) {
    const x = q.sale, now = Date.now();
    live.sale = x && num(x.pct, 50) ? { pct: num(x.pct, 50), at: now, until: now + Math.max(10, Math.min(2880, parseInt(x.min, 10) || 1440)) * 60000, by: str(x.by, 12) } : null;
  }
  /* 관리 봇 — 설정을 바꾼다 */
  if ('bot' in q) {
    live.bot = botClean(q.bot);
    live.botSt = Object.assign(live.botSt || {}, { last: Date.now() });
    botLog(live.bot.on ? '켜졌다 — ' + live.bot.from + '시~' + live.bot.to + '시 · ' + live.bot.every + '분마다' : '꺼졌다');
  }
  if ('fx' in q) {
    const f = q.fx, now = Date.now();
    if (!f || !FX_KINDS[f.k]) live.fx = null;
    else { const sec = Math.max(10, Math.min(3600, parseInt(f.sec, 10) || FX_KINDS[f.k]));
           live.fx = { id: now, k: f.k, at: now, until: now + sec * 1000 }; }
  }
  /* 백야의 시험 — 백야가 보스가 된다. 체력·세기·보상은 백야가 정한다 */
  if ('devboss' in q) {
    const now = Date.now(), d = q.devboss;
    if (!d) { if (live.devboss) live.devboss = null; }
    else {
      const num = (v, lo, hi, df) => Math.max(lo, Math.min(hi, Math.floor(+v) || df));
      const py = d.pay && typeof d.pay === 'object' ? d.pay : {};
      live.devboss = { id: now, at: now, until: now + num(d.min, 1, 120, 15) * 60000, hp: num(d.hp, 50, 9999999, 2000),
        pow: Math.max(.25, Math.min(10, +d.pow || 1)), cut: !!d.cut,
        pay: { dia: num(py.dia, 0, 1000000, 0), gold: num(py.gold, 0, 10000000, 0), jp: num(py.jp, 0, 100000, 0),
               ssx: num(py.ssx, 0, 10, 0), unk: num(py.unk, 0, 5, 0), relic: num(py.relic, 0, 5, 0) },
        tries: 0, n: 0, first: '', last: '' };
      devbossWho = { tried: new Set(), won: new Set() };
    }
  }
  /* 그림자 침공 */
  if ('shadow' in q) {
    const now = Date.now();
    if (!q.shadow) { if (live.shadow && !live.shadow.done) Object.assign(live.shadow, { done: true, end: now, until: now }); }
    else { live.shadow = { id: now, at: now, until: now + Math.max(1, Math.min(60, parseInt(q.shadow.min, 10) || 10)) * 60000, n: 0, ppl: 0, top: [], done: false, end: 0 };
      shadowWho = new Map(); }
  }
  /* 점검 (판 69) — 모든 앱 맨 위에 「점검 중」 띠 · 대전 줄서기를 막는다. min 분 뒤 저절로 풀린다 */
  if ('maint' in q) {
    const now = Date.now(), d = q.maint;
    live.maint = d ? { at: now, until: now + Math.max(1, Math.min(600, parseInt(d.min, 10) || 30)) * 60000, msg: str(d.msg, 120) } : null;
  }
  /* 막 체험 (판 66) — 모두를 그 막의 지도로 옮겨 정한 시간 동안 맛보게 한다. 끝나면 앱이 원래 모험으로 되돌린다 */
  if ('trial' in q) {
    const now = Date.now(), d = q.trial;
    live.trial = d ? { id: 't' + now, act: Math.max(1, Math.min(26, parseInt(d.act, 10) || 26)), at: now,
      until: now + Math.max(1, Math.min(180, parseInt(d.min, 10) || 30)) * 60000, title: str(d.title, 40) } : null;
  }
  /* 자연재해 — 백야 · 백사가 지금 일으킨다. k 를 주면 그 재해, sign(1 길 · -1 흉)만 주면 그 결에서 막에 맞는 것 */
  if ('nd' in q) {
    const now = Date.now(), d = q.nd;
    live.ndForce = d ? { id: now, at: now, until: now + ND_OPEN, seed: crypto.randomBytes(4).readUInt32BE(0),
      sign: +d.sign === 1 ? 1 : +d.sign === -1 ? -1 : (Math.random() < .5 ? 1 : -1), k: str(d.k, 16).replace(/[^a-z]/g, '') } : null;
  }
  /* 해킹 보스 — 백야가 강제로 연다(정각을 기다리지 않고) */
  if ('hb' in q) {
    const now = Date.now();
    live.hbForce = q.hb ? { id: now, at: now, until: now + Math.max(1, Math.min(60, parseInt(q.hb.min, 10) || 10)) * 60000, cut: !!q.hb.cut } : null;
  }
  /* 폭탄 돌리기 — 20초 동안 참가를 받고, 무작위로 한 사람에게 폭탄. 터지는 때는 서버만 안다 */
  if ('bomb' in q) {
    const now = Date.now();
    if (!q.bomb) { if (live.bomb && live.bomb.phase !== 'done') Object.assign(live.bomb, { phase: 'done', end: now, cancel: true }); }
    else {
      live.bomb = { id: now, phase: 'join', joinUntil: now + BOMB_JOIN, n: 0, pay: Math.max(0, Math.min(5000, parseInt(q.bomb.pay, 10) || 50)),
                    holder: '', holderNick: '', passes: 0, loser: '', loserNick: '', end: 0, cancel: false };
      BOMB = { ppl: new Map(), fuseAt: 0, heldAt: 0, prev: '' };
    }
  }
  /* 비밀의 계란 — 모든 앱의 지도에 계란이 흩어진다. 빛나는 것(비밀 계란)은 더 두드려야 깨진다 */
  if ('egg' in q) {
    if (!q.egg) live.egg = null;
    else { const now = Date.now(), min = Math.max(1, Math.min(60, parseInt(q.egg.min, 10) || 10));
      live.egg = { id: now, at: now, until: now + min * 60000, n: Math.max(1, Math.min(30, parseInt(q.egg.n, 10) || 8)),
                   s: Math.max(0, Math.min(10, parseInt(q.egg.s, 10) || 2)) }; }
  }
  /* 버프 — 백야가 모두에게 거는 힘. 부적의 힘은 배수(1.5~10), 나머지는 켜고 끔 */
  if ('buff' in q) {
    if (!q.buff) live.buff = null;
    else {
      const now = Date.now(), min = Math.max(1, Math.min(120, parseInt(q.buff.min, 10) || 10)), ks = {};
      const src = q.buff.ks && typeof q.buff.ks === 'object' ? q.buff.ks : {};
      for (const k of BUFF_KEYS) if (src[k]) ks[k] = k === 'pow' ? Math.max(1.5, Math.min(10, +src[k] || 2)) : 1;
      live.buff = Object.keys(ks).length ? { id: now, at: now, until: now + min * 60000, ks } : null;
    }
  }
  /* 백야가 「하늘을 가르는 것」에 들어갔다 — 모든 앱에 알린다 */
  if ('devjoin' in q) {
    live.devjoin = q.devjoin && live.boss ? { id: Date.now(), at: Date.now(), boss: str(q.devjoin.boss, 24), n: str(live.boss.n, 40) } : null;
  }
  /* 백귀야행 — 요괴 행렬. 모두가 함께 goal 마리를 쓰러뜨린다 */
  if ('march' in q) {
    if (!q.march) { if (live.march && !live.march.done) { live.march.done = true; live.march.win = false; live.march.end = Date.now(); } }
    else {
      const now = Date.now(), goal = Math.max(20, Math.min(300, parseInt(q.march.goal, 10) || 100));
      const min = Math.max(3, Math.min(30, parseInt(q.march.min, 10) || 10));
      live.march = { id: now, at: now, until: now + min * 60000, goal, n: 0, ppl: 0, done: false, win: false, last: '', pauseAt: 0 };
      marchWho = new Map();
    }
  }
  /* 컷씬 — 모든 앱에서 한 번 흐른다. 이름만 보낸다(무엇인지는 게임이 안다).
     공방에서 지은 것(def)은 짓는 법을 통째로 싣는다 — 열쇠는 /cast 에서 이미 보았다 */
  if ('cut' in q) {
    const def = q.cut && q.cut.def ? cutDefClean(q.cut.def) : null;
    const k = q.cut && str(q.cut.k, 24);
    live.cut = def ? { k: 'custom', def, id: Date.now(), at: Date.now() }
      : k && k !== 'custom' && /^[a-z0-9_]+$/.test(k) ? { k, id: Date.now(), at: Date.now() } : null;
  }
  /* 숨은 부적 찾기 — 모든 앱의 지도 어딘가에 희미한 부적이 숨는다. 먼저 찾은 max 명만 받는다 */
  if ('hunt' in q) {
    if (!q.hunt) live.hunt = null;
    else {
      const h = q.hunt, now = Date.now();
      const max = Math.max(1, Math.min(100, parseInt(h.max, 10) || 10)), min = Math.max(1, Math.min(30, parseInt(h.min, 10) || 3));
      const cards = Array.isArray(h.cards) ? h.cards.slice(0, 4).map(c => str(c, 40)).filter(Boolean) : [];
      live.hunt = { id: now, at: now, until: now + min * 60000, max, found: 0, who: [],
                    pay: { gold: num(h.gold, 1000000), dia: num(h.dia, 100000), jp: num(h.jp, 100000), cards } };
    }
  }
  /* 투표 · 퀴즈 — 객관식. 투표만 해도 받거나(vote), 맞혀야 받는다(quiz). 정답은 마감 전까지 숨긴다 */
  if ('poll' in q) {
    if (!q.poll) { live.poll = null; pollSec = null; await pollSave(); }
    else {
      const pq = q.poll, now = Date.now();
      const opts = (Array.isArray(pq.opts) ? pq.opts : []).map(o => str(o, 60).trim()).filter(Boolean).slice(0, 5);
      if (opts.length >= 2 && str(pq.q, 200).trim()) {
        const mode = pq.mode === 'quiz' ? 'quiz' : 'vote';
        const min = Math.max(1, Math.min(30, parseInt(pq.min, 10) || 3));
        live.poll = { id: now, q: str(pq.q, 200).trim(), opts, mode, at: now, until: now + min * 60000, done: false, n: 0,
                      counts: null, answer: null, pay: { gold: num(pq.gold, 1000000), dia: num(pq.dia, 100000), jp: num(pq.jp, 100000) } };
        pollSec = { id: now, answer: mode === 'quiz' ? Math.max(0, Math.min(opts.length - 1, parseInt(pq.answer, 10) || 0)) : null, votes: {}, claimed: {} };
        await pollSave();
      }
    }
  }
  if (q.pollClose && live.poll && !live.poll.done) pollFinish(Date.now());
  /* 모두의 적의 때를 늘린다 — 서 있는 동안만 */
  if ('bossExtend' in q && live.boss && !live.boss.done && !live.boss.fled) {
    const b = live.boss, add = Math.max(1, Math.min(30, parseInt(q.bossExtend, 10) || 0)) * 60000;
    const room = Math.max(0, BOSS_EXT_MAX - (+b.ext || 0)), n = Math.min(add, room);
    if (n > 0) { b.ext = (+b.ext || 0) + n; b.until = (+b.until || Date.now()) + n; console.log('모두의 적 연장', n / 60000, '분'); }
  }
  /* 모두가 치는 적 — 새로 세우거나 거둔다 */
  if ('boss' in q) {
    if (!q.boss) live.boss = null;
    else {
      const max = Math.max(100, Math.min(100000000, parseInt(q.boss.max, 10) || 100000));
      /* 거두면 줄 몫 — 관리자가 그때마다 정한다. 게임이 아는 부적만 쓰인다 */
      const pq = q.boss.pay && typeof q.boss.pay === 'object' ? q.boss.pay : null;
      const pay = pq ? {
        jp: num(pq.jp, 100000), gold: num(pq.gold, 1000000), dia: num(pq.dia, 100000),
        cards: Array.isArray(pq.cards) ? pq.cards.slice(0, 8).map(c => str(c, 40)).filter(Boolean) : []
      } : null;
      live.boss = {
        id: Date.now(),
        n: str(q.boss.n, 40) || '이름 없는 것',
        g: str(q.boss.g, 4) || '鬼',
        hp: max, max,
        reward: str(q.boss.reward, 120),
        pay,
        done: false, fled: false, at: Date.now(), born: Date.now(), until: Date.now() + BOSS_MS, hits: 0
      };
      const c0 = await store();
      if (c0) { try { await c0.del(WHO_KEY); } catch (e) {} } else mem.delete(WHO_KEY);
    }
  }
}

/* 투표의 속 — 누가 무엇을 골랐는지·정답. 소식(/live)에는 싣지 않는다 */
const POLL_KEY = 'baekgwi:poll';
let pollSec = undefined;
async function pollLoad() { if (pollSec === undefined) pollSec = (await get(POLL_KEY)) || null; return pollSec; }
async function pollSave() { await put(POLL_KEY, pollSec || null).catch(() => {}); }
/* 마감 — 몇 명이 무엇을 골랐는지와(퀴즈면) 정답을 연다 */
function pollFinish(now) {
  const p = live.poll; if (!p || p.done) return;
  const counts = p.opts.map(() => 0);
  if (pollSec && pollSec.id === p.id) for (const k in pollSec.votes) { const c = pollSec.votes[k]; if (counts[c] != null) counts[c]++; }
  p.done = true; p.until = Math.min(p.until, now); p.counts = counts;
  if (p.mode === 'quiz' && pollSec && pollSec.id === p.id) p.answer = pollSec.answer;
  console.log('투표 마감:', p.q, JSON.stringify(counts));
}

/* ── 예약 ─────────────────────────────────────────────────
   정한 때가 되면 퍼뜨린다. 서버가 잠들어 있었으면(무료 서버는 아무도 없으면
   잔다) 누군가 들어와 깨울 때 한다 — 다만 때를 15분 넘겼으면 건너뛴다
   (그때 없던 이들에게 뒤늦게 이벤트가 쏟아지지 않게). */
const SCHED_LATE = 15 * 60 * 1000, SCHED_MAX_AHEAD = 60 * 24 * 3600 * 1000;
let _schedBusy = false;
async function runSchedule(now) {
  if (_schedBusy || !live.sched || !live.sched.length) return false;
  _schedBusy = true;
  let changed = false;
  try {
    for (const x of live.sched) {
      if (x.done || now < x.at) continue;
      const steps = x.steps || [{ after: 0, patch: x.patch || {} }];
      /* 한 장면도 못 했는데 15분을 넘겼다 — 통째로 건너뛴다 */
      if (!x.cal && !steps.some(t => t.done) && now - x.at > SCHED_LATE) {
        x.done = x.missed = true; changed = true; console.log('예약을 놓쳤다:', x.label); continue;
      }
      for (const t of steps) {
        if (t.done || now < x.at + t.after * 1000) continue;
        t.done = true; changed = true;
        /* 때가 된 말은 지금 시각으로 — 폰이 새 말로 알아보게 */
        const patch = Object.assign({}, t.patch);
        if ('notice' in patch) patch.noticeAt = now;
        await applyCast(patch);
        console.log('예약 장면:', x.label, '·', t.label || Object.keys(patch).join(','));
      }
      if (steps.every(t => t.done)) { x.done = true; changed = true; }
    }
    /* 끝난 예약은 하루 뒤 걷는다 */
    live.sched = live.sched.filter(x => !x.done || now - x.at < 24 * 3600 * 1000);
    if (changed) { live.at = now; await keep(); }
  } finally { _schedBusy = false; }
  return changed;
}
setInterval(() => { store().then(() => runSchedule(Date.now())).then(() => wheelStep(Date.now())).then(() => botStep(Date.now())).then(() => seasonStep(Date.now())).catch(() => {}); }, 1000);

/* ══════════════════════════════════════════════════════════
   게스트 — 관리자가 허락한 손님
   ──────────────────────────────────────────────────────────
   게스트 코드를 적은 사람이 이름을 달아 청하고, 관리자가 허락하면
   게스트가 된다. 게스트는
     · 말을 퍼뜨린다 — 앱 윗면에 제 이름으로 뜬다 (30초에 한 번)
     · 혼돈만 퍼뜨린다 — 다른 일이 걸려 있지 않을 때, 10분에 한 번
     · 부적을 뿌린다 — 관리자가 따로 허락했고, 이벤트가 걸려 있을 때만,
       이벤트 하나에 한 번 (3장까지)
   게스트의 열쇠(sec)는 그 기계가 만들어 쥐고, 서버는 지문만 둔다.
   ══════════════════════════════════════════════════════════ */
const GUEST_KEY = 'g:list';
const GUEST_SAY_MS = 30 * 1000, GUEST_CHAOS_MS = 10 * 60 * 1000;
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
async function guestsGet() { return (await get(GUEST_KEY)) || {}; }
/* 초대 — 관리자가 아이디를 골라 먼저 청한다. 받은 사람이 수락하면 곧바로 게스트다 (이레 동안 유효) */
const INV_KEY = 'g:inv', INV_MS = 7 * 24 * 3600 * 1000;
async function invGet() { const v = (await get(INV_KEY)) || {}; const now = Date.now();
  for (const k in v) if (now - (+v[k].at || 0) > INV_MS) delete v[k]; return v; }
async function guestsPut(g) { await put(GUEST_KEY, g); }
/* 관리자에게 보이는 모양 — 열쇠의 지문은 빼고 */
const guestView = g => Object.values(g).sort((a, b) => (a.state === 'ask' ? 0 : 1) - (b.state === 'ask' ? 0 : 1) || b.at - a.at)
  .map(x => ({ id: x.id, name: x.name, state: x.state, gift: !!x.gift, at: x.at, says: x.says || 0 }));
/* 백야·관리자를 사칭하는 이름은 받지 않는다 */
const guestNameOk = n => nameOk(n) && !/백야|관리자|운영|개발자|admin|gm/i.test(n);
function evActive(now) { return !!(live.event && (!live.eventUntil || now <= live.eventUntil)); }
function rainActive(now) { return !!(live.rain && now <= (+live.rain.until || 0)); }
/* 게스트가 뿌리는 선물은 이벤트 하나에 한 번 — 어느 이벤트인지 */
const evMark = now => evActive(now) ? live.eventAt : rainActive(now) ? 'r' + live.rain.at : 0;

/* ══════════════════════════════════════════════════════════
   지금 켜 둔 사람 — 소식을 물으러 올 때마다 누구(w)·어디(s)를 적는다
   ──────────────────────────────────────────────────────────
   앱은 열두 셈마다(보스가 서 있으면 다섯 셈마다) 소식을 묻는다. 배경에
   내려간 창은 브라우저가 박자를 늦추므로 90초 안에 한 번이라도 물은
   사람을 「지금 있다」로 센다. 기억에만 둔다 — 다시 서면 새로 센다.
   ══════════════════════════════════════════════════════════ */
const bootAt = Date.now();                /* 이 서버가 선 때 — 셈은 여기서부터다 */
const SEEN_MS = 90 * 1000;
const seen = new Map();                   /* who → { at, s, ip } */
let seenPeak = 0, seenPeakAt = 0, seenDay = '', seenToday = new Set();
const kstDay = t => new Date(t + 9 * 3600e3).toISOString().slice(0, 10);
const HM_SLOTS = ['roof', 'wall', 'yard', 'lamp', 'deco'];   /* 암자의 자리 (판 68) */
function seenMark(who, scene, now) {
  if (!/^[\w-]{4,64}$/.test(who || '')) return;
  if (seen.size > 20000) for (const [k, v] of seen) if (now - v.at > SEEN_MS) seen.delete(k);
  seen.set(who, { at: now, s: /^[a-z]{2,12}$/.test(scene || '') ? scene : '?' });
  const d = kstDay(now);
  if (d !== seenDay) { seenDay = d; seenToday = new Set(); }
  if (seenToday.size < 100000) seenToday.add(who);
  const n = seenCount(now).n;
  if (n > seenPeak) { seenPeak = n; seenPeakAt = now; }
}
function seenCount(now) {
  const by = {}; let n = 0;
  for (const v of seen.values()) if (now - v.at <= SEEN_MS) { n++; by[v.s] = (by[v.s] || 0) + 1; }
  return { n, by };
}

/* ══════════════════════════════════════════════════════════
   채팅 — 로그인한 사람끼리 한 마당에서
   ──────────────────────────────────────────────────────────
   이름은 서버가 표(token)로 알아본 아이디 — 남의 이름으로 말할 수 없다.
   관리자 열쇠를 함께 보내면 「백야」로, 허락받은 게스트면 게스트 이름으로.
   최근 150마디만 둔다. 한 사람은 2.5초에 한 마디, 120자까지.
   관리자는 한 마디를 지우거나, 한 사람의 입을 잠시 막거나, 통째로 비운다.
   ══════════════════════════════════════════════════════════ */
const CHAT_KEY = 'baekgwi:chat', CHAT_KEEP = 150, CHAT_GAP = 2500, CHAT_LEN = 120;
let chat = null;                          /* { log:[{id,n,t,at,k,u}], mute:{u:until} } */
const chatLast = new Map();
async function chatLoad() {
  if (chat) return chat;
  chat = (await get(CHAT_KEY)) || { log: [], mute: {} };
  if (!Array.isArray(chat.log)) chat.log = [];
  if (!chat.mute || typeof chat.mute !== 'object') chat.mute = {};
  return chat;
}
const chatSave = () => put(CHAT_KEY, chat).catch(() => {});
/* 거친 말은 가린다 — 가볍게만 */
const CHAT_BAD = /(씨\s*발|시\s*발|ㅅ\s*ㅂ|ㅆ\s*ㅂ|병\s*신|ㅂ\s*ㅅ|좆|존\s*나|개\s*새|지\s*랄|fuck|shit|bitch)/gi;
/* 열쇠처럼 생긴 것은 채팅에 못 올린다 — 관리자·퍼뜨리기·선물 코드, 들어와 있는 표 */
const CHAT_SECRET = /baekya-[a-z]+-[a-z0-9]{6,}|\b[0-9a-f]{32,}\b/gi;
/* ── 검열 (판 57) — 띄어 쓰거나 기호·숫자를 끼워도 걸린다 ─────────────────────
   말을 글자 마디로 나눈 뒤(빈칸으로), 한 글자짜리 마디는 다음 마디와 붙여 본다 — 「시 발」「개 새 끼」를 잡고,
   「다시 발견」처럼 두 글자 넘는 마디끼리는 붙이지 않는다. 마디 안의 기호·숫자는 빼고 본다(「씨1발」「시.발」).
   욕 · 패드립(부모 욕) · 성적인 말 · 영어 욕 · 한영 자판으로 친 욕(tlqkf 따위)을 「*」로 가린다. */
const BAD_SKEL = new RegExp([
  '[씨시쒸씌쓔ㅆ][발빨팔벌불뻘바](?!점)', 'ㅅㅂ', 'ㅆㅂ', 'ㅄ', '[병븅빙][신쉰딱]', 'ㅂㅅ', '좆', '좃', '존나', '존내', '졸라', 'ㅈㄴ', 'ㅈㄹ', '지랄',
  '개[새쌔섀세쉐][끼기키꺄]?', '개[같년놈]', '[새쌔섀][끼키]', 'ㅅㄲ', '미친[놈년새것]', 'ㅁㅊ', '또라이', '돌아이', '닥쳐', '썅', '쌍[년놈]', '꺼져',
  /* 패드립 — 부모·집안을 건드리는 말 */
  '니[애에]?[미비]', '[애에][미비]', '느[금]', '느그[엄애아어]', '느개비', '니엄마', '니어미', '니앰', '니엠', '[엠앰엄]창', 'ㄴㄱㅁ', '니할[매미]', '니가족',
  '엄마[없죽뒤]', '애미[없뒤죽]', '애비[없뒤죽]', '부모[없죽]', '고아[새년놈]', '느금마',
  /* 성적인 말 */
  '섹스', '쎅스', '야동', '딸딸이',
  /* 영어 · 한영 자판 */
  'fuck', 'fck', 'fuk', 'shit', 'bitch', 'bastard', 'asshole', 'dick', 'pussy', 'cunt', 'nigg', 'stfu', 'motherf', 'ssibal', 'sibal', 'tlqkf', 'qudtls', 'whssk', 'rotorl', 'tkdrl'
].join('|'), 'gi');
const BAD_PHRASE = /엄마[없죽뒤]|어미[없죽뒤]|애미[없뒤죽]|애비[없뒤죽]|부모[없죽뒤]|느금|니애미|니애비|니에미|느그엄마|느개비|니엄마[가는]?[없죽뒤]|고아[새년놈]/g;
function censor(s) {
  const t = String(s || ''); if (!t) return t;
  const toks = []; let cur = null;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (/\s/.test(ch)) { if (cur && cur.c.length) toks.push(cur); cur = null; continue; }
    if (!cur) cur = { c: [], m: [] };
    if (/[가-힣ㄱ-ㅎㅏ-ㅣa-z]/i.test(ch)) { cur.c.push(ch.toLowerCase()); cur.m.push(i); }
  }
  if (cur && cur.c.length) toks.push(cur);
  const segs = []; let acc = null;
  for (const tk of toks) {
    if (!acc) acc = { c: tk.c.slice(), m: tk.m.slice() }; else { acc.c.push(...tk.c); acc.m.push(...tk.m); }
    if (tk.c.length > 1) { segs.push(acc); acc = null; }
  }
  if (acc) segs.push(acc);
  /* 패드립 문구는 띄어 써도 — 말 전체를 붙여 한 번 더 본다 */
  { const all = { c: [], m: [] }; for (const tk of toks) { all.c.push(...tk.c); all.m.push(...tk.m); } all.phrase = true; segs.push(all); }
  const hit = new Set();
  for (const sg of segs) { const sk = sg.c.join(''), R = sg.phrase ? BAD_PHRASE : BAD_SKEL; R.lastIndex = 0; let m;
    while ((m = R.exec(sk))) { if (!m[0].length) { R.lastIndex++; continue; }
      const a = sg.m[m.index], z = sg.m[m.index + m[0].length - 1]; for (let j = a; j <= z; j++) if (!/\s/.test(t[j])) hit.add(j); if (!m[0].length) R.lastIndex++; } }
  if (!hit.size) return t;
  let out = ''; for (let i = 0; i < t.length; i++) out += hit.has(i) ? '*' : t[i];
  return out;
}
/* 이모티콘 팩 — 「박사의 하루」는 누구나. 나머지는 사서(또는 백야가 우편으로) 얻는다 */
const EMO_PACKS = ['doc1', 'doc2', 'txt1', 'txt2'], EMO_FREE = ['doc1'];
const STK_RE = /^\[\[st:([a-z0-9]{2,8}):(\d{1,2})\]\]$/;
async function emoHas(id, pack) { if (EMO_FREE.includes(pack)) return true; const l = (await get('emo:' + id)) || []; return l.includes(pack); }
async function emoGive(id, packs) { const l = (await get('emo:' + id)) || []; for (const p of packs) if (EMO_PACKS.includes(p) && !l.includes(p)) l.push(p); await put('emo:' + id, l); return l; }
/* 기본 이모지(그림 글자)는 못 쓴다 — 글로 된 이모티콘(╯°□°)╯ 은 된다 */
const EMOJI_RE = /\p{Emoji_Presentation}|\p{Regional_Indicator}|\uFE0F|\u200D|[\u{1F3FB}-\u{1F3FF}]/gu;
const chatClean = s => { let t = String(s || '').replace(/[\u0000-\u001f\u007f​-‏‪-‮]/g, ' ').replace(EMOJI_RE, '')
  .replace(/\s+/g, ' ').trim().slice(0, CHAT_LEN).replace(CHAT_BAD, m => '*'.repeat(m.replace(/\s/g, '').length)).replace(CHAT_SECRET, '[가림]');
  t = censor(t);
  if (CODE && t.includes(CODE)) t = t.split(CODE).join('[가림]');
  return t; };
const chatView = x => ({ id: x.id, n: x.n, t: x.t, at: x.at, k: x.k || '', ttl: x.ttl || '' });
const chatLastId = () => (chat && chat.log.length ? chat.log[chat.log.length - 1].id : 0);
/* 채팅은 셋 분만 남는다 — 한 마디는 말한 지 셋 분이 지나면 사라진다 */
const CHAT_LIFE = 3 * 60 * 1000;
function chatPrune(now) { if (chat && chat.log.length && now - chat.log[0].at > CHAT_LIFE) chat.log = chat.log.filter(x => now - x.at <= CHAT_LIFE); }

/* ══════════════════════════════════════════════════════════
   멀티플레이 — 1대1 · 2대2
   ──────────────────────────────────────────────────────────
   싸움은 저마다의 앱이 진짜 부적 엔진으로 한다. 제 차례가 끝나면
   그 결과(모두의 체력·방어도·상태)를 여기 적고, 여기서 다음 사람에게
   차례를 넘긴다. 서버는 판(누구 차례인지·누가 이겼는지)과 점수·토큰을 쥔다.
     랜덤 매치   점수가 비슷한 사람끼리 (기다릴수록 폭이 넓어진다)
     방 코드     친구끼리 1대1 · 2대2 (점수에는 들지 않는다)
     파티        2대2 방에서 둘이 한 편이 되어 랜덤 매치에 나선다
     초대        아이디로 부르면 그 사람 앱에 창이 뜬다
   점수(RP) → 랭크: 브론즈 · 실버 · 에메랄드 · 마스터 · 인피니티 랭커
   멀티 토큰은 서버에만 있다 — 교환소에서 골드·다이아·정진·특수 부적으로 바꾼다.
   ══════════════════════════════════════════════════════════ */
const MP_TURN_MS = 60 * 1000;               /* 한 차례 — 넘기면 저절로 넘어간다 */
const MP_GONE_MS = 90 * 1000;               /* 이만큼 묻지 않으면 나간 것으로 본다 */
const MP_HP = { '1v1': 90, '2v2': 70 };
const MP_DECK_MIN = 5;                     /* 모험 덱 그대로 — 너무 적지만 않으면 된다 */
const MP_TIERS = [
  { k: 'bronze', n: '브론즈', min: 0 }, { k: 'silver', n: '실버', min: 300 }, { k: 'emerald', n: '에메랄드', min: 700 },
  { k: 'master', n: '마스터', min: 1200 }, { k: 'infinity', n: '인피니티 랭커', min: 1800 }
];
const mpTier = rp => { let t = MP_TIERS[0]; for (const x of MP_TIERS) if (rp >= x.min) t = x; return t.k; };
/* 교환소 — 토큰 값. 받는 것은 게임이 준다(서버는 토큰만 깎는다) */
const MP_SHOP = { gold: 10, dia: 20, jp: 15, bigbox: 60, card_duel: 120, card_twin: 120, card_crown: 160, card_mirror: 160 };
const MP_BOT_DAY = 10;                      /* 그림자와의 연습 — 하루 열 번까지만 토큰 */
const mpBlank = () => ({ rp: 0, w: 0, l: 0, fw: 0, fl: 0, tok: 0, streak: 0, best: 0, day: '', botN: 0 });
/* ── 대전 시즌 — 한 달에 한 번 (한국 시각 달이 바뀔 때) · 판 57 ──────────────────
   달이 바뀌면 지난 시즌 순위 1위에게 「레전드 로얄」 스킨권을 우편으로 보내고, 순위표를 새로 연다.
   점수는 사람마다 처음 대전에 들 때 반으로 줄어든다(완전히 지우지는 않는다). 관리자는 순위에 들지 않는다. */
const seasonOf = t => new Date(t + 9 * 3600e3).toISOString().slice(0, 7);
const seasonEnd = t => { const d = new Date(t + 9 * 3600e3); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - 9 * 3600e3; };
let _seasonAt = 0;
async function seasonStep(now) {
  if (now - _seasonAt < 60000) return false; _seasonAt = now;
  const cur = seasonOf(now), st = (await get('mpseason')) || null;
  if (!st) { await put('mpseason', { id: cur, at: now }); return false; }
  if (st.id === cur) return false;
  const top = ((await get('mptop')) || []).filter(x => x && x.nick && !NICK_BAN.test(x.nick));
  const win = top[0];
  const hall = (await get('mphall')) || [];
  if (win) {
    const box = ((await get('ml:' + win.id)) || []).filter(x => now <= x.until);
    box.push(mailMake({ title: `${st.id} 시즌 1위 — 레전드 로얄`, say: `대전 ${st.id} 시즌 1위를 기린다. 레전드 로얄 스킨권 — 원하는 부적에 입힌다.`, from: '대전 마당', legend: 1, dia: 1000, days: 30 }));
    await put('ml:' + win.id, box.slice(-MAIL_ONE_MAX));
    hall.unshift({ id: st.id, nick: win.nick, rp: win.rp, at: now });
    alog(win.id, `${st.id} 시즌 1위 — 레전드 로얄`).catch(() => {});
  }
  await put('mphall', hall.slice(0, 24));
  await put('mptop', []);
  await put('mpseason', { id: cur, at: now, last: win ? { id: st.id, nick: win.nick } : null });
  console.log('대전 시즌이 바뀌었다:', st.id, '→', cur, win ? '· 1위 ' + win.nick : '');
  return true;
}
async function mpProf(id) {
  const p = Object.assign(mpBlank(), (await get('mp:' + id)) || {}), cur = seasonOf(Date.now());
  if (p.season !== cur) { if (p.season) p.rp = Math.round((p.rp || 0) / 2); p.season = cur; p.sw = 0; p.sl = 0; await put('mp:' + id, p); }
  return p;
}
async function mpPut(id, p) { await put('mp:' + id, p); }
/* 순위표 — 점수가 바뀔 때마다 고쳐 둔다 (백 명까지) */
async function mpTopSet(id, p) {
  const top = (await get('mptop')) || [];
  const i = top.findIndex(x => x.id === id);
  const row = { id, nick: await nickOf(id), rp: p.rp, w: p.w, l: p.l, tier: mpTier(p.rp) };
  if (i >= 0) top[i] = row; else top.push(row);
  top.sort((a, b) => b.rp - a.rp);
  await put('mptop', top.slice(0, 100));
}
/* 백야와의 면담 — 방 · 누가 어느 방에 */
const meetRooms = new Map(), meetOf = new Map();
const MEET_INV_MS = 10 * 60 * 1000, MEET_IDLE_MS = 30 * 60 * 1000;
function meetEv(r, e) { r.seq++; e.seq = r.seq; e.t = Date.now(); r.ev.push(e); if (r.ev.length > 300) r.ev.splice(0, r.ev.length - 300); }
const meetView = (r, since) => ({ id: r.id, user: r.user, nick: r.nick, state: r.state, seq: r.seq, at: r.at,
  seenU: r.seenU || 0, seenD: r.seenD || 0, ev: r.ev.filter(e => e.seq > since) });
function meetTick(now) {
  for (const [id, r] of meetRooms)
    if ((r.state === 'invited' && now - r.at > MEET_INV_MS) || now - r.last > MEET_IDLE_MS || (r.state === 'closed' && now - r.last > 120000)) {
      meetRooms.delete(id); if (meetOf.get(r.user) === id) meetOf.delete(r.user);
    }
}
const mpQueue = [];                         /* { acct, name, mode, rp, deck, ver, at, party:[{acct,name,rp,deck}] } */
const mpMatches = new Map(), mpOf = new Map();   /* 판 · 누가 어느 판에 */
const mpRooms = new Map(), mpRoomOf = new Map(); /* 방 · 누가 어느 방에 */
const mpInv = new Map();                    /* 초대 — 받는 이 → [{ from, code, mode, at }] */
const CODE_CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const mpCode = () => { let c = ''; for (let i = 0; i < 6; i++) c += CODE_CH[crypto.randomInt(CODE_CH.length)]; return mpRooms.has(c) ? mpCode() : c; };
/* 덱 — 부적 이름, 강화한 것은 뒤에 「+」. 상대에게 그대로 보여 준다 */
const mpDeck = d => Array.isArray(d) ? d.slice(0, 80).map(x => str(x, 41)).filter(x => /^[a-z0-9_]{1,40}\+?$/i.test(x)) : [];
const MP_S_OK = /^[a-zA-Z]{2,12}$/;
function mpS(s) { const o = {}; if (s && typeof s === 'object') for (const k in s) { if (!MP_S_OK.test(k)) continue;
  const v = parseInt(s[k], 10); if (v && v >= -99 && v <= 999) o[k] = v; } return o; }
const mpUnitView = u => ({ hp: u.hp, maxHp: u.maxHp, block: u.block, s: u.s });
function mpQueueRemove(acct) { for (let i = mpQueue.length - 1; i >= 0; i--)
  if (mpQueue[i].acct === acct || (mpQueue[i].party || []).some(x => x.acct === acct)) mpQueue.splice(i, 1); }
/* 판을 연다 — teams: [[사람, 사람?], [사람, 사람?]] */
function mpStart(mode, teams, ranked) {
  const now = Date.now(), id = crypto.randomBytes(6).toString('hex');
  const hp = MP_HP[mode] || 90;
  const first = crypto.randomInt(2);
  const A = teams[first], B = teams[1 - first];
  const order = [];
  for (let i = 0; i < Math.max(A.length, B.length); i++) { if (A[i]) order.push(A[i].acct); if (B[i]) order.push(B[i].acct); }
  const players = [], units = {};
  teams.forEach((t, ti) => t.forEach(p => {
    /* 인게임 — 저마다 모험의 최대 체력으로 선다 (모르면 모드 기본값) */
    const h = p.hp >= 30 ? p.hp : hp;
    players.push({ acct: p.acct, name: p.name, ttl: p.ttl || '', team: ti ? 'B' : 'A', rp: p.rp || 0, tier: mpTier(p.rp || 0), deck: p.deck, lv: p.lv || 1, plv: p.plv || 1, gid: p.gid || '', gtag: p.gtag || '' });
    units[p.acct] = { hp: h, maxHp: h, block: 0, s: {} };
  }));
  const m = { id, mode, ranked: !!ranked, players, units, order, turn: { i: 0, no: 1, acct: order[0], deadline: now + MP_TURN_MS + 4000 },
              seq: 0, ev: [], over: false, win: null, res: null, seen: {}, to: {}, at: now };
  for (const p of players) { mpOf.set(p.acct, id); m.seen[p.acct] = now; mpQueueRemove(p.acct); }
  mpMatches.set(id, m);
  mpEv(m, { kind: 'start', acct: order[0] });
  console.log('판을 열었다:', mode, ranked ? '랭크' : '친선', players.map(p => p.acct + '(' + p.team + ')').join(' '));
  return m;
}
const mpSayAt = new Map();
/* ── 룰 (판 67) ──────────────────────────────────────────────
   ① 길드를 떠나거나 내보내지면 하루(24시간) 동안 다른 길드에 들지 못한다 (같은 길드로 돌아가는 것은 된다)
   ② 랭크 대전 탈주 — 판이 끝나기 전에 나가거나 오래 비우면 진 점수에 -15 더, 토큰 없음.
      하루 안에 두 번 넘게 탈주하면 10분 동안 줄을 서지 못한다
   ③ 도배 막기 — 같은 말은 30초 안에 다시 못 한다. 20초에 여섯 마디를 넘기면 30초 동안 입이 묶인다 (관리자는 빼고)
   ④ 신규 보호 — 만든 지 사흘이 안 된 계정이나 레벨 5 아래는 길드 기부가 하루 경험 100까지 */
const G_REJOIN_MS = 24 * 3600000, FLEE_RP = 15, FLEE_LOCK_MS = 10 * 60000, NEW_ACCT_MS = 72 * 3600000, NEW_LV = 5, G_DONATE_NEW = 100;
const spamLog = new Map();
function spamWhy(key, t, now, staff) {
  if (staff) return '';
  if (LINK_RE.test(String(t || ''))) return '주소(링크)는 적을 수 없다';   /* 판 69 — 채팅 · 길드 채팅 · 대전 채팅에 낚시 주소를 못 올린다 */
  const s = spamLog.get(key) || { last: '', lastAt: 0, at: [], mute: 0 };
  if (now < s.mute) return `말이 너무 잦았다 — ${Math.ceil((s.mute - now) / 1000)}초 뒤에 말할 수 있다`;
  const norm = String(t || '').replace(/\s+/g, '').toLowerCase();
  if (norm && norm === s.last && now - s.lastAt < 30000) return '같은 말을 거듭할 수 없다 — 30초 뒤에';
  s.at = s.at.filter(x => now - x < 20000); s.at.push(now);
  if (s.at.length > 6) { s.mute = now + 30000; s.at = []; spamLog.set(key, s); return '말이 너무 잦다 — 30초 동안 쉬었다 말하시오'; }
  s.last = norm; s.lastAt = now; spamLog.set(key, s); if (spamLog.size > 20000) spamLog.clear();
  return '';
}
const fleeMark = (m, acct) => { if (m && m.ranked && !m.over) { m.fled = m.fled || {}; m.fled[acct] = true; } };
/* 길드 — 채팅은 기억에만 */
const GUILD_MAX = 20, gChat = new Map(), gSayAt = new Map();
let _gSeq = 0;
function gSay(gid, uid, t, now, nick) {
  const l = (gChat.get(gid) || []).filter(x => now - x.at < 3600000);
  const x = { id: Math.max(now, (l.length ? l[l.length - 1].id : 0) + 1, ++_gSeq), n: uid ? nick : '', u: uid || '', t, at: now, sys: !uid };
  l.push(x); gChat.set(gid, l.slice(-40)); if (gChat.size > 3000) gChat.clear();
  return x;
}
/* ── 길드 더 (판 65) — 레벨 · 기부 · 출석 · 규칙 · 부길드장 · 영지 토벌 · 길드 주화 · 상점 ──
   · 길드 경험(xp)이 쌓이면 레벨(1~10) — 레벨마다 길드원 자리 +2, 길드원 모두에게 가호(앱이 레벨을 보고 붙인다)
   · 경험은 출석(하루 한 번) · 기부(골드 · 다이아, 한 사람 하루 400까지) · 영지 토벌에서
   · 길드 주화(gc:아이디) — 서버에만 적는다. 길드 상점에서 쓴다
   · 영지 토벌 — 주마다(월요일 0시, 한국 시각) 새 지도. 전초 셋 → 요새 셋 → 관문 둘 → 영지의 대요괴(길드가 함께 깎는 체력)
     자리마다 정한 수만큼 이기면 함락. 대요괴를 쓰러뜨리면 깎은 이 모두가 주화를 받는다(많이 깎은 셋은 더)
   · 세우는 값 — 골드 50,000 · 다이아 10,000 · 정진 1,000 (앱이 깎는다 · 서버는 낸다는 말을 확인한다) */
const GLV_XP = [0, 600, 1800, 4000, 7500, 12500, 20000, 30000, 45000, 65000];
const gLvOf = xp => { let l = 1; for (let i = 1; i < GLV_XP.length; i++) if (xp >= GLV_XP[i]) l = i + 1; return l; };
const gCap = g => GUILD_MAX + 2 * (gLvOf(g.xp || 0) - 1);
const G_COST = { gold: 50000, dia: 10000, jp: 1000 };
const G_DONATE_DAY = 400;
const G_SHOP = { dia: 60, gold: 40, pot: 25, mat: 150, scard: 300, frame: 400 };
const GR_NODES = { o1: [0, 2], o2: [0, 2], o3: [0, 2], f1: [1, 3], f2: [1, 3], f3: [1, 3], g1: [2, 4], g2: [2, 4], B: [3, 0] };
const GR_NAME = { o1: '동쪽 전초', o2: '가운데 전초', o3: '서쪽 전초', f1: '바위 요새', f2: '물가 요새', f3: '숲 요새', g1: '해의 관문', g2: '달의 관문', B: '영지의 대요괴' };
const gRaidSess = new Map(), GR_TURNS = 6;
/* 떠난 지 하루가 안 됐으면 다른 길드에 못 든다 (판 67) */
async function donCapOf(id, q, now) {
  if (admRole(q && q.code)) return G_DONATE_DAY;
  const soul = await soulGet(id), plv = Math.max(1, Math.min(99, parseInt(q && q.plv, 10) || 1));
  return (!soul || now - (soul.made || 0) < NEW_ACCT_MS || plv < NEW_LV) ? G_DONATE_NEW : G_DONATE_DAY;
}
async function gLeftWhy(id, gid, now) {
  const lf = await get('gleft:' + id); if (!lf || !lf.at || lf.gid === gid) return '';
  const left = G_REJOIN_MS - (now - lf.at); if (left <= 0) return '';
  const mins = Math.ceil(left / 60000);
  return `길드를 떠난 지 하루가 지나야 다른 길드에 든다 — ${Math.floor(mins / 60)}시간 ${mins % 60}분 남았다`;
}          /* 대요괴는 한 번에 여섯 차례까지 */
const kstWeek = now => Math.floor((Math.floor((now + 9 * 3600000) / 864e5) - 4) / 7);
const gWeekEnd = now => ((kstWeek(now) + 1) * 7 + 4) * 864e5 - 9 * 3600000;
function gRaid(g, now) {
  const wk = kstWeek(now);
  if (g.raid && g.raid.wk === wk) return false;
  const max = Math.min(80000, 6000 + 3000 * g.members.length);
  g.raid = { wk, nodes: {}, hp: max, max, dmg: {}, done: 0, claimed: {} };
  return true;
}
function gNodeOpen(r, k) {
  const tier = GR_NODES[k][0];
  const got = t => Object.keys(GR_NODES).filter(x => GR_NODES[x][0] === t && r.nodes[x] && r.nodes[x].cap).length;
  return tier === 0 || got(tier - 1) >= 2;
}
/* 길드 점수 — 랭크 대전이 끝날 때. 서로 다른 길드끼리 맞붙었으면 길드전 */
async function guildSettle(m) {
  if (!m.ranked || !m.win) return;
  const gOf = {}; for (const p of m.players) gOf[p.acct] = await get('gm:' + p.acct);
  const teamG = t => [...new Set(m.players.filter(p => p.team === t).map(p => gOf[p.acct]).filter(Boolean))];
  const wG = teamG(m.win), lG = teamG(m.win === 'A' ? 'B' : 'A');
  const war = wG.length && lG.length && !wG.some(g => lG.includes(g));
  const bump = async (gid, d, won) => { const g = await get('gd:' + gid); if (!g) return; g.pts = Math.max(0, (g.pts || 0) + d); if (war) { if (won) g.w = (g.w || 0) + 1; else g.l = (g.l || 0) + 1; } await put('gd:' + gid, g); };
  for (const g of wG) await bump(g, war ? 10 : 3, true);
  if (war) for (const g of lG) await bump(g, -3, false);
  if (war) { m.war = true; mpEv(m, { kind: 'war', win: wG, lose: lG }); }
}
function mpEv(m, e) { m.seq++; e.seq = m.seq; e.t = Date.now(); m.ev.push(e); if (m.ev.length > 200) m.ev.splice(0, m.ev.length - 200); }
const mpTeamOf = (m, acct) => (m.players.find(p => p.acct === acct) || {}).team;
const mpAlive = (m, team) => m.players.some(p => p.team === team && m.units[p.acct].hp > 0);
/* 차례를 넘긴다 — 쓰러진 사람은 건너뛴다 */
function mpNext(m, now) {
  if (mpCheckOver(m)) return;
  for (let k = 1; k <= m.order.length; k++) {
    const i = (m.turn.i + k) % m.order.length, a = m.order[i];
    if (m.units[a].hp > 0) { m.turn = { i, no: m.turn.no + 1, acct: a, deadline: now + MP_TURN_MS }; mpEv(m, { kind: 'turn', acct: a }); return; }
  }
}
function mpCheckOver(m) {
  if (m.over) return true;
  const a = mpAlive(m, 'A'), b = mpAlive(m, 'B');
  if (a && b) return false;
  m.over = true; m.win = a ? 'A' : b ? 'B' : null;
  mpEv(m, { kind: 'over', win: m.win });
  mpSettle(m).catch(e => console.error('판 셈', e.message));
  return true;
}
/* 끝난 판의 셈 — 점수·토큰·전적 */
async function mpSettle(m) {
  const res = {};
  const avg = t => { const ps = m.players.filter(p => p.team === t); return ps.reduce((a, p) => a + p.rp, 0) / Math.max(1, ps.length); };
  for (const p of m.players) {
    const prof = await mpProf(p.acct);
    const won = m.win === p.team, before = prof.rp, tierBefore = mpTier(before);
    let dRp = 0, tok = 0;
    if (m.ranked) {
      const opp = avg(p.team === 'A' ? 'B' : 'A');
      if (won) { dRp = Math.max(12, Math.min(40, 25 + Math.round((opp - before) / 40))) + Math.min(10, prof.streak * 2); prof.streak++; prof.w++; }
      else { dRp = -Math.max(8, Math.min(30, 18 + Math.round((before - opp) / 40))); if (tierBefore === 'bronze') dRp = Math.round(dRp * .5); prof.streak = 0; prof.l++; }
      tok = won ? (m.mode === '2v2' ? 16 : 20) : (m.mode === '2v2' ? 5 : 6);
      if (!won && m.fled && m.fled[p.acct]) {                 /* 탈주 (판 67) */
        dRp -= FLEE_RP; tok = 0;
        const now2 = Date.now(); prof.flee = (prof.flee || []).filter(t => now2 - t < 864e5).concat(now2);
        if (prof.flee.length > 2) prof.fleeLock = now2 + FLEE_LOCK_MS;
      }
      prof.rp = Math.max(0, before + dRp); prof.best = Math.max(prof.best || 0, prof.rp);
    } else { if (won) prof.fw++; else prof.fl++; }
    prof.tok += tok;
    await mpPut(p.acct, prof);
    if (m.ranked) await mpTopSet(p.acct, prof);
    res[p.acct] = { won, dRp, rp: prof.rp, tok, tokAll: prof.tok, tier: mpTier(prof.rp), tierBefore, fled: !!(m.fled && m.fled[p.acct]), fleeN: (prof.flee || []).length, fleeLock: prof.fleeLock || 0 };
  }
  m.res = res;
  await guildSettle(m).catch(e => console.error('길드 셈', e.message));
  mpEv(m, { kind: 'settled' });
  console.log('판 셈:', m.id, JSON.stringify(res));
}
/* 한 박자마다 — 마감을 넘긴 차례, 떠난 사람, 오래된 판 */
function mpTick(now) {
  for (const [id, m] of mpMatches) {
    if (m.over) { if (now - m.turn.deadline > 10 * 60 * 1000) { mpMatches.delete(id); for (const p of m.players) if (mpOf.get(p.acct) === id) mpOf.delete(p.acct); } continue; }
    for (const p of m.players) if (m.units[p.acct].hp > 0 && now - (m.seen[p.acct] || 0) > MP_GONE_MS) {
      fleeMark(m, p.acct); m.units[p.acct].hp = 0; mpEv(m, { kind: 'gone', acct: p.acct });
      if (m.turn.acct === p.acct) mpNext(m, now); else mpCheckOver(m);
    }
    if (!m.over && now > m.turn.deadline) {
      const a = m.turn.acct; m.to[a] = (m.to[a] || 0) + 1;
      mpEv(m, { kind: 'timeout', acct: a });
      if (m.to[a] >= 3) { fleeMark(m, a); m.units[a].hp = 0; mpEv(m, { kind: 'gone', acct: a }); }
      mpNext(m, now);
    }
  }
  for (const [code, r] of mpRooms) if (now - r.at > 60 * 60 * 1000) { mpRooms.delete(code); for (const x of r.members) mpRoomOf.delete(x.acct); }
  for (const [to, list] of mpInv) { const l = list.filter(x => now - x.at < 5 * 60 * 1000); if (l.length) mpInv.set(to, l); else mpInv.delete(to); }
}
setInterval(() => { try { mpTick(Date.now()); } catch (e) { console.error('멀티 박자', e.message); } }, 1000);
/* 짝 짓기 — 기다린 만큼 점수 폭을 넓힌다 (1초에 10점, 150점부터).
   모험 그대로 싸우니 막 차이도 본다 — 두 막에서 시작해 15초마다 한 막씩 넓힌다 */
const mpPick = p => ({ acct: p.acct, name: p.name, rp: p.rp, deck: p.deck, hp: p.hp, lv: p.lv });
function mpMatchmake(now) {
  const win = e => 150 + 10 * Math.floor((now - e.at) / 1000);
  const lvWin = e => 2 + Math.floor((now - e.at) / 15000);
  const q1 = mpQueue.filter(e => e.mode === '1v1');
  for (let i = 0; i < q1.length; i++) for (let j = i + 1; j < q1.length; j++) {
    const a = q1[i], b = q1[j];
    if (!mpQueue.includes(a) || !mpQueue.includes(b) || a.ver !== b.ver) continue;
    if (Math.abs(a.rp - b.rp) <= Math.max(win(a), win(b)) && Math.abs((a.lv || 1) - (b.lv || 1)) <= Math.max(lvWin(a), lvWin(b))) { mpStart('1v1', [[a], [b]], true); break; }
  }
  /* 2대2 — 파티는 한 편으로, 혼자 온 이는 둘씩 묶는다 */
  const q2 = mpQueue.filter(e => e.mode === '2v2');
  const vers = [...new Set(q2.map(e => e.ver))];
  for (const v of vers) {
    const qs = q2.filter(e => e.ver === v && mpQueue.includes(e));
    const teams = [];
    const avgLv = ps => ps.reduce((a, p) => a + (p.lv || 1), 0) / ps.length;
    for (const e of qs.filter(e => e.party)) teams.push({ ps: e.party, rp: e.party.reduce((a, p) => a + p.rp, 0) / 2, lv: avgLv(e.party), at: e.at });
    const solos = qs.filter(e => !e.party).sort((x, y) => (x.lv || 1) - (y.lv || 1));
    for (let i = 0; i + 1 < solos.length; i += 2) teams.push({ ps: [solos[i], solos[i + 1]], rp: (solos[i].rp + solos[i + 1].rp) / 2, lv: avgLv([solos[i], solos[i + 1]]), at: Math.min(solos[i].at, solos[i + 1].at) });
    teams.sort((x, y) => x.at - y.at);
    const used = new Set();
    for (let i = 0; i < teams.length; i++) for (let j = i + 1; j < teams.length; j++) {
      if (used.has(i) || used.has(j)) continue;
      if (Math.abs(teams[i].rp - teams[j].rp) <= Math.max(win(teams[i]), win(teams[j])) && Math.abs(teams[i].lv - teams[j].lv) <= Math.max(lvWin(teams[i]), lvWin(teams[j]))) {
        used.add(i); used.add(j);
        mpStart('2v2', [teams[i].ps.map(mpPick), teams[j].ps.map(mpPick)], true);
      }
    }
  }
}
/* 판을 그 사람에게 보여 줄 모양 — since 뒤의 일만 */
function mpView(m, acct, since) {
  return { id: m.id, mode: m.mode, ranked: m.ranked, me: acct, order: m.order,
    players: m.players.map(p => ({ acct: p.acct, name: p.name, team: p.team, rp: p.rp, tier: p.tier, lv: p.lv, plv: p.plv || 1, gid: p.gid || '', gtag: p.gtag || '', deck: p.acct === acct ? undefined : p.deck.slice() })),
    units: Object.fromEntries(Object.entries(m.units).map(([k, u]) => [k, mpUnitView(u)])),
    turn: { acct: m.turn.acct, no: m.turn.no, left: Math.max(0, m.turn.deadline - Date.now()) },
    seq: m.seq, ev: m.ev.filter(e => e.seq > (since || 0)), over: m.over, win: m.win, res: m.res ? m.res[acct] || null : null };
}
function mpRoomView(r) { return r && { code: r.code, mode: r.mode, owner: r.owner, members: r.members.map(x => ({ acct: x.acct, name: x.name, team: x.team, rp: x.rp, tier: mpTier(x.rp), lv: x.lv, plv: x.plv || 1, gtag: x.gtag || '', hp: x.hp })), queued: !!r.queued }; }

/* ── 주고받기 ───────────────────────────────────────────── */
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-max-age': '86400'
};
const send = (res, code, body) => {
  if (res.headersSent || res.writableEnded) return;              /* 판 69 — 두 번 답하려다 서버가 죽지 않게 */
  const txt = JSON.stringify(body), head = Object.assign({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    /* 판 74 — 답은 JSON 뿐: 남의 화면에 끼워 넣지 못하게 · 늘 https 로 */
    'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
    'strict-transport-security': 'max-age=31536000; includeSubDomains'
  }, CORS);
  /* 판 69 — 1KB 넘는 답은 gzip 으로 눌러 보낸다 (소식 · 채팅 · 순위 — 손전화 데이터를 아낀다) */
  const ae = String((res.req && res.req.headers['accept-encoding']) || '');
  if (txt.length > 1024 && /\bgzip\b/.test(ae)) {
    try { const z = zlib.gzipSync(txt); res.writeHead(code, Object.assign(head, { 'content-encoding': 'gzip', vary: 'accept-encoding' })); return res.end(z); } catch (e) {}
  }
  res.writeHead(code, head);
  res.end(txt);
};
/* 관리자의 열쇠 — 백야(CAST_CODE) · 백사(두 번째 관리자, 둘째 열쇠의 지문만 둔다).
   백사는 대시보드 · 로그만 빼고 백야와 같다 */
const BAEKSA_SHA = 'ba272ca7cd49718de0e2fe6161ab4d08be7c8c2b779ef5021b4b8fee83bd3f50';
/* 판 74 — 관리자 열쇠 두드리기를 막는다.
   · 한 곳(IP)에서 30분에 열두 번 틀리면 30분 동안 그곳에서는 맞는 열쇠도 받지 않는다
   · 온 세상에서 10분에 이백 번 넘게 틀리면(누가 마구 두드린다) 최근 이레 안에 열쇠를 맞힌 곳만 받는다
   · 한 번 물을 때 몇 번을 견주어도 틀림은 한 번으로 센다 */
const REQ = new AsyncLocalStorage();
const ADM_FAIL = new Map(), ADM_TRIES = 12, ADM_LOCK = 30 * 60000, ADM_STORM = 200, ADM_STORM_WIN = 10 * 60000;
let admStorm = [];
function admRole(c) {
  const s0 = String(c || '');
  if (!s0) return '';
  const st = REQ.getStore(), ip = st && st.ip, now = Date.now();
  if (ip) {
    const f = ADM_FAIL.get(ip);
    if (f && f.n >= ADM_TRIES && now - f.at < ADM_LOCK) return '';
    admStorm = admStorm.filter(t => now - t < ADM_STORM_WIN);
    if (admStorm.length > ADM_STORM && !((live.admOk || {})[ip] > now - 7 * 86400000)) return '';
  }
  let role = '';
  if (CODE && same(s0, CODE)) role = 'baekya';
  else if (s0.length < 80 && same(sha(s0.trim().toLowerCase()), BAEKSA_SHA)) role = 'baeksa';
  if (ip && st) {
    if (role) { ADM_FAIL.delete(ip); if (!st.admOk) { st.admOk = 1; live.admOk = live.admOk || {}; const was = live.admOk[ip]; live.admOk[ip] = now;
        const ks = Object.keys(live.admOk); if (ks.length > 50) ks.sort((a, b) => live.admOk[a] - live.admOk[b]).slice(0, ks.length - 50).forEach(k => delete live.admOk[k]);
        if (!was || now - was > 3600000) keep().catch(() => {}); } }
    else if (!st.admMiss && s0.length >= 12) {                    /* 방 코드 · 찾기 암호처럼 짧은 것은 관리자 열쇠일 수 없다 — 세지 않는다 */
      st.admMiss = 1; admStorm.push(now);
      const f = ADM_FAIL.get(ip) || { n: 0, at: now }; if (now - f.at > ADM_LOCK) f.n = 0; f.n++; f.at = now;
      ADM_FAIL.delete(ip); ADM_FAIL.set(ip, f); mapTrim(ADM_FAIL, 50000, ADM_LOCK, now, lastAt);
      if (f.n === ADM_TRIES) { console.warn('관리자 열쇠 두드리기 — 잠갔다', ip.slice(0, 24)); statAdd('admfail').catch(() => {}); }
    }
  }
  return role;
}
/* 글자를 하나씩 끝까지 견준다 — 도중에 멈추면 길이가 새어 나간다 */
function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
/* 남이 읽는 글에서 보이지 않는 글자 · 방향 뒤집기 · 제어 문자를 걷어 낸다 — 검열을 빠져나가거나 남의 이름을 흉내 내지 못하게 (판 69) */
const INVIS_RE = /[\u0000-\u0009\u000B-\u001F\u007F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
const str = (v, n) => String(v == null ? '' : v).replace(INVIS_RE, '').slice(0, n);
/* 본문은 늘 객체 — null · 배열 · 글 한 줄이 오면 읽을 수 없다고 돌려보낸다 (판 69 — null 하나로 서버가 죽던 것) */
const jsonOr = (t, d = null) => { try { return JSON.parse(t); } catch (e) { return d; } };
function jbody(t) { const o = JSON.parse(t); if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('객체가 아니다'); return o; }
const ipOf = req => (String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?').slice(0, 64);
/* 글에 주소(링크)를 적지 못한다 — 방명록 · 길드 소개 (판 69) */
const LINK_RE = /(https?:\/\/|www\.|[a-z0-9-]+\.(com|net|kr|io|gg|me|ly|xyz|co)\b)/i;
/* admin 레벨(백야 · 백사 · 허락받은 게스트)은 토큰이 줄지 않는다 (판 61b) — 열쇠나 게스트 인으로 가린다 */
const INF_TOK = 999999;
async function infOk(q) {
  if (!q) return false;
  if (admRole(q.code)) return true;
  const sec = String(q.sec || '');
  if (!/^[0-9a-f]{32}$/.test(sec)) return false;
  const me = (await guestsGet())[sha(sec)];
  return !!(me && me.state === 'ok');
}

/* 판 69 — 어느 자리에서 터져도 서버는 서 있는다: 500 으로 답하고 적어 둔다 */
const server = http.createServer((req, res) => {
  REQ.run({ ip: ipOf(req) }, () => handle(req, res)).catch(e => {
    console.error('처리 중 오류', req.method, String(req.url || '').split('?')[0], e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e);
    try { send(res, 500, { ok: false, why: '서버에서 일이 꼬였다 — 잠시 뒤 다시' }); } catch (x) {}
  });
});
async function handle(req, res) {
  let url;
  try { url = new URL(req.url, 'http://x'); } catch (e) { return send(res, 400, { ok: false, why: '주소를 읽을 수 없다' }); }

  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (url.pathname === '/health') return send(res, 200, { ok: true, at: Date.now(), up: Math.round(process.uptime()), mem: Math.round(process.memoryUsage().rss / 1048576), ver: SERVER_VER });

  if (url.pathname === '/live' && req.method === 'GET') {
    await store();
    const now = Date.now();
    seenMark(url.searchParams.get('w'), url.searchParams.get('s'), now);
    /* 막힌 기기·아이디 — 소식 대신 「이용 정지」만 */
    const banned = await banWhy(str(url.searchParams.get('u'), 20), url.searchParams.get('w'));
    { const u0 = str(url.searchParams.get('u'), 20); if (u0 && nameOk(u0)) { acctSeen.set(u0, Date.now()); if (acctSeen.size > 50000) acctSeen.clear(); } }
    if (banned) return send(res, 200, { banned: true, why: banned, now });
    await chatLoad(); chatPrune(now); await pollLoad();
    await runSchedule(now);
    await wheelStep(now);
    if (expire(now)) await keep();
    /* 예약은 때와 이름만 — 무엇을 할지(할 말·보상)는 관리자만 본다 */
    const sched = (live.sched || []).map(x => ({ id: x.id, at: x.at, label: x.label, note: x.note || '', cal: !!x.cal, done: !!x.done, missed: !!x.missed,
      steps: (x.steps || []).map(t => ({ after: t.after, label: t.label, done: !!t.done })) }));
    /* 숨은 부적을 누가 찾았는지는 싣지 않는다 — 몇 명인지만 */
    const hunt = live.hunt ? Object.assign({}, live.hunt, { who: undefined }) : null;
    return send(res, 200, Object.assign({}, live, { sched, now, chatAt: chatLastId(), hunt, scode: scodeView(), wheelP: undefined, luckyP: undefined, luckyOwed: undefined, warmP: undefined, warmThx: undefined, w3P: undefined, admOk: undefined, bot: undefined, botSt: undefined, botLog: undefined, hb: hbWin(now), hbNext: (Math.floor(now / HB_EVERY) + 1) * HB_EVERY, hbOpen: HB_OPEN, nd: ndWin(now), ndForce: undefined, dn: dnNow(now) }));
  }

  /* ── 채팅 — 읽기 ── */
  if (url.pathname === '/chat' && req.method === 'GET') {
    await store(); await chatLoad(); chatPrune(Date.now());
    const after = +url.searchParams.get('after') || 0;
    const list = chat.log.filter(x => x.id > after).slice(-60).map(chatView);
    /* 셋 분이 지나 사라진 것 — 앱도 걷어 내게 가장 오래된 살아 있는 id 를 알려 준다 */
    /* 관리자가 지운 것 — 이미 받아 간 앱에서도 걷어 내게 */
    return send(res, 200, { ok: true, list, last: chatLastId(), gone: (chat.gone || []).slice(-50), now: Date.now(),
                            first: chat.log.length ? chat.log[0].id : chatLastId() + 1, life: CHAT_LIFE });
  }

  /* ── 숨은 부적 찾기 · 투표 — 로그인한 사람만 (한 아이디에 한 번) ── */
  if ((url.pathname === '/hunt' || url.pathname.startsWith('/poll/')) && req.method === 'POST') {
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 2000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store(); await pollLoad();
    const now = Date.now();
    if (expire(now)) await keep();
    /* 관리자 — 지금까지 몇 명이 무엇을 골랐는지 */
    if (url.pathname === '/poll/admin') {
      if (!admRole(q.code)) return send(res, 403, { ok: false, why: '열쇠가 다르다' });
      const p = live.poll;
      if (!p) return send(res, 200, { ok: true, poll: null });
      const counts = p.opts.map(() => 0);
      if (pollSec && pollSec.id === p.id) for (const k in pollSec.votes) { const c = pollSec.votes[k]; if (counts[c] != null) counts[c]++; }
      return send(res, 200, { ok: true, poll: p, counts, answer: pollSec && pollSec.id === p.id ? pollSec.answer : null });
    }
    if (tooMany(ip)) return send(res, 429, { ok: false, why: '너무 자주 두드린다' });
    const acct = await tokWho(q.token);
    if (!acct) return send(res, 401, { ok: false, why: '로그인해야 한다' });

    if (url.pathname === '/hunt') {
      const h = live.hunt;
      if (!h || String(h.id) !== String(q.id) || now > h.until) return send(res, 409, { ok: false, why: '숨은 부적 찾기가 끝났다' });
      if (h.who.includes(acct)) return send(res, 409, { ok: false, why: '이미 찾았다' });
      if (h.found >= h.max) return send(res, 409, { ok: false, why: `이미 ${h.max}명이 다 찾았다` });
      h.who.push(acct); h.found++; live.at = now;
      await keep();
      console.log('숨은 부적을 찾았다:', acct, h.found + '/' + h.max);
      return send(res, 200, { ok: true, rank: h.found, max: h.max, pay: h.pay });
    }
    const p = live.poll;
    if (!p || String(p.id) !== String(q.id) || !pollSec || pollSec.id !== p.id) return send(res, 409, { ok: false, why: '그 투표는 끝났다' });
    if (url.pathname === '/poll/vote') {
      if (p.done || now > p.until) return send(res, 409, { ok: false, why: '이미 마감했다' });
      const c = parseInt(q.choice, 10);
      if (!(c >= 0 && c < p.opts.length)) return send(res, 400, { ok: false, why: '그런 보기가 없다' });
      if (acct in pollSec.votes) return send(res, 409, { ok: false, why: '이미 골랐다' });
      pollSec.votes[acct] = c; p.n++; live.at = now;
      await pollSave(); await keep();
      /* 투표면 고른 것만으로 받는다 — 한 아이디에 한 번 */
      return send(res, 200, { ok: true, mode: p.mode, pay: p.mode === 'vote' ? p.pay : null });
    }
    if (url.pathname === '/poll/claim') {
      if (p.mode !== 'quiz' || !p.done) return send(res, 409, { ok: false, why: '아직 정답이 나오지 않았다' });
      if (!(acct in pollSec.votes)) return send(res, 403, { ok: false, why: '고르지 않았다' });
      if (pollSec.votes[acct] !== pollSec.answer) return send(res, 403, { ok: false, why: '틀렸다' });
      if (pollSec.claimed[acct]) return send(res, 409, { ok: false, why: '이미 받았다' });
      pollSec.claimed[acct] = now; await pollSave();
      return send(res, 200, { ok: true, pay: p.pay });
    }
    return send(res, 404, { ok: false, why: '없는 자리' });
  }

  /* ── 지금 켜 둔 사람 — 관리자만 ── */
  if (url.pathname === '/presence' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 2000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    if (!admRole(q.code)) return send(res, 403, { ok: false, why: '열쇠가 다르다' });
    const now = Date.now(), c = seenCount(now);
    if (kstDay(now) !== seenDay) { seenDay = kstDay(now); seenToday = new Set(); }
    return send(res, 200, { ok: true, n: c.n, by: c.by, peak: seenPeak, peakAt: seenPeakAt,
                            today: seenToday.size, since: bootAt, now });
  }

  /* ── 관리자 대시보드 · 지급 로그 (백야만) · 앱이 알리는 받은 것(로그인한 사람) ── */
  if ((url.pathname === '/admin/stats' || url.pathname === '/admin/log' || url.pathname === '/log/note') && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 2000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store(); await statLoad();
    const now = Date.now();
    if (url.pathname === '/log/note') {
      const id = await tokWho(q.token); if (!id) return send(res, 401, { ok: false });
      if (now - (noteLast.get(id) || 0) < 1500) return send(res, 429, { ok: false });
      noteLast.set(id, now); if (noteLast.size > 20000) noteLast.clear();
      const k = str(q.k, 12); if (k) statAdd('n_' + k).catch(() => {});
      await alog(id, str(q.what, 100));
      return send(res, 200, { ok: true });
    }
    if (admRole(q.code) !== 'baekya') return send(res, 403, { ok: false, why: admRole(q.code) ? '대시보드 · 로그는 백야만 본다' : '열쇠가 다르다' });
    if (url.pathname === '/admin/log') return send(res, 200, { ok: true, list: (await get('alog')) || [], now });
    const c = seenCount(now);
    if (kstDay(now) !== seenDay) { seenDay = kstDay(now); seenToday = new Set(); }
    const today = STAT.day === kstDay(now) ? STAT : {};
    return send(res, 200, { ok: true, now, online: c.n, by: c.by, peak: seenPeak, peakAt: seenPeakAt, todayUniq: seenToday.size, since: bootAt,
      hist: (STAT_HIST || []).concat({ t: now, n: c.n }), today,
      mails: (live.mails || []).length, sched: (live.sched || []).filter(x => !x.done).length });
  }

  /* ── 순위표 — 누구나 본다 ── */
  if (url.pathname === '/rank' && req.method === 'GET') {
    await store();
    /* 순위에는 게스트와 개발자(백야)를 싣지 않는다 */
    const gs = new Set(Object.values(await guestsGet()).filter(v => v && v.state === 'ok' && v.acct).map(v => v.acct));
    const shown = x => x && x.nick !== '백야' && x.nick !== '백사' && !/백야|baekya|백사|baeksa|admin|관리자|운영/i.test(String(x.id || '')) && !gs.has(x.id);
    const pick = async k => ((await get('rk:' + k)) || []).filter(shown).slice(0, 50).map(x => ({ nick: x.nick, v: x.v }));
    const mp = ((await get('mptop')) || []).filter(shown).slice(0, 50).map(x => ({ nick: x.nick, v: x.rp, tier: x.tier, w: x.w, l: x.l }));
    return send(res, 200, { ok: true, mp, sh: await pick('sh'), hb: await pick('hb'), sp: await pick('sp'), tw: await pick('tw'), now: Date.now() });
  }
  /* ── 프로필 · 벗 — /pf/set 내 것을 적는다 · /pf/get 남의 것을 본다 · /fr/list · /fr/add · /fr/del ── */
  if ((url.pathname.startsWith('/pf/') || url.pathname.startsWith('/fr/')) && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 4000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const now = Date.now();
    const whoOf = async w => { w = str(w, 20); if (!w) return ''; if (await get('u:' + w)) return w; const n = await get('nk:' + w.toLowerCase()); return n || ''; };
    const pfView = async (uid) => { const pf = (await get('pf:' + uid)) || {}, mp = await mpProf(uid);
      return { id: uid, nick: (await nickOf(uid)) || uid, title: pf.title || '', fav: pf.fav || [], frame: pf.frame || 'ink', best: pf.best || 0, wins: pf.wins || 0,
               runs: pf.runs || 0, ach: pf.ach || 0, achN: pf.achN || 0, dex: pf.dex || 0, rp: mp.rp, tier: mpTier(mp.rp), mw: mp.w, ml: mp.l,
               on: now - (acctSeen.get(uid) || 0) < 90000, at: pf.at || 0 }; };
    if (url.pathname === '/pf/get') {
      const uid = await whoOf(q.who); if (!uid) return send(res, 404, { ok: false, why: '그런 사람이 없다' });
      return send(res, 200, { ok: true, pf: await pfView(uid) });
    }
    const id = await tokWho(q.token);
    if (!id) return send(res, 401, { ok: false, why: '로그인해야 한다' });
    { const bw = await banWhy(id, q.dev); if (bw) return send(res, 403, { ok: false, banned: true, why: bw }); }
    if (url.pathname === '/pf/set') {
      const p0 = q.pf || {}, n = (v, hi) => Math.max(0, Math.min(hi, parseInt(v, 10) || 0));
      /* 판 74 — 칭호는 꺾쇠 · 따옴표를 걷고, 부적 이름 · 테두리는 정해진 글자만 */
      const pf = { title: str(p0.title, 14).replace(/[<>"'`&\\]/g, ''), fav: Array.isArray(p0.fav) ? p0.fav.slice(0, 3).map(x => str(x, 40)).filter(x => /^[a-zA-Z0-9_]+$/.test(x)) : [],
                   frame: /^[a-z0-9_-]{1,12}$/.test(str(p0.frame, 12)) ? str(p0.frame, 12) : 'ink',
                   best: n(p0.best, 99), wins: n(p0.wins, 99999), runs: n(p0.runs, 99999), ach: n(p0.ach, 999), achN: n(p0.achN, 999), dex: n(p0.dex, 9999), at: now };
      await put('pf:' + id, pf);
      return send(res, 200, { ok: true });
    }
    const fr = (await get('fr:' + id)) || [];
    if (url.pathname === '/fr/list') {
      const list = [];
      for (const f of fr.slice(0, 50)) { const v = await pfView(f); v.back = ((await get('fr:' + f)) || []).includes(id); list.push(v); }
      list.sort((a, b) => (b.on - a.on) || a.nick.localeCompare(b.nick));
      return send(res, 200, { ok: true, list });
    }
    if (url.pathname === '/fr/add') {
      const uid = await whoOf(q.who);
      if (!uid) return send(res, 404, { ok: false, why: '그런 사람이 없다' });
      if (uid === id) return send(res, 400, { ok: false, why: '나 자신이다' });
      if (fr.includes(uid)) return send(res, 409, { ok: false, why: '이미 벗이다' });
      if (fr.length >= 50) return send(res, 400, { ok: false, why: '벗은 쉰까지' });
      await put('fr:' + id, fr.concat(uid));
      return send(res, 200, { ok: true, pf: await pfView(uid) });
    }
    if (url.pathname === '/fr/del') { await put('fr:' + id, fr.filter(x => x !== str(q.id, 20))); return send(res, 200, { ok: true }); }
    return send(res, 404, { ok: false, why: '없는 자리' });
  }

  /* ── 오류 알림 (판 69) — /log/err 앱이 보낸다 · /admin/errs 백야 · 백사가 본다(clear 로 비운다) ── */
  if ((url.pathname === '/log/err' || url.pathname === '/admin/errs') && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 6000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store(); await errLoad();
    const now = Date.now();
    if (url.pathname === '/admin/errs') {
      if (!admRole(q.code)) return send(res, 403, { ok: false, why: '열쇠가 다르다' });
      if (q.clear) { errs = {}; await put('errs', errs); }
      const list = Object.values(errs).sort((a, b) => b.last - a.last).slice(0, 200);
      return send(res, 200, { ok: true, list, today: errDayN });
    }
    const dev = DEV_RE.test(q.dev || '') ? q.dev : ipOf(req);
    const dk = kstDay(now); if (errDayN.d !== dk) errDayN = { d: dk, n: 0 };
    const l = (errDev.get(dev) || []).filter(t => now - t < 3600000);
    if (l.length >= 30 || errDayN.n >= 3000) return send(res, 429, { ok: false });
    l.push(now); errDev.set(dev, l); if (errDev.size > 20000) errDev.clear(); errDayN.n++;
    const msg = str(q.msg, 300), stack = str(q.stack, 1200), where = str(q.where, 60);
    if (!msg) return send(res, 400, { ok: false });
    const h = sha(msg + '|' + stack.split('\n').slice(0, 2).join('|')).slice(0, 16);
    const e = errs[h] || { h, msg, stack, n: 0, devs: 0, first: now, where, ver: '', plat: '' };
    e.n++; e.last = now; e.where = where || e.where; e.ver = str(q.ver, 24) || e.ver; e.plat = str(q.plat, 40) || e.plat;
    e.dset = (e.dset || []); if (!e.dset.includes(dev.slice(0, 12)) && e.dset.length < 50) { e.dset.push(dev.slice(0, 12)); e.devs = e.dset.length; }
    errs[h] = e;
    const keys = Object.keys(errs); if (keys.length > ERR_KEEP) { keys.sort((a, b) => errs[a].last - errs[b].last).slice(0, keys.length - ERR_KEEP).forEach(k => delete errs[k]); }
    errSaveSoon();
    return send(res, 200, { ok: true });
  }

  /* ── 암자(庵) — /hm/get 남의 암자 · /hm/set 내 암자 · /hm/sign 방명록 한 줄(집마다 하루 한 번) · /hm/del 내 방명록 지우기 (판 68)
     hm:아이디 = { s: { roof, wall, yard, lamp, deco }, msg, at, v(놀러 온 수) } · hg:아이디 = [{ id, nick, t, at }] 쉰 줄까지 ── */
  if (url.pathname.startsWith('/hm/') && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 3000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const now = Date.now();
    const whoOf = async w => { w = str(w, 20); if (!w) return ''; if (await get('u:' + w)) return w; const n = await get('nk:' + w.toLowerCase()); return n || ''; };
    if (url.pathname === '/hm/get') {
      const uid = await whoOf(q.who); if (!uid) return send(res, 404, { ok: false, why: '그런 사람이 없다' });
      return send(res, 200, { ok: true, id: uid, nick: (await nickOf(uid)) || uid, hm: (await get('hm:' + uid)) || null, gb: ((await get('hg:' + uid)) || []).slice(-30) });
    }
    const id = await tokWho(q.token);
    if (!id) return send(res, 401, { ok: false, why: '로그인해야 한다' });
    { const bw = await banWhy(id, q.dev); if (bw) return send(res, 403, { ok: false, banned: true, why: bw }); }
    if (url.pathname === '/hm/set') {
      const h0 = q.hm || {}, prev = (await get('hm:' + id)) || {}, sl = {};
      for (const k of HM_SLOTS) { const v = str(h0[k], 12); sl[k] = /^[a-z0-9_-]*$/.test(v) ? v : ''; }   /* 판 74 — 자리 이름은 정해진 글자만 */
      await put('hm:' + id, { s: sl, msg: censor(str(h0.msg, 8)), at: now, v: prev.v || 0 });
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/hm/sign') {
      const uid = await whoOf(q.who); if (!uid) return send(res, 404, { ok: false, why: '그런 사람이 없다' });
      if (uid === id) return send(res, 400, { ok: false, why: '내 암자다' });
      const t = censor(str(q.t, 60)).trim(); if (!t) return send(res, 400, { ok: false, why: '빈 말이다' });
      if (LINK_RE.test(t)) return send(res, 400, { ok: false, why: '주소(링크)는 적을 수 없다' });
      { const why = spamWhy('hg:' + id, t, now, false); if (why) return send(res, 429, { ok: false, why }); }
      const gb = (await get('hg:' + uid)) || [];
      if (gb.some(x => x.id === id && kstDay(x.at) === kstDay(now))) return send(res, 409, { ok: false, why: '이 집 방명록에는 오늘 이미 적었다' });
      gb.push({ id, nick: (await nickOf(id)) || id, t, at: now });
      await put('hg:' + uid, gb.slice(-50));
      const hm = (await get('hm:' + uid)) || { s: {}, msg: '', at: 0, v: 0 }; hm.v = (hm.v || 0) + 1; await put('hm:' + uid, hm);
      return send(res, 200, { ok: true, gb: gb.slice(-30) });
    }
    if (url.pathname === '/hm/del') {
      const at = Number(q.at) || 0, gb = (await get('hg:' + id)) || [];
      await put('hg:' + id, gb.filter(x => x.at !== at));
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { ok: false, why: '없는 자리' });
  }

  /* ── 우편함 — /mail/me 받을 것 · /mail/claim 받는다 · /mail/send 한 사람에게(백야만) ── */
  if (url.pathname.startsWith('/mail/') && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 6000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const now = Date.now();
    if (expire(now)) await keep();
    if (url.pathname === '/mail/send') {
      if (!admRole(q.code)) return send(res, 403, { ok: false, why: '열쇠가 다르다' });
      let to = str(q.to, 20); if (!to) return send(res, 400, { ok: false, why: '받는 이를 적으시오' });
      if (!(await get('u:' + to))) { const byNick = await get('nk:' + to.toLowerCase()); if (byNick) to = byNick; }
      if (!(await get('u:' + to))) return send(res, 404, { ok: false, why: '그런 사람이 없다' });
      const one = mailMake(q);
      const box = ((await get('ml:' + to)) || []).filter(x => now <= x.until).concat(one).slice(-MAIL_ONE_MAX);
      await put('ml:' + to, box);
      alog(to, `(${admRole(q.code) === "baeksa" ? "백사" : "백야"}가 보냄) 우편 「${one.title}」`).catch(() => {});
      return send(res, 200, { ok: true, to, nick: (await nickOf(to)) || to, id: one.id });
    }
    const id = await tokWho(q.token);
    if (!id) return send(res, 401, { ok: false, why: '로그인해야 한다' });
    { const bw = await banWhy(id, q.dev); if (bw) return send(res, 403, { ok: false, banned: true, why: bw }); }
    const mine = ((await get('ml:' + id)) || []).filter(x => now <= x.until);
    const pub = (live.mails || []).filter(x => now <= x.until);
    const got = (await get('mlc:' + id)) || {};
    if (url.pathname === '/mail/me') return send(res, 200, { ok: true, list: pub.concat(mine.map(x => Object.assign({ mine: 1 }, x))), got: Object.keys(got), now });
    if (url.pathname === '/mail/claim') {
      const mid = str(q.id, 40), m = pub.find(x => x.id === mid) || mine.find(x => x.id === mid);
      if (!m) return send(res, 404, { ok: false, why: '기한이 지났거나 없는 우편이다' });
      if (got[mid]) return send(res, 409, { ok: false, why: '이미 받았다' });
      got[mid] = now;
      for (const k of Object.keys(got)) if (now - got[k] > 40 * 86400000) delete got[k];
      await put('mlc:' + id, got);
      if (m.emo && m.emo.length) await emoGive(id, m.emo);
      statAdd('mail').catch(() => {});
      alog(id, `우편 「${m.title}」 — ${[m.gold ? '골드 ' + m.gold : '', m.dia ? '다이아 ' + m.dia : '', m.jp ? '정진 ' + m.jp : '', (m.cards || []).length ? '부적 ' + m.cards.length + '장' : '', Object.keys(m.mats || {}).length ? '원료 ' + Object.values(m.mats).reduce((a, b) => a + b, 0) : ''].filter(Boolean).join(' · ') || '빈 우편'}`).catch(() => {});
      return send(res, 200, { ok: true, mail: m });
    }
    return send(res, 404, { ok: false, why: '없는 자리' });
  }

  /* ── 운명의 바퀴 — 함성. 모아서 보낸다(한 번에 열둘까지 · 한 사람 한 바퀴에 예순까지) ── */
  if (url.pathname === '/wheel/cheer' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 500) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const id = await tokWho(q.token);
    if (!id) return send(res, 401, { ok: false, why: '로그인해야 외칠 수 있다' });
    const w = live.wheel, now = Date.now();
    if (!w || w.done || now > w.landAt) return send(res, 200, { ok: false, why: '바퀴가 멈췄다' });
    const k = w.id + ':' + id, had = WH_WHO.get(k) || 0;
    const add = Math.max(0, Math.min(12, parseInt(q.n, 10) || 0, WHEEL_CHEER_MAX - had));
    if (!had && add) w.ppl = (w.ppl || 0) + 1;
    WH_WHO.set(k, had + add); if (WH_WHO.size > 50000) WH_WHO.clear();
    w.cheer = (w.cheer || 0) + add;
    if (now - _whKeep > 2000) { _whKeep = now; live.at = now; await keep(); }
    return send(res, 200, { ok: true, cheer: w.cheer, ppl: w.ppl, mine: had + add });
  }

  /* ── 비밀 코드 받기 — 로그인한 사람만, 한 아이디에 한 번 ── */
  if (url.pathname === '/scode/claim' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 1000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const now = Date.now();
    if (expire(now)) await keep();
    const id = await tokWho(q.token);
    if (!id) return send(res, 401, { ok: false, why: '로그인해야 받는다' });
    { const bw = await banWhy(id, q.dev); if (bw) return send(res, 403, { ok: false, banned: true, why: bw }); }
    const sc = live.scode;
    if (!sc || now > sc.until) return send(res, 404, { ok: false, why: '지금 풀린 비밀 코드가 없다' });
    /* 마구 두드려 맞히기를 막는다 — 한 아이디에 1분 여덟 번 */
    const t = SC_TRY.get(id) || { n: 0, at: now };
    if (now - t.at > 60000) { t.n = 0; t.at = now; }
    t.n++; SC_TRY.set(id, t); mapTrim(SC_TRY, 50000, 60000, now, lastAt);
    if (t.n > 8) return send(res, 429, { ok: false, why: '너무 자주 두드렸다 — 잠시 뒤에' });
    if (!same(scodeKey(q.code), sc.h)) return send(res, 403, { ok: false, why: '코드가 맞지 않다' });
    const mk = sc.id + ':' + id;
    if (SC_MEM.has(mk)) return send(res, 409, { ok: false, why: '이미 받았다' });
    if (sc.max && (sc.n || 0) >= sc.max) return send(res, 410, { ok: false, why: `이미 다 나갔다 — 먼저 온 ${sc.max}명이 받았다` });
    SC_MEM.add(mk); if (SC_MEM.size > 50000) SC_MEM.clear();
    const got = (await get('scc:' + sc.id)) || {};
    if (got[id]) return send(res, 409, { ok: false, why: '이미 받았다' });
    got[id] = now; await put('scc:' + sc.id, got);
    sc.n = (sc.n || 0) + 1; live.at = now; await keep();
    statAdd('scode').catch(() => {});
    const p = sc.pay || {};
    alog(id, `비밀 코드 「${sc.title}」 — ${[p.gold ? '골드 ' + p.gold : '', p.dia ? '다이아 ' + p.dia : '', p.jp ? '정진 ' + p.jp : '', (p.cards || []).length ? '부적 ' + p.cards.length + '장' : ''].filter(Boolean).join(' · ') || '빈 보상'}`).catch(() => {});
    return send(res, 200, { ok: true, id: sc.id, title: sc.title, pay: p, n: sc.n, max: sc.max });
  }

  /* ── 마지막 막(25막)을 깼다 — 로그인한 사람만 적는다. 백야의 앱이 clearAt 을 보고 명단을 받아 간다 ── */
  /* 무한의 탑 (판 59) — 오른 층의 최고만 적는다 */
  if (url.pathname === '/tower/submit' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 1000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const id = await tokWho(q.token);
    if (!id) return send(res, 401, { ok: false, why: '로그인해야 적힌다' });
    { const bw = await banWhy(id, q.dev); if (bw) return send(res, 403, { ok: false, banned: true, why: bw }); }
    const fl = Math.max(0, Math.min(999, parseInt(q.floor, 10) || 0));
    if (!fl) return send(res, 400, { ok: false, why: '층이 없다' });
    await rankBump('tw', id, fl, 'max').catch(() => {});
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/clear/final' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 2000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const id = await tokWho(q.token);
    if (!id) return send(res, 401, { ok: false, why: '로그인해야 적힌다' });
    { const bw = await banWhy(id, q.dev); if (bw) return send(res, 403, { ok: false, banned: true, why: bw }); }
    const now = Date.now(), list = (await get('clears')) || [];
    if (list.some(x => x.id === id && now - x.at < 10 * 60 * 1000)) return send(res, 200, { ok: true, dup: true });
    list.unshift({ id, nick: (await nickOf(id)) || id, at: now, asc: num(q.asc, 999), mins: num(q.mins, 100000), deck: num(q.deck, 999),
                   act: num(q.act, 999) });
    await put('clears', list.slice(0, 300));
    if (num(q.mins, 100000) > 0) await rankBump('sp', id, num(q.mins, 100000), 'min').catch(() => {});
    live.clearAt = now; live.clearN = (live.clearN || 0) + 1; live.at = now;
    await keep();
    console.log('마지막 막을 깼다:', id);
    return send(res, 200, { ok: true });
  }

  /* ── 회원 목록 · 밴 — 백야만 (퍼뜨리기 열쇠) ── */
  if ((url.pathname === '/admin/users' || url.pathname === '/admin/ban' || url.pathname === '/admin/clears' || url.pathname === '/admin/mp') && req.method === 'POST') {
    if (!CODE) return send(res, 500, { ok: false, why: '서버에 열쇠가 없다' });
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 4000) return send(res, 413, { ok: false, why: '너무 길다' }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    if (!admRole(q.code)) return send(res, 403, { ok: false, why: '열쇠가 다르다' });
    await store();
    const b = await banLoad(), now = Date.now();
    if (url.pathname === '/admin/clears') return send(res, 200, { ok: true, list: (await get('clears')) || [], now });
    /* 어드민 핵 — 대전 중 랭크 바꾸기 · 닉네임 개조. 판에 있는 이들에게도 곧바로 알린다 */
    if (url.pathname === '/admin/mp') {
      const who = str(q.acct, 20).trim();
      if (!who || !(await soulGet(who))) return send(res, 404, { ok: false, why: '그런 아이디가 없다' });
      const out = {};
      if (q.rp != null) {
        const prof = await mpProf(who); prof.rp = Math.max(0, Math.min(99999, parseInt(q.rp, 10) || 0));
        await mpPut(who, prof); await mpTopSet(who, prof); out.rp = prof.rp;
      }
      if (q.nick != null) {
        const why = await nickSet(who, str(q.nick, 12).trim(), true);
        if (why) return send(res, 400, { ok: false, why });
        out.nick = await nickOf(who);
      }
      const mid = mpOf.get(who), m = mid && mpMatches.get(mid);
      if (m) for (const pl of m.players) if (pl.acct === who) {
        if (out.rp != null) { pl.rp = out.rp; pl.tier = mpTier(out.rp); }
        if (out.nick) pl.name = out.nick;
        mpEv(m, { kind: 'tag', acct: who, name: pl.name, rp: pl.rp });
      }
      console.log('어드민 핵 —', who, JSON.stringify(out));
      return send(res, 200, Object.assign({ ok: true }, out));
    }
    if (url.pathname === '/admin/users') {
      const { ids, made } = await soulIds();
      const find = str(q.find, 20).trim().toLowerCase();
      const rows = [];
      for (const id of ids) {
        const nick = await nickOf(id);
        if (find && !id.toLowerCase().includes(find) && !String(nick).toLowerCase().includes(find)) continue;
        const m = (await get('um:' + id)) || {};
        rows.push({ id, nick, made: m.made || made[id] || 0, last: m.last || 0, devs: (await devsOf(id)).size, ban: !!b.acct[id] });
        if (rows.length >= 1000) break;
      }
      rows.sort((x, y) => (y.last || y.made) - (x.last || x.made));
      const banList = Object.entries(b.acct).map(([id, v]) => ({ id, at: v.at, why: v.why || '', devs: Object.values(b.dev).filter(x => x.id === id).length }));
      const loose = Object.entries(b.dev).filter(([, v]) => !v.id).map(([d, v]) => ({ dev: d, at: v.at }));
      return send(res, 200, { ok: true, total: ids.length, rows, bans: banList, loose, now });
    }
    /* 밴 · 풀기 — 붙여넣은 것이 아이디면 그 아이디와 그것이 쓴 기기 모두, 아니면 기기 번호 하나 */
    const key = str(q.id, 64).trim(), un = !!q.un;
    if (!key) return send(res, 400, { ok: false, why: '아이디를 붙여 넣으시오' });
    const isAcct = !!(await soulGet(key)) || !!b.acct[key];
    if (isAcct) {
      const devs = [...(await devsOf(key))];
      if (un) {
        delete b.acct[key];
        for (const [d, v] of Object.entries(b.dev)) if (v.id === key) delete b.dev[d];
      } else {
        b.acct[key] = { at: now, why: str(q.why, 80) };
        for (const d of devs) b.dev[d] = { at: now, id: key };
        /* 대전 중이면 그 자리에서 쓰러뜨린다 — 진 것으로 */
        const mid = mpOf.get(key), m = mid && mpMatches.get(mid);
        if (m && !m.over && m.units[key]) { m.units[key].hp = 0; mpEv(m, { kind: 'gone', acct: key });
          if (m.turn.acct === key) mpNext(m, now); else mpCheckOver(m); }
      }
      await banKeep();
      console.log(un ? '밴을 풀었다:' : '밴했다:', key, '· 기기', devs.length);
      return send(res, 200, { ok: true, kind: 'acct', id: key, devs: devs.length, un });
    }
    if (!DEV_RE.test(key)) return send(res, 404, { ok: false, why: '그런 아이디(기기 번호)가 없다' });
    if (un) delete b.dev[key]; else b.dev[key] = { at: now, id: '' };
    await banKeep();
    return send(res, 200, { ok: true, kind: 'dev', id: key, devs: 1, un });
  }

  if (url.pathname === '/cast' && req.method === 'POST') {
    if (!CODE) return send(res, 500, { ok: false, why: '서버에 열쇠가 없다' });
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 16000) return send(res, 413, { ok: false, why: '너무 길다' });
    }
    let q;
    try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    const role = admRole(q.code);
    if (!role) return send(res, 403, { ok: false, why: '열쇠가 다르다' });
    /* 지금 할 것과 예약할 것 — 하나하나 들여다본다 */
    {
      const sch = q.schedule && typeof q.schedule === 'object' ? q.schedule : null;
      const pats = [q, sch && sch.patch].concat(sch && Array.isArray(sch.steps) ? sch.steps.map(x => x && x.patch) : []).filter(x => x && typeof x === 'object');
      /* 카운트다운 끝에 걸 것 · 운명의 바퀴 칸마다 걸 것도 */
      for (let i = 0; i < pats.length && i < 60; i++) {
        const x = pats[i];
        if (x.count && typeof x.count === 'object' && x.count.then && typeof x.count.then === 'object') pats.push(x.count.then);
        if (x.wheel && typeof x.wheel === 'object' && Array.isArray(x.wheel.slices)) for (const sl of x.wheel.slices.slice(0, 10)) if (sl && sl.patch && typeof sl.patch === 'object') pats.push(sl.patch);
      }
      /* 공방에서 지은 컷씬 — 공방 열쇠까지 맞아야 */
      if (pats.some(x => x.cut && typeof x.cut === 'object' && x.cut.def) && !cutKeyOk(q.cutKey) && !(role === 'baekya' && CODE && same(String(q.cutKey || ''), CODE))) return send(res, 403, { ok: false, why: '공방 열쇠가 다르다' });   /* 공식 개발자 계정은 백야의 열쇠가 공방 열쇠를 겸한다 (판 87) */
      /* 비밀 코드 — 원문은 여기서 지문으로 바뀐다 */
      for (const x of pats) if (x.scode) { x.scode = scodePrep(x.scode); if (x.scode && x.scode.bad) return send(res, 400, { ok: false, why: x.scode.bad }); }
    }

    await store();
    /* 예약 — 지금 하지 않고 정한 때에 한다 */
    if (q.schedule && typeof q.schedule === 'object') {
      const at = +q.schedule.at || 0, now = Date.now();
      if (at < now - 60000 || at > now + SCHED_MAX_AHEAD) return send(res, 400, { ok: false, why: '예약 때가 이상하다 (지금부터 60일 안)' });
      live.sched = (live.sched || []).filter(x => !x.done);
      if (live.sched.length >= 50) return send(res, 400, { ok: false, why: '예약은 50개까지' });
      /* 한 예약은 여러 장면의 차례 — 장면마다 「시작하고 몇 초 뒤」 */
      const raw = Array.isArray(q.schedule.steps) ? q.schedule.steps : [{ after: 0, patch: q.schedule.patch || {} }];
      const steps = raw.slice(0, 12).map(x => ({ after: Math.max(0, Math.min(3600, parseInt(x && x.after, 10) || 0)),
                                                label: str(x && x.label, 40), patch: pickCast((x && x.patch) || {}) }))
                       .filter(x => Object.keys(x.patch).length);
      /* 달력에만 알리기 — 장면 없이 때와 이름·설명만 모두의 달력에 건다 */
      const cal = !!q.schedule.calOnly;
      if (!steps.length && !cal) return send(res, 400, { ok: false, why: '예약할 장면이 없다' });
      live.sched.push({ id: now + Math.floor(Math.random() * 1000), at, label: str(q.schedule.label, 60) || '예약한 일', note: str(q.schedule.note, 120), cal: cal && !steps.length, steps: cal && !steps.length ? [] : steps });
      live.sched.sort((x, y) => x.at - y.at);
    }
    if ('unschedule' in q) live.sched = (live.sched || []).filter(x => String(x.id) !== String(q.unschedule));
    /* 모두의 적과 백귀야행은 둘 다 함께 치는 일 — 한 번에 하나만 */
    if ((q.march || (q.count && q.count.then && q.count.then.march)) && bossLive()) return send(res, 409, { ok: false, why: '모두의 적이 서 있다 — 거둔 뒤에 행렬을 부르시오' });
    if (q.boss && marchLive()) return send(res, 409, { ok: false, why: '백귀야행이 지나는 중이다 — 끝난 뒤에 적을 세우시오' });
    await pollLoad();
    await applyCast(pickCast(q));
    if (role === 'baeksa' && 'notice' in q && live.notice) live.noticeBy = '백사';        /* 백사의 말은 백사의 이름으로 */
    if (q.botRun && BOT_ACTS.includes(q.botRun)) await botDo(q.botRun, botCfg(), (role === 'baeksa' ? '백사' : '백야') + '가 돌려 봄');
    live.at = Date.now();
    await keep();
    console.log('퍼뜨렸다:', JSON.stringify(live));
    return send(res, 200, { ok: true, live });
  }

  /* ── 모두가 함께 치는 적 ──────────────────────────────────
     누가 얼마나 쳤는지를 서버가 센다. 한 번에 넣을 수 있는 몫을
     막아 두어, 혼자 두드려 끝내지 못하게 한다. */
  /* ── 행운의 진열 — 참여 · 내 당첨 · 받았다 (판 73) ── */
  if (url.pathname.startsWith('/lucky/') && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 1000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const now = Date.now(); if (expire(now)) await keep();
    const id = await tokWho(q.token);
    if (!id) return send(res, 401, { ok: false, why: '로그인해야 한다' });
    { const bw = await banWhy(id, q.dev); if (bw) return send(res, 403, { ok: false, banned: true, why: bw }); }
    const L = live.lucky, P = live.luckyP;
    if (url.pathname === '/lucky/join') {
      if (!L || L.drawn || now > L.until || !P || P.lid !== L.id) return send(res, 409, { ok: false, why: '지금은 참여할 진열이 없다' });
      if (!P.join[id]) { P.join[id] = (await nickOf(id)) || id; L.n = Object.keys(P.join).length; await keep(); }
      return send(res, 200, { ok: true, lid: L.id, n: L.n, joined: true });
    }
    if (url.pathname === '/lucky/me') {
      return send(res, 200, { ok: true, lid: L ? L.id : 0, joined: !!(L && P && P.lid === L.id && P.join[id]), owed: (live.luckyOwed && live.luckyOwed[id]) || [], now });
    }
    if (url.pathname === '/lucky/claim') {
      const lid = +q.lid || 0, xs = (live.luckyOwed && live.luckyOwed[id]) || [];
      const left = xs.filter(x => x.lid !== lid);
      if (left.length !== xs.length) { if (left.length) live.luckyOwed[id] = left; else delete live.luckyOwed[id]; await keep(); alog(id, '행운의 진열 — 당첨 부적을 일일상점에 받았다').catch(() => {}); }
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { ok: false, why: '없는 자리' });
  }
  /* ── 백야의 놀이터 — 나는 초대받았는가 (판 84) ── */
  if (url.pathname === '/w3/me' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 1000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const id = await tokWho(q.token);
    if (!id) return send(res, 401, { ok: false, why: '로그인해야 한다' });
    const inv = live.w3P && live.w3P.ids && live.w3P.ids[id];
    return send(res, 200, { ok: true, allowed: !!inv, by: inv ? inv.by : '', at: inv ? inv.at : 0 });
  }
  /* ── 온정의 밤 — 띄운다 · 받는다 · 고마움 (판 78) ── */
  if (url.pathname.startsWith('/warm/') && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 1000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const now = Date.now(); if (expire(now)) await keep();
    const id = await tokWho(q.token);
    if (!id) return send(res, 401, { ok: false, why: '로그인해야 한다' });
    { const bw = await banWhy(id, q.dev); if (bw) return send(res, 403, { ok: false, banned: true, why: bw }); }
    const W = live.warm, P = live.warmP, open = !!(W && !W.done && now <= W.until && P && P.wid === W.id);
    if (url.pathname === '/warm/float') {
      if (!open) return send(res, 409, { ok: false, why: '지금은 등불을 띄우는 밤이 아니다' });
      const w = parseInt(q.w, 10);
      if (!(w >= 0 && w < WARM_WORDS)) return send(res, 400, { ok: false, why: '실을 말을 고르지 않았다' });
      if ((P.gave[id] || 0) >= WARM_GIVE) return send(res, 429, { ok: false, why: `한 밤에 ${WARM_GIVE}개까지 띄운다` });
      if (P.pool.length >= WARM_POOL) return send(res, 429, { ok: false, why: '하늘에 등불이 가득하다 — 조금 뒤에' });
      const nick = str((await nickOf(id)) || id, 12);
      P.gave[id] = (P.gave[id] || 0) + 1; P.pool.push({ id, nick, w, at: now });
      W.n++; W.lit.unshift({ nick, w, at: now }); W.lit = W.lit.slice(0, 24);
      await keep(); alog(id, '온정의 밤 — 등불을 띄웠다').catch(() => {});
      return send(res, 200, { ok: true, n: W.n, mine: P.gave[id] });
    }
    if (url.pathname === '/warm/take') {
      if (!open) return send(res, 409, { ok: false, why: '지금은 등불을 받는 밤이 아니다' });
      const cap = q.fresh === true ? WARM_FRESH : 1;
      if ((P.took[id] || 0) >= cap) return send(res, 429, { ok: false, why: '이 밤에 받을 몫을 다 받았다' });
      const i = P.pool.findIndex(x => x.id !== id);                /* 먼저 뜬 것부터 — 제 등불은 빼고 */
      if (i < 0) return send(res, 409, { ok: false, why: '아직 떠 있는 남의 등불이 없다 — 조금 뒤에 다시' });
      const L = P.pool.splice(i, 1)[0], me = str((await nickOf(id)) || id, 12);
      P.took[id] = (P.took[id] || 0) + 1; W.took++;
      live.warmThx = live.warmThx || {};
      const tx = live.warmThx[L.id] = live.warmThx[L.id] || []; tx.push({ nick: me, w: L.w, at: now }); if (tx.length > 50) tx.splice(0, tx.length - 50);
      await keep();
      return send(res, 200, { ok: true, from: L.nick, w: L.w, mine: P.took[id], took: W.took });
    }
    if (url.pathname === '/warm/me') {
      const thx = (live.warmThx && live.warmThx[id]) || [];
      if (thx.length) { delete live.warmThx[id]; await keep(); }    /* 한 번 건네면 걷는다 */
      return send(res, 200, { ok: true, wid: W ? W.id : 0, gave: open ? P.gave[id] || 0 : 0, took: open ? P.took[id] || 0 : 0, thx, now });
    }
    return send(res, 404, { ok: false, why: '없는 자리' });
  }
  /* ── 합성소 ── */
  if (url.pathname.startsWith('/fuse/') && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 2000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const now = Date.now(); fusePrune(now);
    const id = await tokWho(q.token);
    if (!id) return send(res, 401, { ok: false, why: '로그인해야 한다' });
    { const bw = await banWhy(id, q.dev); if (bw) return send(res, 403, { ok: false, banned: true, why: bw }); }
    if (url.pathname === '/fuse/invite') {
      let to = str(q.to, 20);
      if (!to) return send(res, 400, { ok: false, why: '누구를 부를지 적어라' });
      if (!(await soulGet(to))) { const byNick = await get('nk:' + to.toLowerCase()); if (byNick) to = byNick; }
      if (!(await soulGet(to))) return send(res, 404, { ok: false, why: '그런 퇴마사는 없다' });
      if (to === id) return send(res, 400, { ok: false, why: '자기 자신은 부를 수 없다' });
      const rid = crypto.randomBytes(6).toString('hex');
      const r = { id: rid, a: id, b: to, aNick: (await nickOf(id)) || id, bNick: (await nickOf(to)) || to, aMat: '', bMat: '', aReady: false, bReady: false, state: 'invite', at: now };
      fuseRooms.set(rid, r); fuseInbox.set(to, rid);
      return send(res, 200, { ok: true, room: fuseView(r, id, now) });
    }
    if (url.pathname === '/fuse/inbox') {
      const rid = fuseInbox.get(id), r = rid && fuseRooms.get(rid);
      if (!r || r.state !== 'invite' || now - r.at > 3 * 60000) return send(res, 200, { ok: true, room: null });
      return send(res, 200, { ok: true, room: fuseView(r, id, now) });
    }
    const r = fuseRooms.get(String(q.rid || ''));
    if (!r || (r.a !== id && r.b !== id)) return send(res, 404, { ok: false, why: '그런 합성소 방이 없다' });
    const me = r.a === id ? 'a' : 'b';
    if (url.pathname === '/fuse/answer') {
      if (me !== 'b' || r.state !== 'invite') return send(res, 409, { ok: false, why: '이미 지난 초대다' });
      fuseInbox.delete(id); r.state = q.yes ? 'pick' : 'gone'; r.at = now;
      return send(res, 200, { ok: true, room: fuseView(r, id, now) });
    }
    if (url.pathname === '/fuse/state') return send(res, 200, { ok: true, room: fuseView(r, id, now) });
    if (url.pathname === '/fuse/leave') { if (r.state !== 'fuse') r.state = 'gone'; return send(res, 200, { ok: true, room: fuseView(r, id, now) }); }
    if (r.state !== 'pick') return send(res, 409, { ok: false, why: '지금은 고를 때가 아니다', room: fuseView(r, id, now) });
    if (url.pathname === '/fuse/put') {
      const m = String(q.mat || '');
      if (m && !fuseOk(m)) return send(res, 400, { ok: false, why: '없는 재료' });
      r[me + 'Mat'] = m; r.aReady = r.bReady = false; r.at = now;
      return send(res, 200, { ok: true, room: fuseView(r, id, now) });
    }
    if (url.pathname === '/fuse/ready') {
      if (!r[me + 'Mat']) return send(res, 409, { ok: false, why: '재료를 먼저 놓아라' });
      if (q.yes && r.aMat && r.bMat) {
        const parts = (r.aMat + '+' + r.bMat).split('+');
        if (parts.length > 3) return send(res, 409, { ok: false, why: '융합은 세 갈래까지다 — 융합 원료끼리는 못 합친다', room: fuseView(r, id, now) });
        if (parts.length === 3 && new Set(parts).size < 3) return send(res, 409, { ok: false, why: '세 갈래 융합은 서로 다른 셋이어야 한다', room: fuseView(r, id, now) });
      }
      r[me + 'Ready'] = !!q.yes; r.at = now;
      if (r.aReady && r.bReady && r.aMat && r.bMat) {
        statAdd('fuse').catch(() => {}); alog(id, '합성소 — 융합 원료를 만들었다').catch(() => {});
        r.state = 'fuse'; r.fuseAt = now + 1800; r.result = (r.aMat + '+' + r.bMat).split('+').sort((x, y) => FUSE_MATS.indexOf(x) - FUSE_MATS.indexOf(y)).join('+');
        console.log('합성소 — 합성:', r.aNick, '+', r.bNick, '→', r.result);
      }
      return send(res, 200, { ok: true, room: fuseView(r, id, now) });
    }
    return send(res, 404, { ok: false, why: '없는 자리' });
  }
  /* ── 부적 거래 (판 73) ── */
  if (url.pathname.startsWith('/trade/') && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 4000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const now = Date.now(); tradePrune(now);
    const id = await tokWho(q.token);
    if (!id) return send(res, 401, { ok: false, why: '로그인해야 한다' });
    { const bw = await banWhy(id, q.dev); if (bw) return send(res, 403, { ok: false, banned: true, why: bw }); }
    if (url.pathname === '/trade/invite') {
      let to = str(q.to, 20).trim();
      if (!to) return send(res, 400, { ok: false, why: '누구와 바꿀지 적어라' });
      if (!(await soulGet(to))) { const byNick = await get('nk:' + to.toLowerCase()); if (byNick) to = byNick; }
      if (!(await soulGet(to))) return send(res, 404, { ok: false, why: '그런 퇴마사는 없다' });
      if (to === id) return send(res, 400, { ok: false, why: '자기 자신과는 바꿀 수 없다' });
      /* 같은 사람에게 이미 보낸 청이 살아 있으면 그것을 돌려준다 */
      const old = tradeRooms.get(tradeInbox.get(to) || '');
      if (old && old.state === 'invite' && now - old.at0 < 180000) {
        if (old.a === id) return send(res, 200, { ok: true, room: tradeView(old, id, now) });
        return send(res, 409, { ok: false, why: '상대가 다른 거래 청을 받고 있다 — 잠시 뒤에' });
      }
      const rl = (tradeRate.get(id) || []).filter(t => now - t < 600000);
      if (rl.length && now - rl[rl.length - 1] < 4000) return send(res, 429, { ok: false, why: '너무 잦다 — 잠깐 뒤에' });
      if (rl.length >= 12) return send(res, 429, { ok: false, why: '거래 청은 열 분에 열둘까지' });
      rl.push(now); tradeRate.set(id, rl);
      const rid = crypto.randomBytes(6).toString('hex');
      const r = { id: rid, a: id, b: to, aNick: (await nickOf(id)) || id, bNick: (await nickOf(to)) || to, aCards: [], bCards: [], aReady: false, bReady: false, state: 'invite', seq: 0, at: now, at0: now };
      tradeRooms.set(rid, r); tradeInbox.set(to, rid);
      return send(res, 200, { ok: true, room: tradeView(r, id, now) });
    }
    if (url.pathname === '/trade/inbox') {
      const rid = tradeInbox.get(id), r = rid && tradeRooms.get(rid);
      if (!r || r.state !== 'invite' || now - r.at0 > 180000) return send(res, 200, { ok: true, room: null });
      return send(res, 200, { ok: true, room: tradeView(r, id, now) });
    }
    const r = tradeRooms.get(str(q.rid, 20));
    if (!r || (r.a !== id && r.b !== id)) return send(res, 404, { ok: false, why: '그런 거래가 없다' });
    const me = r.a === id ? 'a' : 'b';
    if (url.pathname === '/trade/answer') {
      if (me !== 'b' || r.state !== 'invite' || now - r.at0 > 180000) return send(res, 409, { ok: false, why: '이미 지난 청이다' });
      tradeInbox.delete(id); r.at = now;
      if (q.yes === true) { r.state = 'pick'; r.bBusy = q.busy === true; }
      else { r.state = 'gone'; r.why = q.off === true ? 'off' : q.busy === true ? 'busy' : q.norun === true ? 'norun' : 'no'; }
      return send(res, 200, { ok: true, room: tradeView(r, id, now) });
    }
    if (url.pathname === '/trade/state') {
      if (r.state === 'pick' && typeof q.busy === 'boolean' && r[me + 'Busy'] !== q.busy) { r[me + 'Busy'] = q.busy; r.at = now; }
      return send(res, 200, { ok: true, room: tradeView(r, id, now) });
    }
    if (url.pathname === '/trade/leave') {
      if (r.state === 'invite' || r.state === 'pick') { r.why = me === 'a' && r.state === 'invite' ? 'cancel' : 'left'; r.state = 'gone'; r.at = now; if (tradeInbox.get(r.b) === r.id) tradeInbox.delete(r.b); }
      return send(res, 200, { ok: true, room: tradeView(r, id, now) });
    }
    if (r.state !== 'pick') return send(res, 409, { ok: false, why: '지금은 내놓을 때가 아니다', room: tradeView(r, id, now) });
    if (url.pathname === '/trade/put') {
      if (!Array.isArray(q.cards) || q.cards.length > TRADE_MAX) return send(res, 400, { ok: false, why: `부적은 ${TRADE_MAX}장까지` });
      const cs = q.cards.map(tradeCard);
      if (cs.some(c => !c)) return send(res, 400, { ok: false, why: '알 수 없는 부적' });
      r[me + 'Cards'] = cs; r.aReady = r.bReady = false; r.seq++; r.at = now; r[me + 'Busy'] = false;
      return send(res, 200, { ok: true, room: tradeView(r, id, now) });
    }
    if (url.pathname === '/trade/ready') {
      if (q.yes === true) {
        if (q.seq !== r.seq) return send(res, 409, { ok: false, why: '방금 내놓은 것이 바뀌었다 — 다시 보아라', room: tradeView(r, id, now) });
        if (!r.aCards.length && !r.bCards.length) return send(res, 409, { ok: false, why: '아무것도 내놓지 않았다', room: tradeView(r, id, now) });
      }
      r[me + 'Ready'] = q.yes === true; r.at = now;
      if (r.aReady && r.bReady) {
        r.state = 'done'; r.doneAt = now;
        statAdd('trade').catch(() => {});
        alog(r.a, `거래 — ${r.bNick} 와 ${r.aCards.length}장 ↔ ${r.bCards.length}장`).catch(() => {});
        alog(r.b, `거래 — ${r.aNick} 와 ${r.bCards.length}장 ↔ ${r.aCards.length}장`).catch(() => {});
        console.log('거래 —', r.aNick, r.aCards.map(c => c.id).join(','), '↔', r.bNick, r.bCards.map(c => c.id).join(','));
      }
      return send(res, 200, { ok: true, room: tradeView(r, id, now) });
    }
    return send(res, 404, { ok: false, why: '없는 자리' });
  }

  /* ── 백야의 시험 — 도전했다 · 이겼다 ── */
  if ((url.pathname === '/devboss/try' || url.pathname === '/devboss/win') && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 2000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const now = Date.now();
    if (expire(now)) await keep();
    const db = live.devboss;
    if (!db || String(q.id || '') !== String(db.id)) return send(res, 409, { ok: false, why: '백야의 시험이 없다' });
    const id = await tokWho(q.token);
    if (!id) return send(res, 401, { ok: false, why: '로그인해야 한다' });
    { const bw = await banWhy(id, q.dev); if (bw) return send(res, 403, { ok: false, banned: true, why: bw }); }
    if (url.pathname === '/devboss/try') {
      if (now > db.until) return send(res, 409, { ok: false, why: '시험이 끝났다' });
      if (!devbossWho.tried.has(id)) { devbossWho.tried.add(id); db.tries = devbossWho.tried.size; live.at = now; await keep(); }
      return send(res, 200, { ok: true, tries: db.tries, n: db.n, won: devbossWho.won.has(id) });
    }
    if (devbossWho.won.has(id)) return send(res, 200, { ok: true, again: true, n: db.n, first: db.first });
    devbossWho.won.add(id); db.n = devbossWho.won.size;
    const nick = (await nickOf(id)) || id; db.last = nick; if (!db.first) db.first = nick;
    live.at = now; await keep();
    console.log('백야의 시험 — 이겼다:', nick, '· 몇 번째', db.n);
    return send(res, 200, { ok: true, n: db.n, first: db.first, rank: db.n });
  }

  /* ── 그림자 침공 — 그림자를 베었다 (로그인한 사람만, 4초에 하나) ── */
  if (url.pathname === '/shadow/kill' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 2000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const now = Date.now();
    if (expire(now)) await keep();
    const sh = live.shadow;
    if (!sh || sh.done || String(q.id || '') !== String(sh.id)) return send(res, 409, { ok: false, why: '그림자 침공이 없다' });
    const id = await tokWho(q.token);
    if (!id) return send(res, 401, { ok: false, why: '로그인해야 센다' });
    { const bw = await banWhy(id, q.dev); if (bw) return send(res, 403, { ok: false, banned: true, why: bw }); }
    const me = shadowWho.get(id) || { n: 0, at: 0, first: now, nick: (await nickOf(id)) || id };
    if (now - me.at < 4000) return send(res, 429, { ok: false, why: '너무 빠르다' });
    if (!me.n) sh.ppl = (sh.ppl || 0) + 1;
    me.n++; me.at = now; shadowWho.set(id, me);
    sh.n = (sh.n || 0) + 1; sh.top = shadowTop(); live.at = now;
    rankBump('sh', id, 1, 'add').catch(() => {}); statAdd('sh').catch(() => {});
    await keep();
    return send(res, 200, { ok: true, mine: me.n, n: sh.n, top: sh.top });
  }

  /* ── 해킹 보스 · 해킹 토큰 · 해킹상점 ─────────────────────
     /hb/me 잔액 · /hb/start 싸움을 연다 · /hb/win 이겼다 · /hb/buy 산다. 토큰은 서버에만 적는다. */
  if (url.pathname.startsWith('/hb/') && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 2000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const now = Date.now();
    if (expire(now)) await keep();
    const id = await tokWho(q.token);
    if (!id) return send(res, 401, { ok: false, why: '로그인해야 한다' });
    { const bw = await banWhy(id, q.dev); if (bw) return send(res, 403, { ok: false, banned: true, why: bw }); }
    const inf = await infOk(q);
    const w = hbWin(now), bal = async () => inf ? INF_TOK : +(await get('ht:' + id)) || 0;
    const won = async () => !!(w && (await get('hbw:' + id)) === w.slot);
    if (url.pathname === '/hb/me') return send(res, 200, { ok: true, tok: await bal(), won: await won(), hb: w, now });
    if (url.pathname === '/hb/start') {
      if (!w) return send(res, 409, { ok: false, why: '해킹 보스가 아직 안 나왔다 — 매시 정각에 나온다' });
      if (await won()) return send(res, 409, { ok: false, why: '이번 해킹 보스는 이미 쓰러뜨렸다' });
      hbSess.set(id, { slot: w.slot, start: now }); if (hbSess.size > 20000) hbSess.clear();
      return send(res, 200, { ok: true, slot: w.slot, now });
    }
    /* 이겼다 — 열려 있을 때 시작한 싸움이어야 하고, 너무 빨리 끝났으면 받지 않는다(싸움이 길어져 창이 닫혀도 그 판은 인정) */
    if (url.pathname === '/hb/win') {
      const se = hbSess.get(id);
      if (!se || now - se.start > HB_SESS_MAX) return send(res, 409, { ok: false, why: '싸우는 판이 없다' });
      if (now - se.start < HB_MIN_FIGHT) return send(res, 429, { ok: false, why: '너무 빨리 끝났다' });
      hbSess.delete(id);
      if ((await get('hbw:' + id)) === se.slot) return send(res, 200, { ok: true, pay: 0, tok: await bal(), slot: se.slot });
      await put('hbw:' + id, se.slot);
      const tok = (await bal()) + (inf ? 0 : HB_PAY); if (!inf) await put('ht:' + id, tok);
      console.log('해킹 보스를 쓰러뜨렸다:', id, '· 토큰', tok);
      await rankBump('hb', id, 1, 'add').catch(() => {});
      statAdd('hb').catch(() => {}); alog(id, `해킹 보스 격파 — 토큰 +${HB_PAY}`).catch(() => {});
      return send(res, 200, { ok: true, pay: HB_PAY, tok, slot: se.slot });
    }
    /* 백야의 방 — 박사의 눈·코·입을 차례로 누른 사람. 열 분 동안 반값 */
    if (url.pathname === '/hb/room') { hbRoom.set(id, now); if (hbRoom.size > 20000) hbRoom.clear(); return send(res, 200, { ok: true, tok: await bal() }); }
    if (url.pathname === '/hb/buy') {
      const k = String(q.k || ''), half = !!q.room && now - (hbRoom.get(id) || 0) < 10 * 60000, price = HB_SHOP[k] && (half ? Math.ceil(HB_SHOP[k] / 2) : HB_SHOP[k]);
      if (!price) return send(res, 400, { ok: false, why: '없는 물건' });
      const have = await bal();
      if (inf) return send(res, 200, { ok: true, k, tok: INF_TOK });
      if (have < price) return send(res, 409, { ok: false, why: `해킹 토큰이 ${price - have} 모자라다`, tok: have });
      await put('ht:' + id, have - price);
      return send(res, 200, { ok: true, k, tok: have - price });
    }
    return send(res, 404, { ok: false, why: '없는 자리' });
  }

  /* ── 폭탄 돌리기 — 상태(1초마다) · 참가 · 넘기기 ── */
  if (url.pathname.startsWith('/bomb')) {
    await store();
    const now = Date.now();
    if (bombStep(now)) { live.at = now; await keep(); }
    const view = me => live.bomb ? Object.assign({}, live.bomb, { joined: !!(me && BOMB.ppl.has(me)), now }) : null;
    if (req.method === 'GET') return send(res, 200, { ok: true, bomb: view(null), now });
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 2000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    const id = await tokWho(q.token);
    if (!id) return send(res, 401, { ok: false, why: '로그인해야 한다' });
    { const bw = await banWhy(id, q.dev); if (bw) return send(res, 403, { ok: false, banned: true, why: bw }); }
    const b = live.bomb;
    if (url.pathname === '/bomb/state') return send(res, 200, { ok: true, bomb: view(id), me: id, now });
    if (!b) return send(res, 409, { ok: false, why: '폭탄 돌리기가 없다' });
    if (url.pathname === '/bomb/join') {
      if (b.phase !== 'join') return send(res, 409, { ok: false, why: '참가를 받는 때가 지났다' });
      if (!BOMB.ppl.has(id)) { BOMB.ppl.set(id, (await nickOf(id)) || id); b.n = BOMB.ppl.size; live.at = now; await keep(); statAdd('bomb').catch(() => {}); }
      return send(res, 200, { ok: true, bomb: view(id), me: id, now });
    }
    if (url.pathname === '/bomb/pass') {
      if (b.phase !== 'run' || b.holder !== id) return send(res, 409, { ok: false, why: '폭탄을 들고 있지 않다' });
      if (now - BOMB.heldAt < 800) return send(res, 429, { ok: false, why: '받자마자는 못 넘긴다' });
      bombGive(b, now, id); b.passes++; live.at = now; await keep();
      return send(res, 200, { ok: true, bomb: view(id), me: id, now });
    }
    return send(res, 404, { ok: false, why: '없는 자리' });
  }

  /* ── 백귀야행 — 행렬의 요괴를 쓰러뜨렸다 (로그인한 사람만, 한 사람은 6초에 한 마리) ── */
  if (url.pathname === '/march/hit' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 2000) return send(res, 413, { ok: false, why: '너무 길다' }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const now = Date.now();
    if (expire(now)) await keep();
    const m = live.march;
    if (!m || String(q.id || '') !== String(m.id)) return send(res, 409, { ok: false, why: '지나는 행렬이 없다' });
    const id = await tokWho(q.token);
    if (!id) return send(res, 401, { ok: false, why: '로그인해야 센다' });
    { const bw = await banWhy(id, q.dev); if (bw) return send(res, 403, { ok: false, banned: true, why: bw }); }
    const me = marchWho.get(id) || { n: 0, at: 0 };
    if (m.done) return send(res, 200, { ok: true, n: m.n, goal: m.goal, mine: me.n, done: true, win: m.win, last: m.last });
    if (m.pauseAt) return send(res, 409, { ok: false, why: '카드 대전 중 — 행렬이 멈춰 있다' });
    if (now - me.at < 6000) return send(res, 429, { ok: false, why: '너무 빠르다' });
    if (!me.n) m.ppl = (m.ppl || 0) + 1;
    me.n++; me.at = now; marchWho.set(id, me);
    if (marchWho.size > 50000) marchWho.clear();
    m.n++;
    if (m.n >= m.goal) { m.n = m.goal; m.done = true; m.win = true; m.end = now; m.last = (await nickOf(id)) || id;
      console.log('백귀야행 — 행렬의 끝:', m.last, '· 참가', m.ppl); }
    live.at = now;
    await keep();
    return send(res, 200, { ok: true, n: m.n, goal: m.goal, mine: me.n, done: m.done, win: m.win, last: m.last });
  }

  if (url.pathname === '/hit' && req.method === 'POST') {
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
               req.socket.remoteAddress || '?';
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 2000) return send(res, 413, { ok: false, why: '너무 길다' });
    }
    let q;
    try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const b = live.boss;
    if (!b) return send(res, 409, { ok: false, why: '칠 것이 없다' });
    if (expire(Date.now())) await keep();
    if (String(q.id || '') !== String(b.id))
      return send(res, 409, { ok: false, why: '다른 적을 치고 있었다' });

    /* 한 번에 넣는 몫은 막아 둔다.
       이미 거둔 적이면 더 넣지는 못하되 묻는 것은 받는다 —
       「내가 쳤었나」를 알아야 보상을 받으러 올 수 있다. */
    const n = (b.done || b.fled) ? 0 : Math.max(0, Math.min(HIT_CAP, parseInt(q.n, 10) || 0));
    const who = str(q.who, 64);
    /* 묻기만 하는 것(n=0)은 막지 않는다 — 보상을 받으러 오는 길이다 */
    if (n > 0 && hitTooFast(who, ip)) return send(res, 429, { ok: false, why: '너무 자주 친다' });
    if (n > 0) {
      b.hp = Math.max(0, b.hp - n);
      b.hits++;
      if (who) {
        const c = await store();
        if (c) { try { await c.sAdd(WHO_KEY, who); } catch (e) {} }
        else { const s = mem.get(WHO_KEY); const set = s ? new Set(JSON.parse(s)) : new Set();
               if (set.size < 20000) { set.add(who); mem.set(WHO_KEY, JSON.stringify([...set])); } }
      }
      if (b.hp <= 0 && !b.done) { b.done = true; b.end = Date.now();
        console.log('모두가 잡았다:', b.n, '· 친 횟수', b.hits); }
      live.at = Date.now();
      await keep();
    }
    let mine = false;
    if (who) {
      const c = await store();
      if (c) { try { mine = await c.sIsMember(WHO_KEY, who); } catch (e) {} }
      else { const s = mem.get(WHO_KEY); mine = s ? JSON.parse(s).includes(who) : false; }
    }
    return send(res, 200, { ok: true, hp: b.hp, max: b.max, done: b.done, fled: !!b.fled,
                            until: b.until, now: Date.now(), hits: b.hits, mine });
  }



  /* ── 채팅 — 말하기 · 관리자의 손질 ── */
  if ((url.pathname === '/chat/send' || url.pathname === '/chat/mod') && req.method === 'POST') {
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 3000) return send(res, 413, { ok: false, why: '너무 길다' }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store(); await chatLoad();
    const now = Date.now();
    chatPrune(now);
    const isDev = !!admRole(q.code);

    if (url.pathname === '/chat/mod') {
      if (!isDev) return send(res, 403, { ok: false, why: '열쇠가 다르다' });
      if (q.clear) { chat.gone = (chat.gone || []).concat(chat.log.map(x => x.id)).slice(-300); chat.log = []; }
      if (q.del) { chat.log = chat.log.filter(x => x.id !== +q.del); chat.gone = (chat.gone || []).concat(+q.del).slice(-300); }
      if (q.mute) {
        const x = chat.log.find(v => v.id === +q.mute);
        if (!x || !x.u) return send(res, 404, { ok: false, why: '그런 말이 없다' });
        const min = Math.max(1, Math.min(1440, parseInt(q.min, 10) || 10));
        chat.mute[x.u] = now + min * 60000;
        /* 그 사람이 한 말은 걷는다 */
        const ids = chat.log.filter(v => v.u === x.u).map(v => v.id);
        chat.log = chat.log.filter(v => v.u !== x.u); chat.gone = (chat.gone || []).concat(ids).slice(-300);
      }
      await chatSave();
      console.log('채팅 손질', JSON.stringify({ clear: !!q.clear, del: q.del, mute: q.mute }));
      return send(res, 200, { ok: true, last: chatLastId(), gone: (chat.gone || []).slice(-50) });
    }

    /* 말하기 — 로그인한 사람만. 이름은 서버가 표로 알아본다 */
    const id = await tokWho(q.token);
    if (!id) return send(res, 401, { ok: false, why: '로그인해야 말할 수 있다' });
    { const bw = await banWhy(id, q.dev); if (bw) return send(res, 403, { ok: false, banned: true, why: bw }); }
    if (chat.mute[id] && chat.mute[id] > now) return send(res, 403, { ok: false, why: `관리자가 입을 막았다 — ${Math.ceil((chat.mute[id] - now) / 60000)}분 뒤에` });
    if (now - (chatLast.get(id) || 0) < CHAT_GAP || tooMany(ip)) return send(res, 429, { ok: false, why: '너무 빠르다 — 잠시 뒤에' });
    const t = chatClean(q.text);
    if (!t) return send(res, 400, { ok: false, why: '할 말이 비었다' });
    { const sw = spamWhy('c:' + id, t, now, isDev); if (sw) return send(res, 429, { ok: false, why: sw }); }
    let n = (await nickOf(id)) || id, k = '';
    if (isDev) { n = admRole(q.code) === 'baeksa' ? '백사' : '백야'; k = 'dev'; }
    else if (/^[0-9a-f]{32}$/.test(String(q.gsec || ''))) {
      const me = (await guestsGet())[sha(q.gsec)];
      if (me && me.state === 'ok') { n = me.name; k = 'guest'; }
    }
    /* 이모티콘(스티커) — 가진 팩만. 백야·백사는 다 쓴다 */
    { const st = STK_RE.exec(t); if (st && !isDev && !(await emoHas(id, st[1]))) return send(res, 403, { ok: false, why: '아직 없는 이모티콘이다 — 상점에서 받으시오' }); }
    chatLast.set(id, now);
    if (chatLast.size > 20000) chatLast.clear();
    const ttl = k ? '' : str(((await get('pf:' + id)) || {}).title, 14);
    const x = { id: Math.max(now, chatLastId() + 1), n, t, at: now, k, u: id, ttl };   /* id 는 늘 커진다 */
    chat.log.push(x);
    if (chat.log.length > CHAT_KEEP) chat.log = chat.log.slice(-CHAT_KEEP);
    await chatSave();
    return send(res, 200, { ok: true, msg: chatView(x) });
  }

  /* ══ 길드 (판 57) ══════════════════════════════════════════════
     gd:길드 = { id, name, tag, glyph, desc, owner, members:[아이디], pts, w, l, at } · gm:아이디 = 길드 · gname:이름 = 길드 · gdlist = [길드]
     길드 채팅은 서버 기억에만 (마흔 마디 · 한 시간) · 길드 점수는 대전(랭크)에서 — 이기면 +3, 서로 다른 길드끼리 맞붙으면 「길드전」 +10 / -3 */
  if (url.pathname.startsWith('/guild/') && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 3000) return send(res, 413, { ok: false, why: '너무 길다' }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const now = Date.now(), act = url.pathname.slice(7);
    if (act === 'top') {
      const ids = (await get('gdlist')) || [], out = [];
      for (const gid of ids.slice(0, 300)) { const g = await get('gd:' + gid); if (g) out.push({ id: g.id, name: g.name, tag: g.tag, glyph: g.glyph, pts: g.pts || 0, n: g.members.length, w: g.w || 0, l: g.l || 0, lv: gLvOf(g.xp || 0), open: !g.rules || g.rules.open !== false }); }
      out.sort((a, b) => b.pts - a.pts || b.n - a.n);
      return send(res, 200, { ok: true, top: out.slice(0, 50) });
    }
    const id = await tokWho(q.token);
    if (!id) return send(res, 401, { ok: false, why: '로그인해야 한다' });
    { const bw = await banWhy(id, q.dev); if (bw) return send(res, 403, { ok: false, banned: true, why: bw }); }
    const myGid = await get('gm:' + id), my = myGid ? await get('gd:' + myGid) : null;
    const view = async g => g && { id: g.id, name: g.name, tag: g.tag, glyph: g.glyph, desc: g.desc || '', owner: g.owner, pts: g.pts || 0, w: g.w || 0, l: g.l || 0, at: g.at,
      lv: gLvOf(g.xp || 0), xp: g.xp || 0, lvAt: GLV_XP[gLvOf(g.xp || 0) - 1], lvNext: GLV_XP[gLvOf(g.xp || 0)] || 0, cap: gCap(g),
      rules: g.rules || { open: true, minLv: 1, text: '' }, officers: g.officers || [],
      apply: await Promise.all((g.apply || []).map(async a => ({ id: a.id, nick: (await nickOf(a.id)) || a.id, at: a.at, lv: a.lv || 1 }))),
      members: await Promise.all(g.members.map(async m => ({ id: m, nick: (await nickOf(m)) || m, own: m === g.owner, off: (g.officers || []).includes(m), rp: ((await get('mp:' + m)) || {}).rp || 0, give: (g.contrib || {})[m] || 0 }))) };
    const mine = async g => { if (!g) return {}; const d = kstDay(now);
      return { coins: +(await get('gc:' + id)) || 0, chk: !!(g.daily && g.daily.d === d && g.daily.ids.includes(id)), don: (g.don && g.don.d === d && g.don.by[id]) || 0, donCap: await donCapOf(id, q, now) }; };
    const rankOf = async g => { if (!g) return 0; const ids = (await get('gdlist')) || []; let r = 1; for (const x of ids) { if (x === g.id) continue; const o = await get('gd:' + x); if (o && (o.pts || 0) > (g.pts || 0)) r++; } return r; };
    if (act === 'me') return send(res, 200, { ok: true, g: await view(my), rank: await rankOf(my), chat: (gChat.get(myGid) || []).slice(-40), me: await mine(my), cost: G_COST, shop: G_SHOP });
    if (act === 'create') {
      if (my) return send(res, 409, { ok: false, why: '이미 길드에 들어 있다' });
      const name = censor(str(q.name, 12).trim()), tag = str(q.tag, 3).trim(), glyph = (g0 => g0 && !/[\x00-\x7f]/.test(g0) ? g0 : '旗')(Array.from(str(q.glyph, 4).trim())[0]);   /* 판 74 — 표식 글자는 한글 · 한자 같은 것만 (꺾쇠 · 따옴표 따위는 깃발로) */
      if (!/^[가-힣a-zA-Z0-9_ ]{2,10}$/.test(name) || name.includes('*')) return send(res, 400, { ok: false, why: '길드 이름은 2~10 글자 — 한글·영문·숫자' });
      if (!/^[가-힣一-龥a-zA-Z0-9]{1,3}$/.test(tag)) return send(res, 400, { ok: false, why: '길드 표식은 1~3 글자' });
      if (NICK_BAN.test(name) || NICK_BAN.test(tag) || censor(tag) !== tag) return send(res, 400, { ok: false, why: '쓸 수 없는 이름이다' });
      if (await get('gname:' + name.toLowerCase())) return send(res, 409, { ok: false, why: '이미 있는 길드 이름이다' });
      { const pd = q.paid || {}; if (!admRole(q.code) && !((+pd.gold || 0) >= G_COST.gold && (+pd.dia || 0) >= G_COST.dia && (+pd.jp || 0) >= G_COST.jp))
          return send(res, 402, { ok: false, why: `길드를 세우려면 골드 ${G_COST.gold.toLocaleString()} · 다이아 ${G_COST.dia.toLocaleString()} · 정진 ${G_COST.jp.toLocaleString()}이 든다`, cost: G_COST }); }
      const g = { id: 'g' + now.toString(36) + Math.floor(Math.random() * 1e4).toString(36), name, tag, glyph, desc: censor(str(q.desc, 60)).replace(LINK_RE, '…'), owner: id, members: [id], pts: 0, w: 0, l: 0, at: now,
                  xp: 0, rules: { open: true, minLv: 1, text: '' }, officers: [], apply: [], contrib: {} };
      await put('gd:' + g.id, g); await put('gm:' + id, g.id); await put('gname:' + name.toLowerCase(), g.id);
      await put('gdlist', ((await get('gdlist')) || []).concat(g.id).slice(-2000));
      alog(id, `길드 「${name}」을 세웠다`).catch(() => {});
      return send(res, 200, { ok: true, g: await view(g), rank: await rankOf(g), me: await mine(g), cost: G_COST });
    }
    if (act === 'join') {
      if (my) return send(res, 409, { ok: false, why: '이미 길드에 들어 있다 — 먼저 나오시오' });
      const gid = await get('gname:' + str(q.name, 12).trim().toLowerCase()) || str(q.gid, 20), g = gid && await get('gd:' + gid);
      if (!g) return send(res, 404, { ok: false, why: '그런 길드가 없다' });
      { const lf = await gLeftWhy(id, g.id, now); if (lf && !admRole(q.code)) return send(res, 409, { ok: false, why: lf }); }
      if (g.members.length >= gCap(g)) return send(res, 409, { ok: false, why: `길드가 가득 찼다 (${gCap(g)}명)` });
      const ru = g.rules || {}, plv = Math.max(1, Math.min(99, parseInt(q.plv, 10) || 1));
      if (ru.minLv > 1 && plv < ru.minLv && !admRole(q.code)) return send(res, 403, { ok: false, why: `이 길드는 레벨 ${ru.minLv}부터 받는다` });
      if (ru.open === false) {
        g.apply = (g.apply || []).filter(a => a.id !== id).concat({ id, at: now, lv: plv }).slice(-30);
        await put('gd:' + g.id, g); gSay(g.id, null, `${(await nickOf(id)) || id} 님이 들어오기를 청했다`, now);
        return send(res, 200, { ok: true, applied: true, name: g.name });
      }
      g.members.push(id); await put('gd:' + g.id, g); await put('gm:' + id, g.id);
      gSay(g.id, null, `${(await nickOf(id)) || id} 님이 길드에 들어왔다`, now);
      return send(res, 200, { ok: true, g: await view(g), rank: await rankOf(g), me: await mine(g) });
    }
    /* 길드 없는 사람의 가호 확인(열 분마다)은 200 — 앱 콘솔에 404 가 쌓이지 않게 (판 73) */
    if (!my) return send(res, act === 'chat' ? 200 : 404, { ok: false, none: true, why: '길드에 들어 있지 않다' });
    if (act === 'leave') {
      my.members = my.members.filter(m => m !== id); await put('gm:' + id, null); await put('gleft:' + id, { at: now, gid: my.id });
      if (!my.members.length) { await put('gd:' + my.id, null); await put('gname:' + my.name.toLowerCase(), null); await put('gdlist', ((await get('gdlist')) || []).filter(x => x !== my.id)); gChat.delete(my.id); }
      else { my.officers = (my.officers || []).filter(x => x !== id);
        if (my.owner === id) { my.owner = my.officers[0] || my.members[0]; my.officers = my.officers.filter(x => x !== my.owner); }
        await put('gd:' + my.id, my); gSay(my.id, null, `${(await nickOf(id)) || id} 님이 길드를 떠났다`, now); }
      return send(res, 200, { ok: true });
    }
    if (act === 'kick') {
      const offK = (my.officers || []).includes(id);
      if (my.owner !== id && !offK) return send(res, 403, { ok: false, why: '길드장 · 부길드장만 내보낼 수 있다' });
      const who = str(q.who, 20); if (who === id || !my.members.includes(who)) return send(res, 404, { ok: false, why: '그런 길드원이 없다' });
      if (who === my.owner || (my.owner !== id && (my.officers || []).includes(who))) return send(res, 403, { ok: false, why: '그 길드원은 내보낼 수 없다' });
      my.members = my.members.filter(m => m !== who); my.officers = (my.officers || []).filter(x => x !== who); await put('gd:' + my.id, my); await put('gm:' + who, null); await put('gleft:' + who, { at: now, gid: my.id });
      gSay(my.id, null, `${(await nickOf(who)) || who} 님을 내보냈다`, now);
      return send(res, 200, { ok: true, g: await view(my) });
    }
    if (act === 'desc') {
      if (my.owner !== id) return send(res, 403, { ok: false, why: '길드장만' });
      my.desc = censor(chatClean(str(q.desc, 60))).replace(LINK_RE, '…'); await put('gd:' + my.id, my);
      return send(res, 200, { ok: true, g: await view(my) });
    }
    if (act === 'say') {
      if (now - (gSayAt.get(id) || 0) < 1500) return send(res, 429, { ok: false, why: '너무 빠르다' });
      const t = chatClean(q.text); if (!t) return send(res, 400, { ok: false, why: '할 말이 비었다' });
      { const sw = spamWhy('g:' + id, t, now, !!admRole(q.code)); if (sw) return send(res, 429, { ok: false, why: sw }); }
      { const st = STK_RE.exec(t); if (st && !(await emoHas(id, st[1])) && !admRole(q.code)) return send(res, 403, { ok: false, why: '아직 없는 이모티콘이다' }); }
      gSayAt.set(id, now); if (gSayAt.size > 20000) gSayAt.clear();
      const x = gSay(my.id, id, t, now, (await nickOf(id)) || id);
      return send(res, 200, { ok: true, msg: x });
    }
    if (act === 'chat') return send(res, 200, { ok: true, chat: (gChat.get(my.id) || []).filter(x => x.id > (+q.after || 0)).slice(-40), pts: my.pts || 0, lv: gLvOf(my.xp || 0) });
    /* ── 판 65 ── */
    const isOff = my.owner === id || (my.officers || []).includes(id), nick = (await nickOf(id)) || id;
    const coinAdd = async n => { const c = Math.max(0, (+(await get('gc:' + id)) || 0) + n); await put('gc:' + id, c); return c; };
    const xpAdd = n => { const l0 = gLvOf(my.xp || 0); my.xp = (my.xp || 0) + n; const l1 = gLvOf(my.xp);
      if (l1 > l0) gSay(my.id, null, `길드가 ${l1}레벨이 되었다 — 길드원 자리 ${gCap(my)} · 새 가호가 열렸다`, now); };
    const raidView = r => { const top = Object.entries(r.dmg || {}).sort((a, b) => b[1] - a[1]).slice(0, 8);
      return { wk: r.wk, ends: gWeekEnd(now), hp: r.hp, max: r.max, done: r.done, mine: (r.dmg || {})[id] || 0, claimed: !!(r.claimed || {})[id], turns: GR_TURNS,
        nodes: Object.fromEntries(Object.keys(GR_NODES).map(k => { const n = r.nodes[k] || {}; return [k, { tier: GR_NODES[k][0], need: GR_NODES[k][1], w: n.w || 0, cap: n.cap || 0, by: (n.by || []).length, open: gNodeOpen(r, k), name: GR_NAME[k] }]; })),
        top: top.map(([u, d]) => ({ u, d })) }; };
    const topNick = async v => { for (const t of v.top) t.n = (await nickOf(t.u)) || t.u; return v; };
    if (act === 'rules') {
      if (!isOff) return send(res, 403, { ok: false, why: '길드장 · 부길드장만' });
      my.rules = { open: q.open !== false, minLv: Math.max(1, Math.min(99, parseInt(q.minLv, 10) || 1)), text: censor(chatClean(str(q.text, 160))).replace(new RegExp(LINK_RE.source, 'gi'), '…') };
      await put('gd:' + my.id, my); gSay(my.id, null, `길드 규칙이 바뀌었다 — ${my.rules.open ? '누구나 들어온다' : '청하면 받아 준다'} · 레벨 ${my.rules.minLv}부터`, now);
      return send(res, 200, { ok: true, g: await view(my) });
    }
    if (act === 'accept' || act === 'reject') {
      if (!isOff) return send(res, 403, { ok: false, why: '길드장 · 부길드장만' });
      const who = str(q.who, 20), a = (my.apply || []).find(x => x.id === who);
      if (!a) return send(res, 404, { ok: false, why: '그런 청이 없다' });
      my.apply = my.apply.filter(x => x.id !== who);
      if (act === 'accept') {
        if (await get('gm:' + who)) { await put('gd:' + my.id, my); return send(res, 409, { ok: false, why: '그 사람은 이미 다른 길드에 들었다', g: await view(my) }); }
        { const lf = await gLeftWhy(who, my.id, now); if (lf) { await put('gd:' + my.id, my); return send(res, 409, { ok: false, why: '그 사람은 ' + lf, g: await view(my) }); } }
        if (my.members.length >= gCap(my)) { await put('gd:' + my.id, my); return send(res, 409, { ok: false, why: '길드가 가득 찼다' }); }
        my.members.push(who); await put('gm:' + who, my.id); gSay(my.id, null, `${(await nickOf(who)) || who} 님을 받아들였다`, now);
      }
      await put('gd:' + my.id, my);
      return send(res, 200, { ok: true, g: await view(my) });
    }
    if (act === 'role') {
      if (my.owner !== id) return send(res, 403, { ok: false, why: '길드장만' });
      const who = str(q.who, 20); if (!my.members.includes(who) || who === id) return send(res, 404, { ok: false, why: '그런 길드원이 없다' });
      my.officers = (my.officers || []).filter(x => x !== who);
      if (q.role === 'officer') { if (my.officers.length >= 3) return send(res, 409, { ok: false, why: '부길드장은 셋까지' }); my.officers.push(who); }
      await put('gd:' + my.id, my); gSay(my.id, null, `${(await nickOf(who)) || who} 님 — ${q.role === 'officer' ? '부길드장이 되었다' : '길드원으로'}`, now);
      return send(res, 200, { ok: true, g: await view(my) });
    }
    if (act === 'owner') {
      if (my.owner !== id) return send(res, 403, { ok: false, why: '길드장만' });
      const who = str(q.who, 20); if (!my.members.includes(who) || who === id) return send(res, 404, { ok: false, why: '그런 길드원이 없다' });
      my.officers = (my.officers || []).filter(x => x !== who); my.owner = who; if (my.officers.length < 3) my.officers.push(id);
      await put('gd:' + my.id, my); gSay(my.id, null, `${(await nickOf(who)) || who} 님이 새 길드장이 되었다`, now);
      return send(res, 200, { ok: true, g: await view(my) });
    }
    if (act === 'checkin') {
      const d = kstDay(now); if (!my.daily || my.daily.d !== d) my.daily = { d, ids: [] };
      if (my.daily.ids.includes(id)) return send(res, 409, { ok: false, why: '오늘은 이미 얼굴을 비쳤다' });
      my.daily.ids.push(id); xpAdd(30); my.contrib = my.contrib || {}; my.contrib[id] = (my.contrib[id] || 0) + 30;
      await put('gd:' + my.id, my); const c = await coinAdd(15);
      return send(res, 200, { ok: true, coins: c, g: await view(my), me: await mine(my) });
    }
    if (act === 'donate') {
      const gold = Math.max(0, Math.min(1e7, parseInt(q.gold, 10) || 0)), dia = Math.max(0, Math.min(1e6, parseInt(q.dia, 10) || 0));
      const want = Math.floor(gold / 150) + Math.floor(dia / 15);
      if (want < 1) return send(res, 400, { ok: false, why: '골드 150 또는 다이아 15부터 길드 경험 1' });
      const d = kstDay(now); if (!my.don || my.don.d !== d) my.don = { d, by: {} };
      const cap = await donCapOf(id, q, now);
      const left = cap - (my.don.by[id] || 0);
      if (left <= 0) return send(res, 409, { ok: false, why: `오늘 기부로 쌓을 수 있는 경험(${cap})을 다 쌓았다${cap < G_DONATE_DAY ? ' — 새로 온 이는 하루 100까지 (계정 사흘 · 레벨 5부터 400)' : ''}` });
      const give = Math.min(want, left), k = give / want;
      my.don.by[id] = (my.don.by[id] || 0) + give; xpAdd(give); my.contrib = my.contrib || {}; my.contrib[id] = (my.contrib[id] || 0) + give;
      await put('gd:' + my.id, my); const c = await coinAdd(Math.floor(give / 4));
      gSay(my.id, null, `${nick} 님이 길드에 기부했다 — 경험 +${give}`, now);
      return send(res, 200, { ok: true, xp: give, spent: { gold: Math.ceil(gold * k), dia: Math.ceil(dia * k) }, coins: c, g: await view(my), me: await mine(my) });
    }
    if (act === 'raid') { if (gRaid(my, now)) await put('gd:' + my.id, my); return send(res, 200, { ok: true, raid: await topNick(raidView(my.raid)) }); }
    if (act === 'raid/start') {
      const k = str(q.node, 3); if (!GR_NODES[k]) return send(res, 400, { ok: false, why: '없는 자리' });
      if (gRaid(my, now)) await put('gd:' + my.id, my);
      const r = my.raid;
      if (!gNodeOpen(r, k)) return send(res, 409, { ok: false, why: '아직 길이 열리지 않았다 — 앞의 자리를 먼저 함락하시오' });
      if (k === 'B' ? r.done : (r.nodes[k] && r.nodes[k].cap)) return send(res, 409, { ok: false, why: '이미 함락한 자리다' });
      gRaidSess.set(id, { gid: my.id, k, at: now, wk: r.wk }); if (gRaidSess.size > 20000) gRaidSess.clear();
      return send(res, 200, { ok: true, k, hp: r.hp, max: r.max, turns: GR_TURNS });
    }
    if (act === 'raid/win' || act === 'raid/hit') {
      const se = gRaidSess.get(id);
      if (!se || se.gid !== my.id || now - se.at > 45 * 60000) return send(res, 409, { ok: false, why: '싸우는 판이 없다' });
      if (now - se.at < 3000) return send(res, 429, { ok: false, why: '너무 빨리 끝났다' });
      gRaidSess.delete(id);
      gRaid(my, now); const r = my.raid;
      if (r.wk !== se.wk) { await put('gd:' + my.id, my); return send(res, 409, { ok: false, why: '그새 한 주가 지나 지도가 바뀌었다' }); }
      let c, killed = false;
      if (act === 'raid/hit') {
        if (se.k !== 'B' || r.done) return send(res, 409, { ok: false, why: '대요괴가 없다' });
        const dmg = Math.max(0, Math.min(Math.round(r.max * .3), 30000, parseInt(q.dmg, 10) || 0));
        r.hp = Math.max(0, r.hp - dmg); r.dmg[id] = (r.dmg[id] || 0) + dmg; xpAdd(Math.min(60, Math.ceil(dmg / 200)));
        if (r.hp <= 0) { r.done = now; killed = true; xpAdd(600); gSay(my.id, null, `영지의 대요괴가 쓰러졌다! — 마지막 일격 ${nick} · 깎은 이는 모두 상을 받는다`, now); }
        await put('gd:' + my.id, my); c = await coinAdd(10);
      } else {
        if (se.k === 'B') return send(res, 409, { ok: false, why: '대요괴는 깎은 만큼 적는다' });
        const n = r.nodes[se.k] = r.nodes[se.k] || { w: 0, cap: 0, by: [] };
        if (n.cap) return send(res, 200, { ok: true, late: true, raid: await topNick(raidView(r)), coins: +(await get('gc:' + id)) || 0 });
        n.w++; if (!n.by.includes(id)) n.by.push(id);
        if (n.w >= GR_NODES[se.k][1]) { n.cap = now; xpAdd(80); gSay(my.id, null, `「${GR_NAME[se.k]}」을(를) 함락했다 — 마지막 싸움 ${nick}`, now); } else xpAdd(25);
        my.contrib = my.contrib || {}; my.contrib[id] = (my.contrib[id] || 0) + 25;
        await put('gd:' + my.id, my); c = await coinAdd(12);
      }
      return send(res, 200, { ok: true, killed, coins: c, raid: await topNick(raidView(r)), g: await view(my) });
    }
    if (act === 'raid/claim') {
      gRaid(my, now); const r = my.raid;
      if (!r.done) return send(res, 409, { ok: false, why: '아직 대요괴가 서 있다' });
      if (!(r.dmg[id] > 0)) return send(res, 409, { ok: false, why: '이번 토벌에 함께하지 않았다' });
      if (r.claimed[id]) return send(res, 409, { ok: false, why: '이미 받았다' });
      const rank = Object.entries(r.dmg).sort((a, b) => b[1] - a[1]).findIndex(x => x[0] === id);
      const add = 150 + ([80, 50, 30][rank] || 0);
      r.claimed[id] = 1; await put('gd:' + my.id, my); const c = await coinAdd(add);
      return send(res, 200, { ok: true, add, rank: rank + 1, coins: c });
    }
    if (act === 'buy') {
      const k = str(q.k, 8), price = G_SHOP[k]; if (!price) return send(res, 400, { ok: false, why: '없는 물건' });
      const have = +(await get('gc:' + id)) || 0;
      if (have < price) return send(res, 409, { ok: false, why: `길드 주화가 ${price - have} 모자라다`, coins: have });
      return send(res, 200, { ok: true, k, coins: await coinAdd(-price) });
    }
    return send(res, 404, { ok: false, why: '없는 자리' });
  }

  /* ── 백야와의 1대1 면담 ──────────────────────────────────
     관리자(퍼뜨리기 열쇠)가 아이디·닉네임으로 청한다 → 받은 이가 수락하면 방이 열린다.
     방에서는 둘만의 말, 백야의 선물(한 번에 · 폭탄처럼 쏟아지게), 게스트 초대, 나가기.
     선물은 받은 이가 한 번만 챙긴다(claim). 방은 서버 기억에만 — 서른 분 조용하면 걷힌다. */
  if (url.pathname.startsWith('/meet/') && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 4000) return send(res, 413, { ok: false, why: '너무 길다' }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const now = Date.now(), act = url.pathname.slice(6);
    meetTick(now);
    const dev = !!admRole(q.code);
    const acct = dev ? null : await tokWho(q.token);
    if (!dev && !acct) return send(res, 401, { ok: false, why: '로그인해야 한다' });
    if (act === 'invite' || act === 'list' || act === 'gift' || act === 'guest' || act === 'lvbomb') { if (!dev) return send(res, 403, { ok: false, why: '백야만 할 수 있다' }); }
    /* 레벨업 폭탄 — 아이디·닉네임을 아는 이에게. 받는 쪽은 다음 소식에 곧바로 터진다 (판 57) */
    if (act === 'lvbomb') {
      let to = str(q.to, 20).trim();
      if (!(await soulGet(to))) { const byNick = await get('nk:' + to.toLowerCase()); if (byNick) to = byNick; }
      if (!(await soulGet(to))) return send(res, 404, { ok: false, why: '그런 아이디·닉네임이 없다' });
      const n = Math.max(1, Math.min(20, parseInt(q.n, 10) || 1));
      await put('lvb:' + to, { n, at: now, by: admRole(q.code) === 'baeksa' ? '백사' : '백야' });
      alog(to, `레벨업 폭탄 +${n}`).catch(() => {});
      return send(res, 200, { ok: true, to, nick: (await nickOf(to)) || to, n });
    }
    if (act === 'invite') {
      let to = str(q.to, 20).trim();
      if (!(await soulGet(to))) { const byNick = await get('nk:' + to.toLowerCase()); if (byNick) to = byNick; }
      if (!(await soulGet(to))) return send(res, 404, { ok: false, why: '그런 아이디·닉네임이 없다' });
      const old = meetRooms.get(meetOf.get(to));
      if (old && old.state !== 'closed') return send(res, 200, { ok: true, room: meetView(old, 0) });
      const r = { id: crypto.randomBytes(6).toString('hex'), user: to, nick: (await nickOf(to)) || to, state: 'invited', ev: [], seq: 0, at: now, last: now };
      meetRooms.set(r.id, r); meetOf.set(to, r.id);
      meetEv(r, { kind: 'invite' });
      console.log('백야가 면담을 청했다:', to);
      return send(res, 200, { ok: true, room: meetView(r, 0) });
    }
    if (act === 'list') return send(res, 200, { ok: true, rooms: [...meetRooms.values()].map(r => ({ id: r.id, user: r.user, nick: r.nick, state: r.state, at: r.at })) });
    if (act === 'inbox') {
      const r = meetRooms.get(meetOf.get(acct));
      const lvb = await get('lvb:' + acct); if (lvb) await put('lvb:' + acct, null);     /* 레벨업 폭탄 — 한 번만 */
      return send(res, 200, { ok: true, room: r && r.state !== 'closed' ? meetView(r, r.seq) : null, lvb: lvb || null });
    }
    const r = meetRooms.get(str(q.id, 20));
    if (!r || (!dev && r.user !== acct)) return send(res, 404, { ok: false, why: '그 면담 방이 없다' });
    r.last = now; if (dev) r.seenD = now; else r.seenU = now;
    if (act === 'poll') return send(res, 200, { ok: true, room: meetView(r, +q.since || 0) });
    if (r.state === 'closed') return send(res, 409, { ok: false, why: '이미 닫힌 방이다' });
    if (act === 'answer') {
      if (dev || r.state !== 'invited') return send(res, 409, { ok: false, why: '대답할 것이 없다' });
      if (q.yes) { r.state = 'open'; meetEv(r, { kind: 'open' }); }
      else { r.state = 'closed'; meetEv(r, { kind: 'decline' }); meetOf.delete(r.user); }
      return send(res, 200, { ok: true, room: meetView(r, 0) });
    }
    if (r.state !== 'open' && act !== 'leave') return send(res, 409, { ok: false, why: '아직 수락하지 않았다' });
    if (act === 'say') {
      const t = chatClean(q.text); if (!t) return send(res, 400, { ok: false, why: '할 말이 비었다' });
      meetEv(r, { kind: 'say', who: dev ? 'dev' : 'user', n: dev ? '백야' : r.nick, text: t });
      return send(res, 200, { ok: true, seq: r.seq });
    }
    if (act === 'gift') {
      const g = q.pay || {};
      const pay = { gold: num(g.gold, 10000000), dia: num(g.dia, 1000000), jp: num(g.jp, 1000000),
                    cards: Array.isArray(g.cards) ? g.cards.slice(0, 8).map(c => str(c, 40)).filter(c => /^[a-z0-9_]+$/i.test(c)) : [] };
      if (!pay.gold && !pay.dia && !pay.jp && !pay.cards.length) return send(res, 400, { ok: false, why: '줄 것이 없다' });
      const bomb = !!q.bomb, n = bomb ? Math.max(5, Math.min(40, parseInt(q.n, 10) || 16)) : 1;
      meetEv(r, { kind: 'gift', gid: crypto.randomBytes(5).toString('hex'), pay, bomb, n, say: str(q.say, 80), claimed: false });
      return send(res, 200, { ok: true, seq: r.seq });
    }
    if (act === 'claim') {
      const e = r.ev.find(x => x.kind === 'gift' && x.gid === str(q.gid, 20));
      if (!e) return send(res, 404, { ok: false, why: '그런 선물이 없다' });
      if (e.claimed) return send(res, 409, { ok: false, why: '이미 받았다' });
      e.claimed = true;
      return send(res, 200, { ok: true, pay: e.pay });
    }
    if (act === 'guest') {
      const g = await guestsGet();
      if (Object.values(g).some(v => v.acct === r.user && v.state === 'ok')) return send(res, 409, { ok: false, why: '이미 게스트다' });
      const inv = await invGet(); inv[r.user] = { at: now }; await put(INV_KEY, inv);
      meetEv(r, { kind: 'guest' });
      return send(res, 200, { ok: true });
    }
    if (act === 'leave') {
      r.state = 'closed'; meetEv(r, { kind: 'leave', who: dev ? 'dev' : 'user' }); meetOf.delete(r.user);
      return send(res, 200, { ok: true });
    }
    return send(res, 400, { ok: false, why: '모르는 일' });
  }

  /* ── 멀티플레이 ── */
  if (url.pathname === '/mp/top' && req.method === 'GET') {
    await store();
    return send(res, 200, { ok: true, top: ((await get('mptop')) || []).slice(0, 50), tiers: MP_TIERS });
  }
  if (url.pathname.startsWith('/mp/') && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 12000) return send(res, 413, { ok: false, why: '너무 길다' }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const acct = await tokWho(q.token);
    if (!acct) return send(res, 401, { ok: false, why: '로그인해야 한다' });
    const now = Date.now(), act = url.pathname.slice(4);
    const prof = await mpProf(acct);
    /* 인게임 멀티 — 지금 모험의 덱·최대 체력·막을 들고 온다 */
    const me = { acct, name: (await nickOf(acct)) || acct, ttl: str(((await get('pf:' + acct)) || {}).title, 14), rp: prof.rp, deck: mpDeck(q.deck), ver: parseInt(q.ver, 10) || 0,
                 hp: Math.max(30, Math.min(999, parseInt(q.hp, 10) || 0)), lv: Math.max(1, Math.min(40, parseInt(q.lv, 10) || 1)),
                 plv: Math.max(1, Math.min(99, parseInt(q.plv, 10) || 1)) };
    { const gid = await get('gm:' + acct), g = gid && await get('gd:' + gid); if (g) { me.gid = g.id; me.gtag = g.tag; } }
    /* 대전은 레벨 2부터 (판 57) — 관리자는 매이지 않는다 */
    const plvOk = me.plv >= 2 || !!admRole(q.code);
    if (!plvOk && (act === 'queue' || act === 'room' || act === 'party')) return send(res, 403, { ok: false, why: '대전은 레벨 2부터 — 요괴를 몇 무리 더 쓰러뜨리고 오시오', lvlock: true });
    if ((prof.fleeLock || 0) > now && act === 'queue' && !admRole(q.code)) return send(res, 403, { ok: false, why: `탈주 벌칙 — 하루에 세 번 판을 버렸다. ${Math.ceil((prof.fleeLock - now) / 60000)}분 뒤에 다시 줄을 선다`, fleelock: true });
    const inf = await infOk(q);
    const profView = () => Object.assign({}, prof, { tier: mpTier(prof.rp), id: acct }, inf ? { tok: INF_TOK } : {});

    if (act === 'me') { const ss = (await get('mpseason')) || {}; return send(res, 200, { ok: true, prof: profView(), tiers: MP_TIERS, shop: MP_SHOP,
      season: { id: seasonOf(now), ends: seasonEnd(now), last: ss.last || null, hall: ((await get('mphall')) || []).slice(0, 6) } }); }
    /* 묻기 — 줄·방·판·초대를 한꺼번에. 짝 짓기도 여기서 돈다 */
    if (act === 'poll') {
      mpMatchmake(now); mpTick(now);
      const mid = mpOf.get(acct), m = mid && mpMatches.get(mid);
      if (m) m.seen[acct] = now;
      const qe = mpQueue.find(e => e.acct === acct || (e.party || []).some(x => x.acct === acct));
      const room = mpRooms.get(mpRoomOf.get(acct));
      return send(res, 200, { ok: true, prof: profView(),
        queue: qe ? { mode: qe.mode, wait: now - qe.at, n: mpQueue.filter(e => e.mode === qe.mode).length, party: !!qe.party } : null,
        room: mpRoomView(room), match: m ? mpView(m, acct, +q.since || 0) : null, inv: mpInv.get(acct) || [] });
    }
    if (act === 'queue') {
      if (mpOf.get(acct) && !mpMatches.get(mpOf.get(acct)).over) return send(res, 409, { ok: false, why: '이미 판에 있다' });
      if (!['1v1', '2v2'].includes(q.mode)) return send(res, 400, { ok: false, why: '모드가 이상하다' });
      if (me.deck.length < MP_DECK_MIN) return send(res, 400, { ok: false, why: '모험 덱이 너무 적다' });
      mpQueueRemove(acct); mpOf.delete(acct);
      mpQueue.push(Object.assign(me, { mode: q.mode, at: now }));
      mpMatchmake(now);
      return send(res, 200, { ok: true });
    }
    if (act === 'cancel') { mpQueueRemove(acct); return send(res, 200, { ok: true }); }
    if (act === 'room') {
      const cur = mpRooms.get(mpRoomOf.get(acct));
      if (q.act === 'create') {
        if (cur) { cur.members = cur.members.filter(x => x.acct !== acct); mpRoomOf.delete(acct); if (!cur.members.length || cur.owner === acct) { for (const x of cur.members) mpRoomOf.delete(x.acct); mpRooms.delete(cur.code); } }
        const code = mpCode(), mode = q.mode === '2v2' ? '2v2' : '1v1';
        const r = { code, mode, owner: acct, members: [Object.assign({}, me, { team: 'A' })], at: now };
        mpRooms.set(code, r); mpRoomOf.set(acct, code);
        return send(res, 200, { ok: true, room: mpRoomView(r) });
      }
      if (q.act === 'join') {
        const r = mpRooms.get(str(q.code, 6).toUpperCase());
        if (!r) return send(res, 404, { ok: false, why: '그런 방이 없다 — 코드를 다시 보시오' });
        if (r.members.some(x => x.acct === acct)) return send(res, 200, { ok: true, room: mpRoomView(r) });
        const cap = r.mode === '2v2' ? 4 : 2;
        if (r.members.length >= cap || r.queued) return send(res, 409, { ok: false, why: '방이 가득 찼다' });
        if (cur && cur !== r) { cur.members = cur.members.filter(x => x.acct !== acct); if (!cur.members.length) mpRooms.delete(cur.code); }
        const nA = r.members.filter(x => x.team === 'A').length, nB = r.members.filter(x => x.team === 'B').length;
        const team = r.mode === '1v1' ? (nA ? 'B' : 'A') : (nA <= nB && nA < 2 ? 'A' : 'B');
        r.members.push(Object.assign({}, me, { team })); mpRoomOf.set(acct, r.code); r.at = now;
        return send(res, 200, { ok: true, room: mpRoomView(r) });
      }
      if (!cur) return send(res, 404, { ok: false, why: '방에 있지 않다' });
      const mine = cur.members.find(x => x.acct === acct);
      if (q.deck) { mine.deck = me.deck; mine.hp = me.hp; mine.lv = me.lv; }
      if (q.act === 'deck') return send(res, 200, { ok: true, room: mpRoomView(cur) });
      if (q.act === 'leave') {
        cur.members = cur.members.filter(x => x.acct !== acct); mpRoomOf.delete(acct);
        if (cur.owner === acct || !cur.members.length) { for (const x of cur.members) mpRoomOf.delete(x.acct); mpRooms.delete(cur.code); if (cur.queued) mpQueueRemove(acct); }
        return send(res, 200, { ok: true });
      }
      if (q.act === 'team') {
        const t = q.team === 'B' ? 'B' : 'A';
        if (cur.members.filter(x => x.team === t && x !== mine).length >= (cur.mode === '2v2' ? 2 : 1)) return send(res, 409, { ok: false, why: '그 편은 가득 찼다' });
        mine.team = t; return send(res, 200, { ok: true, room: mpRoomView(cur) });
      }
      if (q.act === 'start') {
        if (cur.owner !== acct) return send(res, 403, { ok: false, why: '방장만 시작한다' });
        const A = cur.members.filter(x => x.team === 'A'), B = cur.members.filter(x => x.team === 'B');
        const need = cur.mode === '2v2' ? 2 : 1;
        if (A.length !== need || B.length !== need) return send(res, 409, { ok: false, why: cur.mode === '2v2' ? '두 편에 둘씩 있어야 한다' : '둘이 있어야 한다' });
        if (cur.members.some(x => x.deck.length < MP_DECK_MIN)) return send(res, 409, { ok: false, why: '모험 덱이 너무 적은 사람이 있다' });
        if (new Set(cur.members.map(x => x.ver)).size > 1) return send(res, 409, { ok: false, why: '판 번호가 다른 사람이 있다 — 모두 새 판으로 받으시오' });
        const m = mpStart(cur.mode, [A, B], false);
        for (const x of cur.members) mpRoomOf.delete(x.acct); mpRooms.delete(cur.code);
        return send(res, 200, { ok: true, match: m.id });
      }
      /* 파티 — 둘이 한 편으로 랭크 2대2 에 나선다 */
      if (q.act === 'queue') {
        if (cur.owner !== acct || cur.mode !== '2v2') return send(res, 403, { ok: false, why: '2대2 방의 방장만' });
        if (cur.members.length !== 2) return send(res, 409, { ok: false, why: '둘이서만 파티로 나설 수 있다' });
        if (cur.members.some(x => x.deck.length < MP_DECK_MIN)) return send(res, 409, { ok: false, why: '모험 덱이 너무 적은 사람이 있다' });
        for (const x of cur.members) mpQueueRemove(x.acct);
        mpQueue.push({ acct, mode: '2v2', rp: cur.members.reduce((a, x) => a + x.rp, 0) / 2, ver: me.ver, at: now,
                       party: cur.members.map(mpPick) });
        for (const x of cur.members) mpRoomOf.delete(x.acct); mpRooms.delete(cur.code);
        mpMatchmake(now);
        return send(res, 200, { ok: true });
      }
      return send(res, 400, { ok: false, why: '모르는 일' });
    }
    if (act === 'invite') {
      let to = str(q.to, 20).trim(); const code = mpRoomOf.get(acct);
      if (!code) return send(res, 409, { ok: false, why: '먼저 방을 만드시오' });
      /* 아이디든 닉네임이든 — 닉네임이면 아이디로 바꾼다 */
      if (!(await soulGet(to))) { const byNick = await get('nk:' + to.toLowerCase()); if (byNick) to = byNick; }
      if (!(await soulGet(to))) return send(res, 404, { ok: false, why: '그런 아이디·닉네임이 없다' });
      const l = (mpInv.get(to) || []).filter(x => x.from !== acct);
      l.push({ from: acct, fromN: me.name, code, mode: mpRooms.get(code).mode, at: now }); mpInv.set(to, l.slice(-5));
      return send(res, 200, { ok: true });
    }
    if (act === 'inbox') {
      const l = mpInv.get(acct) || [];
      if (q.drop) mpInv.set(acct, l.filter(x => x.code !== q.drop));
      return send(res, 200, { ok: true, inv: l });
    }
    /* 판 안의 일 */
    const mid = mpOf.get(acct), m = mid && mpMatches.get(mid);
    /* 대전 중의 말 — 그 판에 든 사람들에게만 (모두의 채팅에는 가지 않는다) */
    if (act === 'say') {
      if (!m || m.id !== q.id) return send(res, 404, { ok: false, why: '그 판이 없다' });
      if (now - (mpSayAt.get(acct) || 0) < 1500) return send(res, 429, { ok: false, why: '너무 빠르다' });
      const t = chatClean(String(q.text || '').slice(0, 80));
      if (!t) return send(res, 400, { ok: false, why: '할 말이 비었다' });
      { const sw = spamWhy('m:' + acct, t, now, !!admRole(q.code)); if (sw) return send(res, 429, { ok: false, why: sw }); }
      { const st = STK_RE.exec(t); if (st && !(await emoHas(acct, st[1])) && !admRole(q.code)) return send(res, 403, { ok: false, why: '아직 없는 이모티콘이다' }); }
      mpSayAt.set(acct, now); if (mpSayAt.size > 5000) mpSayAt.clear();
      mpEv(m, { kind: 'say', acct, say: t });
      return send(res, 200, { ok: true, t });
    }
    if (act === 'play' || act === 'end' || act === 'leave') {
      if (!m || m.id !== q.id) return send(res, 404, { ok: false, why: '그 판이 없다' });
      m.seen[acct] = now;
      if (act === 'leave') {
        /* 진행 중이면 항복 — 판에는 남겨 두어 결과를 보게 한다. 끝난 판이면 그제야 떠난다 */
        if (!m.over) { fleeMark(m, acct); m.units[acct].hp = 0; mpEv(m, { kind: 'gone', acct });
          if (m.turn.acct === acct) mpNext(m, now); else mpCheckOver(m); }
        else mpOf.delete(acct);
        return send(res, 200, { ok: true });
      }
      if (m.over) return send(res, 409, { ok: false, why: '끝난 판이다' });
      if (m.turn.acct !== acct) return send(res, 409, { ok: false, why: '그대 차례가 아니다' });
      if (act === 'play') {
        mpEv(m, { kind: 'play', acct, card: str(q.card, 40), up: !!q.up, target: str(q.target, 20) });
        return send(res, 200, { ok: true, seq: m.seq });
      }
      /* 차례를 마친다 — 결과를 적는다. 상대의 체력은 늘릴 수 없고, 한 편의 것은 제 것만 고친다 */
      const myTeam = mpTeamOf(m, acct);
      const units = q.units && typeof q.units === 'object' ? q.units : {};
      for (const [k, u] of Object.entries(units)) {
        const cur = m.units[k]; if (!cur || !u || typeof u !== 'object') continue;
        const foe = mpTeamOf(m, k) !== myTeam;
        if (!foe && k !== acct) continue;
        let hp = Math.max(0, Math.min(cur.maxHp, parseInt(u.hp, 10) || 0));
        if (foe && hp > cur.hp) hp = cur.hp;
        cur.hp = hp; cur.block = Math.max(0, Math.min(999, parseInt(u.block, 10) || 0)); cur.s = mpS(u.s);
      }
      m.to[acct] = 0;
      mpEv(m, { kind: 'end', acct, units: Object.fromEntries(Object.entries(m.units).map(([k, u]) => [k, mpUnitView(u)])) });
      mpNext(m, now);
      return send(res, 200, { ok: true, seq: m.seq });
    }
    /* 그림자와의 연습 — 사람이 없을 때. 하루 열 번까지 토큰 조금 */
    if (act === 'bot') {
      const day = new Date(now + 9 * 3600e3).toISOString().slice(0, 10);
      if (prof.day !== day) { prof.day = day; prof.botN = 0; }
      let tok = 0;
      if (prof.botN < MP_BOT_DAY) { prof.botN++; tok = q.win ? 6 : 2; prof.tok += tok; }
      await mpPut(acct, prof);
      return send(res, 200, { ok: true, tok, left: MP_BOT_DAY - prof.botN, prof: profView() });
    }
    /* 교환소 */
    if (act === 'shop') {
      const price = MP_SHOP[q.item];
      if (!price) return send(res, 400, { ok: false, why: '없는 물건' });
      if (!inf && prof.tok < price) return send(res, 409, { ok: false, why: `토큰이 ${price - prof.tok}개 모자란다` });
      if (!inf) { prof.tok -= price; await mpPut(acct, prof); }
      console.log('교환소:', acct, q.item);
      return send(res, 200, { ok: true, item: q.item, prof: profView() });
    }
    return send(res, 404, { ok: false, why: '없는 자리' });
  }

  /* ── 게스트 ── */
  if (url.pathname.startsWith('/guest/') && req.method === 'POST') {
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 4000) return send(res, 413, { ok: false, why: '너무 길다' }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    await store();
    const now = Date.now();

    /* 관리자 — 청한 이를 보고, 허락하고, 거두고, 부적 뿌리기를 맡긴다 */
    if (url.pathname === '/guest/admin') {
      if (!CODE) return send(res, 500, { ok: false, why: '서버에 열쇠가 없다' });
      if (!admRole(q.code)) return send(res, 403, { ok: false, why: '열쇠가 다르다' });
      const g = await guestsGet();
      const inv = await invGet();
      if (q.act === 'invite' || q.act === 'uninvite') {
        const user = str(q.user, 20).trim();
        if (q.act === 'uninvite') delete inv[user];
        else {
          if (!nameOk(user) || !(await soulGet(user))) return send(res, 404, { ok: false, why: '그런 아이디가 없다' });
          if (Object.values(g).some(v => v.acct === user && v.state === 'ok')) return send(res, 409, { ok: false, why: '이미 게스트다' });
          inv[user] = { at: Date.now() };
          console.log('게스트로 초대:', user);
        }
        await put(INV_KEY, inv);
        return send(res, 200, { ok: true, guests: guestView(g), invites: Object.keys(inv) });
      }
      const x = q.id ? Object.values(g).find(v => v.id === String(q.id)) : null;
      if (q.act && q.act !== 'list') {
        if (!x) return send(res, 404, { ok: false, why: '그런 게스트가 없다' });
        if (q.act === 'ok') x.state = 'ok';
        else if (q.act === 'no') { x.state = 'no'; x.gift = false; }
        else if (q.act === 'gift') x.gift = true;
        else if (q.act === 'nogift') x.gift = false;
        else if (q.act === 'drop') { for (const k in g) if (g[k] === x) delete g[k]; }
        else return send(res, 400, { ok: false, why: '모르는 일' });
        await guestsPut(g);
        console.log('게스트', q.act, x.name);
      }
      return send(res, 200, { ok: true, guests: guestView(g), invites: Object.keys(inv) });
    }

    /* 초대 받은 이 — 로그인 표로 알아본다 */
    if (url.pathname === '/guest/inbox' || url.pathname === '/guest/accept' || url.pathname === '/guest/decline') {
      const id = await tokWho(q.token);
      if (!id) return send(res, 401, { ok: false, why: '로그인해야 한다' });
      const inv = await invGet();
      if (url.pathname === '/guest/inbox') return send(res, 200, { ok: true, invite: !!inv[id] });
      if (!inv[id]) return send(res, 404, { ok: false, why: '받은 초대가 없다' });
      delete inv[id]; await put(INV_KEY, inv);
      if (url.pathname === '/guest/decline') { console.log('초대를 거절:', id); return send(res, 200, { ok: true }); }
      const sec = String(q.sec || '');
      if (!/^[0-9a-f]{32}$/.test(sec)) return send(res, 400, { ok: false, why: '게스트 열쇠가 이상하다' });
      const g = await guestsGet();
      const want = str(q.name, 20).trim();
      let name = guestNameOk(want) ? want : guestNameOk(id) ? id : '게스트' + crypto.randomBytes(2).toString('hex');
      if (Object.values(g).some(v => v.name === name && v !== g[sha(sec)])) name = name.slice(0, 16) + crypto.randomBytes(1).toString('hex');
      const had = g[sha(sec)];
      g[sha(sec)] = Object.assign(had || { id: crypto.randomBytes(5).toString('hex'), gift: false }, { name, state: 'ok', at: now, acct: id });
      await guestsPut(g);
      console.log('초대를 받아 게스트가 되었다:', id, '→', name);
      return send(res, 200, { ok: true, state: 'ok', name, gift: !!g[sha(sec)].gift });
    }

    /* 여기서부터는 게스트 자신 — 제 기계가 만든 열쇠로 알아본다 */
    const sec = String(q.sec || '');
    if (!/^[0-9a-f]{32}$/.test(sec)) return send(res, 400, { ok: false, why: '게스트 열쇠가 이상하다' });
    const h = sha(sec);
    const g = await guestsGet();
    let me = g[h] || null;

    /* 청한다 — 이름을 달아서 */
    if (url.pathname === '/guest/ask') {
      if (tooMany(ip)) return send(res, 429, { ok: false, why: '너무 자주 두드린다' });
      const name = str(q.name, 20).trim();
      if (!guestNameOk(name)) return send(res, 400, { ok: false, why: '이름은 2~20 글자, 한글·영문·숫자·_.- 만 (백야·관리자 따위는 못 쓴다)' });
      if (Object.values(g).some(v => v !== me && v.name === name)) return send(res, 409, { ok: false, why: '이미 있는 게스트 이름이다' });
      if (me && me.state === 'ok') { me.name = name; await guestsPut(g); return send(res, 200, { ok: true, state: me.state, name, gift: !!me.gift }); }
      if (me && me.state === 'no' && now - me.at < 10 * 60 * 1000) return send(res, 429, { ok: false, why: '거절된 지 얼마 안 되었다 — 10분 뒤에 다시 청하시오' });
      if (!me) {
        const all = Object.values(g);
        if (all.length >= 300) return send(res, 503, { ok: false, why: '게스트 자리가 가득 찼다' });
        if (all.filter(v => v.state === 'ask').length >= 50) return send(res, 503, { ok: false, why: '청한 이가 너무 많다 — 잠시 뒤에' });
        me = g[h] = { id: crypto.randomBytes(5).toString('hex'), name, state: 'ask', gift: false, at: now };
      } else { me.name = name; me.state = 'ask'; me.at = now; }
      await guestsPut(g);
      console.log('게스트가 청했다:', name);
      return send(res, 200, { ok: true, state: me.state, name, gift: false });
    }
    /* 제 처지를 묻는다 */
    if (url.pathname === '/guest/me') {
      if (!me) return send(res, 200, { ok: true, state: '', name: '', gift: false });
      return send(res, 200, { ok: true, state: me.state, name: me.name, gift: !!me.gift,
        sayIn: Math.max(0, (me.lastSay || 0) + GUEST_SAY_MS - now), chaosIn: Math.max(0, (me.lastChaos || 0) + GUEST_CHAOS_MS - now),
        giftUsed: !!(evMark(now) && me.lastGiftEv === evMark(now)) });
    }
    /* 퍼뜨린다 */
    if (url.pathname === '/guest/cast') {
      if (!me || me.state !== 'ok') return send(res, 403, { ok: false, why: '관리자의 허락이 아직 없다' });
      if (expire(now)) await keep();
      if ('notice' in q) {
        if (now - (me.lastSay || 0) < GUEST_SAY_MS) return send(res, 429, { ok: false, why: '말은 30초에 한 번' });
        const t = str(q.notice, 200).trim();
        if (!t) return send(res, 400, { ok: false, why: '할 말이 비었다' });
        live.notice = t; live.noticeAt = now; live.noticeBy = me.name;
        me.lastSay = now; me.says = (me.says || 0) + 1;
      } else if (q.chaos) {
        if (evActive(now)) return send(res, 409, { ok: false, why: '이미 다른 일이 걸려 있다 — 끝난 뒤에' });
        if (now - (me.lastChaos || 0) < GUEST_CHAOS_MS) return send(res, 429, { ok: false, why: '혼돈은 10분에 한 번' });
        await applyCast({ event: 'chaos' });
        live.notice = '혼돈을 뿌렸습니다!'; live.noticeAt = now; live.noticeBy = me.name;
        me.lastChaos = now;
      } else if (q.gift && typeof q.gift === 'object') {
        if (!me.gift) return send(res, 403, { ok: false, why: '부적 뿌리기는 관리자가 따로 허락해야 한다' });
        if (!evMark(now)) return send(res, 409, { ok: false, why: '이벤트가 걸려 있을 때만 뿌릴 수 있다' });
        if (me.lastGiftEv === evMark(now)) return send(res, 429, { ok: false, why: '이 이벤트에는 이미 뿌렸다' });
        if (live.gift && (!live.gift.until || now <= live.gift.until)) return send(res, 409, { ok: false, why: '지금 다른 선물이 걸려 있다' });
        const cards = Array.isArray(q.gift.cards) ? q.gift.cards.slice(0, 3).map(c => str(c, 40)).filter(Boolean) : [];
        if (!cards.length) return send(res, 400, { ok: false, why: '뿌릴 부적이 없다' });
        live.gift = { id: now, cards, say: str(q.gift.say, 120), by: me.name, at: now,
                      until: Math.min(now + EV_MS, evActive(now) ? live.eventUntil || now + EV_MS : live.rain.until) };
        me.lastGiftEv = evMark(now);
      } else return send(res, 400, { ok: false, why: '무엇을 할지 없다' });
      live.at = now;
      await keep(); await guestsPut(g);
      console.log('게스트가 퍼뜨렸다:', me.name, Object.keys(q).filter(k => k !== 'sec').join(','));
      return send(res, 200, { ok: true });          /* 예약 따위는 게스트에게 보이지 않는다 — 게임이 /live 로 다시 듣는다 */
    }
    return send(res, 404, { ok: false, why: '없는 자리' });
  }

  /* ── 뒷받침 — 잠긴 채로만 내어 준다 ── */
  if (url.pathname === '/backup' && req.method === 'GET') {
    if (!process.env.BACKUP_PASS) return send(res, 503, { ok: false, why: '뒷받침 열쇠가 없다' });
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
    if (tooMany(ip)) return send(res, 429, { ok: false });
    try {
      await store();
      const sealed = bkSeal(await bkCollect());
      res.writeHead(200, Object.assign({ 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, CORS));
      return res.end(sealed);
    } catch (e) { console.error('뒷받침', e.message); return send(res, 500, { ok: false }); }
  }

  /* ── 값 치른 것 확인 ───────────────────────────────────── */
  if ((url.pathname === '/pay/creem' || url.pathname === '/pay/play') && req.method === 'POST') {
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
    if (tooMany(ip)) return send(res, 429, { ok: false, why: '너무 자주 묻는다' });
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 20000) return send(res, 413, { ok: false }); }
    let q; try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }
    try {
      if (url.pathname === '/pay/creem') {
        const id = str(q.checkout_id, 80);
        if (!id) return send(res, 400, { ok: false, why: '결제 번호가 없다' });
        const c = await creemCheck(id);
        if (!c.ok) return send(res, c.code, c);
        if (!(await payClaim('creem:' + id, str(q.who, 64)))) return send(res, 409, { ok: false, why: '이미 다른 이가 받은 결제다' });
        return send(res, 200, { ok: true, item: c.item, qty: c.qty, ref: id });
      }
      /* Play — cordova-plugin-purchase 의 validator 약속대로 답한다 */
      const tr = q.transaction || {};
      const token = str(tr.purchaseToken, 400), pid = str(q.id || tr.productId, 80);
      if (!token || !pid) return send(res, 200, { ok: false, code: 6778001, message: '확인할 것이 없다' });
      const c = await playCheck(pid, token);
      if (!c.ok) return send(res, 200, { ok: false, code: 6778003, message: c.why });
      if (!(await payClaim('play:' + token, str(q.who || (q.additionalData && q.additionalData.applicationUsername), 64))))
        return send(res, 200, { ok: false, code: 6778003, message: '이미 다른 이가 받은 결제다' });
      return send(res, 200, { ok: true, data: { id: pid, latest_receipt: true, transaction: tr } });
    } catch (e) {
      console.error('결제 확인 오류', e.message);
      return send(res, 502, { ok: false, why: '결제 회사에 닿지 못했다' });
    }
  }

  /* ── 장부 ──────────────────────────────────────────────── */
  if (url.pathname.startsWith('/auth/') || url.pathname === '/pull') {
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
               req.socket.remoteAddress || '?';
    if (tooMany(ip)) return send(res, 429, { ok: false, why: '너무 자주 두드린다 — 잠시 뒤에' });

    /* 걸어 둔 것을 찾아 온다 — 표는 주소에 싣지 않는다(기록에 남는다). 옛 앱을 위해 GET 도 한동안 받는다 */
    if (url.pathname === '/pull' && req.method === 'GET') {
      const id = await tokWho(url.searchParams.get('t'));
      if (!id) return send(res, 401, { ok: false, why: '들어와 있지 않다' });
      const s = await soulGet(id);
      return send(res, 200, { ok: true, id,
        save: s && s.save ? jsonOr(s.save) : null, at: (s && +s.saved) || 0 });
    }

    if (req.method !== 'POST') return send(res, 405, { ok: false, why: 'POST 로 묻는다' });
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 400000) return send(res, 413, { ok: false, why: '너무 길다' });
    }
    let q;
    try { q = jbody(body); } catch (e) { return send(res, 400, { ok: false, why: '읽을 수 없다' }); }

    /* 막힌 기기 · 막힌 아이디는 들어오지도, 걸지도 못한다 */
    {
      const dv = DEV_RE.test(q.dev || '') ? q.dev : '';
      const who = url.pathname === '/auth/login' || url.pathname === '/auth/signup' ? '' : await tokWho(q.token);
      const bw = await banWhy(who || (url.pathname === '/auth/login' ? str(q.id, 20).trim() : ''), dv);
      if (bw) {
        if (url.pathname === '/auth/login' && dv) { const lid = str(q.id, 20).trim(); if ((await banLoad()).acct[lid]) await devLink(lid, dv); }
        return send(res, 403, { ok: false, banned: true, why: bw });
      }
      if (who && dv) { await devLink(who, dv); await umTouch(who); }
    }

    /* 걸어 둔 것을 찾아 온다 (POST) */
    if (url.pathname === '/pull') {
      const id = await tokWho(q.token);
      if (!id) return send(res, 401, { ok: false, why: '들어와 있지 않다' });
      const s = await soulGet(id);
      return send(res, 200, { ok: true, id, nick: await nickOf(id),
        save: s && s.save ? jsonOr(s.save) : null, at: (s && +s.saved) || 0 });
    }

    /* 이름을 새로 건다 — 닉네임도 함께 */
    if (url.pathname === '/auth/signup') {
      const id = str(q.id, 20).trim(), pw = String(q.pw || ''), nick = str(q.nick, 12).trim();
      const dev = !!admRole(q.code);
      if (!dev && signupTooMany(ip, q.dev, Date.now())) return send(res, 429, { ok: false, why: '계정을 너무 자주 만들었다 — 나중에 다시' });
      if (signingUp.has(id.toLowerCase())) return send(res, 409, { ok: false, why: '만드는 중이다 — 잠시 뒤에' });
      signingUp.add(id.toLowerCase()); setTimeout(() => signingUp.delete(id.toLowerCase()), 5000);
      /* 새 아이디는 영어·숫자만 (예전에 만든 한글 아이디는 그대로 들어올 수 있다) */
      if (!/^[a-zA-Z0-9]{2,20}$/.test(id)) return send(res, 400, { ok: false, why: '아이디는 영어·숫자만, 2~20 글자' });
      if (/백야|baekya|백사|baeksa|관리자|운영|admin/i.test(id) && !dev) return send(res, 400, { ok: false, why: '그 아이디는 쓸 수 없다' });
      const pwBad = pwWhy(pw, id); if (pwBad) return send(res, 400, { ok: false, why: pwBad });
      const nBad = nickWhy(nick, dev); if (nBad) return send(res, 400, { ok: false, why: nBad });
      if (await soulGet(id)) return send(res, 409, { ok: false, why: '이미 있는 아이디' });
      if (!(await nickFree(nick, id))) return send(res, 409, { ok: false, why: '이미 누가 쓰는 닉네임이다' });
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = await scrypt(pw, salt);
      await soulPut({ id, salt, hash, made: Date.now(), save: null, saved: 0 });
      await nickSet(id, nick, dev);
      await umTouch(id, Date.now()); if (q.dev) await devLink(id, q.dev);
      const tok = await tokMake(id);
      console.log('이름을 걸었다:', id);
      statAdd('signup').catch(() => {});
      return send(res, 200, { ok: true, id, nick, token: tok, save: null, at: 0 });
    }

    /* 닉네임을 정한다 · 바꾼다 */
    if (url.pathname === '/auth/nick') {
      const id = await tokWho(q.token);
      if (!id) return send(res, 401, { ok: false, why: '들어와 있지 않다' });
      const nick = str(q.nick, 12).trim(), dev = !!admRole(q.code);
      const why = await nickSet(id, nick, dev);
      if (why) return send(res, 400, { ok: false, why });
      return send(res, 200, { ok: true, id, nick });
    }
    /* 나는 누구인가 — 닉네임을 아직 안 정한 옛 계정을 알아본다 */
    if (url.pathname === '/auth/me') {
      const id = await tokWho(q.token);
      if (!id) return send(res, 401, { ok: false, why: '들어와 있지 않다' });
      const nat = +(await get('nkat:' + id)) || 0;
      return send(res, 200, { ok: true, id, nick: await nickOf(id), nickNext: nat ? nat + NICK_GAP : 0, delUntil: (await uaGet(id)).delUntil || 0 });
    }
    /* 판 87 — 공식 개발자 계정인가. 맞으면 백야의 열쇠를 건넨다 (그 기계가 관리자 · 퍼뜨리기 · 어드민 핵 · 컷씬 공방을 연다) */
    if (url.pathname === '/auth/dev') {
      const id = await tokWho(q.token);
      if (!id) return send(res, 401, { ok: false, why: '들어와 있지 않다' });
      if (!devAcct(id) || !CODE) return send(res, 403, { ok: false, why: '개발자 계정이 아니다' });
      alog(id, '공식 개발자 계정 — 열쇠를 받았다').catch(() => {});
      return send(res, 200, { ok: true, dev: true, key: CODE });
    }
    /* 내 이모티콘 팩 */
    if (url.pathname === '/auth/emo') {
      const id = await tokWho(q.token);
      if (!id) return send(res, 401, { ok: false, why: '들어와 있지 않다' });
      return send(res, 200, { ok: true, packs: EMO_FREE.concat((await get('emo:' + id)) || []) });
    }

    /* 걸어 둔 이름으로 들어온다 */
    if (url.pathname === '/auth/login') {
      const id = str(q.id, 20).trim(), pw = String(q.pw || '').slice(0, 200), now = Date.now();
      const lk = id + '|' + ip, lock = loginLocked(lk, now);   /* 아이디와 두드린 곳을 함께 — 남의 계정을 일부러 잠그지 못하게 */
      if (lock) return send(res, 429, { ok: false, why: `비밀번호를 여러 번 틀려 잠시 잠갔다 — ${lock}분 뒤에` });
      { const li = rcLocked('lip|' + ip, now, 40); if (li) return send(res, 429, { ok: false, why: `여러 아이디로 너무 많이 틀렸다 — ${li}분 뒤에` }); }   /* 판 69 — 아이디를 바꿔 가며 두드리기 */
      const s = await soulGet(id);
      /* 이름이 없을 때도 한 번 갈아 본다 — 빠르기로 있는 이름을 알아내지 못하게 */
      const salt = (s && s.salt) || '0000';
      const hash = await scrypt(pw, salt);
      if (!s || !same(hash, s.hash)) { loginMiss(lk, now); rcMiss('lip|' + ip, now); return send(res, 403, { ok: false, why: '아이디나 비밀번호가 다르다' }); }
      loginFail.delete(lk);
      if ((await uaGet(id)).gone) return send(res, 403, { ok: false, why: '아이디나 비밀번호가 다르다' });
      if (q.dev) await devLink(id, q.dev);
      await umTouch(id);
      /* 지우기를 신청해 둔 계정 — 다시 들어오면 무른다 (판 69) */
      let undel = false;
      if ((await uaGet(id)).delUntil) { await uaSet(id, { delUntil: 0 }); await put('dellist', (await delList()).filter(x => x.id !== id)); undel = true; alog(id, '계정 지우기를 물렀다 (다시 들어왔다)').catch(() => {}); }
      const tok = await tokMake(id);
      return send(res, 200, { ok: true, id, nick: await nickOf(id), token: tok, undel,
        save: s.save ? jsonOr(s.save) : null, at: +s.saved || 0 });
    }

    /* 찾기 암호 — 로그인한 사람이 정해 둔다(4~8자). 아이디·비밀번호를 잊으면 닉네임과 이것으로 들어온다 */
    if (url.pathname === '/auth/rcset') {
      const id = await tokWho(q.token);
      if (!id) return send(res, 401, { ok: false, why: '들어와 있지 않다' });
      const code = String(q.code || '');
      if (code.length < 4 || code.length > 8) return send(res, 400, { ok: false, why: '찾기 암호는 4~8자' });
      if (/^(.)\1+$/.test(code) || /^(1234|12345|123456|1234567|12345678|0000|1111|abcd|qwer|asdf)$/i.test(code)) return send(res, 400, { ok: false, why: '너무 쉬운 암호다 — 남이 맞히기 쉽다' });
      const salt = crypto.randomBytes(16).toString('hex');
      await put('rc:' + id, { salt, hash: await scrypt('rc|' + code, salt), at: Date.now() });
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/auth/rcinfo') {
      const id = await tokWho(q.token);
      if (!id) return send(res, 401, { ok: false, why: '들어와 있지 않다' });
      const r = await get('rc:' + id);
      return send(res, 200, { ok: true, set: !!r, at: r ? r.at : 0 });
    }
    /* 아이디·비밀번호 찾기 — 닉네임 + 찾기 암호가 맞으면 들어온다.
       짧은 암호라 두드리기를 세게 막는다: 닉네임마다 다섯 번(어디서든), 두드린 곳마다 열 번 — 서른 분 */
    if (url.pathname === '/auth/recover') {
      const nick = str(q.nick, 12).trim(), code = String(q.code || '').slice(0, 20), now = Date.now();
      const kN = 'rcn|' + nick.toLowerCase(), kI = 'rci|' + ip;
      const lockN = rcLocked(kN, now, 5), lockI = rcLocked(kI, now, 10);
      if (lockN || lockI) return send(res, 429, { ok: false, why: `여러 번 틀려 잠시 잠갔다 — ${Math.max(lockN, lockI)}분 뒤에` });
      /* 판 74 — 닉네임마다 하루 열다섯 번까지 (장부에 적어 두므로 서버가 다시 서도 · 남의 키를 잔뜩 넣어도 풀리지 않는다) */
      const rDay = new Date(now + 9 * 3600000).toISOString().slice(0, 10), rKey = 'rcf:' + nick.toLowerCase();
      const rf = nick ? ((await get(rKey)) || {}) : {};
      if (rf.d === rDay && rf.n >= 15) return send(res, 429, { ok: false, why: '이 닉네임은 오늘 너무 많이 틀렸다 — 내일 다시' });
      const id = nick ? await get('nk:' + nick.toLowerCase()) : '';
      const r = id ? await get('rc:' + id) : null;
      const hash = await scrypt('rc|' + code, (r && r.salt) || '0000');   /* 없어도 한 번 갈아 본다 — 빠르기로 알아내지 못하게 */
      if (!id || !r || !same(hash, r.hash)) { rcMiss(kN, now); rcMiss(kI, now); if (nick) await put(rKey, { d: rDay, n: (rf.d === rDay ? rf.n || 0 : 0) + 1 }); return send(res, 403, { ok: false, why: '닉네임이나 찾기 암호가 다르다 (찾기 암호를 정해 둔 계정만 찾을 수 있다)' }); }
      { const bw = await banWhy(id, DEV_RE.test(q.dev || '') ? q.dev : ''); if (bw) return send(res, 403, { ok: false, banned: true, why: bw }); }
      RC_FAIL.delete(kN);
      const s0 = await soulGet(id);
      if (!s0) return send(res, 404, { ok: false, why: '계정을 찾지 못했다' });
      if (q.dev) await devLink(id, q.dev);
      await umTouch(id);
      const tok = await tokMake(id);
      alog(id, '찾기 암호로 들어왔다').catch(() => {});
      return send(res, 200, { ok: true, recovered: true, id, nick: await nickOf(id), token: tok, save: s0.save ? jsonOr(s0.save) : null, at: +s0.saved || 0 });
    }
    /* 새 비밀번호 — 들어와 있는 사람이 바꾼다 (찾기로 들어온 뒤에도) */
    if (url.pathname === '/auth/pwnew') {
      const id = await tokWho(q.token);
      if (!id) return send(res, 401, { ok: false, why: '들어와 있지 않다' });
      const pw = String(q.pw || '');
      const bad = pwWhy(pw, id); if (bad) return send(res, 400, { ok: false, why: bad });
      const s0 = await soulGet(id); if (!s0) return send(res, 404, { ok: false, why: '없는 아이디' });
      s0.salt = crypto.randomBytes(16).toString('hex'); s0.hash = await scrypt(pw, s0.salt);
      await soulPut(s0);
      await uaSet(id, { pwAt: Date.now() });              /* 판 69 — 다른 기기에 남은 표는 이제 듣지 않는다 */
      const tok = await tokMake(id);
      alog(id, '비밀번호를 바꿨다').catch(() => {});
      return send(res, 200, { ok: true, token: tok });
    }

    /* 계정 지우기 — 비밀번호를 한 번 더 · 이레 뒤에 지운다 (판 69) */
    if (url.pathname === '/auth/delete') {
      const id = await tokWho(q.token);
      if (!id) return send(res, 401, { ok: false, why: '들어와 있지 않다' });
      const s0 = await soulGet(id); if (!s0) return send(res, 404, { ok: false, why: '없는 아이디' });
      const now = Date.now();
      { const lk = 'del|' + id; const lock = loginLocked(lk, now); if (lock) return send(res, 429, { ok: false, why: `여러 번 틀려 잠시 잠갔다 — ${lock}분 뒤에` });
        if (!same(await scrypt(String(q.pw || '').slice(0, 200), s0.salt), s0.hash)) { loginMiss(lk, now); return send(res, 403, { ok: false, why: '비밀번호가 다르다' }); } }
      const until = now + DEL_WAIT;
      await uaSet(id, { delUntil: until });
      await put('dellist', (await delList()).filter(x => x.id !== id).concat({ id, at: now }).slice(-5000));
      alog(id, '계정 지우기를 신청했다 (이레 뒤)').catch(() => {});
      return send(res, 200, { ok: true, until });
    }
    if (url.pathname === '/auth/undelete') {
      const id = await tokWho(q.token);
      if (!id) return send(res, 401, { ok: false, why: '들어와 있지 않다' });
      await uaSet(id, { delUntil: 0 });
      await put('dellist', (await delList()).filter(x => x.id !== id));
      alog(id, '계정 지우기를 물렀다').catch(() => {});
      return send(res, 200, { ok: true });
    }
    /* 걸어 둔다 */
    if (url.pathname === '/auth/push') {
      const id = await tokWho(q.token);
      if (!id) return send(res, 401, { ok: false, why: '들어와 있지 않다' });
      if (!q.save || typeof q.save !== 'object')
        return send(res, 400, { ok: false, why: '걸 것이 없다' });
      const s = await soulGet(id);
      if (!s) return send(res, 401, { ok: false, why: '없는 아이디' });
      /* 판 89 — 초기화된 계정: 초기화 표(_wipe)를 모르는 기계가 옛 기록을 되올리지 못하게 막는다 */
      { const cur = s.save ? jsonOr(s.save) : null, w = (cur && +cur._wipe) || 0;
        if (w && +q.save._wipe !== w) return send(res, 409, { ok: false, wiped: true, why: '이 계정은 초기화되었다 — 서버의 것을 받아 온다' }); }
      const at = Date.now();
      s.save = JSON.stringify(q.save); s.saved = at;
      await soulPut(s);
      return send(res, 200, { ok: true, at });
    }
    return send(res, 404, { ok: false, why: '없는 자리' });
  }

  send(res, 404, { ok: false, why: '없는 자리' });
}

/* 판 69 — 느린 연결이 자리를 붙잡지 못하게 */
server.headersTimeout = 20000;
server.requestTimeout = 30000;
server.keepAliveTimeout = 65000;
server.listen(PORT, () => console.log('한 하늘이 섰다 · 문 ' + PORT));
/* 판 69 — 놓친 약속 · 잡지 못한 오류는 적고 계속 선다 */
process.on('unhandledRejection', e => console.error('놓친 약속', e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e));
process.on('uncaughtException', e => console.error('잡지 못한 오류', e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e));
/* 판 69 — 배포로 내려갈 때(SIGTERM) 소식 · 오류 묶음을 적어 두고 문을 닫는다 */
let _closing = false;
async function shutdown(sig) {
  if (_closing) return; _closing = true;
  console.log(sig + ' — 적어 두고 내려간다');
  const t = setTimeout(() => process.exit(0), 8000); t.unref();
  try { await keep(); } catch (e) {}
  try { if (errs) await put('errs', errs); } catch (e) {}
  server.close(() => process.exit(0));
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
