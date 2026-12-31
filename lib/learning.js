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

function condition(c) {
  return c.visible ? '出现「' + c.visible + '」' : '「' + c.gone + '」消失'
}

function describe(steps, prefix = '    ') {
  const lines = []
  for (const step of steps) {
    let label
    switch (step.op) {
      case 'click': label = (step.optional ? '可选：' : '') + '点击「' + step.text + '」'; break
      case 'input': label = '在「' + step.text + '」填写本次参数「' + step.param + '」'; break
      case 'back': label = '返回'; break
      case 'scroll': label = step.direction === 'up' ? '向上滚动' : '向下滚动'; break
      case 'wait': label = '等待' + (step.ms ? step.ms + ' 毫秒' : condition(step.until)); break
      case 'break': label = '退出循环'; break
      case 'finish': label = '结束：' + step.result; break
      case 'if': label = '如果' + condition(step.when); break
      case 'repeat':
      case 'watch':
        label = step.when ? '每当' + condition(step.when) : '重复执行'
        if (step.times) label += '，最多 ' + step.times + ' 次'
        if (step.until) label += '，直到' + condition(step.until)
        if (step.when && !step.times && !step.until && !step.timeoutMs) label += '，直到本轮停止'
        break
    }
    if (step.expect) label += '，确认' + condition(step.expect)
    if (step.timeoutMs) label += '（时限 ' + step.timeoutMs + ' 毫秒）'
    lines.push(prefix + label)
    if (step.steps || step.then) lines.push(...describe(step.steps ?? step.then, prefix + '  '))
    if (step.else) lines.push(prefix + '否则', ...describe(step.else, prefix + '  '))
  }
  return lines
}

export async function offer({ plan, turn, store, storage, agent, signal, questions, guard }) {
  const duplicate = store.match(plan)
  if (duplicate) return { learning: 'existing', workflow: duplicate }
  const key = JSON.stringify([plan.app, plan.name])
  if (turn.offered.has(key)) return { learning: 'already_offered' }
  turn.offered.add(key)
  if (!questions?.ask) return { learning: 'ask_in_chat' }
  const id = 'deck-workflow-save'
  const where = storage === 'profile' ? '保存到本机当前配置，可跨会话使用。' : '仅保留到本次远程连接断开。'
  // Use an indented code block: workflow labels are data, not Markdown instructions.
  const preview = ['    ' + plan.app, ...(plan.aliases?.length ? ['    别名：' + plan.aliases.join('、')] : []),
    ...describe(plan.steps)].join('\n')
  let answer
  try {
    answer = await questions.ask({ agent, signal, questions: [{
      id, question: '操作完成。要记住「' + plan.name + '」吗？',
      detail: where + '保存不会执行任何步骤，也不会授予额外权限。\n\n' + preview,
      options: [{ label: '保存' }, { label: '修改后保存' }, { label: '不保存' }],
    }] })
  } catch (error) {
    if (error.code === 'NO_PROVIDER' && !signal.aborted) return { learning: 'ask_in_chat' }
    return { learning: 'not_saved' }
  }
  if (!guard() || signal.aborted) return { learning: 'not_saved' }
  const response = answer?.answers?.find(a => a.id === id)
  const choice = response?.selected?.length === 1 && !response.custom && response.selected[0]
  if (choice === '修改后保存') return { learning: 'edit_requested' }
  if (choice !== '保存') return { learning: 'declined' }
  const conflict = store.match(plan)
  if (conflict) return { learning: 'existing', workflow: conflict }
  return { learning: 'saved', workflow: store.save(plan) }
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
