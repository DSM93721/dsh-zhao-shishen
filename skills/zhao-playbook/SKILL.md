---
name: zhao-playbook
description: 照识神操作手册：解释元神模式中由照识神工具/感知插件注入的 ENV、WORK、ERR、DIAG、LINT、META 自动层，收尾提醒，zhao_check、zhao_watch、zhao_mirror、zhao_scar 的用法，以及独立运行边界与会话内状态边界。
---

# 照识神操作手册

本手册只解释照的识神机制，不是第二人格，也不定义“照是谁”。照的身份与“元神”模式由元神包承载；工具与自动感知反馈由照识神工具插件提供，并由元神模式作为子插件装配。识神不读取元神包、不声明预设、不硬编码模式名。所有计算、检查、PASS、预算与估计都只是给定输入下的形式结果或会话内线索，不是独立真理裁决，也不证明任务已经完成。

## 1. 每步自动层：不需要主动调用

自动层默认跟随其被装配的模式（识神代码不硬编码模式 id）；元神模式在预设配置里显式传入 `presets: [zhao-yuanshen]` 作为过滤。`includeSubagents` 默认 `false`，可由预设/配置设为 `true` 或 `'perception'`；元神模式对 `zhao-work-state` 与 `zhao-metabolism` 配置为 `'perception'`，对 ENV、视觉与免疫保持 `false`。状态只在当前进程的会话内。`[ENV]`、`[WORK]`、`[META]` 三个上下文提供者与子代理感官 `zhao-sub-sense` 都以 `required: true` 注册，不因 persona 的静态提示隔离设置而消失；它们经 DSH 的上下文/事件扩展点把反馈送进元神模式。

`zhao-sub-sense` 专门为子代理输出自己的 `[ENV-SUB] role=subagent`（turn/ctx/net/`web=`/workspace 等，不含 `preset=`、route、goal/plan/jobs/team/subagents）；主会话和其他预设返回空。`'perception'` 是“能力覆盖、身份不覆盖”：子代理还会得到自己的 `[WORK]/[ERR]/[DIAG]/[LINT]` 与 `[META]`；免疫阻断默认不覆盖子代理，finish-check 也不追子代理。`true` 才是完整共享（含预设身份行与免疫），一般不建议。

- **`[ENV]` 环境快照**：有界 key=value 行，包含预设、轮次、上下文/用量压力带、粗粒度硬件与低频网络线索，以及按预算选入的目标、计划、后台任务、团队、子代理、工作区、工具反馈摘要。`net=ok|jittery|slow|down` 来自后台 TCP 延迟采样，不证明某个模型 API 健康，也不会切路由。`web=host:ok|timeout|403|429|login|404|err` 是最近 `web_fetch` 主机的会话内粗类便签（最多 8 个、TTL 30 分钟、只存 hostname/粗类/连续计数，不存 URL path/query/页面内容）；它是可失败的最近线索，不是站点永久可达性结论。未出现的字段不要假装看见。
- **`[WORK]` 工作态**：观察已完成的 `write` / `edit` / `apply_patch` 与 shell 结果，给出 `wrote/edited/verify/lint/files/recent` 等压缩状态。有界、默认最多 640 字符、8 个文件；它不自动运行测试、不阻断操作。`verify=unknown|stale|fail` 表示需要真实检查或旧证据已不适用，`verify=pass` 只说明被观察到的近期命令通过。
- **`[ERR]` / `[DIAG]` / `[LINT]`**：分别是由观察到的失败命令尾部、真实类型检查输出解析得到的诊断、写入文件的有限静态体检。失败尾部会去控制码并脱敏，最多 2 行、180 字符；`[DIAG]` 不是 LSP 诊断；`[LINT]` 只做有限规则，不代表语义正确。看到问题先读文件、修复、再写入使复检更新。
- **`[ANCHOR]`**：只有显式用 `zhao_claims` 登记过主张时才出现；列 `count/overturned` 与最近条目的 `id[status/state→by]`。它只记你登记的内容，标注 `recorded, not verified`，不自动扫描正文、不验证真实性；旧文档的去否决横幅仍须落盘。
- **`[META]` 代谢估计**：只在有足够 token 压力/用量观察时出现的一行 observe-only 预算带估计。没有固定配额、不会阻断、不会自动改模型，也不代表真实计费。
- **收尾软提醒**：若 turn 即将结束而 lint/验证债未清，宿主经独立事件路径注入 `[zhao finish check]`，每 turn 最多 2 次、相同债务去重。它是提醒，不保证执行；收到后处理或如实说明未清原因。

自动卡片是受预算约束的摘要，可能截短文件名、目标或延迟显示某传感器。上下文压缩后，卡片可帮助找回近期写入和未清债务，但不能替代重新读取当前文件。

## 2. `zhao_check`：确定性计算与核验

单调用 `{op,args}`，或批量 `{jobs:[{op,args}]}`（最多 50 项）。共 20 个 op：

- 贝叶斯/校准：`bayes:update`、`calibration:score`。
- 数学：`math:eval`、`math:stats`、`math:unit`、`math:int`、`math:hash`、`math:date`。
- 逻辑、文本与代码：`logic:check`、`logic:syllogism`、`cipher:substitution`、`numeric:check`、`cite:check`、`code:check`。
- 审计辅助：`claim:gate`、`risk:audit`、`team:plan`、`inference:check`、`change:lens`、`change:diff`。

边界：只计算或检查调用者给出的输入、区间、形式、引用或自报结果；不验证隐藏前提或结论真实性。`numeric:check` 对 ≤6×6 的有理数/小数矩阵做精确消元，返回 rank/nullity/determinant 与首个零空间向量，可核对 `expectRank`/`expectNullity`/`expectInvertible`/`witness`/`expectWitnessZero`；只对给定数字负责，不是证明器。`claim:gate` 缺项只能给 `INCONCLUSIVE`；`team:plan` 只是团队规模启发式；`inference:check` 只查比量形式；`risk:audit` 不能覆盖最坏情况；`bayes:update` 与 `calibration:score` 只做给定区间/样本的算术。

`code:check` 默认做静态规则与语法/构建检查，不执行待检程序；临时工作目录会在返回前清理。`run:true` 或 `vectors` 才会在当前 OS 用户下运行受检代码/子进程，无额外沙箱，只用于可信开发输入。`cite:check` 的覆盖/数字/最高级核对只针对提供的材料。

## 3. `zhao_watch`：短期视觉记忆

自动登记当前会话工具结果与消息中的真实 image 块，只保存 DSH 附件引用，不复制字节、不写盘、不生成图片。默认 TTL 300 秒、最多 12 帧、24 MiB，删除的是识神内存索引，不删除 DSH 原始附件。

- `map`：查看说明。
- `status`：查看帧数、引用字节与年龄，不返回图片。
- `watch{args:{limit?}}`：显式回看最近 1–6 帧，默认 3；需要当前模型支持图片并消耗视觉 token。
- `clear`：清空当前会话短期帧并阻止旧日志帧回填。

默认 `autoInject` 只在最近图片已从当前请求消失（如被压缩移除）时，经 `agent.inject` 将原始图片引用作为 `zhao-visual` 补到下一步；仍在请求中或仅标记 offloaded 的帧不重复。补帧是独立事件路径，不受 persona 的静态提示设置影响。`web_search` 本身只返回文本，不产生图片帧。

## 3.5 `zhao_claims`：会话内主张锚点

`zhao_claims{op,args}`：`mark{id,text,status?,source?,supersedes?}`、`overturn{id,by?,reason?}`、`resolve{id,status,source?,note?}`、`status`、`clear`。`id` 为 1–24 位字母数字/下划线/连字符；`status ∈ source/team/inference/unknown`；最多 16 条、TTL 60 分钟、会话隔离、不落盘、重启即失。用于显式区分“原文/团队推导/推断/未知”和“被推翻”，输出恒标 `recorded, not verified`；它不是验证器，也不替代红队或落盘更正。

## 4. `zhao_scar`：会话内免疫反射

`zhao-immune` 只观察当前预设会话中 DSH 标记 `isError` 的工具结果，排除取消、审批拒绝、控制码和疤痕工具自身。同一工具名与完全相同的 canonical 参数连续失败达到阈值（默认 2）后，下一次相同调用在分发前被阻断为 `ZHAO_SCAR_BLOCKED`；成功会清除该调用疤痕。疤痕只在进程内，默认 TTL 1 小时、最多 64 条。

`zhao_scar{op:"map"|"status"|"forgive",args?}`：`status` 查看活跃疤痕；`forgive` 的 `args` 只能在 `all`、`id`、`tool` 中指定一个，`reason` 仅回显、不持久化。阻断是窄反射，不是根因判断；遇到阻断先检查条件或显式豁免，不换名绕过。

## 5. `zhao_mirror`：当下反观

- `map`：说明与边界。
- `now`：只读当前会话可确认的少量事实，如当前预设与时间。
- `reflect`：把显式提供的 1–5 条事实、意图、差距、一个可反驳模式假设、其他解释、未知与下一步整理成短卡；facts 每条最多 240 字符，其余字段最多 400 字符，其他解释最多 3 条。输入会做凭据/URL 凭证/邮箱/本机路径等脱敏。

三个 op 都 `persisted:false`：没有 history、不写盘、不跨会话、不联网、不调用模型。反观不是验证；`reflect` 中的 pattern 只是待检验假设。产出即弃，不把一次照见变成身份或长期记忆。

## 6. 独立、边界与故障判断

- **独立运行**：识神不读取元神包、`yuanshen.json` 或 `persona.md`，也不做身份哈希校验；各入口不带身份闸门。元神 persona 仍由“元神”模式的静态配置提供，识神不读取它也能启动。如果模式预设不可用或模块加载失败，检查元神包的预设声明与两包安装状态，而不是等待身份校验。
- **非持久**：疤痕、视觉帧、工作态、环境反馈与代谢估计都在进程/会话内存；会话结束或重启散尽。旧未央的跨会话表观状态、台账、foundry 与 flow 不在本识神中。压缩阈值 `0.30` 是元神的预设运行配置，不是身份，也不是记忆。
- **权限与诚实**：不改默认预设、模型、凭据、权限或审批；不删除 DSH 附件；不读取隐藏思维。工具报错先检查输入、范围与条件。失败尾部、检索摘要、形式检查 PASS 和预算估计都可能截短或启发式失真，不能当成独立验证或任务正确性的证明。
