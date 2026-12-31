import test from 'node:test'
import assert from 'node:assert/strict'
import { run } from '../lib/runner.js'
import { validatePlan } from '../lib/plan.js'

const plan = steps => ({ app: 'android:0:com.example.app', name: '签到', steps })
const click = (text, expect) => ({ op: 'click', text, ...(expect ? { expect: { visible: expect } } : {}) })
function device(frames) {
  const actions = []
  let clock = 0, reads = 0, opens = 0
  const controller = new AbortController()
  const phone = {
    async open() { opens++ },
    async read() {
      const frame = frames[Math.min(reads++, frames.length - 1)]
      if (frame instanceof Error) throw frame
      return Array.isArray(frame) ? { nodes: frame.map(text => ({ text })) } : frame
    },
    async act(step, frame, node, value) {
      actions.push([step.op, node?.text, value])
      return { dispatched: true }
    },
  }
  const options = { now: () => clock, sleep: async ms => { clock += ms }, timeout: 50, interval: 10 }
  return { phone, actions, controller, options, get opens() { return opens },
    exec: (steps, params = {}) => run(plan(steps), params, phone, controller.signal, {}, options) }
}

test('check in, skip missing reward, and avoid submitting twice', async () => {
  const steps = [
    click('我的', '签到中心'), click('签到中心'),
    { op: 'if', when: { visible: '已签到' }, then: [{ op: 'finish', result: '已完成' }] },
    click('签到', '成功'), { op: 'click', text: '额外奖励', optional: true },
  ]
  const d = device([['我的'], ['签到中心'], ['签到中心'], ['签到'], ['签到'], ['成功']])
  const result = await d.exec(steps)
  assert.equal(result.status, 'completed')
  assert.equal(result.skipped, 1)
  assert.equal(result.actions, 3)
  const again = device([['我的'], ['签到中心'], ['签到中心'], ['已签到']])
  assert.equal((await again.exec(steps)).result, '已完成')
  assert.equal(again.actions.length, 2)
})

test('watch deduplicates persistent triggers, rearms after absence, exit wins', async () => {
  const d = device([['空'], ['领'], ['领'], ['领'], ['领'], ['空'], ['领'], ['领'], ['领', '结束']])
  const result = await d.exec([{ op: 'watch', when: { visible: '领' }, until: { visible: '结束' },
    timeoutMs: 200, steps: [click('领')] }])
  assert.equal(result.triggers, 2)
  assert.equal(result.actions, 2)
  assert.equal(result.status, 'completed')
})

test('watch exits while waiting for a nested target and can be cancelled without input', async () => {
  const watch = { op: 'watch', when: { visible: 'A' }, until: { visible: '结束' }, steps: [click('B')] }
  const d = device([['A'], ['A'], ['结束']])
  assert.equal((await d.exec([watch])).status, 'completed')
  assert.equal(d.actions.length, 0)
  const idle = device([['等待']])
  idle.options.sleep = async () => idle.controller.abort()
  assert.equal((await idle.exec([watch])).status, 'stopped')
  assert.equal(idle.actions.length, 0)
  const timed = device([['等待']])
  assert.equal((await timed.exec([{ ...watch, timeoutMs: 20 }])).reason, 'timeout')
})

test('repeat handles nested break, explicit waits and until', async () => {
  const d = device([['A'], ['B'], ['B'], ['A'], ['B'], ['B'], ['结束']])
  const result = await d.exec([{ op: 'repeat', times: 5, steps: [
    { op: 'if', when: { visible: '结束' }, then: [{ op: 'break' }] },
    click('B', 'B'),
  ] }])
  assert.equal(result.actions, 2)
  assert.equal(result.status, 'completed')
  const until = device([['空'], ['结束']])
  assert.equal((await until.exec([{ op: 'repeat', until: { visible: '结束' },
    steps: [{ op: 'wait', until: { visible: '领取' } }] }])).status, 'completed')
})

test('missing target, partial observations and ambiguity never authorize a guessed click', async () => {
  for (const [frame, reason] of [
    [['其他'], 'timeout'], [['提交', '提交'], 'ambiguous_target'], [[], 'unreadable_window'],
    [{ partial: true, nodes: [{ text: '其他' }] }, 'incomplete_observation'],
    [new Error('private device detail'), 'operation_failed'],
  ]) {
    const d = device([frame])
    const result = await d.exec([click('提交')])
    assert.equal(result.reason, reason)
    assert.equal(result.step, 'steps[0]')
    assert.equal(d.actions.length, 0)
    assert.doesNotMatch(JSON.stringify(result), /private/)
  }
})

test('dispatch is not completion and lost receipts never cause retries', async () => {
  for (const receipt of [null, {}, { dispatched: true }, { dispatched: false }]) {
    const d = device([['提交']])
    let attempts = 0
    d.phone.act = async () => { attempts++; return receipt }
    const result = await d.exec([{ op: 'repeat', times: 3, steps: [click('提交')] }])
    assert.equal(result.status, 'interrupted')
    assert.equal(result.verifyBeforeRetry, receipt?.dispatched !== false)
    assert.equal(attempts, 1)
  }
  assert.equal((await device([['A']]).exec([click('A')])).status, 'needs_verification')
})

test('runtime input parameters, scroll, back, wait, and explicit recovery position', async () => {
  const d = device([['搜索框'], ['结果']])
  const steps = [click('之前'), { op: 'input', text: '搜索框', param: '词' },
    { op: 'scroll', direction: 'down' }, { op: 'back' }, { op: 'wait', ms: 5 },
    { op: 'wait', until: { visible: '结果' } }]
  await assert.rejects(d.exec(steps), { code: 'invalid_parameters' })
  assert.equal(d.opens, 0)
  d.options.start = 1
  const result = await d.exec(steps, { 词: '输入内容' })
  assert.equal(result.status, 'completed')
  assert.deepEqual(d.actions.map(a => a[0]), ['input','scroll','back'])
  assert.equal(d.actions[0][2], '输入内容')
  assert.doesNotMatch(JSON.stringify(result), /输入内容/)
})

test('reject executable, unbounded, malformed and inexact app steps before use', () => {
  for (const s of [{ op: 'javascript' }, { op: 'break' }, { op: 'repeat', steps: [click('A')] },
    { op: 'input', value: 'secret' }, { op: 'wait', ms: -1 }, { op: 'click', text: 'a', x: 7 },
    { op: 'open', app: 'other' }, { op: 'if', when: {}, then: [] }, { op: 'constructor' }]) {
    assert.throws(() => validatePlan(plan([s])), { code: 'invalid_plan' })
  }
})
