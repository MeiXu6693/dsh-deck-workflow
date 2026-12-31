import { setTimeout as pause } from 'node:timers/promises'
import { problem, record, validatePlan } from './plan.js'

function matches(frame, text) {
  const hits = frame.nodes.filter(node => node.text === text)
  if (!hits.length && frame.partial) throw problem('incomplete_observation')
  return hits
}

function holds(frame, condition) {
  const found = matches(frame, condition.visible ?? condition.gone).length > 0
  return condition.visible ? found : !found
}

export async function run(plan, params, phone, signal, progress = {}, {
  now = () => performance.now(), sleep = ms => pause(ms, undefined, { signal }),
  interval = 500, timeout = 8000, start = 0, evidence, repair,
} = {}) {
  const required = validatePlan(plan)
  if (!Number.isSafeInteger(start) || start < 0 || start >= plan.steps.length) throw problem('invalid_start')
  if (!record(params) || Object.keys(params).some(k => !required.includes(k)) ||
      required.some(k => !Object.hasOwn(params, k) || typeof params[k] !== 'string')) {
    throw problem('invalid_parameters')
  }
  Object.assign(progress, { step: 'open', actions: 0, triggers: 0, skipped: 0 })
  let pending = false
  const executed = new Set()
  let verified = false
  const exits = []
  const done = Symbol('finished')
  let result
  function check() {
    signal.throwIfAborted()
    if (exits.some(loop => now() >= loop.deadline)) throw problem('timeout')
  }
  async function select(app, explicit = false) {
    if (!explicit && progress.currentApp === app) return
    check()
    progress.targetApp = app
    // Dispatch in A cannot be verified by matching text in B. Never leave
    // an unverified action behind, even on the way back to a loop's window.
    if (pending) throw problem('verify_before_switch')
    delete progress.currentApp
    await phone.open(app)
    check()
    progress.currentApp = app
    delete progress.targetApp
  }
  async function read() {
    check()
    const frame = await phone.read()
    check()
    if (!frame.nodes.length) throw problem('unreadable_window')
    for (const exit of exits) {
      if (exit.app === progress.currentApp && exit.until && holds(frame, exit.until)) {
        pending = false
        throw exit
      }
    }
    return frame
  }
  async function delay(ms) {
    check()
    await sleep(Math.min(ms, ...exits.map(loop => Math.max(0, loop.deadline - now()))))
    check()
  }
  async function waitFor(test, ms, optional = false) {
    const deadline = now() + ms
    while (true) {
      const frame = await read()
      const value = test(frame)
      if (value) return value
      const left = deadline - now()
      if (left <= 0) {
        if (optional) return
        throw problem('timeout')
      }
      await delay(Math.min(interval, left))
    }
  }
  async function verify(condition, ms) {
    await waitFor(frame => holds(frame, condition), ms)
    pending = false
    verified = true
    // A different page during navigation is not evidence of a new event.
    for (const exit of exits) {
      if (exit.app === progress.currentApp && exit.when && (exit.when.visible === condition.gone && condition.gone ||
          exit.when.gone === condition.visible && condition.visible)) exit.armed = true
    }
  }
  async function act(step, index) {
    let target
    let frame
    if (step.text) {
      let seen = false
      const found = await waitFor(frame => {
        if (repair && index < repair.last && matches(frame, repair.target).length) {
          throw problem('route_not_verified')
        }
        const nodes = matches(frame, step.text)
        if (frame.partial) throw problem('incomplete_observation')
        if (nodes.length > 1) throw problem('ambiguous_target')
        const node = nodes[0]
        if (node) seen = true
        if (node?.disabled) return
        return node && { node, frame }
      }, step.timeoutMs ?? (step.optional ? interval : timeout), step.optional).catch(error => {
        if (evidence && index !== undefined && step.op === 'click' && !step.optional && !pending &&
            step.expect?.visible && error.code === 'timeout' && !seen) evidence.missing = index
        throw error
      })
      if (!found) { progress.skipped++; return }
      target = found.node
      frame = found.frame
    } else frame = await read()
    check()
    if (repair && index !== undefined && index <= repair.last) {
      // Do not "fix" a transient delay, or accept an outcome already on screen.
      if (matches(frame, step.expect.visible).length) throw problem('route_not_verified')
    }
    pending = true
    verified = false
    const receipt = await phone.act(step, frame, target, params[step.param])
    check()
    if (receipt?.dispatched === false) {
      pending = false
      throw problem('not_dispatched')
    }
    if (receipt?.dispatched !== true) throw problem('unknown_result')
    progress.actions++
    executed.add(progress.step)
    if (step.expect) {
      await verify(step.expect, step.timeoutMs ?? timeout)
      if (repair && index === repair.last) repair.verified = true
    }
  }
  async function loop(step, path, app) {
    const watching = step.op === 'watch'
    const deadline = now() + (step.timeoutMs ?? Infinity)
    const exit = { app, until: step.until, deadline, when: step.when, armed: true }
    exits.push(exit)
    try {
      for (let count = 0; count < (step.times ?? Infinity);) {
        progress.step = path
        if (now() >= deadline) throw problem('timeout')
        if (watching || step.until) await select(app)
        if (watching) {
          const frame = await read()
          const active = holds(frame, step.when)
          if (!active) { exit.armed = true; pending = false }
          if (!active || !exit.armed) {
            await delay(Math.min(interval, deadline - now()))
            continue
          }
          exit.armed = false
          progress.triggers++
        } else if (step.until) await read()
        count++
        await sequence(step.steps, path + '.steps', app)
        if (count < (step.times ?? Infinity)) {
          if (!watching && pending && step.until && progress.currentApp === app) await read()
          if (!watching && pending) throw problem('verify_before_repeat')
          await delay(interval)
        }
      }
    } catch (error) {
      if (error !== exit) throw error
    } finally {
      exits.pop()
    }
  }
  // Each list inherits its parent's application. An open changes only this
  // list. Restore the parent lazily, when it next needs a window.
  async function sequence(steps, path, app) {
    for (const [index, step] of steps.entries()) {
      if (path === 'steps' && index < start) continue
      check()
      const at = path + '[' + index + ']'
      progress.step = at
      switch (step.op) {
        case 'open':
          app = step.app
          await select(app, true)
          if (step.expect) await verify(step.expect, step.timeoutMs ?? timeout)
          break
        case 'if': {
          await select(app)
          const yes = holds(await read(), step.when)
          if (yes) pending = false
          await sequence(yes ? step.then : step.else ?? [], at + (yes ? '.then' : '.else'), app)
          break
        }
        case 'wait':
          if (step.ms) await delay(step.ms)
          else {
            await select(app)
            await verify(step.until, step.timeoutMs ?? timeout)
          }
          break
        case 'watch':
        case 'repeat': await loop(step, at, app); break
        case 'break': throw exits.at(-1)
        case 'finish': result = step.result; throw done
        default:
          await select(app)
          await act(step, path === 'steps' ? index : undefined)
      }
    }
  }
  try {
    check()
    // A confirmed resume (including repair) must not launch the entry app
    // or replay a skipped navigation step just to reconstruct its context.
    const entry = plan.steps.slice(0, start).findLast(s => s.op === 'open')?.app ?? plan.app
    if (!start || plan.steps[start].op !== 'open') await select(entry, true)
    await sequence(plan.steps, 'steps', entry)
    check()
  } catch (error) {
    if (error !== done) {
      return { ...progress, status: signal.aborted ? 'stopped' : 'interrupted',
        reason: signal.aborted ? 'cancelled' : error.code ?? 'operation_failed',
        verifyBeforeRetry: pending }
    }
  }
  if (evidence) evidence.reusable = !pending && verified && executed.size >= 2
  return { ...progress, status: pending ? 'needs_verification' : 'completed',
    ...(result && !pending ? { result } : {}), verifyBeforeRetry: pending }
}
