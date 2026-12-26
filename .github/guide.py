#!/usr/bin/env python3
"""Программа передач для Мамино ТВ.

    python3 guide.py channels.m3u guide.json [скачанный файл .gz]

Берёт большую открытую программу (EPGX.net) и оставляет в ней только каналы из списка.
Какой канал искать, написано в списке: #EXTINF:-1 ... guide="rossia1",Россия 1
Время хранится в минутах от 1970 года по Гринвичу, телевизор сам показывает его по-местному.
"""
import datetime, gzip, io, json, re, sys, time, urllib.request
import xml.etree.ElementTree as xml

SOURCE = 'https://iptvx.one/EPG_LITE'
BEFORE, AFTER = 4 * 60, 48 * 60  # minutes kept around the present moment


def wanted(m3u):
    """id in the guide -> channels of the list"""
    out = {}
    for line in m3u.splitlines():
        found = re.search(r'\bguide="([^"]+)"', line) if line.startswith('#EXTINF') else None
        if found:
            name = re.sub(r'"[^"]*"', '', line).split(',', 1)[1].strip().lower()
            out.setdefault(found[1], []).append(name)
    return out


def minutes(stamp):
    m = re.match(r'(\d{12})\d\d ?([+-])?(\d\d)?(\d\d)?', stamp)
    at = datetime.datetime.strptime(m[1], '%Y%m%d%H%M').replace(tzinfo=datetime.timezone.utc)
    shift = int(m[3]) * 60 + int(m[4]) if m[2] else 0
    return int(at.timestamp()) // 60 - (shift if m[2] == '+' else -shift)


def clean(title):
    title = re.sub(r'^[^\w«"(]+', '', title.strip())           # marks such as "live"
    series = re.match(r'(т/с|м/с|д/с)\s', title)
    title = re.sub(r'^(т/с|х/ф|м/ф|м/с|д/ф|д/с)\s+', '', title)
    title = title.split('┊')[0].strip()                        # episode numbers
    if series:
        title = re.sub(r'\s*\([^()]*\)$', '', title)           # episode names
    return title.strip(' .,') or 'Передача'


def build(stream, want, now):
    shows = {}
    for _, item in xml.iterparse(stream):
        if item.tag == 'programme':
            channel = item.get('channel')
            if channel in want:
                start = minutes(item.get('start'))
                stop = minutes(item.get('stop')) if item.get('stop') else start + 60
                if stop > now - BEFORE and start < now + AFTER:
                    shows.setdefault(channel, []).append((start, stop, clean(item.findtext('title') or '')))
        if item.tag in ('programme', 'channel'):
            item.clear()
    out = {}
    for channel, rows in shows.items():
        rows.sort()
        line = []
        for i, (start, stop, title) in enumerate(rows):
            if line and line[-1][1] == title:
                pass                                           # episodes in a row are one show
            else:
                line.append([start, title])
            following = rows[i + 1][0] if i + 1 < len(rows) else None
            if following is None or following - stop > 5:
                line.append([stop, ''])                        # nothing is known after this
        for name in want[channel]:
            out[name] = line
    return out


def main():
    want = wanted(open(sys.argv[1], encoding='utf-8').read())
    if len(sys.argv) > 3:
        packed = open(sys.argv[3], 'rb').read()
    else:
        ask = urllib.request.Request(SOURCE, headers={'User-Agent': 'Mozilla/5.0', 'Accept-Encoding': 'identity'})
        packed = urllib.request.urlopen(ask, timeout=120).read()
    now = int(time.time()) // 60
    channels = build(gzip.open(io.BytesIO(packed)), want, now)
    covered = [n for n, rows in channels.items() if any(a <= now for a, _ in rows)]
    everyone = [n for names in want.values() for n in names]
    print(f'Каналов с программой: {len(covered)} из {len(everyone)}')
    print('Без программы:', ', '.join(sorted(set(everyone) - set(covered))) or 'нет')
    if not covered or len(covered) < len(everyone) / 2:
        sys.exit('Источник отдал слишком мало, старая программа остаётся')
    with open(sys.argv[2], 'w', encoding='utf-8') as f:
        json.dump({'made': now, 'channels': channels}, f, ensure_ascii=False, separators=(',', ':'))


if __name__ == '__main__':
    main()
