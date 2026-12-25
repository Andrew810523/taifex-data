"""籌碼策略批次回測：一次驗證所有單一 / 兩兩組合條件，取代人工對圖回測。

    python strategy_lab.py              # 具名規則 + 全組合掃描
    python strategy_lab.py --csv out.csv  # 另存掃描結果

資料：data/stats.json + data/options.json (盤後籌碼，2022 起)。只有加權指數日收盤，
沒有台指期 K 棒，所以 5K/60K 均線類策略不能用這支測。

防呆：
- 籌碼 15:00 後才公布 → 訊號日的「次一交易日收盤」才進場 (LAG=1)，不用當日收盤。
- 門檻一律用過去 250 日滾動百分位，不看未來。
- 前 70% 選策略、後 30% 只驗證；掃描結果附「多重檢定校正後 p 值」：
  把報酬相對訊號隨機平移後重掃，看純運氣能掃出多好的成績。
"""
import argparse
import json
import os
import time

import numpy as np
import pandas as pd

DATA_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
LAG = 1
HORIZONS = (1, 3, 5, 10, 20)
COST = 0.0003          # 來回成本 (期交稅 + 手續費 + 滑價) 佔契約價值比例，自行調整
TRAIN_FRAC = 0.7
MIN_DAYS = 30          # 訓練期訊號天數下限
MIN_TRADES = 10        # 訓練期不重疊交易筆數下限
N_SHIFTS = 200
CLOSE, RET = "加權指數", "加權指數漲跌幅(%)"

SCAN_COLS = [
    "外資(大小台)期貨未平倉", "外資期貨未平倉與結算比", "外資現貨買賣超",
    "外資BC金額", "外資SC金額", "外資BP金額", "外資SP金額",
    "外資BC口數", "外資SC口數", "外資BP口數", "外資SP口數",
    "自營(大小台)期貨未平倉", "自營BC金額", "自營SC金額", "自營BP金額", "自營SP金額",
    "散戶看多", "散戶看空", "散戶未平倉", "微台散戶看多", "微台散戶看空", "微台散戶多空比",
    "融資金額(億)", "融券(交易單位)", "PCR與結算比", "加權指數成交量(億)", "加權指數當日高低差",
]


def load(data_dir=DATA_DIR):
    def read(name):
        with open(os.path.join(data_dir, name), encoding="utf-8") as f:
            return pd.DataFrame(json.load(f)).set_index("日期")

    s, o = read("stats.json"), read("options.json")
    df = s.join(o[o.columns.difference(s.columns)])
    df.index = pd.to_datetime(df.index)
    micro = [c for c in df.columns if c.startswith("微台")]
    df[micro] = df[micro].where(df["微台散戶看多"] != 0)  # 微台 2024-07-29 才上市，之前的 0 不是資料
    return df.astype(float)


def broken_days(df):
    """前一交易日漏抓的日期：當日所有「與前日比」的欄位其實跨了兩天以上，不可當訊號。"""
    prev = df[CLOSE] - df["加權指數漲跌"]
    return (prev - df[CLOSE].shift()).abs() > 1


def rolling_pct(x):
    return x.rolling(250, min_periods=120).rank(pct=True)


def forward_returns(close, h):
    return close.shift(-(LAG + h)) / close.shift(-LAG) - 1


def build_conditions(df):
    """每欄取「水位」與「3 日變化」的滾動百分位，各切 4 個門檻 → 布林條件矩陣。"""
    ok = ~broken_days(df)
    out = {}
    for col in SCAN_COLS:
        for tag, x in (("", df[col]), (" 3日變化", df[col].diff(3))):
            p = rolling_pct(x)
            for q in (0.1, 0.2):
                out[f"{col}{tag} 低於{q:.0%}分位"] = (p <= q) & ok
                out[f"{col}{tag} 高於{1 - q:.0%}分位"] = (p >= 1 - q) & ok
    r = df[RET]
    out["當日上漲"], out["當日下跌"] = (r > 0) & ok, (r < 0) & ok
    return pd.DataFrame(out, index=df.index)


def named_rules(df):
    """「阿彥籌碼邏輯統整」裡可量化的規則。(方向, 訊號)；文件沒給數字的門檻以 * 標示，是暫定值。"""
    r, fut_chg = df[RET], df["外資期貨未平倉與前日增減"]
    d_sp, d_bp = df["外資SP金額"].diff(), df["外資BP金額"].diff()
    bc = rolling_pct(df["外資BC金額"])
    drawdown = df[CLOSE] / df[CLOSE].rolling(60, min_periods=20).max() - 1
    rev = (r < 0) & (fut_chg > 0)
    rev2 = rev & rev.shift(fill_value=False)
    sp = (r < 0) & (d_sp > d_bp) & (d_bp >= 0)
    retail = rolling_pct(df["微台散戶看多"]) >= 0.9
    rules = {
        "外資期貨逆增連 2 日": (1, rev2),
        "外資 SP 訊號": (1, sp),
        "回測≥4% 且微台散戶多單≥90%分位*": (1, retail & (drawdown <= -0.04)),
        "落底組合: 近3日逆增 + (SP/散戶/幅度 其一)": (
            1, rev2.rolling(3).max().eq(1) & (sp.rolling(3).max().eq(1) | retail | (drawdown <= -0.04))),
        "自營期貨空單過熱 (≤5%分位)*": (1, rolling_pct(df["自營(大小台)期貨未平倉"]) <= 0.05),
        "外資期貨與結算比破 -1 萬口": (-1, df["外資期貨未平倉與結算比"] < -10000),
        "外資期貨與結算比破 -2 萬口": (-1, df["外資期貨未平倉與結算比"] < -20000),
        "外資 BC 過熱 (≥85%分位)*": (-1, bc >= 0.85),
        "外資 BC 紫爆 (≥98%分位)*": (-1, bc >= 0.98),
    }
    ok = ~broken_days(df)
    return {k: (side, sig & ok) for k, (side, sig) in rules.items()}


def trades(sig, fwd, side, h):
    """持倉期間不重複進場的逐筆損益 (已扣成本)。"""
    sig, fwd = np.asarray(sig), np.asarray(fwd)
    pnl, free = [], 0
    for t in np.flatnonzero(sig & np.isfinite(fwd)):
        if t >= free:
            pnl.append(side * fwd[t] - COST)
            free = t + h
    return np.array(pnl)


def summarize(pnl):
    win, loss = pnl[pnl > 0], pnl[pnl <= 0]
    return {
        "交易次數": len(pnl),
        "勝率%": round(100 * len(win) / len(pnl), 1) if len(pnl) else np.nan,
        "盈虧比": round(win.mean() / -loss.mean(), 2) if len(win) and len(loss) else np.nan,
        "期望值%": round(100 * pnl.mean(), 2) if len(pnl) else np.nan,
    }


def shift_pvalue(sig, fwd, side, n=2000, seed=0):
    """單一規則的 p 值：訊號日平均報酬 vs 把報酬序列隨機平移後的平均 (保留報酬自身的連續性)。"""
    ok = np.isfinite(np.asarray(fwd))
    f, idx = side * np.asarray(fwd)[ok], np.flatnonzero(np.asarray(sig)[ok])
    if not len(idx):
        return np.nan
    k = np.random.default_rng(seed).integers(40, len(f) - 40, n)
    null = f[(idx[None, :] + k[:, None]) % len(f)].mean(axis=1)
    return round((1 + (null >= f[idx].mean()).sum()) / (1 + n), 3)


def _zscores(S, SS, f):
    """所有條件兩兩組合 (對角線 = 單一條件) 相對平均報酬的 z 值，一次矩陣乘法算完。"""
    g = ((f - f.mean()) / f.std()).astype(np.float32)
    return (S.T @ (S * g[:, None])) / np.sqrt(SS)


def scan(cond, close, n_shifts=N_SHIFTS, top=15, seed=0):
    T = len(close)
    split = int(T * TRAIN_FRAC)
    first = int(np.argmax(cond.to_numpy().any(axis=1)))
    names, raw = np.array(cond.columns), cond.to_numpy()
    rng = np.random.default_rng(seed)
    iu = np.triu_indices(len(names))
    shifts = rng.integers(40, split - first - LAG - max(HORIZONS) - 40, n_shifts)
    found, null_max, n_tests = [], np.zeros(n_shifts), 0

    for h in HORIZONS:
        fwd = forward_returns(close, h).to_numpy()
        end = split - LAG - h  # 訓練期報酬不得跨進驗證期
        S, f = raw[first:end].astype(np.float32), fwd[first:end]
        SS = S.T @ S
        valid = SS >= MIN_DAYS
        SS = np.where(valid, SS, np.inf)
        n_tests += int(valid[iu].sum())
        z = np.where(valid, _zscores(S, SS, f), 0)
        null_h = np.array([np.abs(_zscores(S, SS, np.roll(f, k))).max() for k in shifts])
        # 持有愈久、報酬重疊愈多、z 愈虛胖 → 各天期先除以自己的隨機水準才能互比
        scale = np.median(null_h)
        null_max = np.maximum(null_max, null_h / scale)
        zu = z[iu] / scale
        for j in np.argsort(-np.abs(zu))[:top * 100]:
            found.append((h, iu[0][j], iu[1][j], float(zu[j])))

    rows, seen = [], {}
    for h, a, b, z in sorted(found, key=lambda x: -abs(x[3])):
        side = 1 if z > 0 else -1
        sig = raw[:, a] & raw[:, b]
        fwd = forward_returns(close, h).to_numpy()
        if side * np.nanmean(fwd[first:split - LAG - h][sig[first:split - LAG - h]]) <= COST:
            continue  # 只是「比平均差」，實際放空仍賠錢
        if any(seen.get(x, 0) >= 2 for x in (a, b)):
            continue  # 避免同一條件洗版
        tr = summarize(trades(sig[:split - LAG - h], fwd[:split - LAG - h], side, h))
        if tr["交易次數"] < MIN_TRADES:
            continue
        for x in {a, b}:
            seen[x] = seen.get(x, 0) + 1
        te = summarize(trades(sig[split:], fwd[split:], side, h))
        rows.append({
            "方向": "多" if side > 0 else "空", "持有日": h,
            "條件": names[a] if a == b else f"{names[a]} & {names[b]}",
            **{f"訓練{k}": v for k, v in tr.items()},
            **{f"驗證{k}": v for k, v in te.items()},
            "校正後p": round((1 + (null_max >= abs(z)).sum()) / (1 + n_shifts), 3),
        })
        if len(rows) >= top:
            break
    return pd.DataFrame(rows), n_tests, close.index[split]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--csv")
    args = ap.parse_args()
    pd.set_option("display.width", 250, "display.max_colwidth", 80, "display.unicode.east_asian_width", True)

    df = load()
    close = df[CLOSE]
    print(f"資料 {df.index[0]:%Y-%m-%d} ~ {df.index[-1]:%Y-%m-%d}，{len(df)} 日；"
          f"前一日漏抓而停用訊號 {int(broken_days(df).sum())} 日\n")

    rows = []
    for name, (side, sig) in named_rules(df).items():
        for h in (5, 10, 20):
            fwd = forward_returns(close, h)
            rows.append({"規則": name, "方向": "多" if side > 0 else "空", "持有日": h,
                         **summarize(trades(sig, fwd, side, h)),
                         "訊號日平均%": round(100 * (side * fwd[sig].mean() - COST), 2),
                         "同方向天天做%": round(100 * (side * fwd.mean() - COST), 2),
                         "p": shift_pvalue(sig, fwd, side)})
    print("【具名規則】期望值 = 持倉中不重複進場的逐筆平均；p 比的是「訊號日平均」vs「同方向天天做」，未做多重檢定校正")
    print(pd.DataFrame(rows).to_string(index=False), "\n")

    t0 = time.perf_counter()
    cond = build_conditions(df)
    res, n_tests, split = scan(cond, close)
    print(f"【全組合掃描】{cond.shape[1]} 個條件，有效組合 {n_tests:,} 個 (含 {N_SHIFTS} 次隨機對照)，"
          f"{time.perf_counter() - t0:.1f} 秒；驗證期自 {split:%Y-%m-%d} 起")
    print(res.to_string(index=False))
    print("\n校正後p > 0.05：純運氣也掃得出這種成績，不可當成有效策略。")
    if args.csv:
        res.to_csv(args.csv, index=False, encoding="utf-8-sig")


if __name__ == "__main__":
    main()
