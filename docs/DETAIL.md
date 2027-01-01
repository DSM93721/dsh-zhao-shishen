# 照 · 识神 DETAIL（v0.4.0）

公开仓库：<https://github.com/DSM93721/dsh-zhao-shishen>（MIT）。姊妹主包：<https://github.com/DSM93721/dsh-zhao-agent>。

## 定位

- `@dsm93721/dsh-zhao-shishen@0.4.0` 是**元神模式内的工具与自动感知插件包**，不读取元神包、不校验身份契约、不声明预设、不硬编码模式 id。
- “元神”模式（id `zhao-yuanshen`）由 `@dsm93721/dsh-zhao-agent@0.4.0` 声明并装配；本包只提供六个子模块的实现，由元神模式作为子插件装入。
- `cordis.patch.yml` 是空补丁：本包不声明预设、不注册 Profile 全局行、不自行激活。当元神模式装载六个子模块时，机制才运行；被装载不以读取元神包为前提。只装识神不会激活任何工具或自动层。

## 独立运行

- 本包不包含 `lib/identity.js`，也不导出 `./identity`；六个模块的 `apply` 不做任何身份核验。
- 运行时不读取元神的 `yuanshen.json`、`persona.md` 或任何契约哈希，也不要求 `DSH_ZHAO_YUANSHEN_DIR`。元神的身份资产只属于元神包自己，由其 smoke 正向核对。
- **模式无关**：各模块配置默认 `presets: []`，表示跟随其被装配的模式；显式传入预设 id 时仍可做过滤。元神模式在其预设配置里传入 `presets: [zhao-yuanshen]`；识神代码不持有该 id。
- 元神 persona 仍由元神模式的静态 `prefix` 提供，识神不读取它也能启动。

## 反馈如何进入模式

模型主动调用的工具走 `ctx.tools.register`；自动感知与反馈走 DSH 的预设内插件扩展点：

- 上下文：`zhao-env-context`（`zhao:env`，order 230，required）、`zhao-work-state`（`zhao:work`，order 235，required）、`zhao-metabolism`（`zhao:metabolism`，order 240，required）、`zhao-sub-sense`（`zhao:sub-sense`，order 229，required，仅子代理）、`tool-zhao` 的 `[ANCHOR]`（`zhao:anchor`，order 238，可选，仅有显式登记主张时）。
- 事件与拦截：免疫经 `tools/result` 记账、`tools/pre-execute` 阻断；视觉经 `tools/result`/`session/event` 登记帧并经 `agent.inject` 补帧；工作态经 `tools/result` 观察写入/命令，经 `agent/turn-stopping` + `agent.steer` 给收尾软提醒。

这些 provider 与 hook 由装配它们的模式会话调用，因此反馈只进入元神模式，不泄漏到其他预设。元神模式 `persona.complete:true` 只清理静态提示，`includeRuntimeContext:true` 保留动态上下文。

## 子代理分层

| 模块 | 元神模式传入的 `includeSubagents` | 效果 |
|---|---|---|
| `zhao-env-context` | `false` | 只服务根会话；子代理的 `[ENV-SUB]` 由 `zhao-sub-sense` 输出 |
| `tool-zhao` 的视觉记忆 | `false` | 只为根会话登记视觉帧 |
| `zhao-immune` | `false` | 免疫阻断不覆盖子代理 |
| `zhao-work-state` | `perception` | 子代理拥有各自会话的 `[WORK]/[ERR]/[DIAG]/[LINT]`，不触发根会话式收尾提醒 |
| `zhao-metabolism` | `perception` | 子代理拥有各自会话的 `[META]` |
| `zhao-sub-sense` | 仅子代理 | 只对子代理输出 `[ENV-SUB] role=subagent`，主会话返回空 |

`includeSubagents: true` 才是完整共享（含预设身份行与免疫），元神模式不使用该档。

## 实际交付的机制

- `tool-zhao`：`zhao_check`（20 op，含精确小矩阵 sanity `numeric:check`；默认静态检查清理私有临时目录，受信 `run:true`/`vectors` 才执行代码）、`zhao_watch`（TTL/帧/字节有界的附件引用视觉记忆与自动补帧）、`zhao_mirror`（map/now/reflect；脱敏、无 history、`persisted:false`）。
- `zhao_claims`：会话内主张锚点 `mark/overturn/resolve/status/clear` 与 `[ANCHOR]` 提醒；最多 16 条、TTL 60 分钟、不落盘、不验证，输出恒标 `recorded, not verified`。
- `zhao-env-context`：每步 `[ENV]`，会话内内存与有界传感器；默认后台向 `api.deepseek.com:443` 做无负载 TCP 延迟探针（可配置关闭，不传应用数据、不改路由）；`web=` 是最近 `web_fetch` 主机的会话内粗类便签（最多 8 主机、TTL 30 分钟，不存路径/查询/页面内容）。
- `zhao-work-state`：每步 `[WORK]/[ERR]/[DIAG]/[LINT]`，LRU 会话/文件上限，只观察不阻断、不自动跑测试；写入后读取刚写文件做有限 lint（JS 经 `node --check` 仅解析），独立 turn-stopping 收尾软提醒。
- `zhao-metabolism`：每步 `[META]`，observe-only 在线预算带估计，无固定配额、无执行器、无持久化、不代表真实计费。
- `zhao-immune`：会话内 TTL 疤痕、同工具同规范化参数重复 `isError` 后的 `ZHAO_SCAR_BLOCKED` 阻断与 `zhao_scar` 控制；`tools/pre-execute` 失败开放，不拦控制类错误、软失败不计。
- `zhao-sub-sense`：子代理 `[ENV-SUB] role=subagent` 自动层（原独立子代理感官插件已并入本包）。
- `skills/zhao-playbook/SKILL.md`：随包交付给元神模式的操作手册。

`[ENV]`、`[WORK]`、`[META]` 与子代理 `[ENV-SUB]` 均注册为 `required: true`。0.2.0 因 `required:false` 被元神的 persona 运行时开关整体抑制，是版本 0.3.0 的重大修复；恢复后它们只在被装配的元神模式（配置过滤为 `zhao-yuanshen`）中产出文本，`[ENV-SUB]` 只对子代理产出，其他范围返回空。

## 状态与边界

- 业务状态均在进程/会话内存，有界、可清理、不跨会话；不读取隐藏思维、不写凭据、不删除 DSH 附件、不改变默认模型/预设/权限。
- 真实副作用清单：`code:check` 写临时文件并启动本机工具链语法检查（返回前清理），受信运行时无沙箱执行受检代码；工作态读取文件并对 JS 启动 `node --check`；环境层发起低频 TCP 探针；视觉补帧与收尾提醒经 DSH 注入会话通知。`zhao_check` 自身不访问网络。
- 实现透明：`lib/taihe/verify/vendor/cite.mjs` 保留上游 `mem()` 兼容导出，但 `zhao_check` 只导入并调用只读 `check()`，`mem()` 不在 20 个 op 中，当前工具面不可达。
- `[DIAG]` 来自真实类型检查命令输出解析，不是 LSP；`[ERR]` 已脱敏截尾；所有 PASS、估计与摘要都是条件性线索，不是独立验证或任务正确性的证明。
- 包版本 `0.4.0`；完整介绍与操作说明见包根 `README.md`、`CHANGELOG.md`、`skills/zhao-playbook/SKILL.md`。

## 图片与介绍

- `icon.svg`（36×36）、`docs/preview.svg`（640×360，无文字）；本地化简介由 `locale/en.json`、`locale/zh.json` 提供，详情文档各只含一张预览图。
