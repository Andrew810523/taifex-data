/**
 * 儲存層 — 兩種後端，同一組介面：
 *   cloud  在 Claude 裡開啟：寫進這個成品自己的資料庫，換手機、換電腦都看得到
 *   local  直接開 index.html 或自己架站：存在這台裝置的 localStorage
 *
 * 文件配置（一個月一份，避免一筆一份把文件數撐爆）：
 *   data/users/<uid>/book                   信用卡、固定支出、帳單標記、設定
 *   data/users/<uid>/book/months/<yyyy-mm>  { ym, t: { 編號: 一筆 } }
 *   data/users/<uid>/book/projects/<編號>   { name, date, sponsors, rows }
 *   split/main                              { members }
 *   split/main/years/<yyyy>                 { y, recs, pays }
 *
 * data/users/ 底下只有本人看得到；split/ 是唯一會被共用的部分。
 *
 * 寫入一律用「合併」，只動到那一筆。合併不會清掉舊欄位，
 * 所以每筆都先補齊欄位（沒值寫 null）；刪除就是把那一筆寫成 null。
 */
;(function () {
  const BACK_MONTHS = 24 // 先載入最近兩年，往前翻再補
  const UNDATED = 'undated'

  const FIELDS = {
    txn: ['date', 'kind', 'lines', 'rate', 'amount', 'shop', 'cat', 'card', 'channel', 'method', 'shift', 'project', 'row', 'shares', 'fixed', 'note', 'at'],
    rec: ['date', 'kind', 'lines', 'rate', 'amount', 'shop', 'cat', 'payer', 'shares', 'note', 'at'],
    pay: ['date', 'from', 'to', 'amount', 'note', 'at'],
    cards: ['bank', 'name', 'close', 'due', 'limit', 'rates', 'note', 'ord'],
    fixed: ['name', 'monthly', 'yearly', 'month', 'day', 'cat', 'card', 'channel', 'method', 'note', 'off', 'ord'],
    marks: ['paid', 'billed'],
    row: ['item', 'brand', 'qty', 'price', 'total', 'sp', 'paid', 'skip', 'note', 'ord'],
  }
  const full = (kind, v) => v && Object.fromEntries(FIELDS[kind].map(k => [k, v[k] === undefined ? null : v[k]]))

  const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)
  function merge(a, b) {
    const out = { ...a }
    for (const [k, v] of Object.entries(b)) out[k] = isObj(v) && isObj(out[k]) ? merge(out[k], v) : v
    return out
  }

  // ---------- 本機後端：只做這個 app 用得到的部分 ----------

  function localDb(name) {
    const load = raw => {
      try { return JSON.parse(raw) || {} } catch { return {} }
    }
    let mem = {}
    try { mem = load(localStorage.getItem(name)) } catch { /* 無痕模式可能禁用 */ }
    const subs = new Set()
    const commit = next => {
      try { localStorage.setItem(name, JSON.stringify(next)) } catch { throw { code: 'quota_exceeded' } }
      mem = next
      subs.forEach(f => f())
    }
    const snap = path => ({
      id: path.split('/').pop(),
      exists: path in mem,
      data: () => mem[path],
      metadata: { fromCache: false, hasPendingWrites: false },
    })
    const watch = make => next => {
      const f = () => next(make())
      subs.add(f)
      queueMicrotask(f)
      return () => subs.delete(f)
    }
    addEventListener('storage', e => {
      if (e.key !== name) return
      mem = load(e.newValue)
      subs.forEach(f => f())
    })
    const doc = path => ({
      get: async () => snap(path),
      set: async v => commit({ ...mem, [path]: v }),
      update: async v => {
        if (!(path in mem)) throw { code: 'invalid_argument' }
        commit({ ...mem, [path]: merge(mem[path], v) })
      },
      onSnapshot: watch(() => snap(path)),
    })
    const collection = (path, from) => {
      const list = () => ({
        docs: Object.keys(mem)
          .filter(p => p.startsWith(path + '/') && !p.slice(path.length + 1).includes('/'))
          .filter(p => !from || mem[p][from[0]] >= from[1])
          .sort()
          .map(snap),
        metadata: { fromCache: false, hasPendingWrites: false },
      })
      return {
        where: (field, _op, value) => collection(path, [field, value]), // 只用到 >=
        get: async () => list(),
        onSnapshot: watch(list),
      }
    }
    return { doc, collection }
  }

  async function connect() {
    const c = globalThis.claude
    if (!c || !c.use) return { mode: 'local', db: localDb('ledger.v1'), uid: 'me' }
    const [db, user] = await Promise.all([c.use('db'), c.use('user')])
    if (!db || !user) return { mode: 'none' }
    // can() 回 null 是「平台沒說」，不是不行：照樣讓他記，真的被擋再說
    const [uid, can] = await Promise.all([user.id(), user.can ? user.can('data.write') : null])
    return uid ? { mode: 'cloud', db, uid, viewOnly: can === false } : { mode: 'none' }
  }

  // ---------- 對外介面 ----------

  function open(onChange) {
    const state = {
      mode: 'wait', viewOnly: false, ready: false, slow: false, error: null, since: null,
      book: {}, months: {}, projects: {}, split: { main: {}, years: {} },
    }
    let db, base
    let stopMonths = () => {}
    const known = new Set() // 確定存在的文件
    const waiting = new Set(['book', 'months', 'projects', 'main', 'years'])
    const emit = patch => {
      Object.assign(state, patch)
      onChange({ ...state })
    }
    const slow = setTimeout(() => emit({ slow: true }), 10000)

    const fail = e => {
      clearTimeout(slow)
      emit({ error: (e && e.code) || 'unavailable', slow: false })
    }
    /** 收到資料庫確認過的資料才算數；快取只拿來先顯示 */
    const arrived = (name, snap) => {
      if (snap.metadata.fromCache || !waiting.delete(name) || waiting.size) return {}
      clearTimeout(slow)
      return { ready: true, slow: false }
    }
    const note = (path, s) => {
      if (s.exists && !s.metadata.fromCache && !s.metadata.hasPendingWrites) known.add(path)
    }

    function watchMonths(since) {
      stopMonths()
      state.since = since
      const path = `${base}/months`
      stopMonths = db.collection(path).where('ym', '>=', since).onSnapshot(s => {
        s.docs.forEach(d => note(`${path}/${d.id}`, d))
        emit({ months: Object.fromEntries(s.docs.map(d => [d.id, d.data()])), ...arrived('months', s) })
      }, fail)
    }

    connect().then(c => {
      if (c.mode === 'none') {
        clearTimeout(slow)
        return emit({ mode: 'none' })
      }
      db = c.db
      base = `data/users/${c.uid}/book`
      emit({ mode: c.mode, viewOnly: !!c.viewOnly })
      db.doc(base).onSnapshot(s => {
        note(base, s)
        emit({ book: s.data() || {}, ...arrived('book', s) })
      }, fail)
      watchMonths(Core.addYm(Core.ymOf(Core.today()), -BACK_MONTHS))
      db.collection(`${base}/projects`).onSnapshot(s => {
        s.docs.forEach(d => note(`${base}/projects/${d.id}`, d))
        emit({ projects: Object.fromEntries(s.docs.map(d => [d.id, d.data()])), ...arrived('projects', s) })
      }, fail)
      db.doc('split/main').onSnapshot(s => {
        note('split/main', s)
        emit({ split: { ...state.split, main: s.data() || {} }, ...arrived('main', s) })
      }, fail)
      db.collection('split/main/years').onSnapshot(s => {
        s.docs.forEach(d => note(`split/main/years/${d.id}`, d))
        emit({ split: { ...state.split, years: Object.fromEntries(s.docs.map(d => [d.id, d.data()])) }, ...arrived('years', s) })
      }, fail)
    }).catch(fail)

    // 同一份文件一次只寫一筆，後面的排隊
    const queues = new Map()
    function write(path, seed, patch) {
      const job = async () => {
        const ref = db.doc(path)
        if (!known.has(path)) {
          const s = await ref.get()
          if (!s.exists) {
            // 沒被資料庫確認的「不存在」不能信，整份寫下去會蓋掉別台裝置的紀錄
            if (s.metadata && s.metadata.fromCache) throw { code: 'unavailable' }
            await ref.set(merge(seed, patch))
            known.add(path)
            return
          }
          known.add(path)
        }
        await ref.update(patch)
      }
      const run = async () => {
        if (!db) throw { code: 'unavailable' }
        try {
          await job()
        } catch (e) {
          if (!e || e.code !== 'unavailable') throw e
          await new Promise(r => setTimeout(r, 400 + Math.random() * 600))
          await job()
        }
      }
      const p = (queues.get(path) || Promise.resolve()).catch(() => {}).then(run)
      queues.set(path, p)
      return p
    }

    const fullAll = (kind, map) => Object.fromEntries(Object.entries(map).map(([id, v]) => [id, full(kind, v)]))
    const month = (ym, map) => write(`${base}/months/${ym}`, { ym, t: {} }, { t: fullAll('txn', map) })
    const yearOf = v => (v.date ? v.date.slice(0, 4) : UNDATED)
    const shared = (key, kind) => ({
      async put(v, old) {
        const y = yearOf(v)
        await write(`split/main/years/${y}`, { y, recs: {}, pays: {} }, { [key]: { [v.id]: full(kind, v) } })
        if (old && yearOf(old) !== y) await this.drop(old)
      },
      drop: v => write(`split/main/years/${yearOf(v)}`, { y: yearOf(v), recs: {}, pays: {} }, { [key]: { [v.id]: null } }),
    })
    const project = (id, patch) => write(`${base}/projects/${id}`, { rows: {} }, patch)

    return {
      /** 改日期換月份時，先寫新的再刪舊的，中途失敗頂多重複，不會不見 */
      async putTxn(t, old) {
        const ym = Core.ymOf(t.date)
        await month(ym, { [t.id]: t })
        if (old && Core.ymOf(old.date) !== ym) await this.dropTxn(old)
      },
      dropTxn: t => month(Core.ymOf(t.date), { [t.id]: null }),
      /** 同一個月的好幾筆一次寫完，不會只寫到一半。{ 編號: 一筆，或 null 刪掉 } */
      putMonth: month,
      recs: shared('recs', 'rec'),
      pays: shared('pays', 'pay'),

      setBook: patch => write(base, { v: 1 }, patch),
      put(kind, id, v) { return this.putAll(kind, { [id]: v }) },
      putAll: (kind, map) => write(base, { v: 1 }, { [kind]: fullAll(kind, map) }),

      putProject: (id, patch) => project(id, patch),
      putRow: (pid, id, v) => project(pid, { rows: { [id]: full('row', v) } }),
      /** 流水帳裡的付款，回寫到專案項目的「已付」 */
      linkPay: (pid, rid, txnId, amount) => project(pid, { rows: { [rid]: { pays: { [txnId]: amount } } } }),

      setMembers: members => write('split/main', {}, { members }),

      loadBack(ym) {
        if (db && state.since && ym < state.since) watchMonths(Core.addYm(ym, -12))
      },

      async dump() {
        const docs = async path => Object.fromEntries((await db.collection(path).get()).docs.map(d => [d.id, d.data()]))
        return {
          app: 'ledger', v: 1, saved: Core.today(),
          book: state.book,
          months: await docs(`${base}/months`),
          projects: state.projects,
          split: { main: state.split.main, years: state.split.years },
        }
      },
      /** 還原是「合併」：同編號的蓋掉，備份裡沒有的保留 */
      async restore(d) {
        if (!d || d.app !== 'ledger' || !isObj(d.book)) throw { code: 'not_backup' }
        await write(base, { v: 1 }, d.book)
        for (const [ym, v] of Object.entries(d.months || {})) await write(`${base}/months/${ym}`, { ym, t: {} }, v)
        for (const [id, v] of Object.entries(d.projects || {})) await project(id, v)
        const s = d.split || {}
        if (isObj(s.main) && s.main.members) await write('split/main', {}, s.main)
        for (const [y, v] of Object.entries(s.years || {})) await write(`split/main/years/${y}`, { y, recs: {}, pays: {} }, v)
      },
    }
  }

  globalThis.Store = { open }
})()
