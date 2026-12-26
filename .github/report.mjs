// Сравнивает свежую проверку каналов с прошлыми и решает, о чём написать хозяину.
//   node report.mjs results.json status.json message.md
// Сервер GitHub стоит в другой стране, и часть каналов оттуда не видна всегда. Поэтому канал
// считается сломанным, только если раньше он отсюда открывался, а потом не открылся два раза подряд.
import fs from 'node:fs';

const [, , resultsFile, statusFile, messageFile] = process.argv;
const results = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
const before = fs.existsSync(statusFile) ? JSON.parse(fs.readFileSync(statusFile, 'utf8')) : {};
const LIMIT = 2;

const channels = new Map();
for (const r of results) channels.set(r.name, (channels.get(r.name) || false) || r.ok);

const after = {}, broken = [], hidden = [];
let news = false;
for (const [name, ok] of channels) {
  const old = before[name] || { seen: false, failed: 0 };
  const failed = ok ? 0 : old.failed + 1;
  after[name] = { seen: old.seen || ok, failed };
  if (!after[name].seen) hidden.push(name);
  else if (failed >= LIMIT) broken.push(name);
  if (old.seen && (failed === LIMIT || (ok && old.failed >= LIMIT))) news = true;
}
// Everything at once means trouble here, not with the channels: do not raise the alarm or remember it.
const alive = [...channels.values()].filter(Boolean).length;
if (alive < channels.size / 2) {
  console.log(`Открылось только ${alive} из ${channels.size}: похоже на сбой самой проверки, пропускаю`);
  process.exit(0);
}
fs.writeFileSync(statusFile, JSON.stringify(after, null, 1));
const text = broken.length
  ? `Не открываются каналы: **${broken.join(', ')}**.\n\nПроверены два раза подряд, все адреса. Поправить можно в файле channels.m3u.`
  : 'Все каналы снова открываются.';
if (news) fs.writeFileSync(messageFile, text + '\n');
console.log(`Работает ${alive} из ${channels.size}. Сломаны: ${broken.join(', ') || 'нет'}. Отсюда не видны: ${hidden.join(', ') || 'нет'}. Писать: ${news ? 'да' : 'нет'}`);
