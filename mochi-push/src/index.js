// Serveur de notifications de Mochi : garde les rappels à venir et envoie la notification à l'heure.
import { DurableObject } from 'cloudflare:workers';
import { generateVapid, sendPush } from './webpush.js';

const ALLOWED = ['https://ishakaanli2-creator.github.io', 'http://localhost:8765'];
const SUBJECT = 'https://ishakaanli2-creator.github.io/reperes-nutrition/mochi/';

function cors(req) {
  const o = req.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': ALLOWED.includes(o) ? o : ALLOWED[0],
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(req) });
    if (new URL(req.url).pathname === '/stt' && req.method === 'POST') {
      const res = await stt(req, env);
      const h = new Headers(res.headers);
      for (const [k, v] of Object.entries(cors(req))) h.set(k, v);
      return new Response(res.body, { status: res.status, headers: h });
    }
    const stub = env.SCHED.get(env.SCHED.idFromName('main'));
    const res = await stub.fetch(req);
    const h = new Headers(res.headers);
    for (const [k, v] of Object.entries(cors(req))) h.set(k, v);
    return new Response(res.body, { status: res.status, headers: h });
  },
};

function toB64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
// Transcription de la voix (Workers AI, modèle Whisper) pour l'ajout vocal de Mochi.
async function stt(req, env) {
  const buf = new Uint8Array(await req.arrayBuffer());
  if (!buf.length || buf.length > 5e6) return json({ error: 'audio' }, 400);
  if (env.MOCK_STT) return json({ text: env.MOCK_STT, bytes: buf.length, type: req.headers.get('Content-Type') });
  if (!env.AI) return json({ error: 'ia indisponible' }, 501);
  try {
    const r = await env.AI.run('@cf/openai/whisper-large-v3-turbo', { audio: toB64(buf), language: 'fr', task: 'transcribe', vad_filter: true });
    return json({ text: String((r && r.text) || '').trim() });
  } catch (e) {
    try {
      const r = await env.AI.run('@cf/openai/whisper', { audio: [...buf] });
      return json({ text: String((r && r.text) || '').trim() });
    } catch (e2) {
      return json({ error: String((e2 && e2.message) || e2) }, 502);
    }
  }
}

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json' } });
const str = (v, n) => String(v == null ? '' : v).slice(0, n);

export class Scheduler extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, sub TEXT NOT NULL, updated INTEGER);
      CREATE TABLE IF NOT EXISTS items(device TEXT NOT NULL, k TEXT NOT NULL, at INTEGER NOT NULL, title TEXT, body TEXT, tries INTEGER DEFAULT 0, PRIMARY KEY(device, k));
      CREATE INDEX IF NOT EXISTS items_at ON items(at);
      CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);`);
  }

  async vapid() {
    const r = this.sql.exec("SELECT v FROM kv WHERE k='vapid'").toArray();
    if (r.length) return JSON.parse(r[0].v);
    const v = await generateVapid();
    this.sql.exec("INSERT OR REPLACE INTO kv(k, v) VALUES('vapid', ?)", JSON.stringify(v));
    return v;
  }

  async fetch(req) {
    const url = new URL(req.url);
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    try {
      if (req.method === 'GET' && url.pathname === '/vapid') return json({ publicKey: (await this.vapid()).publicKey });
      if (req.method === 'GET' && url.pathname === '/health') {
        const d = this.sql.exec('SELECT COUNT(*) AS n FROM devices').one().n;
        const i = this.sql.exec('SELECT COUNT(*) AS n FROM items').one().n;
        return json({ ok: true, devices: d, items: i });
      }
      if (req.method !== 'POST') return json({ error: 'introuvable' }, 404);
      const body = await req.json();
      const id = String(body.id || '');
      if (!/^[a-z0-9-]{16,64}$/i.test(id)) return json({ error: 'id' }, 400);

      if (url.pathname === '/sync') {
        const sub = body.sub;
        if (!sub || typeof sub.endpoint !== 'string' || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return json({ error: 'abonnement' }, 400);
        if (!/^https:\/\//.test(sub.endpoint) && !(local && /^http:\/\/(localhost|127\.0\.0\.1)/.test(sub.endpoint))) return json({ error: 'adresse' }, 400);
        const now = Date.now();
        const items = (Array.isArray(body.items) ? body.items : []).slice(0, 600)
          .filter((x) => x && Number.isFinite(+x.at) && +x.at > now - 60000 && +x.at < now + 400 * 864e5);
        const subTxt = JSON.stringify({ endpoint: sub.endpoint, keys: { p256dh: str(sub.keys.p256dh, 200), auth: str(sub.keys.auth, 100) } });
        this.ctx.storage.transactionSync(() => {
          this.sql.exec('INSERT OR REPLACE INTO devices(id, sub, updated) VALUES(?, ?, ?)', id, subTxt, now);
          this.sql.exec('DELETE FROM items WHERE device = ?', id);
          for (const x of items) {
            this.sql.exec('INSERT OR REPLACE INTO items(device, k, at, title, body, tries) VALUES(?, ?, ?, ?, ?, 0)',
              id, str(x.k, 80), Math.round(+x.at), str(x.title, 120), str(x.body, 240));
          }
        });
        await this.reschedule();
        return json({ ok: true, count: items.length });
      }
      if (url.pathname === '/test') {
        const d = this.sql.exec('SELECT sub FROM devices WHERE id = ?', id).toArray()[0];
        if (!d) return json({ error: 'appareil inconnu' }, 404);
        const r = await this.push(id, JSON.parse(d.sub), { title: 'Mochi', body: "Les notifications marchent ! Je te préviendrai à l'heure.", tag: 'mochi-test' });
        return json({ ok: r.ok, status: r.status });
      }
      if (url.pathname === '/unsub') {
        this.sql.exec('DELETE FROM items WHERE device = ?', id);
        this.sql.exec('DELETE FROM devices WHERE id = ?', id);
        await this.reschedule();
        return json({ ok: true });
      }
      return json({ error: 'introuvable' }, 404);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 500);
    }
  }

  async push(id, sub, msg) {
    const res = await sendPush(sub, JSON.stringify(msg), await this.vapid(), SUBJECT);
    if (res.status === 404 || res.status === 410) {
      this.sql.exec('DELETE FROM items WHERE device = ?', id);
      this.sql.exec('DELETE FROM devices WHERE id = ?', id);
    }
    return res;
  }

  async reschedule() {
    const r = this.sql.exec('SELECT MIN(at) AS m FROM items').one();
    if (r && r.m != null) await this.ctx.storage.setAlarm(Math.max(r.m, Date.now() + 300));
    else await this.ctx.storage.deleteAlarm();
  }

  async alarm() {
    const due = this.sql.exec(`SELECT items.device AS device, items.k AS k, items.at AS at, items.title AS title, items.body AS body, items.tries AS tries, devices.sub AS sub
      FROM items JOIN devices ON devices.id = items.device WHERE items.at <= ? ORDER BY items.at LIMIT 200`, Date.now() + 1500).toArray();
    this.sql.exec('DELETE FROM items WHERE device NOT IN (SELECT id FROM devices)');
    for (const d of due) {
      this.sql.exec('DELETE FROM items WHERE device = ? AND k = ?', d.device, d.k);
      if (Date.now() - d.at > 6 * 3600e3) continue;
      let ok = false;
      try {
        const r = await this.push(d.device, JSON.parse(d.sub), { title: d.title, body: d.body, tag: d.k });
        ok = r.ok || r.status === 404 || r.status === 410 || (r.status >= 400 && r.status < 500 && r.status !== 429);
      } catch (e) { ok = false; }
      if (!ok && d.tries < 3) {
        this.sql.exec('INSERT OR REPLACE INTO items(device, k, at, title, body, tries) VALUES(?, ?, ?, ?, ?, ?)',
          d.device, d.k, Date.now() + 60000, d.title, d.body, d.tries + 1);
      }
    }
    await this.reschedule();
  }
}
