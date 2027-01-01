# 照 · 识神变更记录

## 0.4.0 — 剥离模式身份，成为元神模式内的独立工具与感知插件

相对公开的 0.3.0，本版累计包含以下变化（0.3.1–0.3.4 为公开 0.3.0 之后的迭代，合并记入本版）：

- **模式身份归还元神**：模式/预设更名并归属为「元神」（`id: zhao-yuanshen`，由 `@dsm93721/dsh-zhao-agent@0.4.0` 声明）；识神不再自称预设，也不再是模式名，只是元神模式里可替换、可修改的工具与感知插件。
- **移除身份闸门与硬编码模式 id**：删除 `lib/identity.js`、`./identity` 导出与对应测试；六个模块的 `apply` 不再读取 `yuanshen.json`、`persona.md` 或任何契约哈希，也不依赖 `DSH_ZHAO_YUANSHEN_DIR`。各模块默认 `presets: []`，表示跟随其被装配的模式；空过滤返回匹配，显式非空 `presets` 仍按原语义过滤。模式 id 由元神预设配置显式传入，识神运行时代码不含该 id。
- **新增 `zhao_claims` 与 `[ANCHOR]`**：会话内主张锚点 `mark/overturn/resolve/status/clear`；显式登记 claim id、文本、状态 `source/team/inference/unknown`、来源、被谁取代。WeakMap 会话隔离、最多 16 条、TTL 60 分钟、可 clear、重启即失；输出恒标 `recorded, not verified`，不扫描正文、不验证真实性。有登记时每步注入紧凑 `[ANCHOR]`（order 238）；旧文档的去否决横幅仍须落盘。
- **`[ENV]` 新增 `web=` 主机可达性便签**：观察 `web_fetch` 的调用与结果，在会话内存保留最多 8 个主机、TTL 30 分钟的粗类 `ok/err/timeout/403/429/login/404`；只存规范化 hostname、粗类、最近时间与连续同类计数，不存 URL path/query、页面内容、凭据或原始错误。只占可选预算，不阻断、不改变网络探测或失败疤痕。
- **`zhao_check` 新增 `numeric:check`（op 总数 19→20）**：对 ≤6×6 的有理数/小数矩阵做精确有理消元，返回 rank/nullity/invertible、方阵 determinant、首个零空间向量，并可用 `expectRank`/`expectNullity`/`expectInvertible`/`witness`/`expectWitnessZero` 核对给定数字；只对调用者输入负责，不是证明器。
- **子代理感知三档**：`includeSubagents` 支持 `false` / `'perception'` / `true`。`'perception'` 是“能力覆盖、身份不覆盖”：子代理得到自己的 `[WORK]/[ERR]/[DIAG]/[LINT]` 与 `[META]`（按 session 隔离，不触发根会话式 finish-check）、自己的 `[ENV-SUB]`；免疫阻断默认不覆盖子代理。`true` 才是完整共享，一般不建议。
- **合并子代理感官**：原独立插件 `@local/zhao-sub-sense` 迁入本包 `lib/sub-sense.js`，作为 `./zhao-sub-sense` 导出；只对当前模式的子代理注入 `[ENV-SUB] role=subagent`（turn/ctx/window/usage/hw、工具调用/错误、`web_fetch` 主机粗类便签、workspace），不含 `preset=`/`route=` 身份与主会话全局态势；主会话与其他预设返回空。状态按 session 隔离、只在内存。独立插件已弃用，不要同时安装，否则会重复注入。
- **挂载注入修复**：`tool-zhao` 的 `inject` 改为 `['tools', 'systemPrompt']`；此前在部分 DSH 版本下注册 `[ANCHOR]` 上下文会因未注入 `systemPrompt` 导致整个模式激活失败。
- **测试与文档**：默认配置断言改为空预设列表；新增“空过滤跟随挂载模式”“显式过滤仍生效”“运行时代码不含模式 id”等回归断言；共 108 项离线单测 + `test/smoke.mjs`（空补丁、六个独立模块导出、不读取元神包、不硬编码模式 id、playbook 导出、版本、元数据、工具基础行为）。README、DETAIL、locale、playbook 同步为“元神模式 + 照识神工具/感知插件”的分层表述。工具行为与安全边界不变。

## 0.3.0 — 身份闸门、自动层复活与手册迁移

重大修复，兼容原有四个工具名和五个模块导出；业务状态边界不变。

- **新增只读身份闸门**：`lib/identity.js` 导出 `./identity`，固定 generation-2 元数据与原始 persona SHA-256。五个 `apply` 入口在任何注册前核验元神经由 `@dsm93721/dsh-zhao-agent/package.json` 导出的 `yuanshen.json`；失败关闭。即使同时篡改 persona 与契约里的哈希，固定身份不匹配仍拒绝。（0.3.4 起已移除，见 0.4.0。）
- **恢复真实上下文注入**：`zhao-env-context`、`zhao-work-state`、`zhao-metabolism` 注册从 `required:false` 改为 `required:true`。0.2.0 的提供者只注册为可选动态上下文，而元神 preset 的 persona 设了 `includeRuntimeContext:false`，因此三者从未进入模型；本版与元神 0.3.0 的 `includeRuntimeContext:true` 构成双层保障。
- **迁入操作手册技能**：新增 `skills/zhao-playbook/SKILL.md`，说明卡片含义、工具正确用法与会话边界；包 manifest 将 `skills` 打入发布树并导出 `./playbook`；由元神预设仅发现本受管包的技能目录。
- **收敛 `code:check` 临时副作用**：生成式检查的私有 `sop-*` 目录统一在 `finally` 删除，语法失败/受信任执行/超时也不残留；`file` 字段只返回逻辑名并标注已清理，但语法工具 stderr 文本可能包含该已清理临时路径。`run:true`/`vectors` 的受信代码执行能力与安全说明不变。静态 JS/Python 语法检查仍会调用本机工具进程，不宣称零子进程。
- **测试升级**：共 106 项单测 + smoke；`verify.test.mjs` 增加 scratch 清理回归；三个上下文测试改断言 required。
- **文档/本地化重写**：README、DETAIL、中英文 locale 与操作技能写明 v0.3.0 的真实能力、身份关系与边界。公开仓库按包名 `dsh-zhao-shishen` 发布；安装目录名不参与身份计算。

## 0.2.0

- 识神变为受元神管理的组件包：空补丁，五模块作为元神预设子插件；新增 `zhao_mirror` 与当前预设解析。
- 该版迁入了旧工程模块却没有手工迁移旧操作手册，且 `required:false` 的三个上下文被元神的 `includeRuntimeContext:false` 静默过滤；离线测试只验证注册值和渲染函数，未发现集成失效。
