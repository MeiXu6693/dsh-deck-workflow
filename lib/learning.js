import { isDeepStrictEqual } from 'node:util'
import { parseTree } from './cua.js'
import { problem, validatePlan } from './plan.js'

// No screenshots, input arguments or labels are retained for an exploratory turn.
export function observeCall(turn, request, result) {
  const { method, params } = request ?? {}
  const value = result.value
  if (result.isError || !params) { delete turn.trace; return }
  if (method === 'getApp') {
    turn.trace = { app: params.selector, handle: value?.appHandle, actions: [] }
    return
  }
  const trace = turn.trace
  if (!trace?.handle || params.appHandle !== trace.handle) return
  if (method === 'getState') {
    trace.window = value?.windowId
    trace.observed = !!trace.window && value?.appHandle === trace.handle && !!value.snapshotId
    return
  }
  if (!['invoke', 'click', 'setValue', 'scroll', 'pressKey', 'performAction', 'typeText'].includes(method)) return
  if (!trace.window || params.windowId !== trace.window || value?.dispatched !== true) {
    delete turn.trace
    return
  }
  trace.observed = false
  const op = { invoke: 'click', click: 'click', setValue: 'input', scroll: 'scroll',
    pressKey: params.key === 'Back' ? 'back' : undefined }[method]
  if (!op || trace.actions.length >= 256) delete turn.trace
  else trace.actions.push(op)
}

export async function explored(trace, plan, call) {
  // Only linear paths can be compared against ad-hoc calls. Never rerun them for evidence.
  const ops = plan.steps.filter(s => s.op !== 'wait').map(s => s.op)
  const last = plan.steps.at(-1)
  const success = last.expect?.visible ?? last.until?.visible
  if (!trace?.observed || trace.app !== plan.app || ops.length < 2 || !success ||
      !isDeepStrictEqual(ops, trace.actions)) return false
  const state = await call('getState', { appHandle: trace.handle, windowId: trace.window })
  return state.appHandle === trace.handle && state.windowId === trace.window && !!state.snapshotId &&
    typeof state.tree === 'string' && parseTree(state.tree).some(row => row.text === success)
}

export function replaceSteps(plan, index, count, steps) {
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || !Array.isArray(steps) ||
      index < 0 || count < 0 || index + count > plan.steps.length || (!count && !steps.length)) {
    throw problem('invalid_edit')
  }
  const next = { ...plan, steps: [...plan.steps.slice(0, index), ...steps, ...plan.steps.slice(index + count)] }
  validatePlan(next)
  return next
}

// Automatic repair may insert navigation only. The original action and its success
// condition are never supplied by the model and cannot be changed through this path.
export function repairPlan(plan, failure, via) {
  if (!Array.isArray(via) || !via.length ||
      via.length > 12 || via.some(s => typeof s !== 'string') || new Set(via).size !== via.length) {
    throw problem('repair_not_available')
  }
  const { index } = failure
  const target = plan.steps[index]
  if (via.includes(target.text)) throw problem('invalid_route')
  const inserted = via.map((text, i) => ({
    op: 'click', text, expect: { visible: via[i + 1] ?? target.text },
  }))
  return replaceSteps(plan, index, 0, inserted)
}
