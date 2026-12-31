import assert from 'node:assert/strict'
import test from 'node:test'
import { android } from '../lib/cua.js'
import { inspectPlan, validatePlan } from '../lib/plan.js'
import { run } from '../lib/runner.js'
import { library } from '../lib/store.js'

const A = 'android:0:example.one'
const B = 'android:10:example.two'
const C = 'android:10:example.one'
const plan = steps => ({ app: A, name: '跨应用', aliases: ['联动'], steps })
const open = app => ({ op: 'open', app })
const click = (text, visible) => ({ op: 'click', text, ...(visible && { expect: { visible } }) })

function device(frames) {
  const opens = [], actions = [], reads = []
  const controller = new AbortController()
  let active, clock = 0
  const phone = {
    async open(app) { active = app; opens.push(app) },
    async read() {
      reads.push(active)
      const pages = frames[active]
      const labels = pages.length > 1 ? pages.shift() : pages[0]
      return { nodes: labels.map(text => ({ text })) }
    },
    async act(step, frame, node) {
      actions.push([active, node?.text])
      return { dispatched: true }
    },
  }
  const options = { now: () => clock, sleep: async ms => { clock += ms }, interval: 5, timeout: 20 }
  return { phone, controller, opens, actions, reads, options,
    exec: (steps, start = 0) => run(plan(steps), {}, phone, controller.signal, {}, { ...options, start }) }
}

test('validate every switch before opening, even inside an untaken branch', async () => {
  for (const step of [
    { op: 'open' }, ...[null, 'shop', 'example.one', 'android:01:example.one', 'android:2147483648:example.one',
      'android:-1:example.one', 'android:0:shop', 'android:0:example.one ', 'android:0:example.one\n', A + ':other',
      'android:0:example..two', 'android:0:example.two/Launcher', 'android:0:' + 'x'.repeat(257)].map(open),
    { ...open(B), optional: true }, { ...open(B), appHandle: 'saved' }, { ...open(B), timeoutMs: 50 },
    { ...open(B), expect: { visible: '' } }, { ...click('同名'), app: B },
  ]) {
    const d = device({})
    await assert.rejects(d.exec([{ op: 'if', when: { visible: '未出现' }, then: [step] }]),
      error => error.code === 'invalid_plan' && error.field.startsWith('steps[0].then[0]'))
    assert.deepEqual(d.opens, [])
  }
  assert.throws(() => validatePlan(plan(Array(257).fill(open(B)))), { code: 'invalid_plan' })
})

test('participants include nested alternatives and copies, without changing entry or alias ownership', () => {
  const store = library()
  const p = plan([{ op: 'if', when: { visible: '条件' }, then: [open(B), open(A)],
    else: [{ op: 'repeat', times: 1, steps: [open(C), { op: 'input', text: '框', param: '词' }] }] }, open(B)])
  assert.deepEqual(inspectPlan(p), { params: ['词'], apps: [A, B, C] })
  const saved = store.save(p)
  for (const app of [A, B, C]) assert.deepEqual(store.find(app, '联动'), [saved])
  assert.throws(() => store.get(B, p.name), { code: 'not_found' })
  const other = store.save({ ...p, app: B, steps: [click('另一条')] })
  assert.deepEqual(store.find(B).map(w => w.app), [A, B])
  assert.equal(store.find(undefined).length, 2)
  assert.throws(() => store.remove(B, p.name, saved.revision), { code: 'revision_conflict' })
  store.favorite(A, p.name, saved.revision, true)
  const updated = store.save(plan([open(C)]), saved.revision)
  assert.notEqual(updated.revision, saved.revision)
  assert.deepEqual(store.find(B), [other])
  assert.equal(store.list().find(w => w.app === A).favorite, true)
  assert.deepEqual(store.get(A, '联动'), plan([open(C)]))
})

test('switches check the destination before acting and cannot borrow prior results', async () => {
  const d = device({ [A]: [['开始'], ['已完成']], [B]: [['开始']] })
  const r = await d.exec([click('开始', '已完成'), { ...open(B), expect: { visible: '已完成' }, timeoutMs: 10 }, click('开始')])
  assert.equal(r.reason, 'timeout')
  assert.equal(r.step, 'steps[1]')
  assert.equal(r.currentApp, B)
  assert.deepEqual(d.actions, [[A, '开始']])
  const unverified = device({ [A]: [['开始']], [B]: [['已完成']] })
  const stopped = await unverified.exec([click('开始'), { ...open(B), expect: { visible: '已完成' } }])
  assert.equal(stopped.reason, 'verify_before_switch')
  assert.equal(stopped.verifyBeforeRetry, true)
  assert.equal(stopped.currentApp, A)
  assert.equal(stopped.targetApp, B)
  assert.deepEqual(unverified.opens, [A])
})

test('branch and repeat bodies inherit their own app and restore the parent only on demand', async () => {
  const d = device({ [A]: [['同名']], [B]: [['同名']], [C]: [['同名']] })
  const result = await d.exec([open(B), { op: 'repeat', times: 2, steps: [
    { op: 'if', when: { visible: '同名' }, then: [open(C), click('同名', '同名')], else: [open(A)] },
    click('同名', '同名'),
  ] }, { op: 'if', when: { visible: '同名' }, then: [open(A), { op: 'finish', result: '完成' }] }])
  assert.equal(result.result, '完成')
  assert.equal(result.currentApp, A)
  assert.deepEqual(d.opens, [A, B, C, B, C, B, A])
  assert.deepEqual(d.actions.map(([app]) => app), [C, B, C, B])
  const pending = device({ [A]: [['同名']], [B]: [['同名']] })
  const failed = await pending.exec([{ op: 'if', when: { visible: '同名' }, then: [open(B), click('同名')] }, click('同名')])
  assert.equal(failed.reason, 'verify_before_switch')
  assert.deepEqual(pending.actions, [[B, '同名']])
})

test('watch ignores identical exit and reset labels in another app, then reselects its own app', async () => {
  const d = device({ [A]: [['通知'], ['通知'], ['空'], ['通知'], ['结束']], [B]: [['结束', '处理']] })
  const result = await d.exec([{ op: 'watch', when: { visible: '通知' }, until: { visible: '结束' }, timeoutMs: 100,
    steps: [open(B), { ...click('处理'), expect: { gone: '通知' } }] }])
  assert.equal(result.status, 'completed')
  assert.equal(result.triggers, 2)
  assert.deepEqual(d.actions, [[B, '处理'], [B, '处理']])
  assert.deepEqual(d.opens, [A, B, A, B, A])
  const pending = device({ [A]: [['通知']], [B]: [['处理']] })
  const stopped = await pending.exec([{ op: 'watch', when: { visible: '通知' }, timeoutMs: 100, steps: [open(B), click('处理')] }])
  assert.equal(stopped.reason, 'verify_before_switch')
  assert.equal(stopped.verifyBeforeRetry, true)
  assert.deepEqual(pending.opens, [A, B])
})

test('startAt resolves top-level app context without replaying a prefix, a branch or an open', async () => {
  const steps = [click('不能重放'), { ...open(B), expect: { visible: '不可重试' } },
    { op: 'if', when: { visible: '条件' }, then: [open(C)] }, click('继续', '完成')]
  const d = device({ [B]: [['继续'], ['完成']] })
  assert.equal((await d.exec(steps, 3)).status, 'completed')
  assert.deepEqual(d.opens, [B])
  assert.deepEqual(d.actions, [[B, '继续']])
  const atOpen = device({ [B]: [['不可重试'], ['继续'], ['继续'], ['完成']] })
  assert.equal((await atOpen.exec(steps, 1)).status, 'completed')
  assert.deepEqual(atOpen.opens, [B])
  const invalid = device({})
  await assert.rejects(invalid.exec(steps, steps.length), { code: 'invalid_start' })
  assert.deepEqual(invalid.opens, [])
})

test('an expired or reused handle, foreign state and old frame cannot authorize a new input', async () => {
  let selected, windows, state
  const calls = []
  const phone = android(async (method, params) => {
    calls.push(method)
    if (method === 'getCapabilities') return { platform: 'android', methods: ['getApp', 'listWindows', 'getState', 'click'] }
    if (method === 'getApp') return selected ?? { appHandle: params.selector === A ? 'a' : 'b' }
    if (method === 'listWindows') return windows ?? [{ windowId: 'w' }]
    if (method === 'getState') return state ?? { ...params, snapshotId: 's', tree: '[@1] button "同名" (clickable)' }
    return { dispatched: true }
  })
  await phone.open(A)
  const first = await phone.read()
  await phone.open(B)
  const second = await phone.read()
  await assert.rejects(phone.act(click('同名'), first, first.nodes[0]), { code: 'window_changed' })
  await assert.rejects(phone.act(click('同名'), second, first.nodes[0]), { code: 'window_changed' })
  await phone.open(A)
  await phone.read()
  await assert.rejects(phone.act(click('同名'), first, first.nodes[0]), { code: 'window_changed' })
  for (selected of [{ appHandle: 'a' }, { appHandle: 'c', bundleId: 'example.two' }, { appHandle: 'c', user: 0 }, {}]) {
    await assert.rejects(phone.open(C), { code: 'app_changed' })
    await assert.rejects(phone.read(), { code: 'window_changed' })
  }
  selected = undefined
  for (windows of [[], [{ windowId: 'w' }, { windowId: 'w2' }], [{}]]) {
    await assert.rejects(phone.open(B), { code: 'window_not_unique' })
    await assert.rejects(phone.read(), { code: 'window_changed' })
  }
  windows = [{ windowId: 'w', appHandle: 'a' }]
  await assert.rejects(phone.open(B), { code: 'window_changed' })
  windows = undefined
  await phone.open(B)
  state = { appHandle: 'a', windowId: 'w', snapshotId: 's', tree: '[@1] button "同名" (clickable)' }
  await assert.rejects(phone.read(), { code: 'window_changed' })
  assert.equal(calls.includes('click'), false)
})
