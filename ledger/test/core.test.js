// 執行：node --test ledger/test/core.test.js
// 這裡的金額都是為了測試編的，不是真實帳目。
const test = require('node:test')
const assert = require('node:assert/strict')
const C = require('../core.js')

test('數字：全形、千分位、空白、亂打', () => {
  assert.equal(C.toNum('1,234'), 1234)
  assert.equal(C.toNum('１２３．５'), 123.5)
  assert.equal(C.toNum('－５'), -5)
  assert.equal(C.toNum(''), null)
  assert.equal(C.toNum('12a'), null)
  assert.equal(C.toNum('1.2.3'), null)
  assert.equal(C.ntd(-2.5), -3)
  assert.ok(Object.is(C.ntd(-0.2), 0), '不可以出現 -0')
  assert.equal(C.fmt(1234567), '1,234,567')
  assert.equal(C.fmt(50, { sign: true }), '+50')
})

test('折數：0.95 / 9.5 / 95 都是 95 折', () => {
  for (const v of ['0.95', '9.5', '95']) assert.ok(Math.abs(C.toRate(v) - 0.95) < 1e-12, v)
  assert.equal(C.toRate(''), null)
  assert.equal(C.toRate('100'), null)
})

test('一張單：數量可以有小數、可打折、實付可以去尾數或加運費', () => {
  assert.equal(C.lineTotal({ price: 240, qty: 2.5 }), 600)
  assert.equal(C.lineTotal({ price: 80 }), 80)
  const lines = [{ price: 1000, qty: 1 }, { price: 450, qty: 2 }, { price: 0, qty: 1 }]
  assert.deepEqual(C.bill(lines, 0.9, null), { sub: 1900, auto: 1710, total: 1710, diff: 0 })
  assert.equal(C.bill(lines, 0.9, 1700).diff, -10)
  assert.equal(C.bill([{ price: 70, qty: 3 }], null, 225).diff, 15)
})

test('信用卡：結帳日當天算這期，隔天算下期', () => {
  assert.equal(C.closingOf('2026-12-05', 5), '2026-12-05')
  assert.equal(C.closingOf('2026-12-06', 5), '2027-01-05')
  assert.equal(C.dueOf('2027-01-05', 5, 20), '2027-01-20')
  assert.equal(C.dueOf('2026-12-28', 28, 13), '2027-01-13')
})

test('信用卡：31 日結帳遇到小月', () => {
  assert.equal(C.closingOf('2027-02-28', 31), '2027-02-28')
  assert.equal(C.closingOf('2027-03-01', 31), '2027-03-31')
  assert.equal(C.moveClosing('2027-02-28', 31, 1), '2027-03-31')
})

const cards = [
  { id: 'a1', bank: '甲', close: 5, due: 20, limit: 100000, rates: { line: 3 } },
  { id: 'a2', bank: '甲', close: 5, due: 20, rates: { line: 1, abroad: 2 } },
  { id: 'b1', bank: '乙', close: 2, due: 17, limit: 50000 },
]

test('信用卡：同銀行併一張帳單，待繳與本期分開', () => {
  const txns = [
    { card: 'a1', date: '2026-12-05', amount: 1000, kind: 'out' },
    { card: 'a2', date: '2026-12-04', amount: 300, kind: 'refund' },
    { card: 'a2', date: '2026-12-06', amount: 500, kind: 'out' },
    { card: 'b1', date: '2026-12-10', amount: 70, kind: 'out' },
    { date: '2026-12-10', amount: 999, kind: 'out' },
  ]
  const [a, b] = C.cardBoard(cards, txns, {}, '2026-12-10')
  assert.equal(a.limit, 100000)
  assert.deepEqual(a.dues.map(s => [s.closing, s.due, s.owe]), [['2026-12-05', '2026-12-20', 700]])
  assert.equal(a.current.closing, '2027-01-05')
  assert.equal(a.current.from, '2026-12-06')
  assert.equal(a.current.sum, 500)
  assert.equal(a.used, 1200)
  assert.equal(b.current.sum, 70)
  // 還沒過繳款日、又沒有任何記錄的上一期，要提醒去填帳單
  assert.deepEqual(b.dues.map(s => s.owe), [0])
})

test('信用卡：繳了就從待繳消失；帳單金額可以抓漏記；可移到下期', () => {
  const txns = [{ card: 'a1', date: '2026-12-05', amount: 1000, kind: 'out' }]
  const key = C.markKey('甲', '2026-12-05')
  const billed = C.cardBoard(cards, txns, { [key]: { billed: 1345 } }, '2026-12-10')[0]
  assert.equal(billed.dues[0].owe, 1345)
  assert.equal(billed.dues[0].gap, 345)
  const paid = C.cardBoard(cards, txns, { [key]: { paid: '2026-12-15' } }, '2026-12-16')[0]
  assert.equal(paid.dues.length, 0)
  assert.equal(paid.lastPaid.paid, '2026-12-15')
  const moved = C.cardBoard(cards, [{ ...txns[0], shift: 1 }], {}, '2026-12-10')[0]
  assert.equal(moved.current.sum, 1000)
})

test('信用卡：每個通道回饋最高的卡', () => {
  assert.equal(C.bestCard(cards, 'line').card.id, 'a1')
  assert.equal(C.bestCard(cards, 'abroad').card.id, 'a2')
  assert.equal(C.bestCard(cards, 'apple'), null)
})

test('固定支出：總共 = 月×12 + 年；年繳只在那個月出現', () => {
  const list = [
    { id: 'r', monthly: 5000 },
    { id: 't', yearly: 3600, month: 4 },
    { id: 'n' },
    { id: 'x', monthly: 99, off: true },
  ]
  assert.equal(C.fixedYear(list[0]), 60000)
  assert.equal(C.fixedYear(list[1]), 3600)
  assert.deepEqual(C.fixedDue(list, '2027-04').map(f => [f.id, f.amount]), [['r', 5000], ['t', 3600]])
  assert.deepEqual(C.fixedDue(list, '2027-05').map(f => f.id), ['r'])
})

test('專案：自付 = 支出 − 贊助，未付 = 自付 − 已付，可不計入總額', () => {
  const sp = [{ id: 'p' }, { id: 'q' }]
  const row = { price: 1000, qty: 3, sp: { p: 500, q: 700 }, paid: 300, pays: { t1: 200, t2: null } }
  assert.deepEqual(C.rowCalc(row, sp), { cost: 3000, sponsored: 1200, self: 1800, paid: 500, unpaid: 1300 })
  assert.equal(C.rowCalc({ price: 70, qty: 3, total: 225 }, sp).cost, 225)
  assert.equal(C.rowCalc({ price: 900, qty: 8, total: 0 }, sp).cost, 0)
  const sums = C.projectSums([row, { price: 9999, qty: 1, skip: true }], sp)
  assert.deepEqual(sums, { cost: 3000, self: 1800, paid: 500, unpaid: 1300, sp: { p: 500, q: 700 } })
})

const kin = [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }, { id: 'c', name: '丙' }]

test('分帳：空白平分、部分人平分、兩份', () => {
  assert.deepEqual(C.shareAmounts(300, null, kin), { a: 100, b: 100, c: 100 })
  assert.deepEqual(C.shareAmounts(300, { a: 1, c: 1 }, kin), { a: 150, b: 0, c: 150 })
  assert.deepEqual(C.shareAmounts(400, { a: 2, b: 1, c: 1 }, kin), { a: 200, b: 100, c: 100 })
})

test('分帳：結算與還款', () => {
  const recs = [
    { payer: 'a', amount: 900, kind: 'out' },
    { payer: 'b', amount: 300, kind: 'out' },
  ]
  const s = C.settle(kin, recs, [])
  assert.deepEqual(s.rows.map(r => r.balance), [500, -100, -400])
  assert.deepEqual(s.transfers, [{ from: 'c', to: 'a', amount: 400 }, { from: 'b', to: 'a', amount: 100 }])
  assert.deepEqual(C.settle(kin, recs, s.transfers).transfers, [])
})

test('分帳：照建議還完一定結清，不會冒出新的 1 元', () => {
  let seed = 7
  const rnd = n => (seed = (seed * 48271) % 2147483647) % n
  const ids = ['a', 'b', 'c', 'd', 'e']
  for (let i = 0; i < 20000; i++) {
    const who = ids.slice(0, 2 + rnd(4)).map(id => ({ id, name: id }))
    const recs = Array.from({ length: 1 + rnd(8) }, () => ({
      payer: who[rnd(who.length)].id,
      amount: 1 + rnd(i % 2 ? 5 : 5000),
      kind: rnd(9) ? 'out' : 'refund',
      shares: rnd(2) ? null : Object.fromEntries(who.map(m => [m.id, rnd(3)])),
    }))
    const first = C.settle(who, recs, [])
    assert.equal(first.rows.reduce((x, y) => x + y.balance, 0), 0)
    assert.ok(first.transfers.length < who.length)
    assert.deepEqual(C.settle(who, recs, first.transfers).transfers, [], JSON.stringify(recs))
  }
})

test('月報：只算我那份、別人先付的也算、專案另計', () => {
  const both = { id: 's1', date: '2026-12-01', kind: 'out', amount: 300, cat: '日常用品', shares: { a: 1, b: 1, c: 1 } }
  const txns = [
    both,
    { id: 't2', date: '2026-12-02', kind: 'out', amount: 120, cat: '餐飲' },
    { id: 't3', date: '2026-12-03', kind: 'refund', amount: 20, cat: '餐飲' },
    { id: 't4', date: '2026-12-04', kind: 'out', amount: 5000, cat: '其他', project: 'p1' },
    { id: 't5', date: '2026-12-05', kind: 'in', amount: 40000, cat: null },
    { id: 't6', date: '2026-11-30', kind: 'out', amount: 777, cat: '餐飲' },
  ]
  const recs = [
    { ...both, payer: 'a' }, // 我付的：流水帳已經有同一筆，不能算兩次
    { id: 'r1', date: '2026-12-06', kind: 'out', payer: 'b', amount: 90, cat: '旅遊' },
    { id: 'r2', date: null, kind: 'out', payer: 'b', amount: 90, cat: '旅遊' },
  ]
  const v = C.monthView({ ym: '2026-12', txns, recs, members: kin, me: 'a' })
  assert.equal(v.daily, 100 + 120 - 20 + 30)
  assert.equal(v.project, 5000)
  assert.equal(v.income, 40000)
  assert.deepEqual(v.cats, [{ cat: '日常用品', amount: 100 }, { cat: '餐飲', amount: 100 }, { cat: '旅遊', amount: 30 }])
  assert.equal(C.monthView({ ym: '2026-12', upto: 2, txns, recs, members: kin, me: 'a' }).daily, 220)
})

test('常買：沒打字列最常買，打字比對品項與店家；一張單裡的每個品項都算', () => {
  const list = [
    { lines: [{ name: '咖啡', price: 60 }], shop: '巷口' },
    { lines: [{ name: '油漆', price: 300, qty: 2.5 }, { name: '刷子', price: 200 }], shop: '五金行' },
    { lines: [{ name: '燈泡', price: 500 }] },
    { lines: [{ name: '刷子', price: 180 }] },
  ]
  const names = q => C.suggest(list, q).map(s => s.line.name)
  assert.deepEqual(names(''), ['刷子', '咖啡', '油漆', '燈泡'])
  assert.deepEqual(names('巷'), ['咖啡'])
  assert.deepEqual(names('刷'), ['刷子'])
  assert.equal(C.suggest(list, '刷')[0].line.price, 200, '要拿最近一次的價錢')
})

test('上次買：不管是不是單子上的第一項都找得到', () => {
  const list = [
    { id: 'b', lines: [{ name: '油漆', price: 300 }, { name: '刷子', price: 200 }] },
    { id: 'a', lines: [{ name: '刷子', price: 180 }] },
  ]
  assert.deepEqual([C.lastBuy(list, ' 刷子 ').t.id, C.lastBuy(list, '刷子').line.price], ['b', 200])
  assert.equal(C.lastBuy(list, '水桶'), null)
  assert.equal(C.lastBuy(list, ''), null)
})

test('別人幫我記的分帳（付款人是我、流水帳沒有）也算進我的花費，已經記過的不重複算', () => {
  const recs = [
    { id: 'x', date: '2026-12-03', amount: 300, payer: 'a', shares: { a: 1, b: 1, c: 1 }, cat: '餐飲' },
    { id: 'y', date: '2026-12-04', amount: 600, payer: 'a', shares: { a: 1, b: 1, c: 0 }, cat: '餐飲' },
  ]
  const txns = [{ ...recs[1], kind: 'out' }]
  const v = C.monthView({ ym: '2026-12', txns, recs, members: kin, me: 'a' })
  assert.equal(v.daily, 100 + 300)
  assert.equal(v.rows.filter(r => r.ghost).length, 1)
})

test('CSV：BOM、跳脫、避免被當公式', () => {
  assert.equal(C.toCsv([['a,b', '=1+1', -5, null, 'x"y']]), '\ufeff"a,b",\'=1+1,-5,,"x""y"\r\n')
})

test('日期工具', () => {
  assert.equal(C.addYm('2026-12', 1), '2027-01')
  assert.equal(C.addYm('2026-01', -1), '2025-12')
  assert.equal(C.addDays('2026-12-31', 1), '2027-01-01')
  assert.equal(C.diffDays('2026-12-25', '2027-01-17'), 23)
  assert.equal(C.weekday('2026-12-25'), '五')
})
