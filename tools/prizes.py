"""到財政部稅務入口網抓統一發票中獎號碼，寫進 prizes.js。只用 Python 內建功能。
用法：python3 tools/prizes.py          抓還沒有的最新幾期
     python3 tools/prizes.py --check  重抓最新一期，和現有的比對"""
import json, re, sys, time, urllib.request, datetime as dt, html, pathlib

F = pathlib.Path(__file__).resolve().parent.parent / 'prizes.js'
URL = 'https://www.etax.nat.gov.tw/etw-main/ETW183W2_%s/'
NOW = dt.datetime.now(dt.timezone(dt.timedelta(hours=8)))


def parse(page, key):
    """把網頁文字變成獎號；有任何一項對不上就丟出錯誤，寧可不更新也不寫錯。"""
    t = re.sub(r'<(script|style)\b.*?</\1>', ' ', page, flags=re.S | re.I)
    t = re.sub(r'\s+', ' ', html.unescape(re.sub(r'<[^>]+>', ' ', t)))
    y, m = int(key[:4]) - 1911, int(key[5:])
    if not re.search(rf'{y}\s*年\s*{m:02d}\s*[~～\-]\s*{m + 1:02d}\s*月', t):
        raise ValueError('網頁上的期別不對')
    one = lambda n: re.search(rf'(?<!別){n}\s*(?:{n}\s*)?(\d{{8}})(?!\d)', t)
    s, g = re.search(r'特別獎\s*(\d{8})(?!\d)', t), one('特獎')
    h = re.search(r'頭獎\s*((?:\d{8}\s*){1,10})(?!\d)', t)
    d = re.search(r'領獎期間自\s*(\d+)年\s*(\d+)月\s*(\d+)日起至\s*(\d+)年\s*(\d+)月\s*(\d+)日', t)
    if not (s and g and h and d):
        raise ValueError('網頁上找不到完整的獎號')
    heads = re.findall(r'\d{8}', h[1])
    if len(heads) != 3:
        raise ValueError(f'頭獎應該有 3 組，讀到 {len(heads)} 組')
    x = re.search(r'增開六獎\s*((?:\d{3}\s+)+)', t)
    n = [int(v) for v in d.groups()]
    a, b = dt.date(n[0] + 1911, n[1], n[2]), dt.date(n[3] + 1911, n[4], n[5])
    if not 60 < (b - a).days < 120:
        raise ValueError('領獎期間不合理')
    return {'s': s[1], 'g': g[1], 'h': heads, 'x': re.findall(r'\d{3}', x[1]) if x else [], 'from': str(a), 'to': str(b)}


def get(key):
    u = URL % f'{int(key[:4]) - 1911}{key[5:]}'
    for i in range(3):
        try:
            q = urllib.request.Request(u, headers={'User-Agent': 'Mozilla/5.0 (suishou-ledger prize updater)'})
            with urllib.request.urlopen(q, timeout=30) as r:
                return parse(r.read().decode('utf-8', 'replace'), key)
        except Exception as e:
            err = e
            time.sleep(5 * (i + 1))
    raise err


def due():
    """已經開獎的期別，新的在前。開獎是下下個月 25 日下午。"""
    y, m, out = NOW.year, NOW.month - (NOW.month + 1) % 2, []
    for _ in range(5):
        dy, dm = (y, m + 2) if m < 11 else (y + 1, 1)
        if NOW.replace(tzinfo=None) >= dt.datetime(dy, dm, 25, 13, 30):
            out.append(f'{y}-{m:02d}')
        y, m = (y, m - 2) if m > 1 else (y - 1, 11)
    return out


def main():
    old = json.loads(re.search(r'LEDGER_PRIZES=(\{.*\});', F.read_text('utf-8'), re.S)[1])
    new, bad = dict(old), []
    want = due()
    for i, k in enumerate(want[:3]):
        if k in old and not (i == 0 and '--check' in sys.argv):
            continue
        try:
            v = get(k)
        except Exception as e:
            bad.append(f'{k}：{e}')
            continue
        if k in old and old[k] != v:
            print('和現有的不同，改用財政部網頁上的：', k)
        new[k] = v
        print('讀到', k, v)
    body = ',\n'.join(f'"{k}":' + json.dumps(new[k], ensure_ascii=False, separators=(',', ':')) for k in sorted(new)[-12:])
    F.write_text(f'/* 統一發票中獎號碼，資料來自財政部稅務入口網。最後檢查 {NOW:%Y-%m-%d} */\nglobalThis.LEDGER_PRIZES={{\n{body}}};\n', 'utf-8')
    if bad:
        print('\n'.join(bad))
        # 開獎當天和隔兩天，網頁可能還沒放上來，不算失敗
        if not (NOW.day in (25, 26, 27) and len(bad) == 1 and bad[0].startswith(want[0])):
            sys.exit(1)


if __name__ == '__main__':
    main()
