import { randomUUID } from 'node:crypto'
import { isAppId, problem } from './plan.js'

// Only use the user's existing tool scope. In program mode the program is fixed;
// arguments are JSON data and the result must be a single, intact envelope.
export function dispatcher(tools, exec, signal) {
  const { agent, toolStep } = exec
  const name = tools.get('cua', agent) ? 'cua' : 'cua_run_code'
  return async (method, params = {}) => {
    signal.throwIfAborted()
    if (!tools.get(name, agent)) throw problem('cua_unavailable')
    const id = randomUUID()
    const request = { method, params }
    const args = name === 'cua' ? request : {
      code: 'inspect(JSON.stringify({id:' + JSON.stringify(id) +
        ',value:await tools.cua(' + JSON.stringify(request) + ')}))',
      description: 'Android workflow · ' + method,
    }
    const batch = await tools.execute({ agent, toolStep, signal,
      calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }] })
    for (const message of batch.additionalContexts ?? []) exec.deferContext?.(message)
    signal.throwIfAborted()
    const result = batch.results[0]?.result
    if (!result || result.isError) {
      const code = result?.error?.code
      throw problem(typeof code === 'string' && /^[\w.-]{1,80}$/.test(code) ? code : 'cua_failed')
    }
    if (name === 'cua') return result.value
    for (const part of result.content) {
      if (part.type !== 'text') continue
      try {
        const packet = JSON.parse(part.text)
        if (packet?.id === id && Object.hasOwn(packet, 'value')) return packet.value
      } catch { /* Refuse truncated or unrelated output. */ }
    }
    throw problem('incomplete_result')
  }
}

export function parseTree(tree) {
  const nodes = []
  for (const line of tree.split('\n')) {
    // Deck quotes labels as JSON, so a label cannot supply its own action flags.
    const row = /^\s*(?:\[([^\]\s]+)\]\s*)?[^"]*?("(?:[^"\\]|\\.)*")(?: \(([^()]*)\))?\s*$/.exec(line)
    if (!row) continue
    const flags = (row[3] ?? '').split(', ')
    nodes.push({ text: JSON.parse(row[2]), id: row[1], disabled: flags.includes('disabled'),
      editable: flags.includes('editable'), clickable: flags.includes('clickable'),
      parent: flags.find(s => s.startsWith('clickable-ancestor='))?.slice('clickable-ancestor='.length) })
  }
  return nodes
}

// getApp resolves the exact user and package. A handle must never stand for
// two different Android IDs, including two copies with the same bundleId.
export function matchesApp(app, selected) {
  return isAppId(app) && typeof selected?.appHandle === 'string' && !!selected.appHandle &&
    (selected.bundleId === undefined || selected.bundleId === app.split(':')[2]) &&
    (selected.user === undefined || selected.user === Number(app.split(':')[1]))
}

export function android(call) {
  // Retain at most one binding per plan target, even for a long-running watch.
  const handles = new Map()
  let caps, appHandle, windowId, latest
  function invoke(method, params = {}) {
    if (!caps.methods.includes(method)) throw problem('unavailable_' + method)
    return call(method, params)
  }
  return {
    async open(app) {
      // Drop the old binding before a possibly blocking approval. A refusal
      // or a failed window lookup cannot fall back to the previous screen.
      appHandle = windowId = latest = undefined
      if (!isAppId(app)) throw problem('app_changed')
      caps = await call('getCapabilities')
      if (caps?.platform !== 'android' || caps.sessionLocked === true || !Array.isArray(caps.methods)) {
        throw problem('android_unavailable')
      }
      // getApp resolves the exact Android user and package against the current
      // app list. A separate search cannot safely continue across a handover.
      const selected = await invoke('getApp', { selector: app })
      if (!matchesApp(app, selected)) throw problem('app_changed')
      for (const [owner, handle] of handles) {
        if (owner !== app && handle === selected.appHandle) throw problem('app_changed')
      }
      const windows = await invoke('listWindows', { appHandle: selected.appHandle })
      if (!Array.isArray(windows) || windows.length !== 1 || !windows[0]?.windowId) throw problem('window_not_unique')
      if (windows[0].appHandle !== undefined && windows[0].appHandle !== selected.appHandle) throw problem('window_changed')
      appHandle = selected.appHandle
      handles.set(app, appHandle)
      windowId = windows[0].windowId
    },
    async read() {
      latest = undefined
      if (!appHandle || !windowId) throw problem('window_changed')
      const state = await invoke('getState', { appHandle, windowId })
      if (state?.appHandle !== appHandle || state.windowId !== windowId || !state.snapshotId ||
          typeof state.tree !== 'string') throw problem('window_changed')
      latest = { nodes: parseTree(state.tree), snapshotId: state.snapshotId,
        partial: Boolean(state.truncated || state.hasUnreadableElements),
        bounds: state.windows?.find(win => win.windowId === windowId)?.bounds }
      return latest
    },
    async act(step, frame, node, value) {
      if (!latest || latest !== frame || (node && !frame.nodes.includes(node))) throw problem('window_changed')
      latest = undefined
      const target = { appHandle, windowId }
      if (step.op === 'back') {
        if (!caps.supportedKeys?.includes('Back')) throw problem('unavailable_back')
        return invoke('pressKey', { ...target, key: 'Back' })
      }
      const snapshotId = frame.snapshotId
      if (step.op === 'scroll') {
        const { width, height } = frame.bounds ?? {}
        if (!(width > 0 && height > 0)) throw problem('unknown_bounds')
        return invoke('scroll', { ...target, snapshotId, x: Math.floor(width / 2), y: Math.floor(height / 2),
          deltaLinesX: 0, deltaLinesY: step.direction === 'down' ? -2 : 2 })
      }
      if (step.op === 'input') {
        if (!node.id || !node.editable) throw problem('not_editable')
        return invoke('setValue', { ...target, snapshotId, elementId: node.id, value })
      }
      const elementId = node.clickable ? node.id : node.parent
      if (!elementId) throw problem('not_clickable')
      const ref = { ...target, snapshotId, elementId }
      if (caps.methods.includes('invoke') && node.clickable) return invoke('invoke', ref)
      return invoke('click', { ...ref, clickCount: 1 })
    },
  }
}
