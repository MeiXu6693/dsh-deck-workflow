export const name = 'dsh-deck-workflow'
export const inject = ['skills', 'deckPhoneBridge', 'cuaEnabled', 'computerUse']

const skill = {
  name: 'android-workflow',
  description: '当用户要教你或复用 Android 应用操作流程时，按需读取流程整理说明。',
  invocation: { modelInvocable: true, userInvocable: false },
  source: 'runtime',
  provider: name,
}

const content = `整理用户指定的手机操作流程
- 写清目标应用、任务名称、入口、步骤、可选分支、成功标志和停止条件。输入内容只记录参数用途。
- 区分用户描述的步骤和已在界面验证的步骤。不要记录临时控件编号、坐标、账号数据或凭据。
- 本预览版只能在对话中整理流程。不要声称已持久化、启动监听或安排后台任务。
- 仅在用户要求实际操作时，先读取并遵守 computer-use，再用当前回合获准的 CUA 能力。页面不符时重新观察，操作结果不明时不要重复提交。`

export function apply(ctx, config = {}) {
  if (config.enabled === false) return
  ctx.skills.registerProvider(control => {
    const active = ({ scope, signal } = {}) => !control.signal.aborted && !signal?.aborted &&
      Boolean(scope?.session?.id) && scope.session.header?.origin !== 'subagent'
    return {
      name,
      async list(options) {
        return active(options) ? [{ ...skill, locator: skill.name, rank: 250 }] : []
      },
      async get(entry, options) {
        if (entry.locator === skill.name && active(options)) return { ...skill, content }
      },
    }
  })
}
