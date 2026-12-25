/**
 * 儲存層測試：node --test ledger/test/store.test.js
 * 本機模式用假的 localStorage；雲端模式用假的 window.claude（行為照文件：update 要求文件存在、巢狀合併）。
 * 數字與名稱都是虛構的。
 */
const test = require('node:test')
const assert = require('node:assert/strict')

globalThis.Core = require('../core.js')
const put = (k, v) => Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
put('addEventListener', () => {})
require('../store.js')

const tick = (ms = 5) => new Promise(r => setTimeout(r, ms))

function memory(init = {}) {
  const m = { ...init }
  return { m, getItem: k => m[k] ?? null, setItem: (k, v) => { m[k] = String(v) } }
}

async function local(init) {
  const ls = memory(init)
  put('localStorage', ls)
  put('claude', undefined)
  let S
  const store = Store.open(s => { S = s })
  await tick()
  return { store, get: () => S, docs: () => JSON.parse(ls.m['ledger.v1'] || '{}') }
}

const txn = (id, date, over = {}) => ({ id, date, kind: 'out', lines: [{ name: '測試', price: 100, qty: 1 }], amount: 100, cat: '其他', at: 1, ...over })

test('本機：空的也會就緒，寫一筆馬上看得到', async () => {
  const { store, get, docs } = await local()
  assert.equal(get().mode, 'local')
  assert.equal(get().ready, true)
  await store.putTxn(txn('a', '2030-01-05'))
  assert.equal(get().months['2030-01'].t.a.amount, 100)
  assert.equal(docs()['data/users/me/book/months/2030-01'].t.a.shop, null, '沒值的欄位要補 null')
})

test('改日期換月份：新的有、舊的變墓碑', async () => {
  const { store, get } = await local()
  const old = txn('a', '2030-01-31')
  await store.putTxn(old)
  await store.putTxn({ ...old, date: '2030-02-01' }, old)
  assert.equal(get().months['2030-01'].t.a, null)
  assert.equal(get().months['2030-02'].t.a.date, '2030-02-01')
})

test('改一筆不會留下舊欄位，也不會動到別筆', async () => {
  const { store, get } = await local()
  const a = txn('a', '2030-01-05', { shop: '甲店', shares: { x: 1, y: 1 } })
  await store.putTxn(a)
  await store.putTxn(txn('b', '2030-01-06'))
  await store.putTxn({ ...a, shop: undefined, shares: null }, a)
  assert.equal(get().months['2030-01'].t.a.shop, null)
  assert.equal(get().months['2030-01'].t.a.shares, null)
  assert.equal(get().months['2030-01'].t.b.amount, 100)
})

test('刪除再復原', async () => {
  const { store, get } = await local()
  const a = txn('a', '2030-01-05')
  await store.putTxn(a)
  await store.dropTxn(a)
  assert.equal(get().months['2030-01'].t.a, null)
  await store.putTxn(a)
  assert.equal(get().months['2030-01'].t.a.amount, 100)
})

test('好幾筆一次寫完：只寫一次，欄位照樣補齊，同月的其他紀錄不動', async () => {
  const { store, get, docs } = await local()
  await store.putTxn(txn('a', '2030-01-05'))
  let writes = 0
  const { setItem } = globalThis.localStorage
  globalThis.localStorage.setItem = function (...x) { writes++; return setItem.apply(this, x) }
  await store.putMonth('2030-01', { b: txn('b', '2030-01-06'), c: txn('c', '2030-01-07') })
  await store.putAll('marks', { k1: { paid: '2030-01-08' }, k2: { billed: 50 } })
  assert.equal(writes, 2)
  assert.deepEqual(Object.keys(get().months['2030-01'].t), ['a', 'b', 'c'])
  assert.equal(get().months['2030-01'].t.b.shop, null)
  assert.deepEqual(docs()['data/users/me/book'].marks, { k1: { paid: '2030-01-08', billed: null }, k2: { paid: null, billed: 50 } })
  await store.putMonth('2030-01', { b: null, c: null })
  assert.equal(get().months['2030-01'].t.b, null)
  assert.equal(get().months['2030-01'].t.a.amount, 100)
})

test('分帳：補上日期會從「沒填日期」搬到那一年', async () => {
  const { store, get } = await local()
  const r = { id: 'r', date: null, amount: 300, payer: 'x', shares: { x: 1, y: 1 }, lines: [] }
  await store.recs.put(r)
  assert.ok(get().split.years.undated.recs.r)
  await store.recs.put({ ...r, date: '2030-03-04' }, r)
  assert.equal(get().split.years.undated.recs.r, null)
  assert.equal(get().split.years['2030'].recs.r.date, '2030-03-04')
})

test('專案：改項目內容不會洗掉流水帳連過來的已付', async () => {
  const { store, get } = await local()
  await store.putProject('p', { name: '搬家', sponsors: [] })
  await store.putRow('p', 'r', { item: '冰箱', price: 1000, qty: 1 })
  await store.linkPay('p', 'r', 't1', 400)
  await store.putRow('p', 'r', { item: '冰箱', price: 1200, qty: 1 })
  assert.equal(get().projects.p.rows.r.pays.t1, 400)
  assert.equal(get().projects.p.rows.r.price, 1200)
  await store.linkPay('p', 'r', 't1', null)
  assert.equal(get().projects.p.rows.r.pays.t1, null)
})

test('備份 → 清空 → 還原，內容一樣；還原是合併', async () => {
  const one = await local()
  await one.store.setBook({ cats: ['甲', '乙'] })
  await one.store.put('cards', 'c1', { bank: '甲銀', name: '甲卡', close: 5, due: 20 })
  await one.store.putTxn(txn('a', '2030-01-05'))
  await one.store.setMembers([{ id: 'x', name: '甲' }, { id: 'y', name: '乙' }])
  await one.store.pays.put({ id: 'p1', date: '2030-01-06', from: 'y', to: 'x', amount: 50 })
  const file = JSON.parse(JSON.stringify(await one.store.dump()))

  const two = await local()
  await two.store.putTxn(txn('keep', '2030-01-09'))
  await two.store.restore(file)
  assert.equal(two.get().book.cards.c1.name, '甲卡')
  assert.deepEqual(two.get().book.cats, ['甲', '乙'])
  assert.equal(two.get().months['2030-01'].t.a.amount, 100)
  assert.equal(two.get().months['2030-01'].t.keep.amount, 100)
  assert.equal(two.get().split.main.members.length, 2)
  assert.equal(two.get().split.years['2030'].pays.p1.amount, 50)
})

test('不是備份檔就拒收，什麼都不寫', async () => {
  const { store, docs } = await local()
  for (const bad of [null, {}, { app: 'ledger' }, { app: 'other', book: {} }]) {
    await assert.rejects(store.restore(bad), { code: 'not_backup' })
  }
  assert.deepEqual(docs(), {})
})

test('重開頁面資料還在；空間滿了會報錯，原本的不受影響', async () => {
  const one = await local()
  await one.store.putTxn(txn('a', '2030-01-05'))
  const two = await local({ 'ledger.v1': JSON.stringify(one.docs()) })
  assert.equal(two.get().months['2030-01'].t.a.amount, 100)
  globalThis.localStorage.setItem = () => { throw new Error('full') }
  await assert.rejects(two.store.putTxn(txn('b', '2030-01-06')), { code: 'quota_exceeded' })
  assert.equal(two.get().months['2030-01'].t.b, undefined)
})

test('壞掉的 localStorage 不會讓頁面開不起來', async () => {
  const { get } = await local({ 'ledger.v1': '{{{' })
  assert.equal(get().ready, true)
})

// ---------- 雲端 ----------

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const merge = (a, b) => {
  const out = { ...a }
  for (const [k, v] of Object.entries(b)) out[k] = isObj(v) && isObj(out[k]) ? merge(out[k], v) : v
  return out
}

function fakeCloud({ docs = {}, cacheOnly = false, uid = 'u_1' } = {}) {
  const log = []
  const subs = []
  const state = { cacheOnly, fail: [] } // fail：接下來幾次寫入要丟的錯誤碼
  const snap = path => ({
    id: path.split('/').pop(), exists: path in docs && !state.cacheOnly, data: () => (state.cacheOnly ? undefined : docs[path]),
    metadata: { fromCache: state.cacheOnly, hasPendingWrites: false },
  })
  const fire = () => subs.forEach(f => f())
  const guard = () => {
    if (state.fail.length) throw { code: state.fail.shift() }
  }
  const sub = make => (next, error) => {
    assert.equal(typeof error, 'function', '每個訂閱都要給 error')
    const f = () => next(make())
    subs.push(f)
    setTimeout(f, 1)
    return () => { const i = subs.indexOf(f); if (i >= 0) subs.splice(i, 1) }
  }
  const doc = path => {
    assert.equal(path.split('/').length % 2, 0, `文件路徑要偶數段：${path}`)
    return {
      get: async () => snap(path),
      set: async v => { guard(); log.push(['set', path]); docs[path] = v; fire() },
      update: async v => {
        guard()
        if (!(path in docs)) throw { code: 'invalid_argument' }
        log.push(['update', path]); docs[path] = merge(docs[path], v); fire()
      },
      onSnapshot: sub(() => snap(path)),
    }
  }
  const collection = (path, from) => {
    assert.equal(path.split('/').length % 2, 1, `集合路徑要奇數段：${path}`)
    const all = () => ({
      docs: Object.keys(docs).filter(p => p.startsWith(path + '/') && !p.slice(path.length + 1).includes('/'))
        .filter(p => !from || docs[p][from[0]] >= from[1]).sort().map(snap).filter(s => s.exists),
      metadata: { fromCache: state.cacheOnly, hasPendingWrites: false },
    })
    return { where: (f, op, v) => { assert.equal(op, '>='); return collection(path, [f, v]) }, get: async () => all(), onSnapshot: sub(all) }
  }
  put('claude', { use: async n => (n === 'db' ? { doc, collection } : n === 'user' ? { id: async () => uid } : null) })
  return { docs, log, state, fire, subs }
}

async function cloud(opt) {
  const c = fakeCloud(opt)
  let S
  const store = Store.open(s => { S = s })
  await tick(20)
  return { store, get: () => S, ...c }
}

test('雲端：第一次整份建立，之後只合併那一筆', async () => {
  const { store, log, docs, get } = await cloud()
  assert.equal(get().mode, 'cloud')
  assert.equal(get().ready, true)
  await store.putTxn(txn('a', '2030-01-05'))
  await store.putTxn(txn('b', '2030-01-06'))
  assert.deepEqual(log.map(l => l[0]), ['set', 'update'])
  assert.deepEqual(Object.keys(docs['data/users/u_1/book/months/2030-01'].t), ['a', 'b'])
})

test('雲端：快取說「沒有」不能信，不可以整份覆寫', async () => {
  const path = 'data/users/u_1/book/months/2030-01'
  const c = await cloud({ docs: { [path]: { ym: '2030-01', t: { old: txn('old', '2030-01-01') } } }, cacheOnly: true })
  assert.equal(c.get().ready, false)
  await assert.rejects(c.store.putTxn(txn('a', '2030-01-05')), { code: 'unavailable' })
  assert.ok(c.docs[path].t.old, '原本的紀錄要還在')
  c.state.cacheOnly = false
  c.fire()
  assert.equal(c.get().ready, true)
  await c.store.putTxn(txn('a', '2030-01-05'))
  assert.deepEqual(Object.keys(c.docs[path].t).sort(), ['a', 'old'])
})

test('雲端：一次暫時性失敗會自己重試', async () => {
  const { store, docs, state } = await cloud()
  state.fail = ['unavailable']
  await store.putTxn(txn('a', '2030-01-05'))
  assert.ok(docs['data/users/u_1/book/months/2030-01'].t.a)
})

test('雲端：同一份文件排隊寫，前一筆失敗不擋後一筆', async () => {
  const { store, docs, state } = await cloud()
  state.fail = ['quota_exceeded']
  const jobs = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => store.putTxn(txn(`t${i}`, '2030-01-05'))))
  assert.deepEqual(jobs.map(j => j.status), ['rejected', ...Array(7).fill('fulfilled')])
  assert.equal(jobs[0].reason.code, 'quota_exceeded')
  assert.equal(Object.keys(docs['data/users/u_1/book/months/2030-01'].t).length, 7)
})

test('雲端：沒登入就是連不上，不會偷偷改存本機', async () => {
  const { get, store } = await cloud({ uid: null })
  assert.equal(get().mode, 'none')
  await assert.rejects(store.putTxn(txn('a', '2030-01-05')), { code: 'unavailable' })
})

test('雲端：往前翻會改訂閱範圍，舊的訂閱要退掉', async () => {
  const old = Core.addYm(Core.ymOf(Core.today()), -40)
  const { store, get, subs } = await cloud({ docs: { [`data/users/u_1/book/months/${old}`]: { ym: old, t: { a: txn('a', `${old}-05`) } } } })
  const before = subs.length
  assert.equal(get().months[old], undefined)
  store.loadBack(old)
  await tick(20)
  assert.ok(get().months[old].t.a)
  assert.equal(subs.length, before)
})
