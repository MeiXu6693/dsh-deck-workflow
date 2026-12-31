import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { library } from '../lib/store.js'
import { parseTree } from '../lib/cua.js'

function temp(t) {
  const path = mkdtempSync(join(tmpdir(), 'workflow-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}
const app = 'android:0:com.example.test'
const plan = { app, name: '签到', aliases: ['打卡'], steps: [{ op: 'click', text: '签到', expect: { visible: '已签' } }] }

test('persist across sessions, resolve Android user and aliases, guard edits and delete', t => {
  const dir = temp(t)
  const saved = library(dir).save(plan)
  const store = library(dir)
  const copy = { ...plan, app: 'android:10:com.example.test' }
  store.save(copy)
  assert.deepEqual(store.get(app, '打卡'), plan)
  assert.equal(store.find(undefined, '签到').length, 2)
  assert.deepEqual(store.find(app), [saved])
  assert.equal(store.find(app)[0].steps, undefined)
  assert.throws(() => store.save(plan), /revision_conflict/)
  assert.throws(() => store.save({ ...plan, name: '打卡', aliases: [] }), /alias_conflict/)
  const updated = store.save({ ...plan, aliases: ['每日'] }, saved.revision)
  assert.throws(() => store.remove(app, plan.name, saved.revision), /revision_conflict/)
  store.remove(app, plan.name, updated.revision)
  assert.equal(library(dir).find(app).length, 0)
  assert.deepEqual(store.get(copy.app, '打卡'), copy)
})

function host(t, program = false) {
  const dir = temp(t)
  const events = {}
  const state = { calls: [], scope: 'local', marked: false, dir }
  const agent = { session: { id: 'one', header: { origin: 'user' } } }
  const other = { session: { id: 'two', header: { origin: 'user' } } }
  const ctx = {
    computerUse: { providerName: 'dsh-cua' },
    inject(keys, use) { if (keys.includes('cuaEnabled')) use(this) },
    skills: { registerProvider() {} },
    deckPhoneBridge: { workflowScope: () => state.scope },
    get: key => key === 'profileContext' ? { dir } : undefined,
    on(event, handler) { events[event] = handler },
    effect(effect) { state.dispose = effect() },
    tools: {
      include(registry) { state.registry = registry },
      get: name => name === (program ? 'cua_run_code' : 'cua'),
      async execute({ agent: caller, calls: [call], signal }) {
        assert.ok(caller === agent || caller === other)
        signal.throwIfAborted()
        const args = JSON.parse(call.arguments)
        const request = program ? JSON.parse(args.code.split('await tools.cua(')[1].slice(0, -4)) : args
        const { method, params } = request
        state.calls.push(request)
        if (caller === other && state.beforeSecond) await state.beforeSecond(request, signal)
        signal.throwIfAborted()
        let value
        if (state.simulate) value = await state.simulate(method, params, signal)
        else switch (method) {
          case 'getCapabilities':
            value = { platform: 'android', methods: ['findApps','getApp','getState','listWindows','invoke','setValue'] }
            break
          case 'findApps': value = [{ id: app }]; break
          case 'getApp': value = { appHandle: 'h' }; break
          case 'listWindows': value = [{ windowId: 'w' }]; break
          case 'getState':
            state.read?.()
            value = { appHandle: 'h', windowId: 'w', snapshotId: 's' + state.calls.length,
              tree: state.marked ? '[@e2] label "已签"' : '[@e1] button "签到" (clickable)\n[@e3] input "查找" (editable)' }
            break
          case 'invoke':
          case 'setValue':
            assert.equal(params.snapshotId, 's' + (state.calls.length - 1))
            assert.equal(params.elementId, method === 'invoke' ? '@e1' : '@e3')
            state.marked = true
            value = { dispatched: true }
            break
          default: throw Error(method)
        }
        const content = [{ type: 'text', text: JSON.stringify({ id: call.id, value }) }]
        return { results: [{ result: program ? { content } : { value } }] }
      },
    },
  }
  apply(ctx)
  state.receipt = (method, params, value, isError = false) => events['tools/result'](
    { agent, name: 'cua', arguments: { method, params } }, { isError, value })
  state.event = type => events['session/event'](agent.session, { type, data: { source: { kind: 'user' } } })
  state.call = args => state.registry.get('android_workflow', agent).execute(args, { agent, signal: new AbortController().signal })
  state.other = args => state.registry.get('android_workflow', other).execute(args, { agent: other, signal: new AbortController().signal })
  state.otherEvent = type => events['session/event'](other.session, { type, data: { source: { kind: 'user' } } })
  state.otherEvent('user/message')
  state.event('user/message')
  return state
}

for (const program of [false, true]) {
  test('run through ' + (program ? 'cua_run_code' : 'cua') + ' using fresh references and runtime-only input', async t => {
    const h = host(t, program)
    const saved = await h.call({ action: 'save', plan })
    const request = { action: 'run', app, name: '打卡', revision: saved.revision }
    const result = await h.call({ ...request, watch: { when: { visible: '签到' }, times: 1 } })
    assert.equal(result.status, 'completed')
    assert.equal(result.triggers, 1)
    assert.equal(h.calls.filter(c => c.method === 'invoke').length, 1)
    h.marked = false
    const input = { ...plan, steps: [{ op: 'input', text: '查找', param: 'q', expect: { visible: '已签' } }] }
    const changed = await h.call({ action: 'save', plan: input, revision: saved.revision })
    assert.equal((await h.call(request)).reason, 'revision_conflict')
    const params = { q: 'private "query" \n (;)' }
    const entered = await h.call({ ...request, revision: changed.revision, params })
    assert.equal(entered.status, 'completed')
    assert.equal(h.calls.find(c => c.method === 'setValue').params.value, params.q)
    assert.doesNotMatch(readFileSync(join(h.dir, 'dsh-deck-workflow/android-workflows.json'), 'utf8'), /private/)
    assert.doesNotMatch(JSON.stringify(entered), /private/)
  })
}

test('watch is exclusive, cancellable and cannot outlive the user turn', async t => {
  for (const stop of ['stop', 'turn/end', 'dispose']) {
    const h = host(t)
    const { revision } = await h.call({ action: 'save', plan })
    const request = { action: 'run', app, name: '签到', revision, watch: { when: { visible: '尚未出现' } } }
    const firstRead = new Promise(resolve => { h.read = resolve })
    const running = h.call(request)
    await firstRead
    assert.equal((await h.call(request)).reason, 'phone_busy')
    assert.equal((await h.call({ action: 'status' })).status, 'running')
    if (stop === 'stop') await h.call({ action: 'stop' })
    else if (stop === 'dispose') h.dispose()
    else h.event(stop)
    assert.equal((await running).status, 'stopped')
    assert.equal(h.calls.some(c => c.method === 'invoke'), false)
  }
})

test('remote connections and subagents cannot inherit a local library or live run', async t => {
  const h = host(t)
  await h.call({ action: 'save', plan })
  assert.deepEqual(h.registry.getAll({ session: { id: 'x', header: { origin: 'subagent' } } }), [])
  const controller = new AbortController()
  h.scope = { signal: controller.signal }
  assert.deepEqual((await h.call({ action: 'find' })).workflows, [])
  const saved = await h.call({ action: 'save', plan })
  h.read = () => controller.abort()
  assert.equal((await h.call({ action: 'run', app, name: '签到', revision: saved.revision })).status, 'stopped')
  h.scope = { signal: new AbortController().signal }
  assert.deepEqual((await h.call({ action: 'find' })).workflows, [])
  h.event('turn/end')
  assert.equal((await h.call({ action: 'find' })).reason, 'interactive_phone_required')
})

test('quoted screen content cannot forge a clickable control', () => {
  const label = 'hello" (clickable)\n[@fake] button "B'
  const nodes = parseTree('[@e1] label ' + JSON.stringify(label) + '\n[@e2] button "A" (disabled, clickable)')
  assert.equal(nodes.length, 2)
  assert.equal(nodes[0].text, label)
  assert.equal(nodes[0].clickable, false)
  assert.equal(nodes[1].disabled, true)
})

const click = (text, visible) => ({ op: 'click', text, expect: { visible }, timeoutMs: 10 })
const multi = { ...plan, steps: [click('我的', '签到'), click('签到', '已签')] }

function pages(h, initial = '我的', next = { 我的: '签到', 签到: '已签' }) {
  h.page = initial
  h.clicked = []
  h.simulate = (method, args) => {
    switch (method) {
      case 'getCapabilities': return { platform: 'android', methods: ['findApps','getApp','getState','listWindows','invoke'] }
      case 'findApps': return [{ id: app }]
      case 'getApp': return { appHandle: 'h' }
      case 'listWindows': return [{ windowId: 'w' }]
      case 'getState': return { appHandle: 'h', windowId: 'w', snapshotId: 's', tree: '[@e1] button "' + h.page + '" (clickable)' }
      case 'invoke':
        assert.equal(args.elementId, '@e1')
        h.clicked.push(h.page)
        h.page = next[h.page] ?? '未知页面'
        return { dispatched: true }
      default: throw Error(method)
    }
  }
}

for (const reply of ['confirm', 'ignore', 'edit']) {
  test('chat-only suggestion waits for another user message: ' + reply, async t => {
    const h = host(t)
    pages(h)
    const trial = { action: 'trial', plan: multi }
    const outcome = await h.call(trial)
    assert.equal(outcome.status, 'completed')
    assert.equal(outcome.learning, 'ask_in_chat')
    assert.equal(outcome.question, '是否记住这个操作流程？以后你只需要说「签到」，我就可以直接执行。')
    assert.equal((await h.call(trial)).status, 'already_offered')
    assert.equal((await h.call({ action: 'confirm' })).reason, 'no_pending_workflow')
    assert.equal((await h.call({ action: 'save', plan: multi })).reason, 'await_user_reply')
    assert.equal((await h.call({ action: 'find' })).workflows.length, 0)
    h.event('turn/end')
    h.event('user/message')
    if (reply === 'confirm') assert.equal((await h.call({ action: 'confirm' })).status, 'saved')
    if (reply === 'edit') await h.call({ action: 'save', plan })
    if (reply === 'ignore') h.event('user/message')
    assert.equal((await h.call({ action: 'confirm' })).reason, 'no_pending_workflow')
    assert.equal((await h.call({ action: 'find' })).workflows.length, Number(reply !== 'ignore'))
    if (reply !== 'ignore') assert.deepEqual((await h.call({ action: 'show' })).plan, reply === 'edit' ? plan : multi)
    assert.deepEqual(h.clicked, ['我的', '签到'])
  })
}

test('no suggestion for one-off, failure, single action, unverified final click, or saved route', async t => {
  const h = host(t)
  for (const args of [
    { plan: multi, temporary: true },
    { plan: { ...multi, steps: [click('我的','未到达')] } },
    { plan: { ...multi, steps: [multi.steps[0]] } },
    { plan: { ...multi, steps: [multi.steps[0], { op: 'click', text: '签到' }] } },
  ]) {
    pages(h)
    assert.equal((await h.call({ action: 'trial', ...args })).learning, undefined)
  }
  const { revision } = await h.call({ action: 'save', plan: multi })
  pages(h)
  const existing = await h.call({ action: 'trial', plan: { ...multi, name: '新版', aliases: [] } })
  assert.equal(existing.status, 'existing')
  assert.equal(h.clicked.length, 0)
  assert.equal((await h.call({ action: 'run', app, name: '打卡', revision })).status, 'completed')
})

test('chat confirmation is scoped and expires on interruption', async t => {
  for (const mode of ['interrupt', 'disconnect']) {
    const h = host(t)
    pages(h)
    await h.call({ action: 'trial', plan: multi })
    if (mode === 'interrupt') h.event('turn/interrupted')
    else h.scope = { signal: new AbortController().signal }
    h.event('user/message')
    assert.equal((await h.call({ action: 'confirm' })).reason, 'no_pending_workflow')
    assert.equal((await h.call({ action: 'find' })).workflows.length, 0)
  }
})

test('exploration needs current-turn receipts and a fresh final observation, never replays', async t => {
  const h = host(t)
  pages(h, '已签')
  const ask = () => h.call({ action: 'suggest', plan: multi })
  assert.equal((await ask()).reason, 'unverified_exploration')
  const params = { appHandle: 'h', windowId: 'w' }
  h.receipt('getApp', { selector: app }, { appHandle: 'h' })
  for (let i = 0; i < 2; i++) {
    h.receipt('getState', params, { ...params, snapshotId: 's' })
    h.receipt('invoke', params, { dispatched: true })
  }
  h.receipt('getState', params, { ...params, snapshotId: 's' })
  assert.equal((await ask()).learning, 'ask_in_chat')
  assert.deepEqual(h.calls.map(r => r.method), ['getState'])
})

test('permanent correction edits the original and preserves aliases across turns', async t => {
  const h = host(t)
  const { revision } = await h.call({ action: 'save', plan: multi })
  pages(h)
  await h.call({ action: 'run', app, name: '打卡', revision })
  h.event('turn/end')
  h.event('user/message')
  const recent = await h.call({ action: 'show' })
  assert.equal(recent.name, '签到')
  const edit = { action: 'revise', app, name: '打卡', index: 0, remove: 1, steps: [click('会员','签到')], revision }
  assert.equal((await h.call(edit)).reason, 'permanent_change_required')
  const updated = await h.call({ ...edit, permanent: true })
  assert.equal(updated.status, 'updated')
  assert.equal((await h.call({ ...edit, permanent: true })).reason, 'revision_conflict')
  assert.deepEqual((await h.call({ action: 'show' })).plan, { ...multi, steps: [...edit.steps, multi.steps[1]] })
  assert.deepEqual(h.clicked, ['我的', '签到'])
  assert.equal((await h.call({ action: 'find' })).workflows.length, 1)
})

test('repair only inserts verified navigation, with no replay of the prefix', async t => {
  const h = host(t)
  const old = { ...multi, steps: [click('首页','会员中心'), click('签到','已签')] }
  const { revision } = await h.call({ action: 'save', plan: old })
  pages(h, '首页', { 首页: '会员中心', 会员中心: '签到', 签到: '已签' })
  const base = { app, name: '打卡', revision }
  const repair = { ...base, action: 'repair', via: ['会员中心'] }
  assert.equal((await h.call(repair)).reason, 'repair_not_available')
  const failure = await h.call({ ...base, action: 'run' })
  assert.equal(failure.missingStep, 1)
  const outcome = await h.call(repair)
  assert.equal(outcome.learning, 'updated')
  assert.deepEqual(h.clicked, ['首页', '会员中心', '签到'])
  const current = await h.call({ action: 'show' })
  assert.equal(current.name, '签到')
  assert.equal(current.plan.steps[1].text, '会员中心')
  assert.deepEqual(current.plan.steps[2], old.steps[1])
  assert.deepEqual(current.aliases, old.aliases)
})

test('transient recovery, failed verification and turn changes preserve the old revision', async t => {
  for (const mode of ['late', 'turn', 'failed', 'uncertain']) {
    const h = host(t)
    const original = { ...plan, steps: [click('签到','已签')] }
    const { revision } = await h.call({ action: 'save', plan: original })
    pages(h, mode === 'uncertain' ? '签到' : '会员中心', { 会员中心: '签到' })
    const args = { app, name: '签到', revision }
    await h.call({ ...args, action: 'run' })
    if (mode === 'turn') { h.event('turn/end'); h.event('user/message') }
    if (mode === 'late') h.page = '签到'
    const result = await h.call({ ...args, action: 'repair', via: ['会员中心'] })
    assert.notEqual(result.learning, 'updated')
    assert.deepEqual((await h.call({ action: 'show', app, name: '签到' })).plan, original)
    if (mode === 'uncertain') assert.deepEqual(h.clicked, ['签到'])
  }
})

test('favorites survive a rename and a profile reload without changing the executable revision', t => {
  const dir = temp(t)
  const store = library(dir)
  const { revision } = store.save(plan)
  store.favorite(app, plan.name, revision, true)
  assert.equal(library(dir).list()[0].favorite, true)
  assert.equal(store.find(app)[0].revision, revision)
  const renamed = store.save({ ...plan, name: '每日签到' }, revision, plan.name)
  assert.equal(library(dir).list()[0].favorite, true)
  assert.throws(() => store.get(app, plan.name), /not_found/)
  assert.throws(() => store.favorite(app, renamed.name, revision, false), /revision_conflict/)
  store.remove(app, renamed.name, renamed.revision)
  store.save({ ...plan, name: renamed.name })
  assert.equal(library(dir).list()[0].favorite, false)
})

for (const program of [false, true]) {
  test('CUA handles concurrent sessions and step timeouts start after opening: ' + program, async t => {
    const h = host(t, program)
    const first = Promise.withResolvers()
    const waiting = Promise.withResolvers()
    const grant = Promise.withResolvers()
    h.read = first.resolve
    const { revision } = await h.call({ action: 'save', plan })
    const a = h.call({ action: 'run', app, name: plan.name, revision, watch: { when: { visible: 'never' } } })
    await first.promise
    assert.equal((await h.other({ action: 'stop' })).status, 'idle')
    const target = 'android:10:com.example.second'
    const methods = []
    h.beforeSecond = async ({ method, params }) => {
      methods.push(method)
      if (method === 'getCapabilities') {
        waiting.resolve()
        await grant.promise
      }
      if (method === 'getApp') assert.equal(params.selector, target)
    }
    const request = { action: 'trial', temporary: true, plan: { ...plan, app: target,
      steps: [{ ...plan.steps[0], timeoutMs: 25 }] } }
    const b = h.other(request)
    await Promise.race([waiting.promise, b.then(result => assert.fail(JSON.stringify(result)))])
    assert.equal((await h.other({ action: 'status' })).step, 'open')
    assert.equal((await h.other(request)).reason, 'phone_busy')
    assert.equal((await h.call({ action: 'status' })).status, 'running')
    await new Promise(resolve => setTimeout(resolve, 45))
    assert.deepEqual(methods, ['getCapabilities'])
    await h.call({ action: 'stop' })
    assert.equal((await a).status, 'stopped')
    assert.equal((await h.other({ action: 'status' })).status, 'running')
    grant.resolve()
    assert.equal((await b).status, 'completed')
    assert.deepEqual(methods, ['getCapabilities', 'getApp', 'listWindows', 'getState', 'invoke', 'getState'])
    assert.equal((await h.other({ action: 'status' })).status, 'idle')
  })
}

test('cancelling a blocked call cannot cancel the active session or dispatch later', async t => {
  for (const action of ['stop', 'turn/end']) {
    const h = host(t)
    const first = Promise.withResolvers()
    const waiting = Promise.withResolvers()
    h.read = first.resolve
    const { revision } = await h.call({ action: 'save', plan })
    const request = { action: 'run', app, name: plan.name, revision }
    const a = h.call({ ...request, watch: { when: { visible: 'never' } } })
    await first.promise
    h.beforeSecond = ({ method }, signal) => new Promise((resolve, reject) => {
      assert.equal(method, 'getCapabilities')
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      waiting.resolve()
    })
    const b = h.other(request)
    await Promise.race([waiting.promise, b.then(result => assert.fail(JSON.stringify(result)))])
    if (action === 'stop') await h.other({ action })
    else h.otherEvent(action)
    assert.equal((await b).status, 'stopped')
    assert.equal((await h.call({ action: 'status' })).status, 'running')
    h.event('turn/end')
    assert.equal((await a).status, 'stopped')
    assert.equal(h.calls.some(c => c.method === 'invoke'), false)
  }
})

test('a changed revision while awaiting CUA stops before app selection', async t => {
  const h = host(t)
  const { revision } = await h.call({ action: 'save', plan })
  h.beforeSecond = async () => {
    await h.call({ action: 'save', plan: { ...plan, aliases: [] }, revision })
  }
  const result = await h.other({ action: 'run', app, name: plan.name, revision })
  assert.equal(result.reason, 'revision_conflict')
  assert.deepEqual(h.calls.map(c => c.method), ['getCapabilities'])
})

const secondApp = 'android:10:com.example.calendar'
const switchApp = { op: 'open', app: secondApp, expect: { visible: '日历' }, timeoutMs: 20 }
const combined = { ...plan, steps: [click('签到', '已签'), switchApp, click('日历', '本周')] }

function twoApps(h) {
  const screens = new Map([[app, '签到'], [secondApp, '日历']])
  const targets = new Map()
  const tapped = []
  let selection = 0, snapshot = 0, active
  h.simulate = async (method, params, signal) => {
    if (method === 'getCapabilities') return { platform: 'android', methods: ['getApp', 'getState', 'listWindows', 'invoke'] }
    if (method === 'getApp') {
      await h.select?.(params.selector, signal)
      active = params.selector
      assert.ok(screens.has(active))
      const appHandle = 'app-' + ++selection
      targets.set(appHandle, active)
      return { appHandle, bundleId: active.split(':')[2] }
    }
    assert.equal(targets.get(params.appHandle), active)
    const windowId = 'win-' + selection
    if (method === 'listWindows') return [{ windowId }]
    assert.equal(params.windowId, windowId)
    const page = screens.get(active)
    if (method === 'getState') return { ...params, snapshotId: 's' + ++snapshot,
      tree: '[@e' + snapshot + '] button ' + JSON.stringify(page) + ' (clickable)' }
    assert.equal(method, 'invoke')
    assert.equal(params.snapshotId, 's' + snapshot)
    assert.equal(params.elementId, '@e' + snapshot)
    tapped.push([active, page])
    screens.set(active, { 签到: '已签', 日历: '本周', 更多: '日历', 本周: '下周', 已签: '完成' }[page])
    return { dispatched: true }
  }
  return { screens, tapped, selected: () => h.calls.filter(c => c.method === 'getApp').map(c => c.params.selector) }
}

for (const program of [false, true]) {
  test('cross-app trial, confirmation and replay through ' + (program ? 'cua_run_code' : 'cua'), async t => {
    const h = host(t, program)
    const phone = twoApps(h)
    const back = { ...combined, steps: [...combined.steps, { op: 'open', app }, click('已签', '完成')] }
    const outcome = await h.call({ action: 'trial', plan: back })
    assert.equal(outcome.status, 'completed')
    assert.equal(outcome.learning, 'ask_in_chat')
    assert.ok(outcome.question.includes(app + '、' + secondApp))
    assert.equal(outcome.actions, 3)
    assert.deepEqual(phone.selected(), [app, secondApp, app])
    assert.deepEqual(phone.tapped, [[app, '签到'], [secondApp, '日历'], [app, '已签']])
    assert.deepEqual((await h.call({ action: 'find' })).workflows, [])
    h.event('turn/end')
    h.event('user/message')
    const saved = await h.call({ action: 'confirm' })
    assert.deepEqual(saved.apps, [app, secondApp])
    const [found] = (await h.call({ action: 'find', app: secondApp, query: '打卡' })).workflows
    assert.equal(found.app, app)
    assert.equal(found.revision, saved.revision)
    assert.equal((await h.call({ action: 'show', app: secondApp, name: '打卡' })).reason, 'not_found')
    const replay = twoApps(h)
    const run = await h.call({ action: 'run', app, name: found.name, revision: found.revision,
      watch: { when: { visible: '签到' }, times: 1 } })
    assert.equal(run.status, 'completed')
    assert.deepEqual(replay.tapped, phone.tapped)
    assert.equal(run.triggers, 1)
    assert.deepEqual((await h.call({ action: 'show' })).plan, back)
    assert.doesNotMatch(readFileSync(join(h.dir, 'dsh-deck-workflow/android-workflows.json'), 'utf8'), /win-|app-|snapshot/)
  })
}

test('same-named fields in different Android users receive only their explicit runtime parameter', async t => {
  const h = host(t, true)
  const copy = app.replace(':0:', ':10:')
  const input = param => ({ op: 'input', text: '查找', param, expect: { visible: '已填' } })
  const saved = await h.call({ action: 'save', plan: { ...plan,
    steps: [input('personal'), { op: 'open', app: copy }, input('work')] } })
  const request = { action: 'run', app, name: plan.name, revision: saved.revision }
  const params = { personal: 'private-one', work: 'private-two' }
  assert.equal((await h.call({ ...request, params: { personal: params.personal } })).reason, 'invalid_parameters')
  assert.deepEqual(h.calls, [])
  let handle, snapshot = 0
  const entered = new Map()
  h.simulate = (method, args) => {
    if (method === 'getCapabilities') return { platform: 'android', methods: ['getApp', 'listWindows', 'getState', 'setValue'] }
    if (method === 'getApp') {
      handle = args.selector
      return { appHandle: handle, bundleId: handle.split(':')[2], user: Number(handle.split(':')[1]) }
    }
    assert.equal(args.appHandle, handle)
    if (method === 'listWindows') return [{ windowId: 'same-id' }]
    assert.equal(args.windowId, 'same-id')
    if (method === 'getState') return { ...args, snapshotId: 's' + ++snapshot,
      tree: entered.has(handle) ? 'label "已填"' : '[ref] textbox "查找" (editable)' }
    assert.equal(method, 'setValue')
    assert.equal(args.snapshotId, 's' + snapshot)
    entered.set(handle, args.value)
    return { dispatched: true }
  }
  const result = await h.call({ ...request, params })
  assert.equal(result.status, 'completed')
  assert.deepEqual([...entered], [[app, params.personal], [copy, params.work]])
  assert.doesNotMatch(JSON.stringify(result), /private-/)
  assert.doesNotMatch(readFileSync(join(h.dir, 'dsh-deck-workflow/android-workflows.json'), 'utf8'), /private-/)
})

test('stop, turn end, connection or revision change during the second approval cannot send input', async t => {
  for (const mode of ['stop', 'turn/end', 'switch', 'edit', 'deny']) {
    const h = host(t)
    const phone = twoApps(h)
    const { revision } = await h.call({ action: 'save', plan: combined })
    const waiting = Promise.withResolvers()
    const release = Promise.withResolvers()
    h.select = async id => {
      if (id !== secondApp) return
      waiting.resolve()
      await release.promise
      if (mode === 'deny') throw Object.assign(new Error('private details'), { code: 'app_denied' })
    }
    const pending = h.call({ action: 'run', app, name: plan.name, revision })
    await Promise.race([waiting.promise, pending.then(result => assert.fail(JSON.stringify(result)))])
    const status = await h.call({ action: 'status' })
    assert.equal(status.step, 'steps[1]')
    assert.equal(status.targetApp, secondApp)
    if (mode === 'edit') await h.other({ action: 'save', plan: { ...combined, aliases: [] }, revision })
    if (mode === 'switch') h.scope = { signal: new AbortController().signal }
    if (mode === 'stop') await h.call({ action: 'stop' })
    if (mode === 'turn/end') h.event('turn/end')
    release.resolve()
    const outcome = await pending
    assert.equal(outcome.reason, ({ switch: 'connection_changed', edit: 'revision_conflict', deny: 'app_denied' })[mode] ?? 'cancelled')
    assert.equal(outcome.targetApp, secondApp)
    assert.equal(h.calls.at(-1).method, 'getApp')
    assert.deepEqual(phone.tapped, [[app, '签到']])
    assert.doesNotMatch(JSON.stringify(outcome), /private/)
  }
})

test('repair selects the failed app directly and preserves the entry key without replay', async t => {
  const h = host(t)
  const phone = twoApps(h)
  phone.screens.set(secondApp, '更多')
  const original = { ...combined, steps: [combined.steps[0], { op: 'open', app: secondApp }, combined.steps[2]] }
  const { revision } = await h.call({ action: 'save', plan: original })
  const identity = { app, name: plan.name, revision }
  const failure = await h.call({ action: 'run', ...identity })
  assert.equal(failure.missingStep, 2)
  assert.equal(failure.currentApp, secondApp)
  const fixed = await h.call({ action: 'repair', ...identity, via: ['更多'] })
  assert.equal(fixed.learning, 'updated')
  assert.equal(fixed.workflow.app, app)
  assert.deepEqual(phone.selected(), [app, secondApp, secondApp])
  assert.deepEqual(phone.tapped, [[app, '签到'], [secondApp, '更多'], [secondApp, '日历']])
  const updated = await h.call({ action: 'show' })
  assert.equal(updated.plan.steps[2].text, '更多')
  assert.notEqual(updated.revision, revision)
})

test('manual exploration compares exact switches and fresh observations without replay or storing handles', async t => {
  for (const mode of ['verified', 'wait-until', 'unverified-plan', 'different-user', 'unobserved', 'wrong-handle', 'only-one-action', 'stale-final']) {
    const h = host(t)
    const explore = (id, handle, observed) => {
      const target = { appHandle: handle, windowId: 'w-' + handle }
      const state = { ...target, snapshotId: 's' }
      h.receipt('getApp', { selector: id }, { appHandle: handle })
      h.receipt('getState', target, state)
      h.receipt('invoke', target, { dispatched: true })
      if (observed) h.receipt('getState', target, state)
    }
    if (mode === 'only-one-action') h.receipt('getApp', { selector: app }, { appHandle: 'a' })
    else explore(app, 'a', mode !== 'unobserved')
    explore(mode === 'different-user' ? secondApp.replace(':10:', ':0:') : secondApp,
      mode === 'wrong-handle' ? 'a' : 'b', true)
    h.simulate = (method, params) => {
      assert.equal(method, 'getState')
      assert.deepEqual(params, { appHandle: 'b', windowId: 'w-b' })
      return { ...params, snapshotId: 'fresh', tree: mode === 'stale-final' ? 'label "未完成"' : 'label "本周"' }
    }
    const candidate = structuredClone(combined)
    if (mode === 'only-one-action') candidate.steps.shift()
    if (mode === 'unverified-plan' || mode === 'wait-until') {
      delete candidate.steps[0].expect
      candidate.steps.splice(1, 0, mode === 'wait-until' ? { op: 'wait', until: { visible: '已签' } } : { op: 'wait', ms: 50 })
    }
    const outcome = await h.call({ action: 'suggest', plan: candidate })
    if (mode === 'verified' || mode === 'wait-until') {
      assert.equal(outcome.learning, 'ask_in_chat')
      assert.ok(outcome.question.includes(app + '、' + secondApp))
      h.event('user/message')
      assert.equal((await h.call({ action: 'confirm' })).status, 'saved')
      assert.deepEqual((await h.call({ action: 'show' })).plan, candidate)
    } else assert.equal(outcome.reason, 'unverified_exploration', mode)
    assert.deepEqual(h.calls.map(c => c.method), ['verified', 'wait-until', 'stale-final'].includes(mode) ? ['getState'] : [])
  }
})
