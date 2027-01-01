---
name: zhao-playbook
description: 照识神操作手册：解释照会话中实际注入的 ENV、WORK、ERR、DIAG、LINT、META 自动层，收尾提醒，zhao_check、zhao_watch、zhao_mirror、zhao_scar 的用法，以及元神身份只读核验与会话内状态边界。
---

# 照识神操作手册

本手册只解释照的识神机制，不是第二人格，也不定义“照是谁”。照的身份由元神的冻结 persona 承载；工具与自动层由元神声明、受其约束的识神提供。所有计算、检查、PASS、预算与估计都只是给定输入下的形式结果或会话内线索，不是独立真理裁决，也不证明任务已经完成。

## 1. 每步自动层：不需要主动调用

自动层只匹配 `zhao-shishen` 预设，默认排除子代理；状态只在当前进程的会话内。`[ENV]`、`[WORK]`、`[META]` 三个上下文提供者是该预设的必需器官，不因 persona 的静态提示隔离设置而消失。

- **`[ENV]` 环境快照**：有界 key=value 行，包含预设、轮次、上下文/用量压力带、粗粒度硬件与低频网络线索，以及按预算选入的目标、计划、后台任务、团队、子代理、工作区、工具反馈摘要。`net=ok|jittery|slow|down` 来自后台 TCP 延迟采样，不证明某个模型 API 健康，也不会切路由。未出现的字段不要假装看见。
- **`[WORK]` 工作态**：观察已完成的 `write` / `edit` / `apply_patch` 与 shell 结果，给出 `wrote/edited/verify/lint/files/recent` 等压缩状态。有界、默认最多 640 字符、8 个文件；它不自动运行测试、不阻断操作。`verify=unknown|stale|fail` 表示需要真实检查或旧证据已不适用，`verify=pass` 只说明被观察到的近期命令通过。
- **`[ERR]` / `[DIAG]` / `[LINT]`**：分别是由观察到的失败命令尾部、真实类型检查输出解析得到的诊断、写入文件的有限静态体检。失败尾部会去控制码并脱敏，最多 2 行、180 字符；`[DIAG]` 不是 LSP 诊断；`[LINT]` 只做有限规则，不代表语义正确。看到问题先读文件、修复、再写入使复检更新。
- **`[META]` 代谢估计**：只在有足够 token 压力/用量观察时出现的一行 observe-only 预算带估计。没有固定配额、不会阻断、不会自动改模型，也不代表真实计费。
- **收尾软提醒**：若 turn 即将结束而 lint/验证债未清，宿主经独立事件路径注入 `[zhao finish check]`，每 turn 最多 2 次、相同债务去重。它是提醒，不保证执行；收到后处理或如实说明未清原因。

自动卡片是受预算约束的摘要，可能截短文件名、目标或延迟显示某传感器。上下文压缩后，卡片可帮助找回近期写入和未清债务，但不能替代重新读取当前文件。

## 2. `zhao_check`：确定性计算与核验

单调用 `{op,args}`，或批量 `{jobs:[{op,args}]}`（最多 50 项）。共 19 个 op：

- 贝叶斯/校准：`bayes:update`、`calibration:score`。
- 数学：`math:eval`、`math:stats`、`math:unit`、`math:int`、`math:hash`、`math:date`。
- 逻辑、文本与代码：`logic:check`、`logic:syllogism`、`cipher:substitution`、`cite:check`、`code:check`。
- 审计辅助：`claim:gate`、`risk:audit`、`team:plan`、`inference:check`、`change:lens`、`change:diff`。

边界：只计算或检查调用者给出的输入、区间、形式、引用或自报结果；不验证隐藏前提或结论真实性。`claim:gate` 缺项只能给 `INCONCLUSIVE`；`team:plan` 只是团队规模启发式；`inference:check` 只查比量形式；`risk:audit` 不能覆盖最坏情况；`bayes:update` 与 `calibration:score` 只做给定区间/样本的算术。

`code:check` 默认做静态规则与语法/构建检查，不执行待检程序；临时工作目录会在返回前清理。`run:true` 或 `vectors` 才会在当前 OS 用户下运行受检代码/子进程，无额外沙箱，只用于可信开发输入。`cite:check` 的覆盖/数字/最高级核对只针对提供的材料。

## 3. `zhao_watch`：短期视觉记忆

自动登记当前会话工具结果与消息中的真实 image 块，只保存 DSH 附件引用，不复制字节、不写盘、不生成图片。默认 TTL 300 秒、最多 12 帧、24 MiB，删除的是识神内存索引，不删除 DSH 原始附件。

- `map`：查看说明。
- `status`：查看帧数、引用字节与年龄，不返回图片。
- `watch{args:{limit?}}`：显式回看最近 1–6 帧，默认 3；需要当前模型支持图片并消耗视觉 token。
- `clear`：清空当前会话短期帧并阻止旧日志帧回填。

默认 `autoInject` 只在最近图片已从当前请求消失（如被压缩移除）时，经 `agent.inject` 将原始图片引用作为 `zhao-visual` 补到下一步；仍在请求中或仅标记 offloaded 的帧不重复。补帧是独立事件路径，不受 persona 的静态提示设置影响。`web_search` 本身只返回文本，不产生图片帧。

## 4. `zhao_scar`：会话内免疫反射

`zhao-immune` 只观察当前预设会话中 DSH 标记 `isError` 的工具结果，排除取消、审批拒绝、控制码和疤痕工具自身。同一工具名与完全相同的 canonical 参数连续失败达到阈值（默认 2）后，下一次相同调用在分发前被阻断为 `ZHAO_SCAR_BLOCKED`；成功会清除该调用疤痕。疤痕只在进程内，默认 TTL 1 小时、最多 64 条。

`zhao_scar{op:"map"|"status"|"forgive",args?}`：`status` 查看活跃疤痕；`forgive` 的 `args` 只能在 `all`、`id`、`tool` 中指定一个，`reason` 仅回显、不持久化。阻断是窄反射，不是根因判断；遇到阻断先检查条件或显式豁免，不换名绕过。

## 5. `zhao_mirror`：当下反观

- `map`：说明与边界。
- `now`：只读当前会话可确认的少量事实，如当前预设与时间。
- `reflect`：把显式提供的 1–5 条事实、意图、差距、一个可反驳模式假设、其他解释、未知与下一步整理成短卡；facts 每条最多 240 字符，其余字段最多 400 字符，其他解释最多 3 条。输入会做凭据/URL 凭证/邮箱/本机路径等脱敏。

三个 op 都 `persisted:false`：没有 history、不写盘、不跨会话、不联网、不调用模型。反观不是验证；`reflect` 中的 pattern 只是待检验假设。产出即弃，不把一次照见变成身份或长期记忆。

## 6. 身份、边界与故障判断

- **元神身份只读核验**：识神的五个入口在注册任何工具、上下文或监听器之前调用 `@dsm93721/dsh-zhao-shishen/identity`。它读取元神的 `yuanshen.json`，核对 generation 2、名称“照”、冻结标记、七项声明全为 false、契约中的 SHA-256，以及 `persona.md` 原始字节哈希。任一不符或不可读即抛 `ZHAO_IDENTITY_INVALID[...]`，不启动任何机制。识神没有写入元神的路径。
- **非持久**：疤痕、视觉帧、工作态、环境反馈与代谢估计都在进程/会话内存；会话结束或重启散尽。旧未央的跨会话表观状态、台账、foundry 与 flow 不在本识神中。压缩阈值 `0.30` 是元神的预设运行配置，不是身份，也不是记忆。
- **权限与诚实**：不改默认预设、模型、凭据、权限或审批；不删除 DSH 附件；不读取隐藏思维。工具报错先检查输入、范围与条件。失败尾部、检索摘要、形式检查 PASS 和预算估计都可能截短或启发式失真，不能当成独立验证或任务正确性的证明。
