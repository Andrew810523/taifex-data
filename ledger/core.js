/**
 * 計算核心 — 純函式，不碰畫面也不碰儲存。
 *
 * 主要規則：
 *   總價   = 數量 × 單價（可再打折，也可以直接改實付）
 *   總共   = 月 × 12 + 年
 *   自付額 = 支出 − 各項贊助；未付 = 自付額 − 已付
 *   餘額   = 已代墊 − 應分攤 + 已還款 − 已收款
 *
 * 日期一律用 'YYYY-MM-DD' 字串，可以直接比大小，也不會有時區問題。
 */
;(function (root, make) {
  const api = make()
  if (typeof module === 'object' && module.exports) module.exports = api
  else root.Core = api
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // ---------- 數字 ----------

  /** 文字轉數字：接受全形與千分位；空白或不是數字回 null */
  function toNum(v) {
    if (v == null || v === '') return null
    if (typeof v === 'number') return Number.isFinite(v) ? v : null
    const s = String(v)
      .replace(/[０-９．－，]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      .replace(/[,\s]/g, '')
    return /^-?(\d+\.?\d*|\.\d+)$/.test(s) ? Number(s) : null
  }

  /** 四捨五入到元，正負對稱（-2.5 → -3） */
  const ntd = x => Math.sign(x) * Math.round(Math.abs(x) + 1e-9) || 0

  const fmt = (x, { sign = false } = {}) => {
    const n = ntd(x)
    return (sign && n > 0 ? '+' : '') + n.toLocaleString('en-US')
  }

  /** 折數：0.95、9.5、95 都當作 95 折；空白回 null */
  function toRate(v) {
    const n = toNum(v)
    if (n == null || n <= 0) return null
    if (n <= 1) return n
    if (n < 10) return n / 10
    return n < 100 ? n / 100 : null
  }

  // ---------- 日期 ----------

  const pad = n => String(n).padStart(2, '0')
  const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`
  const ymOf = date => date.slice(0, 7)
  const daysIn = (y, m) => new Date(y, m, 0).getDate()
  const today = (now = new Date()) => ymd(now.getFullYear(), now.getMonth() + 1, now.getDate())

  function addYm(ym, n) {
    const [y, m] = ym.split('-').map(Number)
    const i = y * 12 + (m - 1) + n
    return `${Math.floor(i / 12)}-${pad((i % 12) + 1)}`
  }

  /** 某月的第幾天；超過月底就取月底（31 日遇到 2 月 → 28 日） */
  function onDay(ym, day) {
    const [y, m] = ym.split('-').map(Number)
    return ymd(y, m, Math.min(Math.max(1, day), daysIn(y, m)))
  }

  const utc = s => {
    const [y, m, d] = s.split('-').map(Number)
    return Date.UTC(y, m - 1, d)
  }
  /** b 比 a 晚幾天 */
  const diffDays = (a, b) => Math.round((utc(b) - utc(a)) / 864e5)
  const addDays = (s, n) => new Date(utc(s) + n * 864e5).toISOString().slice(0, 10)
  const weekday = s => '日一二三四五六'[new Date(utc(s)).getUTCDay()]

  // ---------- 一張單 ----------

  const lineTotal = l => ntd((l.price || 0) * (l.qty == null ? 1 : l.qty))

  /** 小計 → 折扣 → 實付。paid 有值代表使用者改過實付（去尾數、含運費） */
  function bill(lines, rate, paid) {
    const sub = lines.reduce((a, l) => a + lineTotal(l), 0)
    const auto = rate ? ntd(sub * rate) : sub
    const total = paid == null ? auto : ntd(paid)
    return { sub, auto, total, diff: total - auto }
  }

  /** 退款算負的 */
  const signed = t => (t.kind === 'refund' ? -t.amount : t.amount)

  // ---------- 信用卡 ----------

  /** 這天刷的卡，落在哪個結帳日（結帳日當天算這一期） */
  function closingOf(date, close) {
    const c = onDay(ymOf(date), close)
    return date <= c ? c : onDay(addYm(ymOf(date), 1), close)
  }
  const moveClosing = (closing, close, n) => onDay(addYm(ymOf(closing), n), close)
  /** 繳款日比結帳日晚 → 同月；否則是下個月 */
  const dueOf = (closing, close, due) => onDay(addYm(ymOf(closing), due > close ? 0 : 1), due)

  /** 同一家銀行、同一個結帳日的卡會併成一張帳單，額度也共用 */
  function groupCards(cards) {
    const map = new Map()
    for (const c of cards) {
      const key = `${c.bank}|${c.close}|${c.due}`
      if (!map.has(key)) map.set(key, { key, bank: c.bank, close: c.close, due: c.due, limit: 0, cards: [] })
      const g = map.get(key)
      g.cards.push(c)
      g.limit = Math.max(g.limit, c.limit || 0)
    }
    return [...map.values()]
  }

  const markKey = (bank, closing) => `${bank}|${closing}`

  function statements(group, txns, marks, now) {
    const ids = new Set(group.cards.map(c => c.id))
    const cur = closingOf(now, group.close)
    const map = new Map([[moveClosing(cur, group.close, -1), []], [cur, []]])
    for (const t of txns) {
      if (!t.card || !ids.has(t.card)) continue
      const c = moveClosing(closingOf(t.date, group.close), group.close, t.shift || 0)
      if (!map.has(c)) map.set(c, [])
      map.get(c).push(t)
    }
    return [...map.keys()].sort().map(closing => {
      const list = map.get(closing)
      const mark = (marks && marks[markKey(group.bank, closing)]) || {}
      const sum = list.reduce((a, t) => a + signed(t), 0)
      const billed = mark.billed == null ? null : mark.billed
      return {
        closing,
        from: addDays(moveClosing(closing, group.close, -1), 1),
        due: dueOf(closing, group.close, group.due),
        open: closing >= now,
        paid: mark.paid || null,
        sum,
        billed,
        owe: billed == null ? sum : billed,
        gap: billed == null ? 0 : billed - sum,
        txns: list,
      }
    })
  }

  /** 每家銀行一張：待繳、本期累積、已用額度 */
  function cardBoard(cards, txns, marks, now) {
    return groupCards(cards).map(g => {
      const list = statements(g, txns, marks, now)
      const closed = list.filter(s => !s.open)
      const live = list.filter(s => s.open)
      const dues = closed.filter(s => !s.paid && (s.owe !== 0 || (s.billed == null && s.due >= now)))
      const sum = (arr, k) => arr.reduce((a, s) => a + s[k], 0)
      return {
        ...g,
        dues,
        current: live[0],
        later: live.slice(1),
        lastPaid: closed.filter(s => s.paid).pop() || null,
        owe: sum(dues, 'owe'),
        used: sum(dues, 'owe') + sum(live, 'sum'),
      }
    })
  }

  /** 每個通道回饋最高的卡（都沒填就沒有） */
  function bestCard(cards, channel) {
    let best = null
    for (const c of cards) {
      const r = (c.rates && c.rates[channel]) || 0
      if (r > 0 && (!best || r > best.rate)) best = { card: c, rate: r }
    }
    return best
  }

  // ---------- 固定支出 ----------

  const fixedYear = f => (f.monthly || 0) * 12 + (f.yearly || 0)

  /** 這個月要付的固定支出：月繳每月都有，年繳只在指定月份 */
  function fixedDue(list, ym) {
    const m = Number(ym.slice(5))
    return list
      .map(f => ({ ...f, amount: (f.monthly || 0) + (f.month === m ? f.yearly || 0 : 0) }))
      .filter(f => f.amount > 0 && !f.off)
  }

  // ---------- 專案 ----------

  function rowCalc(r, sponsors) {
    const cost = r.total == null ? lineTotal(r) : r.total
    const sponsored = sponsors.reduce((a, s) => a + ((r.sp && r.sp[s.id]) || 0), 0)
    const linked = Object.values(r.pays || {}).reduce((a, n) => a + (n || 0), 0)
    const paid = (r.paid || 0) + linked
    const self = cost - sponsored
    return { cost, sponsored, self, paid, unpaid: self - paid }
  }

  function projectSums(rows, sponsors) {
    const out = { cost: 0, self: 0, paid: 0, unpaid: 0, sp: Object.fromEntries(sponsors.map(s => [s.id, 0])) }
    for (const r of rows) {
      if (r.skip) continue
      const c = rowCalc(r, sponsors)
      out.cost += c.cost
      out.self += c.self
      out.paid += c.paid
      out.unpaid += c.unpaid
      for (const s of sponsors) out.sp[s.id] += (r.sp && r.sp[s.id]) || 0
    }
    return out
  }

  // ---------- 分帳 ----------

  /** 份數全空白＝平分；只有部分人填 1＝那幾人平分；填 2＝負擔兩份 */
  function shareAmounts(amount, shares, members) {
    const w = members.map(m => Math.max(0, (shares && shares[m.id]) || 0))
    const sum = w.reduce((a, b) => a + b, 0)
    return Object.fromEntries(
      members.map((m, i) => [m.id, sum > 0 ? (amount * w[i]) / sum : amount / members.length]),
    )
  }

  /**
   * 把帶小數的餘額變成整數，而且總和維持 0。
   * 不到 1 元當作結清；尾差只補在還有餘額的人身上，
   * 否則照建議還完款，又會冒出 1 元的新建議，永遠結不清。
   */
  function roundZero(values) {
    const out = values.map(v => {
      const n = Math.abs(v) < 1 - 1e-6 ? 0 : ntd(v)
      return { n, e: v - n, live: n !== 0 }
    })
    const live = out.filter(b => b.live)
    let sum = live.reduce((a, b) => a + b.n, 0)
    while (sum !== 0) {
      const step = sum > 0 ? -1 : 1
      const pick = live.reduce((a, b) => (step * b.e > step * a.e ? b : a))
      pick.n += step
      pick.e -= step
      sum += step
    }
    return out.map(b => b.n || 0)
  }

  function settle(members, recs, repays) {
    const row = {}
    for (const m of members) row[m.id] = { id: m.id, name: m.name, paid: 0, owe: 0, sent: 0, got: 0 }
    for (const r of recs) {
      if (!row[r.payer]) continue
      const amt = signed(r)
      const part = shareAmounts(amt, r.shares, members)
      row[r.payer].paid += amt
      for (const m of members) row[m.id].owe += part[m.id]
    }
    for (const p of repays) {
      if (!row[p.from] || !row[p.to]) continue
      row[p.from].sent += p.amount
      row[p.to].got += p.amount
    }
    const rows = members.map(m => row[m.id])
    const bal = roundZero(rows.map(r => r.paid - r.owe + r.sent - r.got))
    rows.forEach((r, i) => { r.balance = bal[i] })
    return { rows, transfers: transfers(rows) }
  }

  /** 欠最多的先付給被欠最多的；n 個人最多轉 n-1 次 */
  function transfers(rows) {
    const debt = rows.filter(r => r.balance < 0).map(r => ({ id: r.id, n: -r.balance })).sort((a, b) => b.n - a.n)
    const cred = rows.filter(r => r.balance > 0).map(r => ({ id: r.id, n: r.balance })).sort((a, b) => b.n - a.n)
    const out = []
    let i = 0
    let j = 0
    while (i < debt.length && j < cred.length) {
      const amount = Math.min(debt[i].n, cred[j].n)
      out.push({ from: debt[i].id, to: cred[j].id, amount })
      debt[i].n -= amount
      cred[j].n -= amount
      if (!debt[i].n) i++
      if (!cred[j].n) j++
    }
    return out
  }

  // ---------- 月報 ----------

  /** 這筆裡面真正算我花的部分：有分帳就只算我那份 */
  const mineOf = (t, members, me) =>
    t.shares ? shareAmounts(signed(t), t.shares, members)[me] || 0 : signed(t)

  /**
   * 一個月的花費。只在分帳裡、流水帳沒有的（別人先付，或別人幫我記的），
   * 我那份也算我的花費，標成 ghost。
   * 專案（例如婚禮）金額大又不是日常，另外計，不混進日常花費。
   */
  function monthView({ ym, upto, txns, recs, members, me }) {
    const inMonth = d => d && ymOf(d) === ym && (!upto || Number(d.slice(8)) <= upto)
    const rows = txns.filter(t => inMonth(t.date)).map(t => ({ ...t, mine: mineOf(t, members, me) }))
    const booked = new Set(txns.map(t => t.id))
    for (const r of recs) {
      if (booked.has(r.id) || !inMonth(r.date)) continue
      const mine = shareAmounts(signed(r), r.shares, members)[me] || 0
      if (mine) rows.push({ ...r, ghost: true, mine })
    }
    const cats = new Map()
    let daily = 0
    let project = 0
    let income = 0
    for (const r of rows) {
      if (r.kind === 'in') income += r.amount
      else if (r.project) project += r.mine
      else {
        daily += r.mine
        cats.set(r.cat, (cats.get(r.cat) || 0) + r.mine)
      }
    }
    return {
      rows,
      daily: ntd(daily),
      project: ntd(project),
      income: ntd(income),
      cats: [...cats].map(([cat, amount]) => ({ cat, amount: ntd(amount) })).sort((a, b) => b.amount - a.amount),
    }
  }

  // ---------- 常買 ----------

  const itemOf = t => (t.lines && t.lines[0] && t.lines[0].name) || t.shop || t.cat || ''

  /** 一張單拆成一個個品項；沒寫品項的就用店家或類別當名字 */
  function itemsOf(t) {
    const lines = (t.lines || []).filter(l => l.name)
    return lines.length ? lines : [{ name: itemOf(t), price: t.amount, qty: 1 }]
  }
  const keyOf = name => (name || '').trim().toLowerCase()

  /**
   * 每個品項最近一次是怎麼買的，回 [{ line, t }]。list 要由新到舊。
   * 沒打字時列最常買的，打字時列符合的（比對品項和店家）。
   */
  function suggest(list, q, max = 6) {
    const seen = new Map()
    for (const t of list) {
      for (const line of itemsOf(t)) {
        const k = keyOf(line.name)
        if (!k) continue
        if (seen.has(k)) seen.get(k).n++
        else seen.set(k, { n: 1, line, t })
      }
    }
    const key = keyOf(q)
    let out = [...seen.entries()]
    if (key) out = out.filter(([k, s]) => k.includes(key) || keyOf(s.t.shop).includes(key))
    else out.sort((a, b) => b[1].n - a[1].n)
    return out.slice(0, max).map(([, s]) => ({ line: s.line, t: s.t }))
  }

  /** 上次買同一樣東西是哪一筆；沒買過回 null */
  function lastBuy(list, name) {
    const key = keyOf(name)
    if (!key) return null
    for (const t of list) {
      const line = itemsOf(t).find(l => keyOf(l.name) === key)
      if (line) return { line, t }
    }
    return null
  }

  // ---------- 匯出 ----------

  function csvCell(v) {
    if (v == null) return ''
    if (typeof v === 'number') return String(v)
    // 開頭是 = + - @ 的文字會被試算表當成公式
    const s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : String(v)
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  /** 開頭加 BOM，Excel 才會用 UTF-8 開 */
  const toCsv = rows => '\ufeff' + rows.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n'

  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6).padEnd(4, '0')

  return {
    toNum, toRate, ntd, fmt,
    today, ymOf, addYm, onDay, addDays, diffDays, weekday,
    lineTotal, bill, signed,
    closingOf, moveClosing, dueOf, groupCards, markKey, statements, cardBoard, bestCard,
    fixedYear, fixedDue,
    rowCalc, projectSums,
    shareAmounts, settle, transfers,
    mineOf, monthView, itemOf, suggest, lastBuy,
    toCsv, newId,
  }
})
