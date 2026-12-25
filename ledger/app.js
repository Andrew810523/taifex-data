/**
 * 畫面 — 五個分頁：記帳、信用卡、固定、專案、分帳。
 *
 * 資料只有一個來源：Store 推過來的狀態。畫面不留副本，寫入後等 Store 推新的回來，
 * 所以一筆記下去，流水帳、卡費、專案已付、分帳結算會一起變。
 */
;(function () {
  const { html, render, useState, useEffect, useLayoutEffect, useMemo, useRef, useErrorBoundary } = htmPreact
  const { fmt, toNum, today, ymOf, addYm } = Core

  const TABS = [['ledger', '記帳'], ['cards', '信用卡'], ['fixed', '固定'], ['projects', '專案'], ['split', '分帳']]
  const CHANNELS = [['line', 'LINE Pay'], ['apple', 'Apple Pay'], ['phys', '實體'], ['abroad', '國外']]
  const KINDS = [['out', '支出'], ['refund', '退款'], ['in', '收入']]
  const OTHER = '其他'
  const CATS = ['餐飲', '日常用品', '交通', '車子', '居家', '訂閱', '保險稅金', '醫療', '服飾', '旅遊', '家庭聚餐', '孝親費', '節日禮物', '紅包', '家用維修', OTHER]
  const METHODS = ['現金', '轉帳', '悠遊卡']

  /** 切分頁或頁面更新時要留住的：還沒存的草稿、開著的視窗、看到哪個月 */
  const kept = {}

  // ---------- 小工具 ----------

  const str = n => (n == null ? '' : String(n))
  const unit = n => n.toLocaleString('en-US', { maximumFractionDigits: 2 })
  const sumOf = (arr, f) => arr.reduce((a, x) => a + f(x), 0)
  const list = map => Object.entries(map || {}).filter(([, v]) => v).map(([id, v]) => ({ ...v, id }))
  const byOrd = (a, b) => (a.ord ?? 1e9) - (b.ord ?? 1e9) || (a.id < b.id ? -1 : 1)
  const newest = (a, b) => (b.date || '').localeCompare(a.date || '') || (b.at || 0) - (a.at || 0)
  const nextOrd = arr => Math.max(0, ...arr.map(x => x.ord || 0)) + 1
  const has = (s, q) => !!s && s.toLowerCase().includes(q)

  const md = d => `${+d.slice(5, 7)}/${+d.slice(8)}`
  const dateText = d => (d ? `${d.slice(0, 4) === today().slice(0, 4) ? '' : d.slice(0, 4) + '/'}${md(d)}（${Core.weekday(d)}）` : '沒填日期')
  const monthName = d => `${+d.slice(5, 7)} 月`
  const leftText = n => (n > 0 ? `剩 ${n} 天` : n === 0 ? '今天到期' : `過期 ${-n} 天`)

  const cardName = (D, id) => (D.cards.find(c => c.id === id) || { name: '已刪除的卡' }).name
  const who = (D, id) => (D.members.find(m => m.id === id) || { name: '已移除的人' }).name + (id === D.me && D.members.length > 1 ? '（你）' : '')
  const channelName = id => (CHANNELS.find(c => c[0] === id) || [])[1] || ''
  const payText = (D, t) => (t.payer ? `${who(D, t.payer)}付` : t.card ? `${cardName(D, t.card)} ${channelName(t.channel)}` : t.method || '')

  const errText = e => ({
    quota_exceeded: '空間滿了，存不進去。到設定先下載備份，再刪掉一些舊紀錄。',
    invalid_argument: '你在這個頁面沒有寫入權限，剛剛那筆沒有存進去。',
    revoked: '跟資料庫的連線中斷了，重新整理頁面再試一次。',
    not_backup: '這個檔案不是記帳本的備份，沒有還原任何東西。',
  })[e && e.code] || '沒存成功，可能是網路問題，再試一次。'

  // ---------- 整理資料 ----------

  function derive(S) {
    const { book, split } = S
    const members = split.main.members || [{ id: 'me', name: '我' }]
    const me = members.some(m => m.id === book.me) ? book.me : members.length === 1 ? members[0].id : null
    const txns = Object.values(S.months).flatMap(m => list(m.t)).sort(newest)
    const years = Object.values(split.years)
    const recs = years.flatMap(y => list(y.recs)).sort(newest)
    const txnById = new Map(txns.map(t => [t.id, t]))
    const buys = txns.filter(t => t.kind === 'out' && !t.project && !t.fixed)
    return {
      members, me, txns, recs, txnById, buys,
      recById: new Map(recs.map(r => [r.id, r])),
      pays: years.flatMap(y => list(y.pays)).sort(newest),
      last: buys.reduce((a, t) => (a && (a.at || 0) >= (t.at || 0) ? a : t), null),
      cards: list(book.cards).sort(byOrd),
      fixed: list(book.fixed).sort(byOrd),
      marks: book.marks || {},
      cats: book.cats || CATS,
      methods: book.methods || METHODS,
      projects: list(S.projects).filter(p => !p.gone).sort(byOrd)
        .map(p => ({ ...p, sponsors: p.sponsors || [], rows: list(p.rows).sort(byOrd) })),
      /** 列表和搜尋用：流水帳 + 別人付的分帳（只算我那份） */
      all: [
        ...txns.map(t => ({ ...t, mine: Core.mineOf(t, members, me) })),
        ...recs.filter(r => !txnById.has(r.id)).map(r => ({ ...r, mine: Core.shareAmounts(Core.signed(r), r.shares, members)[me] || 0 })),
      ].sort(newest),
    }
  }

  const entryById = (D, id) => ({ txn: D.txnById.get(id) || null, rec: D.recById.get(id) || null })

  /** 一筆紀錄最多存在三個地方：流水帳、分帳、專案已付。先寫新的，都成功了才刪舊的 */
  async function saveEntry(store, next, old) {
    const a = next || {}
    const b = old || {}
    const linked = t => (t && t.project && t.row ? t : null)
    const on = linked(a.txn)
    const off = linked(b.txn)
    await Promise.all([
      a.txn && store.putTxn(a.txn, b.txn),
      a.rec && store.recs.put(a.rec, b.rec),
      on && store.linkPay(on.project, on.row, on.id, Core.signed(on)),
    ])
    await Promise.all([
      off && !(on && on.project === off.project && on.row === off.row) && store.linkPay(off.project, off.row, off.id, null),
      !a.rec && b.rec && store.recs.drop(b.rec),
      !a.txn && b.txn && store.dropTxn(b.txn),
    ])
  }

  const byId = (list, f = x => x) => Object.fromEntries(list.map(x => [x.id, f(x)]))
  const fixedId = (f, ym) => `fx-${f.id}-${ym}`
  function fixedTxn(f, ym, now) {
    return {
      id: fixedId(f, ym),
      date: f.day ? Core.onDay(ym, f.day) : ymOf(now) === ym ? now : Core.onDay(ym, 1),
      kind: 'out', lines: [{ name: f.name, price: f.amount, qty: 1 }], amount: f.amount,
      cat: f.cat || OTHER, card: f.card, channel: f.channel, method: f.method, fixed: f.id, at: Date.now(),
    }
  }

  // ---------- 記一筆：草稿 ⇄ 紀錄 ----------

  const blankLine = () => ({ name: '', price: '', qty: '' })
  /** 草稿全部是文字；空字串代表「沒動過，用自動帶的值」。open 是展開了哪些選填欄位 */
  const blank = over => ({
    kind: 'out', lines: [blankLine()], rate: '', paid: '', shop: '', cat: '', pay: '', channel: '',
    date: '', link: '', payer: '', shares: null, note: '', open: [], ...over,
  })
  const payOf = t => (t.card ? `c:${t.card}` : t.method ? `m:${t.method}` : '')
  const evenly = D => Object.fromEntries(D.members.map(m => [m.id, 1]))

  function draftOf({ txn, rec }) {
    const t = txn || rec
    const lines = t.lines && t.lines.length ? t.lines : [{}]
    const { auto } = Core.bill(lines, t.rate)
    const d = blank({
      kind: t.kind || 'out',
      lines: lines.map(l => ({ name: l.name || '', price: str(l.price), qty: str(l.qty) })),
      rate: str(t.rate), paid: auto === t.amount ? '' : str(t.amount),
      shop: t.shop || '', cat: t.cat || '', pay: payOf(t), channel: t.channel || '', date: t.date || '',
      link: t.project ? `${t.project}/${t.row}` : '', payer: rec ? rec.payer : '', shares: rec ? rec.shares : null, note: t.note || '',
    })
    return { ...d, open: ['rate', 'link', 'note'].filter(k => d[k]) }
  }

  /** 沒選的欄位先帶好：同品項上次怎麼記，再來看同一家店，都沒有就沿用最近一筆的付款方式 */
  function guess(d, D) {
    if (d.kind === 'in') {
      const last = D.txns.find(t => t.kind === 'in' && t.method)
      return { pay: d.pay.startsWith('m:') ? d.pay : `m:${last ? last.method : D.methods.includes('轉帳') ? '轉帳' : D.methods[0]}`, card: null }
    }
    const shop = d.shop.trim().toLowerCase()
    const same = Core.lastBuy(D.buys, d.lines[0].name)
    const like = same ? same.t : (shop && D.buys.find(t => (t.shop || '').trim().toLowerCase() === shop)) || null
    const first = D.cards.find(c => Object.values(c.rates || {}).some(Boolean)) || D.cards[0]
    const pay = d.pay || [like, D.last].filter(Boolean).map(payOf).find(p => p.startsWith('m:') || D.cards.some(c => `c:${c.id}` === p))
      || (first ? `c:${first.id}` : `m:${D.methods[0]}`)
    const card = D.cards.find(c => `c:${c.id}` === pay) || null
    const rates = (card && card.rates) || {}
    const used = card && [like, ...D.buys].find(t => t && t.card === card.id && t.channel)
    const top = CHANNELS.reduce((a, [k]) => ((rates[k] || 0) > (rates[a] || 0) ? k : a), 'phys')
    const channel = d.channel || (used ? used.channel : top)
    return { same, pay, card, channel, rate: rates[channel] || 0, cat: d.cat || (like && like.cat) || OTHER }
  }

  /** 收入只有一個金額。切換類型時欄位只是藏起來，藏起來的不能算進去 */
  const usable = d => (d.kind === 'in' ? { ...d, lines: [{ ...d.lines[0], qty: '' }], rate: '', paid: '', shop: '', link: '', shares: null } : d)
  const linesOf = d => d.lines.map(l => ({ name: l.name.trim(), price: toNum(l.price), qty: toNum(l.qty) }))
  const billOf = d => Core.bill(linesOf(d), Core.toRate(d.rate), toNum(d.paid))

  /** 草稿 → { txn, rec }；填錯回 { field, error } */
  function entryOf(draft, g, D, now, old) {
    const d = usable(draft)
    const bad = (field, error) => ({ field, error })
    for (const [i, l] of d.lines.entries()) {
      if (l.price && toNum(l.price) == null) return bad(`price${i}`, '單價要填數字')
      if (l.qty && toNum(l.qty) == null) return bad(`qty${i}`, '數量要填數字')
    }
    if (d.paid && toNum(d.paid) == null) return bad('paid', '實付要填數字')
    if (d.rate && Core.toRate(d.rate) == null) return bad('rate', '折扣填 95 或 0.95，都是 95 折')
    const lines = linesOf(d).filter(l => l.name || l.price != null)
    if (!d.paid && !lines.some(l => l.price != null)) return bad('price0', '還沒填金額')

    const was = old && (old.txn || old.rec)
    const income = d.kind === 'in'
    const split = !income && !!d.shares && D.members.length > 1
    const payer = split ? d.payer || D.me : D.me
    if (split && !payer) return bad('payer', '選一下是誰付的')
    if (split && !D.members.some(m => d.shares[m.id] > 0)) return bad('payer', '至少要有一個人分攤')
    const date = d.date || (was ? null : now)
    if (!split && !date) return bad('date', '日期還沒填')

    const base = {
      id: was ? was.id : Core.newId(), date, kind: d.kind, lines, rate: Core.toRate(d.rate), amount: billOf(d).total,
      shop: d.shop.trim() || null, cat: income ? null : g.cat, note: d.note.trim() || null, at: (was && was.at) || Date.now(),
      shares: split ? Object.fromEntries(D.members.map(m => [m.id, d.shares[m.id] || 0])) : null,
    }
    const prev = (old && old.txn) || {}
    const card = g.pay.startsWith('c:') ? g.pay.slice(2) : null
    const [project, row] = d.link ? d.link.split('/') : []
    return {
      // 別人付的、還沒有日期的，只留在分帳，不進流水帳
      txn: date && (!split || payer === D.me) ? {
        ...base, project, row, fixed: prev.fixed,
        card, channel: card && g.channel, method: card ? null : g.pay.slice(2),
        shift: card && prev.card === card ? prev.shift : null,
      } : null,
      rec: split ? { ...base, payer } : null,
    }
  }

  // ---------- 共用元件 ----------

  /** 選項可以是 [值, 名稱]，也可以分組 { label, options }；目前的值不在裡面就補一個，免得顯示成空白 */
  function Select({ id, value, options, onChange, blank: none }) {
    const flat = options.flatMap(o => o.options || [o])
    const one = ([v, label]) => html`<option key=${v} value=${v}>${label}</option>`
    return html`
      <select id=${id} value=${value} onChange=${e => onChange(e.target.value)}>
        ${none != null && html`<option value="">${none}</option>`}
        ${value && !flat.some(o => o[0] === value) && one([value, value.startsWith('c:') ? '已刪除的卡' : value.replace(/^m:/, '')])}
        ${options.map(o => (o.options ? o.options.length > 0 && html`<optgroup key=${o.label} label=${o.label}>${o.options.map(one)}</optgroup>` : one(o)))}
      </select>`
  }
  const same = arr => arr.map(v => [v, v])
  const payOptions = D => [
    { label: '信用卡', options: D.cards.map(c => [`c:${c.id}`, `${c.name}（${c.bank}）`]) },
    { label: '其他方式', options: D.methods.map(m => [`m:${m}`, m]) },
  ]

  function Modal({ title, onClose, children }) {
    const ref = useRef(null)
    useEffect(() => {
      ref.current.showModal()
      return () => ref.current && ref.current.close()
    }, [])
    return html`<dialog ref=${ref} aria-label=${title} onCancel=${e => { e.preventDefault(); onClose() }}>${children}</dialog>`
  }
  const CloseX = ({ onClick }) => html`<button type="button" class="x" aria-label="關閉" onClick=${onClick}>✕</button>`

  /** stats 是 [名稱, 數字]，不成立的項目直接給 false */
  const Band = ({ title, nav, big, unit: u = '元', stats = [], children }) => html`
    <section class="band"><div>
      <div>${nav || html`<h2>${title}</h2>`}<p class="big num">${big}${u && html`<small>${u}</small>`}</p></div>
      <dl class="num">${stats.filter(Boolean).map(([k, v]) => html`<div key=${k}><dt>${k}</dt><dd>${v}</dd></div>`)}</dl>
      ${children}
    </div></section>`

  /** 近 12 個月，點一下跳到那個月 */
  function Year({ months, ym, go }) {
    const top = Math.max(1, ...months.map(m => m.sum))
    return html`
      <div class="year">
        <div class="cols">
          ${months.map(m => html`
            <button key=${m.ym} type="button" aria-pressed=${m.ym === ym} aria-label=${`${m.ym.slice(0, 4)} 年 ${+m.ym.slice(5)} 月 ${fmt(m.sum)} 元`} onClick=${() => go(m.ym)}>
              <i style=${`height:${Math.max(0, (m.sum / top) * 100)}%`}></i><span class="num">${fmt(m.sum)}</span>
            </button>`)}
        </div>
        <div class="months num" aria-hidden="true">${months.map(m => html`<span key=${m.ym}>${+m.ym.slice(5)}</span>`)}</div>
      </div>`
  }

  const Empty = ({ title, children }) => html`<p class="empty"><b>${title}</b>${children}</p>`

  /** 流水帳的一列。金額是我負擔的部分，實際付了多少寫在下面 */
  function Row({ t, D, q, act }) {
    const lines = t.lines || []
    const hit = (q && lines.find(l => has(l.name, q))) || lines[0] || {}
    const name = hit.name || Core.itemOf(t) || '沒寫品項'
    const project = t.project && D.projects.find(p => p.id === t.project)
    const heads = t.shares ? Object.values(t.shares).filter(n => n > 0).length : 0
    const each = hit.price != null && (lines.length > 1 || (hit.qty ?? 1) !== 1) ? `${unit(hit.price)} × ${unit(hit.qty ?? 1)}` : ''
    return html`
      <li>
        <button type="button" class="item" onClick=${() => act.open({ type: 'entry', id: t.id })}>
          <b>${name}${lines.length > 1 && html`<i>等 ${lines.length} 項</i>`}${t.shop && t.shop !== name && html`<i>${t.shop}</i>`}</b>
          <span class=${`amt ${t.kind === 'in' ? 'up' : t.kind === 'refund' ? 'down' : ''}`}>${t.kind === 'in' ? '+' : ''}${fmt(t.kind === 'in' ? t.amount : t.mine)}</span>
          <small>${[t.kind === 'in' ? '收入' : !project && t.cat, payText(D, t)].filter(Boolean).join('・')}${project && html`<span class="tag">${project.name}</span>`}</small>
          <small class="num">${heads ? `總共 ${fmt(t.amount)}，${heads} 人分` : each}</small>
        </button>
      </li>`
  }

  // ---------- 記一筆的表單 ----------

  function EntryForm({ D, now, p, init, old, serial, title, onDraft, onSave, onDelete, onClose }) {
    const [d, setD] = useState(init)
    const [err, setErr] = useState(null)
    const form = useRef(null)
    useLayoutEffect(() => { onDraft(d) }, [d])
    const set = patch => { setErr(null); setD(x => ({ ...x, ...patch })) }
    const setLine = (i, patch) => { setErr(null); setD(x => ({ ...x, lines: x.lines.map((l, j) => (j === i ? { ...l, ...patch } : l)) })) }

    const g = useMemo(() => guess(d, D), [d, D])
    const money = billOf(usable(d))
    const income = d.kind === 'in'
    const split = !income && !!d.shares && D.members.length > 1
    const payer = d.payer || D.me || ''
    const mePays = !split || payer === D.me
    const best = !income && g.card && Core.bestCard(D.cards, g.channel)
    const better = best && best.card.id !== g.card.id && best.rate > g.rate ? best : null
    const back = !income && g.rate > 0 && money.total > 0 ? Core.ntd((money.total * g.rate) / 100) : 0
    const picks = income || old ? [] : Core.suggest(D.buys, d.lines[0].name, 8)
    const before = !income && !old && g.same
    const price = toNum(d.lines[0].price)
    const drift = before && price != null && before.line.price != null ? price - before.line.price : 0

    const submit = e => {
      e.preventDefault()
      const r = entryOf(d, g, D, now, old)
      if (!r.error) return onSave(r, d)
      setErr(r)
      const el = document.getElementById(`${p}-${r.field}`)
      if (el) el.focus()
    }
    /** 照上次填。那張單有很多品項時，只帶這一項 */
    const fill = ({ line, t }) => {
      const x = draftOf({ txn: t })
      const one = x.lines.length > 1
      set({
        lines: [one ? { name: line.name, price: str(line.price), qty: str(line.qty) } : x.lines[0], ...d.lines.slice(1)],
        rate: one ? d.rate : x.rate, paid: one ? '' : x.paid, open: !one && x.rate ? [...new Set([...d.open, 'rate'])] : d.open,
        shop: x.shop, cat: x.cat, pay: x.pay, channel: x.channel,
      })
    }
    const toggle = (k, reset) => set(d.open.includes(k) ? { open: d.open.filter(x => x !== k), [k]: reset } : { open: [...d.open, k] })
    const step = (id, n) => set({ shares: { ...d.shares, [id]: Math.max(0, Math.min(99, (d.shares[id] || 0) + n)) } })

    const cell = (k, label, w, control, cls = '') => html`
      <div class=${`cell w${w} ${cls} ${err && err.field === k ? 'bad' : ''}`}><label for=${`${p}-${k}`}>${label}</label>${control}</div>`
    const field = (k, value, onInput, more) => html`<input id=${`${p}-${k}`} value=${value} onInput=${e => onInput(e.target.value)} ...${more} />`
    const NUM = { inputmode: 'decimal' }
    const chip = (on, label, onClick) => html`<button type="button" class="chip" aria-pressed=${!!on} onClick=${onClick}>${label}</button>`

    return html`
      <form ref=${form} class="sheet" autocomplete="off" novalidate onSubmit=${submit}>
        <header>
          <h2>${title || `${KINDS.find(k => k[0] === d.kind)[1]}單`}</h2>
          <div class="seg" role="group" aria-label="類型">
            ${KINDS.map(([k, label]) => html`<button key=${k} type="button" aria-pressed=${d.kind === k} onClick=${() => set({ kind: k })}>${label}</button>`)}
          </div>
          ${serial && html`<span class="serial num">No. ${serial}</span>`}
          ${onClose && html`<${CloseX} onClick=${onClose} />`}
        </header>
        <div class="cells">
          ${cell('name', income ? '收入來源' : '品項', income ? 12 : 7, field('name', d.lines[0].name, v => setLine(0, { name: v })))}
          ${!income && cell('shop', '店家／品牌', 5, field('shop', d.shop, v => set({ shop: v })))}
          ${before ? html`
            <div class="cell w12 picks">
              <span>上次 ${dateText(before.t.date)}${before.t.shop && `在${before.t.shop}`}${before.line.price != null && `，單價 ${unit(before.line.price)}`}${drift !== 0 && html`<b class="num">，這次${drift > 0 ? '貴' : '便宜'} ${unit(Math.abs(drift))}</b>`}</span>
              ${chip(false, '照上次填', () => fill(before))}
            </div>`
          : picks.length > 0 && html`
            <div class="cell w12 picks"><div class="chips slide">
              ${picks.map(s => html`<button key=${s.line.name} type="button" class="chip" onClick=${() => fill(s)}>${s.line.name}${s.line.price != null && html`<span class="dim num">${unit(s.line.price)}</span>`}</button>`)}
            </div></div>`}
          ${cell('price0', income ? '金額' : '單價', income ? 12 : 4, field('price0', d.lines[0].price, v => setLine(0, { price: v }), NUM))}
          ${!income && cell('qty0', '數量', 3, field('qty0', d.lines[0].qty, v => setLine(0, { qty: v }), { ...NUM, placeholder: '1' }))}
          ${!income && cell('paid', money.diff ? `實付（原 ${fmt(money.auto)}）` : '實付', 5, field('paid', d.paid, v => set({ paid: v }), { ...NUM, placeholder: fmt(money.auto) }), d.paid ? '' : 'auto')}
        </div>
        ${!income && d.lines.length > 1 && html`
          <div class="lines">
            ${d.lines.slice(1).map((l, j) => {
              const i = j + 1
              return html`<div key=${i}>
                <input aria-label=${`第 ${i + 1} 項品項`} placeholder=${`第 ${i + 1} 項`} value=${l.name} onInput=${e => setLine(i, { name: e.target.value })} />
                <input id=${`${p}-price${i}`} aria-label=${`第 ${i + 1} 項單價`} placeholder="單價" inputmode="decimal" value=${l.price} onInput=${e => setLine(i, { price: e.target.value })} />
                <input id=${`${p}-qty${i}`} aria-label=${`第 ${i + 1} 項數量`} placeholder="1" inputmode="decimal" value=${l.qty} onInput=${e => setLine(i, { qty: e.target.value })} />
                <button type="button" aria-label=${`移除第 ${i + 1} 項`} onClick=${() => set({ lines: d.lines.filter((_, k) => k !== i) })}>✕</button>
              </div>`
            })}
          </div>`}
        <div class="cells">
          ${!income && d.open.includes('rate') && cell('rate', '折扣（95 或 0.95）', 12, field('rate', d.rate, v => set({ rate: v }), NUM))}
          ${split && cell('payer', '付款人', 12, html`<${Select} id=${`${p}-payer`} value=${payer} options=${D.members.map(m => [m.id, who(D, m.id)])} blank=${payer ? null : '選付款人'} onChange=${v => set({ payer: v })} />`)}
          ${split && html`
            <div class="cell w12"><span>分攤份數</span><div class="shares">
              ${D.members.map(m => {
                const part = Core.shareAmounts(money.total, d.shares, D.members)[m.id]
                return html`<div class="step" key=${m.id}>
                  <span>${m.name}</span>
                  <button type="button" aria-label=${`${m.name}少一份`} onClick=${() => step(m.id, -1)}>−</button>
                  <b class="num">${d.shares[m.id] || 0}</b>
                  <button type="button" aria-label=${`${m.name}多一份`} onClick=${() => step(m.id, 1)}>＋</button>
                  <small class="num">${D.members.some(x => d.shares[x.id] > 0) ? fmt(part) : 0} 元</small>
                </div>`
              })}
            </div></div>`}
          ${income && cell('pay', '入帳方式', 5, html`<${Select} id=${`${p}-pay`} value=${g.pay} options=${payOptions(D)[1].options} onChange=${v => set({ pay: v })} />`)}
          ${!income && mePays && cell('pay', '付款', g.card ? 7 : 12, html`<${Select} id=${`${p}-pay`} value=${g.pay} options=${payOptions(D)} onChange=${v => set({ pay: v, channel: '' })} />`)}
          ${!income && mePays && g.card && cell('channel', back ? `通道（回饋約 ${fmt(back)}）` : '通道', 5, html`<${Select} id=${`${p}-channel`} value=${g.channel} options=${CHANNELS} onChange=${v => set({ channel: v })} />`)}
          ${!income && mePays && better && html`
            <div class="cell w12 picks"><span>${channelName(g.channel)} 用 ${better.card.name} 回饋 ${better.rate}% 比較高</span>${chip(false, '改用這張', () => set({ pay: `c:${better.card.id}`, channel: g.channel }))}</div>`}
          ${cell('date', '日期', 7, html`<input id=${`${p}-date`} type="date" value=${d.date || (old ? '' : now)} onInput=${e => set({ date: e.target.value })} />`)}
          ${!income && cell('cat', '類別', 5, html`<${Select} id=${`${p}-cat`} value=${g.cat} options=${same(D.cats)} onChange=${v => set({ cat: v })} />`)}
          ${!income && mePays && d.open.includes('link') && cell('link', '算進哪個專案', 12, html`
            <${Select} id=${`${p}-link`} value=${d.link} blank="選專案項目" onChange=${v => set({ link: v })}
              options=${D.projects.map(x => ({ label: x.name, options: x.rows.map(r => [`${x.id}/${r.id}`, `${r.item}（未付 ${fmt(Core.rowCalc(r, x.sponsors).unpaid)}）`]) }))} />`)}
          ${d.open.includes('note') && cell('note', '備註', 12, field('note', d.note, v => set({ note: v })))}
        </div>
        <div class="foot">
          <div class="chips">
            ${!income && chip(false, '＋品項', () => set({ lines: [...d.lines, blankLine()] }))}
            ${!income && chip(d.open.includes('rate'), '折扣', () => toggle('rate', ''))}
            ${!income && D.members.length > 1 && chip(split, '分帳', () => set({ shares: split ? null : evenly(D), payer: '' }))}
            ${!income && mePays && D.projects.some(x => x.rows.length) && chip(d.open.includes('link'), '專案', () => toggle('link', ''))}
            ${chip(d.open.includes('note'), '備註', () => toggle('note', ''))}
          </div>
          ${err && html`<p class="err" role="alert">${err.error}</p>`}
          <div class="row-btns">
            ${onDelete && html`<button type="button" class="sec danger" onClick=${onDelete}>刪除</button>`}
            <button class="pri big-btn">${old ? '存檔' : '記下'}</button>
          </div>
        </div>
      </form>`
  }

  // ---------- 一般的填寫視窗（卡片、固定支出、專案項目…） ----------

  const flat = (v, pre = '') => Object.entries(v || {}).reduce((out, [k, x]) => {
    if (x && typeof x === 'object' && !Array.isArray(x)) return { ...out, ...flat(x, `${pre}${k}.`) }
    return { ...out, [pre + k]: typeof x === 'number' ? String(x) : x == null ? '' : x }
  }, {})
  function unflat(v) {
    const out = {}
    for (const [k, x] of Object.entries(v)) {
      const [a, b] = k.split('.')
      if (b) (out[a] = out[a] || {})[b] = x
      else out[a] = x
    }
    return out
  }

  /** 一串名字：成員、贊助人 */
  function Names({ id, value, onChange, locked = () => false, add }) {
    return html`<div class="names">
      ${value.map((m, i) => html`<div key=${m.id}>
        <input id=${`${id}-${i}`} aria-label=${`第 ${i + 1} 位`} value=${m.name} onInput=${e => onChange(value.map(x => (x.id === m.id ? { ...x, name: e.target.value } : x)))} />
        ${locked(m.id) ? html`<small class="dim">有紀錄</small>` : html`<button type="button" aria-label=${`移除${m.name}`} onClick=${() => onChange(value.filter(x => x.id !== m.id))}>✕</button>`}
      </div>`)}
      <button type="button" class="chip" onClick=${() => onChange([...value, { id: Core.newId(), name: '' }])}>${add}</button>
    </div>`
  }

  function FormDialog({ title, fields, init, note, onDraft, onSave, onDelete, onClose }) {
    const [d, setD] = useState(() => flat(init))
    const [err, setErr] = useState(null)
    useLayoutEffect(() => { onDraft(unflat(d)) }, [d])
    const set = (k, v) => { setErr(null); setD(x => ({ ...x, [k]: v })) }
    const submit = e => {
      e.preventDefault()
      const out = {}
      const bad = (f, text) => {
        setErr({ k: f.k, text })
        const el = document.getElementById(`f-${f.k}`)
        if (el) el.focus()
      }
      for (const f of fields) {
        let v = typeof d[f.k] === 'string' ? d[f.k].trim() : d[f.k]
        if (f.type === 'num' && v) {
          v = toNum(v)
          if (v == null) return bad(f, `${f.label}要填數字`)
          if (f.max && (v < 1 || v > f.max || v % 1)) return bad(f, `${f.label}要填 1 到 ${f.max}`)
        }
        if (f.type === 'names') v = (v || []).map(x => ({ ...x, name: x.name.trim() })).filter(x => x.name)
        if (f.need && (v == null || v === '')) return bad(f, `${f.label}還沒填`)
        out[f.k] = v === '' || v === undefined ? null : v
      }
      onSave(unflat(out))
    }
    const control = f => {
      const id = `f-${f.k}`
      const v = d[f.k]
      if (f.type === 'select') return html`<${Select} id=${id} value=${v || ''} options=${f.options} blank=${f.blank} onChange=${x => set(f.k, x)} />`
      if (f.type === 'names') return html`<${Names} id=${id} value=${v || []} add=${f.add} locked=${f.locked} onChange=${x => set(f.k, x)} />`
      return html`<input id=${id} type=${f.type === 'date' ? 'date' : 'text'} inputmode=${f.type === 'num' ? 'decimal' : null} placeholder=${f.hint ? f.hint(unflat(d)) : null} value=${v ?? ''} onInput=${e => set(f.k, e.target.value)} />`
    }
    return html`
      <${Modal} title=${title} onClose=${onClose}>
        <form class="sheet" autocomplete="off" novalidate onSubmit=${submit}>
          <header><h2>${title}</h2><${CloseX} onClick=${onClose} /></header>
          <div class="cells">
            ${fields.map(f => (f.type === 'check'
              ? html`<div class="cell w12 check" key=${f.k}><input id=${`f-${f.k}`} type="checkbox" checked=${!!d[f.k]} onChange=${e => set(f.k, e.target.checked)} /><label for=${`f-${f.k}`}>${f.label}</label></div>`
              : html`<div class=${`cell w${f.w || 6} ${err && err.k === f.k ? 'bad' : ''} ${f.hint && !d[f.k] ? 'auto' : ''}`} key=${f.k}><label for=${`f-${f.k}`}>${f.label}</label>${control(f)}</div>`))}
          </div>
          <div class="foot">
            ${note && html`<p class="dim num">${note(unflat(d))}</p>`}
            ${err && html`<p class="err" role="alert">${err.text}</p>`}
            <div class="row-btns">
              ${onDelete && html`<button type="button" class="sec danger" onClick=${onDelete}>刪除</button>`}
              <button class="pri big-btn">存檔</button>
            </div>
          </div>
        </form>
      <//>`
  }

  // ---------- 1. 記帳 ----------

  /** find 是搜尋字；null 代表沒在搜尋。手機上搜尋時只留結果，其他先收起來 */
  function Ledger({ D, board, now, ym, setYm, act, formNo, find, setFind }) {
    const [cat, setCat] = useState('')
    const box = useRef(null)
    const finding = find != null
    const key = (find || '').trim().toLowerCase()
    const cur = ymOf(now)
    const last = D.all[0] && D.all[0].date && ymOf(D.all[0].date) > cur ? ymOf(D.all[0].date) : cur
    const view = useMemo(() => Core.monthView({ ...D, ym }), [D, ym])
    // 跟上個月比：這個月過一半就只比前半，兩邊都只算到同一天（先記好、還沒扣的固定支出不算）
    const upto = ym === cur ? +now.slice(8) : 0
    const before = useMemo(() => Core.monthView({ ...D, ym: addYm(ym, -1), upto }), [D, ym, upto])
    const soFar = useMemo(() => Core.monthView({ ...D, ym, upto }), [D, ym, upto])
    const end = ym < addYm(cur, -11) || ym > cur ? ym : cur
    const months = useMemo(() => Array.from({ length: 12 }, (_, i) => {
      const m = addYm(end, i - 11)
      return { ym: m, sum: Core.monthView({ ...D, ym: m }).daily }
    }), [D, end])

    useEffect(() => { act.store.loadBack(addYm(ym, -1)) }, [ym])
    // 找「上次什麼時候買」常常要翻很久以前，一開始搜尋就把全部月份載進來
    useEffect(() => { if (finding) act.store.loadBack('2000-01') }, [finding])
    // 手機一點搜尋框就只留結果，因為鍵盤會佔掉半個畫面；電腦等打了字才換，清單不會點一下就不見
    useLayoutEffect(() => { if (finding && box.current) box.current.focus() }, [finding])
    useEffect(() => { setCat('') }, [formNo]) // 剛記的那筆不能被篩掉
    const go = m => { setYm(m); setCat('') }

    const shown = useMemo(() => {
      if (!key) return D.all.filter(t => t.date && ymOf(t.date) === ym && (!t.payer || t.mine) && (!cat || (t.cat === cat && !t.project && t.kind !== 'in')))
      return D.all.filter(t => [t.shop, t.note, t.cat, t.card && cardName(D, t.card), t.method, ...(t.lines || []).map(l => l.name), ...D.projects.filter(p => p.id === t.project).map(p => p.name)].some(s => has(s, key)))
    }, [D, ym, key, cat])
    const days = []
    for (const t of shown.slice(0, 300)) {
      if (!days.length || days[days.length - 1].date !== t.date) days.push({ date: t.date, rows: [] })
      days[days.length - 1].rows.push(t)
    }
    const spent = rows => sumOf(rows.filter(t => t.kind !== 'in' && (key || !t.project)), t => t.mine)

    const [notes, older] = foldOld(board.flatMap(b => b.dues.map(s => ({ b, s }))).filter(x => x.s.owe > 0 && Core.diffDays(now, x.s.due) <= 10), now)
    const unposted = Core.fixedDue(D.fixed, cur).filter(f => !D.txnById.has(fixedId(f, cur)))
    const gap = soFar.daily - before.daily
    const year = months.filter(m => m.sum > 0).length > 1 && html`<${Year} months=${months} ym=${ym} go=${go} />`
    const mine = D.txns.filter(t => ymOf(t.date) === cur).length

    const nav = html`
      <div class="month">
        <button type="button" aria-label="上個月" onClick=${() => go(addYm(ym, -1))}>‹</button>
        <h2>${ym.slice(0, 4)} 年 ${+ym.slice(5)} 月花費</h2>
        <button type="button" aria-label="下個月" disabled=${ym >= last} onClick=${() => go(addYm(ym, 1))}>›</button>
      </div>`

    return html`
      <${Band} nav=${nav} big=${fmt(view.daily)} stats=${[
        before.rows.length > 0 && [ym === cur ? '比上個月同期' : '比前一個月', `${gap >= 0 ? '多' : '少'} ${fmt(Math.abs(gap))}`],
        view.project !== 0 && ['專案另計', fmt(view.project)],
        view.income !== 0 && ['收入', fmt(view.income)],
      ]}>${year}<//>
      <div class=${`wrap two ${finding ? 'finding' : ''}`}>
        <div class="side">
          <${EntryForm} key=${formNo} p="e" D=${D} now=${now} init=${kept.draft || blank()} serial=${String(mine + 1).padStart(3, '0')} onDraft=${d => { kept.draft = d }} onSave=${act.addEntry} />
          ${(notes.length > 0 || older.length > 0 || unposted.length > 0) && html`
            <ul class="notes">
              ${notes.map(({ b, s }) => html`<li key=${b.key + s.closing}>
                <div>${b.bank} ${monthName(s.closing)}卡費 <b class="num">${fmt(s.owe)}</b> 元<br /><${DueBy} s=${s} now=${now} /></div>
                <button type="button" class="sec" onClick=${() => act.paid(b, s)}>繳了</button>
              </li>`)}
              ${older.length > 0 && html`<li key="old">
                <div>更早的 ${older.length} 期卡費還沒標記<br /><small class="dim num">共 ${fmt(sumOf(older, x => x.s.owe))} 元</small></div>
                <button type="button" class="sec" onClick=${() => act.paidAll(older)}>都繳了</button>
              </li>`}
              ${unposted.length > 0 && html`<li key="fx">
                <div>${unposted.length} 筆固定支出這個月還沒記<br /><small class="dim num">共 ${fmt(sumOf(unposted, f => f.amount))} 元</small></div>
                <button type="button" class="sec" onClick=${() => act.postFixed(unposted, cur)}>記進來</button>
              </li>`}
            </ul>`}
        </div>
        <div>
          ${!finding && view.cats.length > 0 && html`
            <section key="cats">
              <div class="sec-h"><h2>花在哪裡</h2>${cat && html`<button type="button" class="link" onClick=${() => setCat('')}>看全部</button>`}</div>
              <div class="bars">
                ${view.cats.map(c => html`
                  <button key=${c.cat} type="button" aria-pressed=${cat === c.cat} onClick=${() => setCat(cat === c.cat ? '' : c.cat)}>
                    <span>${c.cat}</span><i style=${`width:${Math.max(0, (c.amount / Math.max(1, view.cats[0].amount)) * 100)}%`}></i><span class="num">${fmt(c.amount)}</span>
                  </button>`)}
              </div>
            </section>`}
          ${!finding && year && html`<section key="year" class="flow"><div class="sec-h"><h2>近 12 個月</h2></div>${year}</section>`}
          <section key="list">
            <div class="sec-h">
              ${!finding && html`<h2>${cat ? `${cat}明細` : `${+ym.slice(5)} 月明細`}</h2>`}
              <input id="q" ref=${box} class="search" type="search" aria-label="搜尋全部月份" placeholder="找品項、店家" value=${find || ''} onFocus=${() => { if (!finding && matchMedia('(max-width: 999px)').matches) setFind('') }} onInput=${e => setFind(e.target.value)} />
              ${finding && html`<button type="button" class="link" onClick=${() => setFind(null)}>取消</button>`}
            </div>
            ${finding && !key && html`<p class="empty">打品項、店家、類別或卡名，會從所有月份裡找。</p>`}
            ${key && shown.length > 0 && html`<p class="day num"><span>${shown.length} 筆</span><span>共 ${fmt(spent(shown))}</span></p>`}
            ${(!finding || key) && days.map(g => html`<div key=${g.date || 'x'}>
              <p class="day num"><span>${dateText(g.date)}</span>${spent(g.rows) !== 0 && html`<span>${fmt(spent(g.rows))}</span>`}</p>
              <ul>${g.rows.map(t => html`<${Row} key=${t.id} t=${t} D=${D} q=${key} act=${act} />`)}</ul>
            </div>`)}
            ${(!finding || key) && shown.length > 300 && html`<p class="empty">只列出最近 300 筆，多打幾個字可以縮小範圍。</p>`}
            ${key && !shown.length && html`<${Empty} title="沒有找到">換個品項或店家的寫法試試。<//>`}
            ${!finding && !shown.length && html`<${Empty} title="這個月還沒有紀錄">${ym === cur ? '填好支出單按「記下」，就會照日期排在這裡。' : ''}<//>`}
          </section>
        </div>
      </div>`
  }

  // ---------- 2. 信用卡 ----------

  /** 過期超過一個月還沒標記的，多半是繳了忘記按。兩期以上就收成一列，不然每個月會多好幾列紅字 */
  function foldOld(list, now) {
    const sorted = [...list].sort((a, b) => (a.s.due < b.s.due ? -1 : 1))
    const cut = sorted.filter(x => Core.diffDays(now, x.s.due) < -30).length
    return cut > 1 ? [sorted.slice(cut), sorted.slice(0, cut)] : [sorted, []]
  }

  function DueBy({ s, now }) {
    const left = Core.diffDays(now, s.due)
    return html`<small class=${left < 0 ? 'late' : 'dim'}>${md(s.due)} 前繳，${leftText(left)}</small>`
  }

  function Bill({ b, s, now, act }) {
    const [v, setV] = useState(str(s.billed))
    useEffect(() => { setV(str(s.billed)) }, [s.billed])
    const id = `b-${b.key}-${s.closing}`
    const keep = () => {
      const n = toNum(v)
      if (v.trim() && n == null) return setV(str(s.billed))
      if (n !== s.billed) act.mark(b, s, { billed: n }, n == null ? '帳單金額清掉了' : '帳單金額記下了')
    }
    return html`
      <div class="bill">
        <div>${monthName(s.closing)}帳單<br /><${DueBy} s=${s} now=${now} /></div>
        <div class="amt num">${fmt(s.owe)}</div>
        <div class="btns">
          <label for=${id}>帳單寫</label>
          <input id=${id} class="num" inputmode="decimal" placeholder=${fmt(s.sum)} value=${v} onInput=${e => setV(e.target.value)} onChange=${keep} />
          <button type="button" class="pri" onClick=${() => act.paid(b, s)}>繳了</button>
        </div>
        ${s.gap !== 0 && html`<small class="gap num">${s.gap > 0 ? `比記的多 ${fmt(s.gap)}，可能有漏記` : `比記的少 ${fmt(-s.gap)}，可能還沒入帳`}</small>`}
      </div>`
  }

  /** 一家銀行一張：待繳的、這期累積、上一張付訖的、額度、明細 */
  function Slip({ b, D, now, act }) {
    const [all, setAll] = useState(false)
    const [dues, older] = foldOld(b.dues.map(s => ({ b, s })), now)
    const items = [...b.dues, b.current, ...b.later].flatMap(s => s.txns.map(t => ({ t, s })))
    const paid = b.lastPaid
    const pct = b.limit ? Math.min(100, (b.used / b.limit) * 100) : 0
    return html`
      <section class="sheet slip">
        <header><h3>${b.bank}</h3><p class="who">${b.cards.map(c => c.name).join('、')}</p><p class="num">${b.close} 日結帳<br />${b.due} 日繳款</p></header>
        ${older.length > 0 && html`
          <div class="bill">
            <div>更早的 ${older.length} 期<br /><small class="dim">還沒標記繳了沒</small></div><div class="amt num">${fmt(sumOf(older, x => x.s.owe))}</div>
            <div class="btns"><button type="button" class="pri" onClick=${() => act.paidAll(older)}>都繳了</button><button type="button" class="link" aria-expanded=${all} onClick=${() => setAll(!all)}>${all ? '收起來' : '一期一期看'}</button></div>
          </div>`}
        ${[...(all ? older : []), ...dues].map(({ s }) => html`<${Bill} key=${s.closing} b=${b} s=${s} now=${now} act=${act} />`)}
        <div class="bill now"><div>這期累積<br /><small class="dim">${md(b.current.closing)} 結帳，${md(b.current.due)} 前繳</small></div><div class="amt num">${fmt(b.current.sum)}</div></div>
        ${b.later.map(s => html`<div class="bill now" key=${s.closing}><div>${monthName(s.closing)}結帳的</div><div class="amt num">${fmt(s.sum)}</div></div>`)}
        ${paid && html`<div class="bill"><div>${monthName(paid.closing)}帳單 <span class="num">${fmt(paid.owe)}</span><br /><button type="button" class="link" onClick=${() => act.mark(b, paid, { paid: null }, '改回還沒繳')}>還沒繳，改回來</button></div><span class="stamp">付訖 ${md(paid.paid)}</span></div>`}
        ${b.limit > 0 && html`<div class="meter num"><p><span>已用額度 ${fmt(b.used)}</span><span>還能刷 ${fmt(b.limit - b.used)}</span></p><div><i style=${`width:${Math.max(0, pct)}%`}></i></div></div>`}
        ${items.length > 0 && html`
          <details>
            <summary>${items.length} 筆明細</summary>
            <ul>${items.map(({ t, s }) => html`
              <li class="line" key=${t.id}>
                <div>${Core.itemOf(t) || '沒寫品項'}<small class="num">${md(t.date)}・${cardName(D, t.card)}・${monthName(s.closing)}帳單</small></div>
                <span class="amt">${fmt(Core.signed(t))}</span>
                <button type="button" class="link" onClick=${() => act.shift(t, t.shift ? null : 1)}>${t.shift ? '移回來' : '移到下期'}</button>
              </li>`)}</ul>
          </details>`}
      </section>`
  }

  function Cards({ D, board, now, act }) {
    if (!D.cards.length) {
      return html`
        <${Band} title="信用卡" big="0" />
        <div class="wrap"><${Empty} title="還沒有信用卡">加進來之後，刷卡會自動歸到對的那一期帳單。<//>
          <p><button type="button" class="pri" onClick=${() => act.open({ type: 'card' })}>新增卡片</button></p></div>`
    }
    const owe = sumOf(board, b => b.owe)
    const next = foldOld(board.flatMap(b => b.dues.map(s => ({ b, s }))).filter(x => x.s.owe > 0), now)[0][0]
    const best = Object.fromEntries(CHANNELS.map(([k]) => [k, Core.bestCard(D.cards, k)]))
    return html`
      <${Band} title="待繳卡費" big=${fmt(owe)} stats=${[
        next && ['最近要繳', `${next.b.bank} ${md(next.s.due)}，${leftText(Core.diffDays(now, next.s.due))}`],
        ['還沒結帳的', fmt(sumOf(board, b => b.current.sum + sumOf(b.later, s => s.sum)))],
      ]} />
      <div class="wrap">
        <div class="slips">${board.map(b => html`<${Slip} key=${b.key} b=${b} D=${D} now=${now} act=${act} />`)}</div>
        <section>
          <div class="sec-h"><h2>每張卡的回饋</h2><button type="button" class="sec" onClick=${() => act.open({ type: 'card' })}>新增卡片</button></div>
          <div class="tbl"><table class="rates">
            <thead><tr><th>卡片</th>${CHANNELS.map(([k, n]) => html`<th key=${k}>${n}</th>`)}</tr></thead>
            <tbody>${D.cards.map(c => html`
              <tr key=${c.id}>
                <td><button type="button" onClick=${() => act.open({ type: 'card', id: c.id })}>${c.name}<small>${c.bank}</small></button></td>
                ${CHANNELS.map(([k]) => {
                  const r = c.rates && c.rates[k]
                  return html`<td key=${k} class=${best[k] && best[k].card.id === c.id ? 'best' : ''}>${r ? `${r}%` : ''}</td>`
                })}
              </tr>`)}</tbody>
          </table></div>
          <p class="hint">點卡片名稱可以改結帳日、額度和回饋。填了回饋，記帳時會提醒哪張比較划算。</p>
        </section>
      </div>`
  }

  // ---------- 3. 固定 ----------

  function Fixed({ D, now, act }) {
    if (!D.fixed.length) {
      return html`
        <${Band} title="每個月固定要付" big="0" />
        <div class="wrap"><${Empty} title="還沒有固定支出">房租、訂閱、保險這類每月或每年要付的，加一次就好。<//>
          <p><button type="button" class="pri" onClick=${() => act.open({ type: 'fixed' })}>新增項目</button></p></div>`
    }
    const ym = ymOf(now)
    const due = Core.fixedDue(D.fixed, ym).map(f => ({ ...f, txn: D.txnById.get(fixedId(f, ym)) }))
    const todo = due.filter(f => !f.txn)
    const on = D.fixed.filter(f => !f.off)
    const monthly = sumOf(on, f => f.monthly || 0)
    const yearly = sumOf(on, f => f.yearly || 0)
    const unpriced = on.filter(f => !Core.fixedYear(f)).length
    return html`
      <${Band} title="每個月固定要付" big=${fmt(monthly)} stats=${[
        ['一年總共', fmt(sumOf(on, Core.fixedYear))],
        due.length > 0 && [`${monthName(now)}已記`, `${due.length - todo.length} / ${due.length} 筆`],
      ]} />
      <div class="wrap two">
        <div>
          <section>
            <div class="sec-h"><h2>${monthName(now)}要付的</h2>${todo.length > 1 && html`<button type="button" class="pri" onClick=${() => act.postFixed(todo, ym)}>全部記進來</button>`}</div>
            ${due.length ? html`<ul>${due.map(f => html`
              <li class="line" key=${f.id}>
                <div>${f.name}<small>${[f.txn ? `${md(f.txn.date)} 已記` : f.day && `${f.day} 日扣款`, f.card ? cardName(D, f.card) : f.method].filter(Boolean).join('・')}</small></div>
                <span class="amt num">${fmt(f.txn ? f.txn.amount : f.amount)}</span>
                ${f.txn ? html`<span class="stamp">已記</span>` : html`<button type="button" class="sec" onClick=${() => act.postFixed([f], ym)}>記進來</button>`}
              </li>`)}</ul>
              ${due.some(f => !f.day || !(f.card || f.method)) && html`<p class="hint">在項目裡設好扣款日和付款方式，記進來就會落在對的日期和那一期帳單。</p>`}` : html`<${Empty} title="這個月沒有要付的">填了金額的項目會列在這裡。<//>`}
          </section>
        </div>
        <div>
          <section>
            <div class="sec-h"><h2>全部項目</h2><button type="button" class="sec" onClick=${() => act.open({ type: 'fixed' })}>新增項目</button></div>
            <div class="tbl"><table>
              <thead><tr><th>項目</th><th>月</th><th>年</th><th>總共</th></tr></thead>
              <tbody>${D.fixed.map(f => html`
                <tr key=${f.id} class=${f.off ? 'dim' : ''}>
                  <td><button type="button" onClick=${() => act.open({ type: 'fixed', id: f.id })}>${f.name}${(f.off || f.note || f.month) && html`<small>${[f.off && '停用', f.month && `${f.month} 月繳`, f.note].filter(Boolean).join('・')}</small>`}</button></td>
                  <td>${f.monthly ? fmt(f.monthly) : ''}</td><td>${f.yearly ? fmt(f.yearly) : ''}</td><td class="auto">${Core.fixedYear(f) ? fmt(Core.fixedYear(f)) : ''}</td>
                </tr>`)}</tbody>
              <tfoot><tr><td>合計</td><td>${fmt(monthly)}</td><td>${fmt(yearly)}</td><td>${fmt(monthly * 12 + yearly)}</td></tr></tfoot>
            </table></div>
            ${unpriced > 0 && html`<p class="hint">還有 ${unpriced} 項沒填金額，點名稱補上，總共才會準。</p>`}
          </section>
        </div>
      </div>`
  }

  // ---------- 4. 專案 ----------

  function Projects({ D, act, pid, setPid }) {
    const x = D.projects.find(p => p.id === pid) || D.projects[0]
    if (!x) {
      return html`
        <${Band} title="專案" big="0" />
        <div class="wrap"><${Empty} title="還沒有專案">婚禮、裝潢、旅行這種要分很多筆付的，開一個專案就看得到還剩多少沒付。<//>
          <p><button type="button" class="pri" onClick=${() => act.open({ type: 'project' })}>新增專案</button></p></div>`
    }
    const s = Core.projectSums(x.rows, x.sponsors)
    const rows = x.rows.map(r => ({ r, c: Core.rowCalc(r, x.sponsors) }))
    const money = n => (n ? fmt(n) : '')
    const pay = (r, c) => act.open({ type: 'entry', preset: { lines: [{ name: r.item, price: str(Core.ntd(c.unpaid)), qty: '' }], shop: r.brand || '', link: `${x.id}/${r.id}`, open: ['link'] } })
    const state = (r, c) => (r.skip ? html`<small class="dim">不計入</small>`
      : c.unpaid > 0 ? html`<button type="button" class="sec" onClick=${() => pay(r, c)}>付一筆</button>`
      : c.paid > 0 || c.cost > 0 ? html`<span class="stamp">付訖</span>` : null)
    return html`
      <${Band} title=${`${x.name}還要付`} big=${fmt(s.unpaid)} stats=${[
        x.date && ['日期', dateText(x.date)],
        ['總支出', fmt(s.cost)], s.cost !== s.self && ['贊助', fmt(s.cost - s.self)], ['自付', fmt(s.self)], ['已付', fmt(s.paid)],
      ]} />
      <div class="wrap">
        <div class="chips">
          ${D.projects.map(p => html`<button key=${p.id} type="button" class="chip" aria-pressed=${p.id === x.id} onClick=${() => setPid(p.id)}>${p.name}</button>`)}
          <button type="button" class="chip" onClick=${() => act.open({ type: 'project' })}>＋專案</button>
        </div>
        <section>
          <div class="sec-h">
            <h2>${x.rows.length} 個項目</h2>
            <div class="row-btns"><button type="button" class="link" onClick=${() => act.open({ type: 'project', id: x.id })}>改專案</button><button type="button" class="sec" onClick=${() => act.open({ type: 'row', pid: x.id })}>新增項目</button></div>
          </div>
          ${!x.rows.length && html`<${Empty} title="還沒有項目">把要花錢的項目列出來，付款時按「付一筆」。<//>`}
          ${x.rows.length > 0 && html`
            <div class="tbl wide"><table>
              <thead><tr><th>項目</th><th class="l">品牌</th><th>數量</th><th>金額</th><th>支出</th>${x.sponsors.map(m => html`<th key=${m.id}>${m.name}</th>`)}<th>自付額</th><th>已付</th><th>未付</th><td></td></tr></thead>
              <tbody>${rows.map(({ r, c }) => html`
                <tr key=${r.id} class=${r.skip ? 'dim' : ''}>
                  <td><button type="button" onClick=${() => act.open({ type: 'row', pid: x.id, id: r.id })}>${r.item}${r.note && html`<small>${r.note}</small>`}</button></td>
                  <td class="l">${r.brand}</td><td>${r.qty == null ? '' : unit(r.qty)}</td><td>${r.price == null ? '' : unit(r.price)}</td><td class="auto">${fmt(c.cost)}</td>
                  ${x.sponsors.map(m => html`<td key=${m.id}>${money(r.sp && r.sp[m.id])}</td>`)}
                  <td class="auto">${fmt(c.self)}</td><td>${money(c.paid)}</td><td class="auto"><b>${fmt(c.unpaid)}</b></td><td class="act">${state(r, c)}</td>
                </tr>`)}</tbody>
              <tfoot><tr><td colspan="4">合計</td><td>${fmt(s.cost)}</td>${x.sponsors.map(m => html`<td key=${m.id}>${money(s.sp[m.id])}</td>`)}<td>${fmt(s.self)}</td><td>${fmt(s.paid)}</td><td>${fmt(s.unpaid)}</td><td></td></tr></tfoot>
            </table></div>
            <div class="sheet narrow">
              ${rows.map(({ r, c }) => html`
                <div class=${`prow ${r.skip ? 'dim' : ''}`} key=${r.id}>
                  <button type="button" onClick=${() => act.open({ type: 'row', pid: x.id, id: r.id })}><b>${r.item}${r.brand && html`<i>${r.brand}</i>`}</b></button>
                  <span class="amt num">${c.unpaid > 0 && !r.skip ? html`<small class="dim">未付</small> ${fmt(c.unpaid)}` : fmt(c.cost)}</span>
                  <dl><div><dt>支出</dt><dd>${fmt(c.cost)}</dd></div>${c.sponsored > 0 && html`<div><dt>贊助</dt><dd>${fmt(c.sponsored)}</dd></div>`}<div><dt>已付</dt><dd>${fmt(c.paid)}</dd></div></dl>
                  <span class="act">${state(r, c)}</span>
                  ${c.self > 0 && c.paid > 0 && c.unpaid > 0 && html`<div class="track"><i style=${`width:${Math.min(100, (c.paid / c.self) * 100)}%`}></i></div>`}
                </div>`)}
            </div>`}
        </section>
      </div>`
  }

  // ---------- 5. 分帳 ----------

  function Split({ D, now, act }) {
    if (D.members.length < 2) {
      return html`
        <${Band} title="分帳" big="0" />
        <div class="wrap"><${Empty} title="還沒有一起分帳的人">加進名字，記帳時就能選誰付的、誰要分攤。<//>
          <p><button type="button" class="pri" onClick=${() => act.open({ type: 'settings' })}>新增成員</button></p></div>`
    }
    const { rows, transfers } = Core.settle(D.members, D.recs, D.pays)
    const mine = rows.find(r => r.id === D.me)
    const n = mine ? mine.balance : 0
    const cats = [...D.recs.reduce((m, r) => m.set(r.cat || OTHER, (m.get(r.cat || OTHER) || 0) + Core.signed(r)), new Map())].sort((a, b) => b[1] - a[1])
    const plain = id => (D.members.find(m => m.id === id) || {}).name
    const text = [`分帳結算（到 ${md(now)}）`, ...transfers.map(t => `${plain(t.from)} → ${plain(t.to)} ${fmt(t.amount)} 元`), ...(transfers.length ? [] : ['都結清了'])].join('\n')
    return html`
      <${Band} title=${!D.me ? '分帳總共' : n > 0 ? '別人要還你' : n < 0 ? '你要還別人' : '你這邊'} big=${!D.me ? fmt(sumOf(D.recs, Core.signed)) : n ? fmt(Math.abs(n)) : '結清了'} unit=${n || !D.me ? '元' : ''} stats=${mine ? [['你先付了', fmt(mine.paid)], ['該分攤', fmt(mine.owe)]] : []} />
      <div class="wrap two">
        <div>
          ${!D.me && html`<section class="notes"><p class="pick">你是哪一位？</p><div class="chips">${D.members.map(m => html`<button key=${m.id} type="button" class="chip" onClick=${() => act.setMe(m.id)}>${m.name}</button>`)}</div></section>`}
          <section class="sheet">
            <header><h2>結算</h2>${transfers.length > 0 && html`<button type="button" class="link" onClick=${() => act.copy(text)}>複製給大家</button>`}</header>
            ${transfers.map(t => html`
              <div class="move" key=${t.from + t.to}><span>${who(D, t.from)} → ${who(D, t.to)}</span><span class="amt num">${fmt(t.amount)}</span><button type="button" class="sec" onClick=${() => act.repay(t)}>還了</button></div>`)}
            ${!transfers.length && html`<div class="done"><span class="stamp">結清</span><span class="dim">目前沒有人欠誰。</span></div>`}
            <div class="tbl"><table>
              <thead><tr><th>成員</th><th>先付的</th><th>該分攤</th><th>還款</th><th>餘額</th></tr></thead>
              <tbody>${rows.map(r => html`<tr key=${r.id}><td>${r.name}</td><td>${fmt(r.paid)}</td><td>${fmt(r.owe)}</td><td>${r.sent - r.got ? fmt(r.sent - r.got, { sign: true }) : ''}</td><td class=${`auto ${r.balance > 0 ? 'up' : r.balance < 0 ? 'down' : ''}`}>${fmt(r.balance, { sign: true })}</td></tr>`)}</tbody>
            </table></div>
          </section>
          ${cats.length > 1 && html`
            <section>
              <div class="sec-h"><h2>分帳花在哪裡</h2></div>
              <div class="bars">${cats.map(([c, a]) => html`<div class="bar" key=${c}><span>${c}</span><i style=${`width:${Math.max(0, (a / Math.max(1, cats[0][1])) * 100)}%`}></i><span class="num">${fmt(a)}</span></div>`)}</div>
            </section>`}
        </div>
        <div>
          <section>
            <div class="sec-h"><h2>分帳紀錄</h2><button type="button" class="sec" onClick=${() => act.open({ type: 'entry', preset: { shares: evenly(D) } })}>記一筆分帳</button></div>
            ${D.recs.length ? html`<ul>${D.recs.map(r => html`
              <li key=${r.id}><button type="button" class="item" onClick=${() => act.open({ type: 'entry', id: r.id })}>
                <b>${Core.itemOf(r) || '沒寫品項'}${r.shop && r.shop !== Core.itemOf(r) && html`<i>${r.shop}</i>`}</b><span class="amt">${fmt(Core.signed(r))}</span>
                <small>${dateText(r.date)}・${who(D, r.payer)}付</small><small>${shareText(D, r.shares)}</small>
              </button></li>`)}</ul>` : html`<${Empty} title="還沒有分帳紀錄">誰先付了什麼，按「記一筆分帳」。<//>`}
          </section>
          ${D.pays.length > 0 && html`
            <section>
              <div class="sec-h"><h2>還款紀錄</h2></div>
              <ul>${D.pays.map(r => html`<li key=${r.id}><button type="button" class="item" onClick=${() => act.open({ type: 'repay', id: r.id })}><b>${who(D, r.from)} → ${who(D, r.to)}</b><span class="amt">${fmt(r.amount)}</span><small>${dateText(r.date)}${r.note ? `・${r.note}` : ''}</small></button></li>`)}</ul>
            </section>`}
        </div>
      </div>`
  }

  function shareText(D, shares) {
    if (!shares) return `${D.members.length} 人平分`
    const on = D.members.filter(m => shares[m.id] > 0)
    const even = on.every(m => shares[m.id] === shares[on[0].id])
    if (even && on.length === D.members.length) return `${on.length} 人平分`
    return on.map(m => (even ? m.name : `${m.name} ${shares[m.id]} 份`)).join('、') + (even && on.length > 1 ? '平分' : even ? '負擔' : '')
  }

  // ---------- 設定 ----------

  /** 匯出 CSV：一個品項一列，整張單的金額只寫在第一列，直接加總就是對的 */
  function csvOf(D) {
    const kind = Object.fromEntries(KINDS)
    const rows = [['日期', '類型', '品項', '店家／品牌', '單價', '數量', '小計', '我付的', '我負擔', '收入', '類別', '付款', '通道', '專案', '備註']]
    for (const t of [...D.all].reverse()) {
      const lines = t.lines && t.lines.length ? t.lines : [{}]
      const income = t.kind === 'in'
      const others = t.payer && t.payer !== D.me
      const project = D.projects.find(p => p.id === t.project)
      lines.forEach((l, i) => rows.push([
        t.date, kind[t.kind || 'out'], l.name, t.shop, l.price, l.price == null ? null : l.qty ?? 1, l.price == null ? null : Core.lineTotal(l),
        ...(i ? [null, null, null] : [income || others ? null : Core.signed(t), income ? null : Core.ntd(t.mine), income ? t.amount : null]),
        t.cat, t.payer ? payText(D, t) : t.card ? cardName(D, t.card) : t.method, channelName(t.channel), project && project.name, t.note,
      ]))
    }
    return Core.toCsv(rows)
  }

  function Settings({ D, cloud, act, onClose }) {
    const [cats, setCats] = useState(D.cats.join('\n'))
    const [methods, setMethods] = useState(D.methods.join('\n'))
    const [members, setMembers] = useState(D.members)
    const [me, setMe] = useState(D.me || '')
    const [dl, setDl] = useState(null)
    const [msg, setMsg] = useState('') // 視窗開著時外面的提示會被蓋住，所以寫在這裡
    const file = useRef(null)
    // 先拿到下載功能，按下去才來得及算在同一次點擊裡
    useEffect(() => { if (cloud) globalThis.claude.use('downloads').then(setDl) }, [])
    const used = useMemo(() => new Set([...D.recs.flatMap(r => [r.payer, ...Object.keys(r.shares || {}).filter(k => r.shares[k])]), ...D.pays.flatMap(p => [p.from, p.to]), D.me]), [D])
    const words = s => [...new Set(s.split('\n').map(x => x.trim()).filter(Boolean))]

    const save = e => {
      e.preventDefault()
      const people = members.map(m => ({ ...m, name: m.name.trim() })).filter(m => m.name || used.has(m.id)).map(m => (m.name ? m : { ...m, name: '沒有名字' }))
      const patch = {}
      if (words(cats).join() !== D.cats.join()) patch.cats = words(cats).length ? words(cats) : CATS
      if (words(methods).join() !== D.methods.join()) patch.methods = words(methods).length ? words(methods) : METHODS
      if (me && me !== D.me) patch.me = me
      act.run(async () => {
        if (JSON.stringify(people) !== JSON.stringify(D.members)) {
          await act.store.setMembers(people)
          if (!D.me || people.length === 1) patch.me = patch.me || (people[0] && people[0].id)
          else patch.me = patch.me || D.me
        }
        if (Object.keys(patch).length) await act.store.setBook(patch)
      }, '設定存好了')
      onClose()
    }
    const out = async (name, make) => {
      try {
        const data = await make()
        if (dl) await dl.save({ filename: name, data })
        else {
          const a = document.createElement('a')
          a.href = URL.createObjectURL(new Blob([data]))
          a.download = name
          a.click()
          setTimeout(() => URL.revokeObjectURL(a.href), 1000)
        }
      } catch (err) {
        if (!err || err.code !== 'declined') setMsg('這裡不能存檔，改用電腦的瀏覽器開這個頁面再下載。')
      }
    }
    const restore = async e => {
      const f = e.target.files[0]
      e.target.value = ''
      if (!f) return
      setMsg('還原中…')
      try {
        let data
        try { data = JSON.parse(await f.text()) } catch { throw { code: 'not_backup' } }
        await act.store.restore(data)
        onClose()
        act.say({ text: '備份還原好了' })
      } catch (err) { setMsg(errText(err)) }
    }
    const area = (id, label, v, set) => html`<div class="cell"><label for=${id}>${label}</label><textarea id=${id} value=${v} onInput=${e => set(e.target.value)}></textarea></div>`
    const canSave = !cloud || dl

    return html`
      <${Modal} title="設定" onClose=${onClose}>
        <form class="sheet" autocomplete="off" onSubmit=${save}>
          <header><h2>設定</h2><${CloseX} onClick=${onClose} /></header>
          <div class="cells">
            <div class="cell w12"><span>一起分帳的人</span><${Names} id="s-m" value=${members} onChange=${setMembers} locked=${id => used.has(id)} add="＋成員" /></div>
            ${members.length > 1 && html`<div class="cell w12"><label for="s-me">你是哪一位</label><${Select} id="s-me" value=${me} blank=${me ? null : '選一位'} options=${members.map(m => [m.id, m.name || '（還沒填名字）'])} onChange=${setMe} /></div>`}
            ${area('s-cats', '類別（一行一個）', cats, setCats)}
            ${area('s-methods', '付款方式（卡片以外）', methods, setMethods)}
          </div>
          <div class="foot">
            <button class="pri big-btn">存檔</button>
            <div class="row-btns">
              ${canSave && html`<button type="button" class="sec" onClick=${() => out(`記帳本-${today()}.csv`, async () => csvOf(derive(await act.store.dump())))}>匯出 CSV</button>
              <button type="button" class="sec" onClick=${() => out(`記帳本備份-${today()}.json`, async () => JSON.stringify(await act.store.dump()))}>下載備份</button>`}
              <button type="button" class="sec" onClick=${() => file.current.click()}>從備份還原</button>
              <input ref=${file} type="file" accept=".json,application/json" hidden onChange=${restore} />
            </div>
            ${msg && html`<p class="err" role="alert">${msg}</p>`}
            <p class="hint">${cloud ? '資料存在這個頁面自己的資料庫。記帳、卡片、固定、專案只有你看得到；分帳要你在分享時給對方編輯權限，對方才看得到、才能一起記。' : '資料只存在這台裝置的瀏覽器，清除瀏覽資料就會不見，記得偶爾下載備份。'}還原是合併：同一筆會蓋掉，備份裡沒有的會留著。</p>
          </div>
        </form>
      <//>`
  }

  // ---------- 各種視窗 ----------

  function Dialog({ dlg, D, S, now, act }) {
    const close = act.close
    const keep = draft => { kept.dlg = { ...dlg, draft } }
    const done = (job, text, back) => { close(); act.run(job, text, back) }
    const store = act.store

    if (dlg.type === 'settings') return html`<${Settings} D=${D} cloud=${S.mode === 'cloud'} act=${act} onClose=${close} />`

    if (dlg.type === 'text') {
      return html`<${Modal} title="複製文字" onClose=${close}><div class="sheet"><header><h2>複製文字</h2><${CloseX} onClick=${close} /></header>
        <div class="cells"><div class="cell w12"><label for="t-copy">長按或全選來複製</label><textarea id="t-copy" readonly value=${dlg.text} onFocus=${e => e.target.select()}></textarea></div></div></div><//>`
    }

    if (dlg.type === 'entry') {
      const old = dlg.id ? entryById(D, dlg.id) : null
      if (old && !old.txn && !old.rec) return null
      return html`<${Modal} title=${old ? '改這筆' : '記一筆'} onClose=${close}>
        <${EntryForm} p="d" title=${old && '改這筆'} D=${D} now=${now} old=${old} init=${dlg.draft || (old ? draftOf(old) : blank(dlg.preset))} onDraft=${keep} onClose=${close}
          onSave=${(e, d) => { close(); old ? act.editEntry(e, old) : act.addEntry(e, d, dlg) }}
          onDelete=${old && (() => { close(); act.dropEntry(old) })} />
      <//>`
    }

    const pay = v => ({ card: v && v.startsWith('c:') ? v.slice(2) : null, method: v && v.startsWith('m:') ? v.slice(2) : null })
    const simple = (kind, arr, text) => {
      const old = arr.find(x => x.id === dlg.id)
      return {
        old, id: old ? old.id : Core.newId(), ord: old ? old.ord : nextOrd(arr),
        del: old && (() => done(() => store.put(kind, old.id, null), `${text}刪掉了`, () => store.put(kind, old.id, old))),
      }
    }

    if (dlg.type === 'card') {
      const { old, id, ord, del } = simple('cards', D.cards, '卡片')
      return html`<${FormDialog} title=${old ? '改卡片' : '新增卡片'} init=${dlg.draft || old || {}} onDraft=${keep} onClose=${close} onDelete=${del}
        fields=${[
          { k: 'bank', label: '銀行', need: true }, { k: 'name', label: '卡名', need: true },
          { k: 'close', label: '結帳日', w: 4, type: 'num', max: 31, need: true }, { k: 'due', label: '繳款日', w: 4, type: 'num', max: 31, need: true }, { k: 'limit', label: '信用額度', w: 4, type: 'num' },
          ...CHANNELS.map(([k, n]) => ({ k: `rates.${k}`, label: `${n} 回饋 %`, type: 'num' })), { k: 'note', label: '備註', w: 12 },
        ]}
        note=${() => '同一家銀行的卡，結帳日和繳款日一樣就會併成一張帳單，額度也一起算。'}
        onSave=${v => done(() => store.put('cards', id, { ...v, ord }), '卡片存好了', old && (() => store.put('cards', id, old)))} />`
    }

    if (dlg.type === 'fixed') {
      const { old, id, ord, del } = simple('fixed', D.fixed, '這項')
      const init = old ? { ...old, pay: payOf(old) } : {}
      return html`<${FormDialog} title=${old ? '改固定支出' : '新增固定支出'} init=${dlg.draft || init} onDraft=${keep} onClose=${close} onDelete=${del}
        fields=${[
          { k: 'name', label: '項目', w: 7, need: true }, { k: 'cat', label: '類別', w: 5, type: 'select', options: same(D.cats), blank: OTHER },
          { k: 'monthly', label: '每月金額', type: 'num' }, { k: 'day', label: '每月幾日扣款', type: 'num', max: 31 },
          { k: 'yearly', label: '每年金額', type: 'num' }, { k: 'month', label: '幾月繳', type: 'num', max: 12 },
          { k: 'pay', label: '付款', w: 7, type: 'select', options: payOptions(D), blank: '還沒設定' }, { k: 'channel', label: '通道', w: 5, type: 'select', options: CHANNELS, blank: '還沒設定' },
          { k: 'note', label: '備註', w: 12 }, { k: 'off', label: '停用（不再提醒，也不算進總共）', type: 'check' },
        ]}
        note=${v => `一年總共 ${fmt((toNum(v.monthly) || 0) * 12 + (toNum(v.yearly) || 0))} 元`}
        onSave=${({ pay: x, ...v }) => done(() => store.put('fixed', id, { ...v, ...pay(x), channel: x && x.startsWith('c:') ? v.channel : null, ord }), '存好了', old && (() => store.put('fixed', id, old)))} />`
    }

    if (dlg.type === 'project') {
      const old = D.projects.find(p => p.id === dlg.id)
      const id = old ? old.id : Core.newId()
      const used = m => !!old && old.rows.some(r => r.sp && r.sp[m])
      return html`<${FormDialog} title=${old ? '改專案' : '新增專案'} init=${dlg.draft || (old ? { name: old.name, date: old.date, sponsors: old.sponsors } : {})} onDraft=${keep} onClose=${close}
        fields=${[{ k: 'name', label: '專案名稱', w: 7, need: true }, { k: 'date', label: '日期', w: 5, type: 'date' }, { k: 'sponsors', label: '會幫忙出錢的人', w: 12, type: 'names', add: '＋贊助人', locked: used }]}
        onDelete=${old && (() => done(() => store.putProject(id, { gone: true }), `「${old.name}」刪掉了`, () => store.putProject(id, { gone: false })))}
        onSave=${v => { act.setPid(id); done(() => store.putProject(id, { ...v, ...(old ? {} : { ord: nextOrd(D.projects) }) }), '專案存好了') }} />`
    }

    if (dlg.type === 'row') {
      const x = D.projects.find(p => p.id === dlg.pid)
      if (!x) return null
      const old = x.rows.find(r => r.id === dlg.id)
      const id = old ? old.id : Core.newId()
      const linked = old ? Object.entries(old.pays || {}).filter(([, n]) => n) : []
      const undo = async () => {
        await store.putRow(x.id, id, old)
        for (const [t, n] of linked) await store.linkPay(x.id, id, t, n)
      }
      const read = v => ({
        ...v, price: toNum(v.price), qty: toNum(v.qty), total: toNum(v.total), paid: toNum(v.paid), pays: old && old.pays,
        sp: Object.fromEntries(Object.entries(v.sp || {}).map(([k, n]) => [k, toNum(n)])),
      })
      const { pays: _p, ...init } = old || {}
      return html`<${FormDialog} title=${old ? '改項目' : '新增項目'} init=${dlg.draft || init} onDraft=${keep} onClose=${close}
        fields=${[
          { k: 'item', label: '項目', w: 7, need: true }, { k: 'brand', label: '品牌／店家', w: 5 },
          { k: 'price', label: '單價', w: 4, type: 'num' }, { k: 'qty', label: '數量', w: 3, type: 'num' },
          { k: 'total', label: '支出', w: 5, type: 'num', hint: v => fmt(Core.lineTotal(read(v))) },
          ...x.sponsors.map(m => ({ k: `sp.${m.id}`, label: `${m.name}贊助`, type: 'num' })),
          { k: 'paid', label: linked.length ? '已付（流水帳以外的）' : '已付', w: 12, type: 'num' }, { k: 'note', label: '備註', w: 12 },
          { k: 'skip', label: '不計入專案總額', type: 'check' },
        ]}
        note=${v => { const c = Core.rowCalc(read(v), x.sponsors); return `自付 ${fmt(c.self)}，已付 ${fmt(c.paid)}${linked.length ? `（流水帳 ${linked.length} 筆共 ${fmt(sumOf(linked, l => l[1]))}）` : ''}，未付 ${fmt(c.unpaid)}` }}
        onDelete=${old && (() => done(() => store.putRow(x.id, id, null), `「${old.item}」刪掉了`, undo))}
        onSave=${v => done(() => store.putRow(x.id, id, { ...v, ord: old ? old.ord : nextOrd(x.rows) }), '項目存好了', old && undo)} />`
    }

    if (dlg.type === 'repay') {
      const old = D.pays.find(r => r.id === dlg.id)
      if (!old) return null
      const people = D.members.map(m => [m.id, m.name])
      return html`<${FormDialog} title="改還款" init=${dlg.draft || old} onDraft=${keep} onClose=${close}
        fields=${[
          { k: 'from', label: '誰還', w: 4, type: 'select', options: people, need: true }, { k: 'to', label: '還給誰', w: 4, type: 'select', options: people, need: true }, { k: 'amount', label: '金額', w: 4, type: 'num', need: true },
          { k: 'date', label: '日期', type: 'date', need: true }, { k: 'note', label: '備註' },
        ]}
        onDelete=${() => done(() => store.pays.drop(old), '還款刪掉了', () => store.pays.put(old))}
        onSave=${v => { const next = { ...v, id: old.id, at: old.at }; done(() => store.pays.put(next, old), '存好了', () => store.pays.put(old, next)) }} />`
    }
    return null
  }

  // ---------- 外框 ----------

  const tabNow = () => (TABS.some(t => t[0] === location.hash.slice(1)) ? location.hash.slice(1) : 'ledger')

  function App() {
    const [S, setS] = useState(null)
    const [tab, setTab] = useState(tabNow)
    const [now, setNow] = useState(today)
    const [ym, setYm] = useState(kept.ym || ymOf(today()))
    const [pid, setPid] = useState(kept.pid || '')
    const [find, setFind] = useState(kept.find ?? null)
    const [dlg, setDlg] = useState(kept.dlg || null)
    const [toast, setToast] = useState(null)
    const [formNo, setFormNo] = useState(0) // 換號碼＝換一張新的單
    const store = useRef(null)
    const live = useRef(null)
    const page = useRef(null)

    useEffect(() => {
      store.current = Store.open(setS)
      const hash = () => setTab(tabNow())
      const day = () => setNow(today())
      const timer = setInterval(day, 60000)
      addEventListener('hashchange', hash)
      document.addEventListener('visibilitychange', day)
      return () => { clearInterval(timer); removeEventListener('hashchange', hash); document.removeEventListener('visibilitychange', day) }
    }, [])
    useEffect(() => { if (page.current) page.current.scrollTop = 0 }, [tab])
    useEffect(() => { Object.assign(kept, { ym, pid, find }) }, [ym, pid, find])
    useEffect(() => { if (tab !== 'ledger') setFind(null) }, [tab])
    useEffect(() => {
      if (!toast || toast.bad) return undefined
      const t = setTimeout(() => setToast(null), 7000)
      return () => clearTimeout(t)
    }, [toast])

    const D = useMemo(() => S && derive(S), [S && S.book, S && S.months, S && S.projects, S && S.split])
    live.current = D
    const board = useMemo(() => (D ? Core.cardBoard(D.cards, D.txns, D.marks, now) : []), [D, now])

    const act = useMemo(() => {
      const st = () => store.current
      const run = async (job, text, back) => {
        try {
          await job()
          if (text) setToast({ text, label: back && '復原', go: back && (() => run(back, '復原了')) })
          return true
        } catch (e) {
          setToast({ text: errText(e), bad: true })
          return false
        }
      }
      const open = x => { kept.dlg = x; setDlg(x) }
      const newForm = draft => { kept.draft = draft; setFormNo(n => n + 1) }
      const nameOf = e => {
        const s = Core.itemOf(e.txn || e.rec) || '這筆'
        return s.length > 24 ? `${s.slice(0, 24)}…` : s
      }
      const show = e => { const d = (e.txn || e.rec).date; if (d) setYm(ymOf(d)); setFind(null) }
      return {
        get store() { return st() },
        run, open, say: setToast, setPid,
        close: () => { kept.dlg = null; setDlg(null) },
        /** 先清空表單讓人接著記；沒存成功就能一鍵放回來。from 是開著的視窗，主畫面記的就沒有 */
        async addEntry(e, draft, from) {
          if (!from) newForm(null)
          const ok = await run(() => saveEntry(st(), e, null), `記下了：${nameOf(e)} ${fmt((e.txn || e.rec).amount)} 元`, () => saveEntry(st(), null, e))
          if (ok) return show(e)
          setToast(x => ({
            ...x, label: '放回表單',
            go: () => { setToast(null); from ? open({ ...from, draft }) : newForm(draft) },
          }))
        },
        editEntry: (e, old) => run(() => saveEntry(st(), e, old), `改好了：${nameOf(e)}`, () => saveEntry(st(), old, e)),
        dropEntry: old => run(() => saveEntry(st(), null, old), `刪掉了：${nameOf(old)}`, () => saveEntry(st(), old, null)),
        postFixed(items, m) {
          const txns = items.map(f => fixedTxn(f, m, today()))
          return run(() => st().putMonth(m, byId(txns)), txns.length > 1 ? `${txns.length} 筆固定支出記進來了` : `${txns[0].lines[0].name}記進來了`, () => st().putMonth(m, byId(txns, () => null)))
        },
        mark(b, s, patch, text) {
          const key = Core.markKey(b.bank, s.closing)
          const old = live.current.marks[key] || null
          return run(() => st().put('marks', key, { ...old, ...patch }), text, () => st().put('marks', key, old))
        },
        paid(b, s) { return this.mark(b, s, { paid: today() }, `${b.bank} ${monthName(s.closing)}卡費付訖`) },
        paidAll(list) {
          const old = Object.fromEntries(list.map(({ b, s }) => Core.markKey(b.bank, s.closing)).map(k => [k, live.current.marks[k] || null]))
          const next = Object.fromEntries(Object.entries(old).map(([k, v]) => [k, { ...v, paid: today() }]))
          return run(() => st().putAll('marks', next), `${list.length} 期卡費付訖`, () => st().putAll('marks', old))
        },
        shift(t, n) { return run(() => st().putTxn({ ...t, shift: n }, t), n ? '移到下一期了' : '移回來了', () => st().putTxn(t, t)) },
        repay(t) {
          const v = { id: Core.newId(), date: today(), ...t, at: Date.now() }
          return run(() => st().pays.put(v), `${who(live.current, t.from)}還了 ${fmt(t.amount)} 元`, () => st().pays.drop(v))
        },
        setMe: id => run(() => st().setBook({ me: id }), '記住了'),
        async copy(text) {
          try {
            await navigator.clipboard.writeText(text)
            setToast({ text: '複製好了，貼到 LINE 就可以' })
          } catch { open({ type: 'text', text }) }
        },
      }
    }, [])

    const cached = S && (Object.keys(S.book).length || Object.keys(S.months).length || Object.keys(S.projects).length || S.split.main.members)
    const wait = !S || S.mode === 'wait' || (!S.ready && !cached)
    const stop = S && (S.mode === 'none' ? html`<${Empty} title="連不上資料庫">登入 Claude 再開這個頁面，才看得到紀錄，也才能記帳。<//>`
      : S.viewOnly && !cached ? html`<${Empty} title="你只有檢視權限">每個人的帳只有自己看得到。想一起分帳，請分享給你的人改成編輯權限。<//>` : null)
    const status = !S || stop ? '' : S.error ? errText({ code: S.error })
      : S.slow ? '還連不上資料庫，畫面可能不是最新的。會一直重試，不用重新整理。'
      : S.viewOnly ? '你現在只有檢視權限，看得到，但是記了存不進去。' : ''
    const View = { ledger: Ledger, cards: Cards, fixed: Fixed, projects: Projects, split: Split }[tab]

    return html`
      <h1 class="brand">記帳本</h1>
      <nav class="tabs" aria-label="分頁">
        ${TABS.map(([id, name]) => html`<a key=${id} href=${`#${id}`} aria-current=${tab === id ? 'page' : null}>${name}</a>`)}
      </nav>
      <div class="tools">
        ${!wait && !stop && html`
          <button type="button" onClick=${() => { location.hash = 'ledger'; setTab('ledger'); setFind('') }}>搜尋</button>
          <button type="button" onClick=${() => act.open({ type: 'settings' })}>設定</button>`}
        <claude-share></claude-share>
      </div>
      <main class="scroll" ref=${page}>
        ${status && html`<p class="status" role="status">${status}</p>`}
        ${stop
          ? html`<div class="wrap">${stop}</div>`
          : wait
            ? html`<p class="loading">${S && S.error ? '' : '載入中…'}</p>`
            : html`<${View} key=${tab} D=${D} board=${board} now=${now} act=${act} ym=${ym} setYm=${setYm} pid=${pid} setPid=${setPid} find=${find} setFind=${setFind} formNo=${formNo} />`}
      </main>
      ${dlg && !wait && !stop && html`<${Dialog} key=${`${dlg.type}-${dlg.id || ''}`} dlg=${dlg} D=${D} S=${S} now=${now} act=${act} />`}
      <div role="status" aria-live="polite">
        ${toast && html`<div class=${`toast ${toast.bad ? 'bad' : ''}`}><span>${toast.text}</span>${toast.go && html`<button type="button" onClick=${toast.go}>${toast.label}</button>`}${toast.bad && html`<button type="button" onClick=${() => setToast(null)}>關閉</button>`}</div>`}
      </div>`
  }

  function Root() {
    const [crash] = useErrorBoundary(e => console.error(e))
    return crash
      ? html`<h1 class="brand">記帳本</h1><main class="scroll"><div class="wrap"><${Empty} title="畫面出了點問題">紀錄都還在，重新整理頁面就會回來。<//></div></main>`
      : html`<${App} />`
  }

  function start(data) {
    Object.assign(kept, data || {})
    const root = document.getElementById('app')
    root.textContent = ''
    render(html`<${Root} />`, root)
  }
  const hot = globalThis.claude && globalThis.claude.hot
  if (hot && hot.snapshot) hot.snapshot(() => ({ ...kept }))
  if (hot && hot.ready) hot.ready(start)
  else start((hot && hot.data) || {})
})()
