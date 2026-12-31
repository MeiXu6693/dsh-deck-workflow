# dsh-deck-workflow

在 DSH Deck 中教一次手机操作，以后用应用名和流程名调用。插件在 Android Use 组合包内提供一个按需加载的 `android-workflow` 技能和一个 `android_workflow` 工具。执行器调用当前 Agent 的 `cua` 或 `cua_run_code`，保留 Computer Use 的应用审批与窗口检查。无需单独安装其他手机控制服务。

## 在聊天里使用

打开自动电脑操作并连接手机。在主会话中可以这样说。

- “记住示例商城的每日签到，又叫打卡。进我的，点签到中心。如果已经签过就结束，否则点签到，等到签到成功。有领取奖励按钮就点，确认已领取。”
- “帮我在示例商城打卡。”
- “盯着活动页，领取按钮出现就执行刚才保存的领奖流程。等按钮消失再响应下一次，看到活动结束就停。”
- “列出示例商城的流程。”“把签到入口改成会员中心。”“删除示例商城的每日签到。”

明确说“记住”可直接保存。只说明可复用的多步操作时，助手可先执行并核对结果，再在聊天里问“是否记住这个操作流程？以后你只需要说「京东签到」，我就可以直接执行。”回复“记住”即可保存，也可以直接说明要修改的步骤并要求保存。不回复或拒绝不会写入。单步、失败和明确只做一次的任务跳过询问。

“以后第二步改成点会员中心”会修改原流程。“这次改走会员中心”仅本次生效。若只说“第二步不对”，助手先确认具体改法。应用改版时，仅在同一回合发现顶层必点按钮缺失且能验证新增入口、原按钮及原结果时，才可自动补入导航步骤。其余情况先核实。

**监听期间保持当前交互回合。** 监听会定期读取授权窗口的控件树，等待和匹配无需反复请求模型。用户按 DSH 停止、结束回合、插件卸载或连接失效时停止。监听不在独立后台运行，断线和重启后不会自行恢复。请勿把密码、验证码等秘密写入流程或对话。

## 流程数据

`find` 按 app 和 query 查名称或别名，只返回摘要。`show` 按 app 和 name 读取一条。应用 ID 使用 CUA 返回的完整标识，区分 Android 用户和应用副本。`save` 保存 plan，修改需附旧 revision。`run` 传入 app、name、revision 和本次 params。`delete` 使用规范名称和旧 revision。`status` 与 `stop` 只针对当前会话的运行。

未保存的方案用 `trial` 执行，`temporary:true` 跳过保存建议。手动探索后，`suggest` 根据本回合的 CUA 操作类型及当前窗口结果核对建议，不回放。收到 `ask_in_chat` 后在回复中展示 `question`。仅下一条用户消息明确同意时调用 `confirm`，草稿仅在当前会话内存中有效。省略应用与名称的 `show` 查询本会话最近关联的流程。`revise` 按旧版本和从零开始的索引修改顶层步骤，需明确长期修改。`repair` 只从本回合报告的缺失位置继续。

本机流程保存在 DSH 配置目录下的 `dsh-deck-workflow/android-workflows.json`。不同本机会话可复用。远程连接仅在同一连接内存中保存，断开即失效。运行时输入参数不写入流程库，宿主自身的会话记录仍按 DSH 设置处理。

下面是示例数据，实际使用前替换为设备上的应用 ID 和控件文字。

```json
{
  "app": "android:0:com.example.shop",
  "name": "每日签到",
  "aliases": ["打卡"],
  "steps": [
    {"op":"click","text":"我的","expect":{"visible":"签到中心"}},
    {"op":"click","text":"签到中心"},
    {"op":"if","when":{"visible":"已签到"},"then":[{"op":"finish","result":"今天已签到"}]},
    {"op":"click","text":"签到","expect":{"visible":"签到成功"}},
    {"op":"click","text":"领取奖励","optional":true,"expect":{"visible":"已领取"}}
  ]
}
```

每次运行先选择目标应用。条件写作 `{"visible":"精确文字"}` 或 `{"gone":"精确文字"}`。以下操作均不接受自定义代码。

| 步骤 | 字段和行为 |
|---|---|
| click | text 精确匹配唯一目标，optional 为真时可以跳过缺失目标 |
| input | text 定位输入框，param 指定本次 params 中的键 |
| scroll、back | scroll 的 direction 为 up 或 down，back 返回 |
| wait | ms 等待一段时间，或 until 等待指定条件 |
| if | when 成立执行 then，否则执行可选的 else |
| repeat | 按 times 或 until 循环执行 steps，至少提供一个限制 |
| watch | when 初次成立执行 steps，条件复位才再次触发。可设 times、until 或 timeoutMs |
| break、finish | 退出最近一层循环，或结束整个流程并返回 result |

监听也可以在 run 时传 `watch`，例如 `{"when":{"visible":"领取"},"until":{"visible":"活动结束"}}`。此时每次触发都运行该流程，不改写原定义。一次只能对同一连接运行一个流程。

必要控件和结果默认等待 8 秒，可选控件默认等待 500 毫秒。用 expect 校验动作效果。控件不唯一、窗口不可读、审批失效或等待超时都会停止并报告步骤。遇到 `needs_verification` 或 `verifyBeforeRetry` 先核实操作结果，避免重复提交。界面变化时，从失败位置重新观察并更新同一流程。确认已完成的部分后，可用从 0 开始的 startAt 跳过顶层步骤。嵌套循环没有自动续跑。

## 开发与发布

使用 Node.js 22 或更高版本。运行 `npm test` 检查流程、宿主接口和归档。查看 [npm 开发通道](https://www.npmjs.com/package/dsh-deck-workflow) 可运行 `npm view dsh-deck-workflow@dev version`。

从 main 推送与 package.json 一致的标签。`vX.Y.Z-dev.N` 发布到 dev 并创建 GitHub 预发布，`vX.Y.Z` 发布到 latest 并创建正式发行版。
