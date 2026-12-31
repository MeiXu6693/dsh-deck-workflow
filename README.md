# dsh-deck-workflow

DSH Deck 的 Android 操作流程插件。开发预览版提供一个按需加载的 `android-workflow` Skill，帮助用户把步骤、可选分支和完成条件整理成可核对的说明。

需要宿主提供 Deck 手机桥、已启用的 Computer Use 和 DSH 技能服务。插件本身不连接手机，不替代现有应用审批。当前尚未实现流程持久化、自动回放或持续监听，也未随 Android Use 组合包分发。

## 获取预览版

在 [npm](https://www.npmjs.com/package/dsh-deck-workflow) 上使用 `dsh-deck-workflow@dev`。通过 `npm view dsh-deck-workflow@dev version` 查看当前版本。在 [GitHub Releases](https://github.com/MeiXu6693/dsh-deck-workflow/releases) 查看对应标签和更新说明。

## 开发与发布

使用 Node.js 22 或更高版本。运行 `npm test` 检查插件注册和技能可见范围，运行 `npm pack --dry-run` 检查发布内容。

从 main 推送与 package.json 版本一致的标签。标签 `vX.Y.Z-dev.N` 发布到 npm 的 `dev` 通道并创建 GitHub 预发布，`vX.Y.Z` 发布到 `latest` 并创建正式发行版。
