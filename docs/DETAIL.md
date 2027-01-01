# 照 · 识神 DETAIL（v0.3.0）

公开仓库：<https://github.com/DSM93721/dsh-zhao-shishen>（MIT）。姊妹主包：<https://github.com/DSM93721/dsh-zhao-agent>。

## 定位

- `@dsm93721/dsh-zhao-shishen@0.3.0` 是照的受管执行组件包，从属 `@dsm93721/dsh-zhao-agent@0.3.0`。**元神管理识神，识神只读核验元神。**
- `cordis.patch.yml` 是空补丁：本包不声明预设、不注册 Profile 全局行、不自行激活。只有元神预设装载五个子模块时，机制才运行；只对 `preset=zhao-shishen` 的非子代理会话生效。

## 身份闸门

- `lib/identity.js` 固定 generation-2 身份的包名、id、名称、代际、资产、frozen、七项 false 声明、personaFile 与 SHA-256。
- 五个模块分别在 `apply` 最前面核验元神的 `yuanshen.json` 与 `persona.md` 原始字节；失败抛 `ZHAO_IDENTITY_INVALID[...]`，不注册任何工具、上下文或监听器。
- 纯只读、无缓存、无网络；`DSH_ZHAO_YUANSHEN_DIR` 显式指定时权威且不回落。识神没有写元神路径。
- 定位顺序：显式环境变量 → 包解析（本包或 DSH profile）→ 源码并列目录 `dsh-zhao-agent/`。

## 实际交付的机制

- `tool-zhao`：`zhao_check`（19 op：2 项本地算术/校准 + 17 项太和核验；`code:check` 清理私有临时目录，受信 `run:true`/`vectors` 才执行代码）、`zhao_watch`（TTL/帧/字节有界的附件引用视觉记忆与缺帧补回）、`zhao_mirror`（map/now/reflect；脱敏、无 history、`persisted:false`）。
- `zhao-env-context`：每步 `[ENV]`，会话内内存与有界传感器；默认后台向 `api.deepseek.com:443` 做无负载 TCP 延迟探针（可配置关闭，不传应用数据、不改路由）。
- `zhao-work-state`：每步 `[WORK]/[ERR]/[DIAG]/[LINT]`，LRU 会话/文件上限，只观察不阻断、不自动跑测试；写入后读取刚写文件做有限 lint（JS 经 `node --check` 仅解析），独立 turn-stopping 收尾软提醒。
- `zhao-metabolism`：每步 `[META]`，observe-only 在线预算带估计，无固定配额、无执行器、无持久化、不代表真实计费。
- `zhao-immune`：会话内 TTL 疤痕、同工具同规范化参数重复 `isError` 后的 `ZHAO_SCAR_BLOCKED` 阻断与 `zhao_scar` 控制；`tools/pre-execute` 失败开放，不拦控制类错误、软失败不计。
- `skills/zhao-playbook/SKILL.md`：随包交付给照识神预设的操作手册。

`[ENV]`、`[WORK]`、`[META]` 均注册为 `required: true`。0.2.0 因 `required:false` 被元神的 persona 运行时开关整体抑制，是版本 0.3.0 的重大修复；恢复后只对 `zhao-shishen` 非子代理会话产出文本，其他范围返回空。

## 状态与边界

- 业务状态均在进程/会话内存，有界、可清理、不跨会话；不读取隐藏思维、不写凭据、不删除 DSH 附件、不改变默认模型/预设/权限。
- 真实副作用清单：`code:check` 写临时文件并启动本机工具链语法检查，受信运行时无沙箱执行受检代码；工作态读取文件并对 JS 启动 `node --check`；环境层发起低频 TCP 探针；视觉补帧与收尾提醒经 DSH 注入会话通知。`zhao_check` 自身不访问网络。
- 实现透明：`lib/taihe/verify/vendor/cite.mjs` 保留上游 `mem()` 兼容导出，但 `zhao_check` 只导入并调用只读 `check()`，`mem()` 不在 19 个 op 中，当前工具面不可达。
- `[DIAG]` 来自真实类型检查命令输出解析，不是 LSP；`[ERR]` 已脱敏截尾；所有 PASS、估计与摘要都是条件性线索，不是独立验证或任务正确性的证明。
- 包版本 `0.3.0`；完整介绍与操作说明见包根 `README.md`、`CHANGELOG.md`、`skills/zhao-playbook/SKILL.md`。

## 图片与介绍

- `icon.svg`（36×36）、`docs/preview.svg`（640×360，无文字）；本地化简介由 `locale/en.json`、`locale/zh.json` 提供，详情文档各只含一张预览图。
