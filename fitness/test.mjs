// 跑法：node --test fitness/test.mjs（不用安裝任何套件）
// 只測 index.html 裡 <script id="core"> 的純邏輯；課表和數字都是虛構的。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8')
const C = vm.runInThisContext(html.match(/<script id="core">([\s\S]*?)<\/script>/)[1] + ';Core')

const PLAN = `🏋️ 週一｜推
⏰ 18:30 開始 → 19:30 收操
━━━━━━━━━━━━━━
🔥 熱身 8 分
・肩環繞 10 下
・空槓臥推 12 下
① 槓鈴臥推
3-4×6–10｜RPE 8｜休息 120 秒
每組都到 10 下再加重
上週：40kg｜10/9/8
本週：
② 雙槓撐體
3×5–8｜休息 90 秒
或 啞鈴臥推
3×10–15｜休息 60 秒
上週：輔助25｜8/8/8
本週：
③ 超級組 A｜休息 75 秒
A1 啞鈴肩推 3×8–12｜RPE 8
上週：10kg*2｜12/12/12
本週：
A2 棒式 2×30–60 秒（屁股夾緊）
上週：45/40
本週：
🏠 在家｜伸展 10 分鐘
━━━━━━━━━━━━━━
🧘 伸展
・小腿伸展 30 秒／側
・貓牛式 2×10`
const plan = C.parsePlan(PLAN), [mon, home] = plan.days
const ex = (d, n) => { let r; C.each(d, x => { if (x.n === n) r = x }); return r }
const log = (id, date, day, ...list) => ({ id, date, day, title: '', startedAt: 1, ex: list.map(([n, w, ...s]) => ({ n, w, s })) })

test('課表：日子、時間、熱身', () => {
  assert.deepEqual(plan.days.map(d => [d.key, d.title]), [['週一', '推'], ['在家', '伸展 10 分鐘']])
  assert.deepEqual([mon.start, mon.end], ['18:30', '19:30'])
  assert.deepEqual(mon.warm, { title: '熱身 8 分', min: 8, items: ['肩環繞 10 下', '空槓臥推 12 下'] })
  assert.deepEqual(plan.warn, [])
})

test('課表：組數、次數、RPE、休息、備註', () => {
  const x = ex(mon, '槓鈴臥推')
  assert.deepEqual([x.sets, x.reps, x.rpe, x.rest, x.notes], [[3, 4], [6, 10], '8', 120, ['每組都到 10 下再加重']])
  assert.equal(C.target(x), '3–4 組 × 6–10 下')
  assert.equal(C.target(ex(mon, '棒式')), '2 組 × 30–60 秒')
  assert.equal(C.target(ex(home, '小腿伸展')), '1 組 × 30 秒／側')
  assert.equal(C.target(ex(home, '貓牛式')), '2 組 × 10 下')
})

test('課表：二選一放在同一格，超級組和小標各成一塊', () => {
  assert.deepEqual(mon.blocks.map(b => [b.kind, b.slots.map(t => t.map(x => x.n))]), [
    ['single', [['槓鈴臥推']]], ['single', [['雙槓撐體', '啞鈴臥推']]], ['super', [['啞鈴肩推'], ['棒式']]]
  ])
  assert.equal(home.blocks[0].title, '伸展')
})

test('課表：同一行的「甲 or 乙」與記距離', () => {
  const [d] = C.parsePlan('週二｜腿\n① 深蹲 3×8 or 箭步蹲 3×12\n② 立定跳\n左右各 3 下\n距離：幾格').days
  assert.deepEqual(d.blocks[0].slots[0].map(x => [x.n, x.reps[0]]), [['深蹲', 8], ['箭步蹲', 12]])
  assert.equal(C.unitOf(ex(d, '立定跳')), '格')
  assert.equal(C.target(ex(d, '立定跳')), '3 下／側，記距離')
})

test('課表：讀不懂的要說，不能默默略過', () => {
  assert.equal(C.parsePlan('隨便寫的一段字').days.length, 0)
  assert.deepEqual(C.parsePlan('週三｜拉\n① 划船').warn, ['週三「划船」沒有寫組數，會沿用上次的組數'])
})

test('紀錄文字：讀進來再寫出去不變', () => {
  for (const t of ['40kg｜10/9/8', '輔助25｜6/6', '10kg*2｜12/12', '自重｜12', '45/40', '40kg｜10/10、35kg｜11', '40kg｜10/-/8']) assert.equal(C.fmtRec(C.parseRec(t)), t)
  assert.equal(C.fmtRec(C.parseRec('10*2kg｜12')), '10kg*2｜12')
  assert.equal(C.parseRec(''), null)
})

test('中途換重量：從那一組開始算新的', () => {
  const e = C.parseRec('40kg｜10/10、35kg｜11')
  assert.deepEqual([0, 1, 2].map(i => C.wAt(e, i)), ['40kg', '40kg', '35kg'])
  assert.deepEqual(C.top(e), { k: 'kg', v: 40 })
})

test('上一次：同一天的紀錄 → 課表原有數字 → 別天的紀錄', () => {
  const s = [log('b', '2030-01-10', '週四', ['槓鈴臥推', '50kg', 5]), log('a', '2030-01-07', '週一', ['槓鈴臥推', '42kg', 8, 8])]
  assert.equal(C.lastOf(s, plan, '週一', '槓鈴臥推').w, '42kg')
  assert.equal(C.lastOf(s.slice(0, 1), plan, '週一', '槓鈴臥推').w, '40kg')
  assert.equal(C.lastOf(s.slice(0, 1), null, '週一', '槓鈴臥推').w, '50kg')
  assert.equal(C.lastOf(s, plan, '週一', '槓鈴臥推', s[1]).w, '40kg', '看舊紀錄時，不能拿之後的來比')
  assert.equal(C.lastOf([], plan, '週一', '沒做過'), null)
})

test('課表只寫一個數字：每組都一樣，照做算持平', () => {
  const p = C.parsePlan('週二｜拉\n① 划船 2-4×8–12｜休息 60 秒\n上週：30kg｜12\n本週：'), l = C.lastOf([], p, '週二', '划船'), d = t => C.diff(C.parseRec(t), l)
  assert.deepEqual(l.s, [12, 12])
  assert.deepEqual(d('30kg｜12/12'), { dir: 0, t: '持平' })
  assert.deepEqual(d('30kg｜12/12/12'), { dir: 0, t: '持平' })
  assert.deepEqual(d('30kg｜12/12/10'), { dir: -1, t: '−2 下' })
  assert.equal(C.hint(p.days[0].blocks[0].slots[0][0], l).t, '上次每組都到 12 下，可以加重')
  assert.equal(C.exportText(p, () => null).split('\n')[2], '上週：30kg｜12', '匯出維持原本寫法')
})

test('課表把組數改少：照新的組數做不算退步，少做才算', () => {
  const p = C.parsePlan('週二｜拉\n① 划船 2-3×8–12\n上週：36kg｜9/9/9/9\n本週：'), d = t => C.diff(C.parseRec(t), C.lastOf([], p, '週二', '划船'))
  assert.equal(d('36kg｜9/9/9').t, '持平')
  assert.equal(d('36kg｜9/9').t, '−9 下')
  assert.equal(d('36kg｜9/9/9/10').t, '+1 下')
})

test('二選一：兩個都做過就輪替', () => {
  const slot = mon.blocks[1].slots[0], at = date => ({ src: 'log', date })
  assert.equal(C.choose(slot, [at('2030-01-07'), at('2030-01-14')]), 0)
  assert.equal(C.choose(slot, [at('2030-01-14'), at('2030-01-07')]), 1)
  assert.equal(C.choose(slot, [null, at('2030-01-07')]), 1)
  assert.equal(C.choose(slot, [null, null]), 0)
})

test('順序：超級組輪流做，做完一輪才休息', () => {
  const day = { blocks: [mon.blocks[2]] }
  assert.deepEqual(C.steps(day, () => 0, x => x.sets[0]).map(p => [p.x.n, p.i, p.rest]), [
    ['啞鈴肩推', 0, 0], ['棒式', 0, 75], ['啞鈴肩推', 1, 0], ['棒式', 1, 75], ['啞鈴肩推', 2, 75]
  ])
})

test('加重提示：全部到上限才叫你加，做不到下限先別加', () => {
  const t = (n, r) => { const q = C.hint(ex(mon, n), C.parseRec(r)); return q && q.t }
  assert.equal(t('槓鈴臥推', '40kg｜10/10/10'), '上次每組都到 10 下，可以加重')
  assert.equal(t('槓鈴臥推', '40kg｜10/9/8'), null)
  assert.equal(t('槓鈴臥推', '40kg｜8/6/5'), '上次有 1 組不到 6 下，先別加重')
  assert.equal(t('雙槓撐體', '輔助25｜8/8/8'), '上次每組都到 8 下，可以減輔助')
  assert.equal(t('槓鈴臥推', '40kg｜10/10'), null, '組數不夠不算')
})

test('進步或退步：輔助越少越強，先看重量再看次數', () => {
  const d = (a, b, u) => C.diff(C.parseRec(a), C.parseRec(b), u)
  assert.deepEqual(d('輔助20｜5', '輔助25｜8'), { dir: 1, t: '少輔助 5kg' })
  assert.deepEqual(d('45kg｜6', '40kg｜10'), { dir: 1, t: '+5kg' })
  assert.deepEqual(d('40kg｜9/8', '40kg｜10/9'), { dir: -1, t: '−2 下' })
  assert.deepEqual(d('50/40', '45/40', '秒'), { dir: 1, t: '+5 秒' })
  assert.deepEqual(d('自重｜3', '輔助10｜8'), { dir: 1, t: '改 自重' })
  assert.deepEqual(d('40kg｜10', '40kg｜10'), { dir: 0, t: '持平' })
})

test('匯出課表：沒紀錄就一字不改，有紀錄只換那兩行', () => {
  assert.equal(C.exportText(plan, () => null), PLAN)
  const a = PLAN.split('\n'), b = C.exportText(plan, (day, names) => names[0] === '槓鈴臥推' ? { last: '40kg｜10/9/8', this: '42.5kg｜8/8/7' } : null).split('\n')
  assert.deepEqual(b.filter((t, i) => t !== a[i]), ['本週：42.5kg｜8/8/7'])
  assert.equal(b.length, a.length)
})

test('匯出試算表：舊到新，一組一欄', () => {
  const s = [log('b', '2030-01-14', '週一', ['棒式', '', 45]), log('a', '2030-01-07', '週一', ['槓鈴臥推', '40kg', 10, null, 8])]
  assert.deepEqual(C.table(s).split('\n').map(r => r.split('\t')), [
    ['日期', '課表', '動作', '重量', '第1組', '第2組', '第3組', '備註'],
    ['2030-01-07', '週一', '槓鈴臥推', '40kg', '10', '', '8', ''],
    ['2030-01-14', '週一', '棒式', '', '45', '', '', '']
  ])
})

test('日期：一週從週一開始，跨年也對', () => {
  assert.equal(C.monday('2030-01-01'), '2029-12-31')
  assert.equal(C.monday('2030-01-06'), '2029-12-31')
  assert.equal(C.weekday('2030-01-06'), '週日')
  assert.equal(C.addDays('2029-12-31', 1), '2030-01-01')
  assert.equal(C.md('2030-01-06'), '1/6')
})
