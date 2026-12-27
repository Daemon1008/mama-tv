#!/usr/bin/env node
// Проверка списка каналов: загружает у каждого адреса настоящий кусок видео.
//   node tools/check.mjs server/channels.m3u            проверить список
//   node tools/check.mjs server/channels.m3u --suggest  и найти замену мёртвым адресам в iptv-org
//   ... --json out.json                                 сохранить подробный результат
import fs from 'node:fs';

const args = process.argv.slice(2);
const input = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--json');
const jsonOut = args.includes('--json') ? args[args.indexOf('--json') + 1] : null;
if (!input) { console.error('Укажи файл списка: node tools/check.mjs server/channels.m3u'); process.exit(2); }

const UA = 'Mozilla/5.0 (Linux; Android 11; TV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const PARALLEL = 24, SAMPLE = 700_000, TOTAL_MS = 24_000;

export function parse(text) {
  const out = []; let cur = null, opt = {};
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    if (l.startsWith('#EXTINF')) {
      opt = {};
      const attr = k => (l.match(new RegExp(k + '="([^"]*)"')) || [])[1] || '';
      cur = { id: attr('tvg-id'), logo: attr('tvg-logo'), group: attr('group-title'),
        name: l.replace(/^#EXTINF:[^,"]*(?:"[^"]*"[^,"]*)*,/, '').trim(), ua: attr('http-user-agent'), ref: attr('http-referrer'), web: attr('web') };
    } else if (l.startsWith('#EXTVLCOPT') && cur) {
      const m = l.match(/http-(user-agent|referrer)=(.*)/);
      if (m) opt[m[1] === 'referrer' ? 'ref' : 'ua'] = m[2].trim();
    } else if (l && !l.startsWith('#') && cur) {
      // #EXTVLCOPT belongs to the next address only, attributes of #EXTINF to all of them.
      out.push({ ...cur, ua: opt.ua || cur.ua, ref: opt.ref || cur.ref, url: l }); opt = {};
    }
  }
  return out;
}

async function get(url, c, { ms = 8000, max = 400_000, binary = false } = {}) {
  const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), ms);
  const headers = { 'User-Agent': c.ua || UA }; if (c.ref) headers.Referer = c.ref;
  try {
    const t0 = Date.now(); const r = await fetch(url, { headers, signal: ac.signal });
    if (!r.ok) { ac.abort(); return { err: 'http ' + r.status }; }
    const chunks = []; let n = 0, first = 0, head = 0;
    for await (const v of r.body) { if (!first) { first = Date.now(); head = v.length; } chunks.push(v); n += v.length; if (n >= max) break; }
    const buf = Buffer.concat(chunks);
    return { url: r.url || url, body: binary ? buf : buf.toString('utf8'), n, dt: Math.max(1, Date.now() - t0),
      mbps: (n - head) * 8 / Math.max(1, Date.now() - first) / 1000,
      type: r.headers.get('content-type') || '', len: +r.headers.get('content-length') || n };
  } catch (e) { return { err: e.name === 'AbortError' ? 'timeout' : (e.cause?.code || e.message) }; }
  finally { clearTimeout(timer); ac.abort(); }
}

const TS_TYPES = { 0x01: 'mpeg1v', 0x02: 'mpeg2v', 0x03: 'mp2', 0x04: 'mp2', 0x0f: 'aac', 0x11: 'aac', 0x1b: 'h264', 0x24: 'hevc', 0x81: 'ac3', 0x87: 'eac3' };
function codecs(b) {
  let at = 0; while (at < 1000 && !(b[at] === 0x47 && b[at + 188] === 0x47)) at++;
  if (at === 1000) return [...new Set((b.toString('latin1', 0, 200_000).match(/avc1|hvc1|hev1|mp4a|ac-3|ec-3/g) || []))].join('+');
  let pmt = -1;
  for (let p = at; p + 188 <= b.length; p += 188) {
    if (b[p] !== 0x47 || !(b[p + 1] & 0x40)) continue;
    const pid = ((b[p + 1] & 0x1f) << 8) | b[p + 2];
    let q = p + 4; if (b[p + 3] & 0x20) q += 1 + b[q];
    if (pid === 0) { q += 1 + b[q]; pmt = ((b[q + 10] & 0x1f) << 8) | b[q + 11]; }
    else if (pid === pmt) {
      q += 1 + b[q]; const end = Math.min(q + 3 + (((b[q + 1] & 0x0f) << 8) | b[q + 2]) - 4, p + 188);
      let e = q + 12 + (((b[q + 10] & 0x0f) << 8) | b[q + 11]); const found = [];
      while (e + 5 <= end) { if (TS_TYPES[b[e]]) found.push(TS_TYPES[b[e]]); e += 5 + (((b[e + 3] & 0x0f) << 8) | b[e + 4]); }
      return [...new Set(found)].join('+');
    }
  }
  return '';
}

async function probe(c, sample = SAMPLE) {
  if (!/^https?:/.test(c.url)) return { ok: false, why: 'не http-адрес' };
  let r = await get(c.url, c); if (r.err) return { ok: false, why: r.err };
  // A page of the broadcaster's site: it is enough that the player is still in its place.
  if (c.web) return r.body.includes(c.web.replace(/^[#.]/, '')) ? { ok: true, kind: 'страница' } : { ok: false, why: 'на странице нет плеера' };
  if (r.body.includes('<MPD')) return { ok: true, kind: 'dash' };
  if (!r.body.includes('#EXTINF') && !r.body.includes('#EXT-X-STREAM-INF'))
    return r.n > 200_000 && !/html|text/.test(r.type) ? { ok: true, kind: 'ts', speed: r.n * 8 / r.dt / 1000 } : { ok: false, why: 'это не видео' };
  let res = '';
  if (r.body.includes('#EXT-X-STREAM-INF')) {
    const L = r.body.split(/\r?\n/), v = [];
    L.forEach((l, i) => { if (!l.startsWith('#EXT-X-STREAM-INF')) return;
      const u = L.slice(i + 1).find(x => x && !x.startsWith('#'));
      if (u) v.push({ u: u.trim(), bw: +(l.match(/[:,]BANDWIDTH=(\d+)/) || [])[1] || 0, res: (l.match(/RESOLUTION=(\d+x\d+)/) || [])[1] || '' }); });
    if (!v.length) return { ok: false, why: 'пустой плейлист' };
    v.sort((a, b) => b.bw - a.bw); res = v[0].res;
    r = await get(new URL(v[0].u, r.url).href, c); if (r.err) return { ok: false, why: r.err };
  }
  const segs = []; let d = 0;
  for (const l of r.body.split(/\r?\n/)) { const m = l.match(/^#EXTINF:([\d.]+)/); if (m) d = +m[1]; else if (l && !l.startsWith('#')) segs.push({ u: l.trim(), d }); }
  if (!segs.length) return { ok: false, why: 'нет видео в плейлисте' };
  if (/METHOD=SAMPLE-AES/.test(r.body)) return { ok: false, why: 'DRM' };
  const s = segs.at(-1), g = await get(new URL(s.u, r.url).href, c, { ms: 10_000, max: sample, binary: true });
  if (g.err) return { ok: false, why: 'видео: ' + g.err };
  if (g.n < 5000) return { ok: false, why: 'пустое видео' };
  return { ok: true, kind: 'hls', res, speed: g.mbps || g.n * 8 / g.dt / 1000, rate: s.d ? g.len * 8 / s.d / 1e6 : 0,
    codecs: /METHOD=AES-128/.test(r.body) ? 'aes' : codecs(g.body), vod: r.body.includes('#EXT-X-ENDLIST') };
}

const slow = x => x.ok && x.rate > 0 && x.speed < x.rate * 1.3;

export async function checkAll(list) {
  const out = await pass(list, PARALLEL, SAMPLE);
  // A small sample taken among many others says little about speed, and a busy network fakes timeouts:
  // measure the doubtful ones again, a few at a time and on a bigger piece.
  const again = out.map((x, i) => i).filter(i => slow(out[i]) || /timeout/i.test(out[i].why || ''));
  const second = await pass(again.map(i => list[i]), 6, 4_000_000);
  again.forEach((i, k) => { if (second[k].ok) out[i] = second[k]; });
  return out;
}

async function pass(list, parallel, sample) {
  const out = new Array(list.length); let next = 0;
  await Promise.all(Array.from({ length: parallel }, async () => {
    while (next < list.length) { const i = next++;
      out[i] = { ...list[i], ...await Promise.race([probe(list[i], sample), new Promise(r => setTimeout(() => r({ ok: false, why: 'timeout' }), TOTAL_MS))]) }; }
  }));
  return out;
}

const describe = x => x.ok
  ? `OK    ${x.name} · ${x.res || x.kind} · ${(x.speed || 0).toFixed(1)} из ${(x.rate || 0).toFixed(1)} Мбит/с · ${x.codecs || '?'}${slow(x) ? ' · МЕДЛЕННО' : ''}`
  : `НЕТ   ${x.name} · ${x.why}`;

const results = await checkAll(parse(fs.readFileSync(input, 'utf8')));
for (const x of results) console.log(describe(x) + `\n        ${x.url}`);
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(results, null, 1));
const byName = Map.groupBy(results, x => x.name.toLowerCase());
const dead = [...byName.values()].filter(v => !v.some(x => x.ok));
console.log(`\nАдресов живых: ${results.filter(x => x.ok).length} из ${results.length}. Каналов: ${byName.size}, полностью не работают: ${dead.length}${dead.length ? ' — ' + dead.map(v => v[0].name).join(', ') : ''}`);

if (args.includes('--suggest')) {
  const broken = new Set(results.filter(x => !x.ok && x.id).map(x => x.id.split('@')[0]));
  const known = new Set(results.map(x => x.url));
  if (broken.size) {
    const r = await fetch('https://iptv-org.github.io/iptv/index.m3u');
    const cand = parse(await r.text()).filter(x => broken.has(x.id.split('@')[0]) && !known.has(x.url));
    const live = (await checkAll(cand)).filter(x => x.ok);
    console.log(`\nНовые живые адреса в iptv-org для сломанных каналов: ${live.length}`);
    for (const x of live) console.log(describe(x) + `\n        ${x.url}`);
  }
}
process.exit(0);
