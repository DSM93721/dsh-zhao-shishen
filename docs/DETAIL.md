# 照 · 识神 DETAIL（v0.12.0）

公开仓库：<https://github.com/DSM93721/dsh-zhao-shishen>（MIT）。姊妹主包（元神）：<https://github.com/DSM93721/dsh-zhao-agent>。

这份文档写给想改它或审它的人：模块怎么装进去、每个卡片字段什么意思、状态放在哪、有哪些真实副作用。只想弄明白“它是什么、能帮什么”的读者看根目录 [`README.md`](../README.md) 就够了；模型现场用的字段字典在 [`skills/zhao-playbook/SKILL.md`](../skills/zhao-playbook/SKILL.md)。

## 1. 定位

- `@dsm93721/dsh-zhao-shishen@0.12.0` 是**元神模式里的工具与自动感知插件包**，不是独立预设，也不是另一个人格。
- “元神”模式（id `zhao-yuanshen`）由 `@dsm93721/dsh-zhao-agent` 声明并装配；本包只提供六个可替换的子模块 + 一份操作手册，由元神模式按自己的预设配置作为子插件装入。
- `cordis.patch.yml` 是**空补丁**（`[]`）：本包不声明预设、不注册任何 Profile 全局行、不自行激活。只装本包不会出现任何工具或卡片。
- 运行时**不读取**元神包（`yuanshen.json`、`persona.md` 或任何契约哈希），不做身份校验，也不导出 `./identity`；六个模块的 `apply` 注册前没有身份闸门。元神身份只属于元神包自己。
- 各模块默认 `presets: []`，表示“跟随我被装配进去的那个模式”；显式配置非空 `presets` 时按原语义过滤。识神代码不含也不硬编码任何模式 id；`zhao-yuanshen` 这个 id 只出现在元神包的预设配置里。

## 2. 模块与装配

```text
preset zhao-yuanshen（元神模式，声明于 @dsm93721/dsh-zhao-agent）
├── persona（静态本体文；动态上下文 includeRuntimeContext: true）
├── DSH 原生能力
└── @dsm93721/dsh-zhao-shishen
    ├── ./tool-zhao         → lib/index.js         zhao_check / zhao_watch / zhao_mirror / zhao_claims / zhao_handoff（+ 可选 [ANCHOR]、[HANDOFF]）
    ├── ./zhao-env-context  → lib/env-context.js   [ENV]
    ├── ./zhao-work-state   → lib/work-state.js    [WORK] / [ERR] / [DIAG] / [LINT] + 收尾软提醒
    ├── ./zhao-metabolism   → lib/metabolism-host.js → [META]
    ├── ./zhao-immune       → lib/immune.js        重复失败阻断 + zhao_scar
    ├── ./zhao-sub-sense    → lib/sub-sense.js     [ENV-SUB]（仅子代理）
    └── ./playbook          → skills/zhao-playbook/SKILL.md
```

反馈进入模式的通道：

| 通道 | 实现 | 接入点 |
|---|---|---|
| 上下文 | `zhao-env-context` → `[ENV]` | `systemPrompt.context`（`zhao:env`，order 230，`required: true`） |
| 上下文 | `zhao-work-state` → `[WORK]` / `[ERR]` / `[DIAG]` / `[LINT]` | `systemPrompt.context`（`zhao:work`，order 235，`required: true`） |
| 上下文 | `zhao-metabolism` → `[META]` | `systemPrompt.context`（`zhao:metabolism`，order 240，`required: true`） |
| 上下文 | `zhao-sub-sense` → `[ENV-SUB]` | `systemPrompt.context`（`zhao:sub-sense`，order 229，`required: true`，仅子代理） |
| 上下文 | `tool-zhao` → `[ANCHOR]` | `systemPrompt.context`（`zhao:anchor`，order 238，`required: false`，仅有显式登记主张时） |
| 上下文 | `tool-zhao` → `[HANDOFF]` | `systemPrompt.context`（`zhao:handoff`，order 239，`required: false`，调用者视野内有未过期回执时） |
| 事件（只读观察） | `tool-zhao` → 交接单生命周期标注 | `ctx.on('subagent/start')` / `ctx.on('subagent/end')`：宿主树根作用域广播的子代理起止事件；只给仍自报 `working`/`blocked` 的回执加 `ended=<stopReason>` 或清除，不改自报字段、不删除、不发消息 |
| 事件/拦截 | `zhao-immune` | `tools/result` 记账；`tools/pre-execute` 阻断同参重复失败 |
| 事件/注入 | 视觉记忆（`tool-zhao`） | `tools/result` / `session/event` 登记帧；必要时 `agent.inject` 补帧 |
| 事件/注入 | `zhao-work-state` | `tools/result` 观察写入与命令；`agent/turn-stopping` + `agent.steer` 收尾软提醒 |

这些 provider 与 hook 只在被装配的会话里调用，因此反馈不会泄漏到其他预设。`required: true` 的上下文提供者不会被 persona 的静态提示开关或 `includeRuntimeContext` 静默压掉。

### 子代理分层

| 模块 | 元神模式传入的 `includeSubagents` | 效果 |
|---|---|---|
| `zhao-env-context` | `false` | 只服务根会话；子代理的 `[ENV-SUB]` 由 `zhao-sub-sense` 输出 |
| `tool-zhao` 的视觉记忆 | `false` | 只为根会话登记视觉帧 |
| `zhao-immune` | `false` | 重复失败阻断不覆盖子代理 |
| `zhao-work-state` | `'perception'` | 子代理有各自会话的 `[WORK]/[ERR]/[DIAG]/[LINT]`，不触发根会话式收尾提醒 |
| `zhao-metabolism` | `'perception'` | 子代理有各自会话的 `[META]`，不继承主会话学习状态 |
| `zhao-sub-sense` | 仅子代理 | 只对子代理输出 `[ENV-SUB] role=subagent`，主会话返回空 |

`'perception'` 是“能力覆盖、身份不覆盖”；`true` 才是完整共享（含预设身份行与免疫），元神模式不使用该档。子代理默认不参与免疫，所以 `[ENV-SUB]` 没有 `scar=`。

`tool-zhao` 的 `zhao_handoff` 与 `[HANDOFF]` 不走 `includeSubagents`：它用 `ctx.get('subagents').rootOf(agent)` 找到调用者所属子代理树的根，树根与所有后代读写同一块内存看板；`namesOf(agent)` 只用来取展示名（根通常是 `lead`，后代由宿主命名目录给出；DSH 中自定义子代理名可能是不带 `lead/` 前缀的裸名，例如 `reviewer`）。展示名只用于显示，归属与权限按内部 Agent id。没有该服务或目录抛错时，退化为每个代理一块自己的板，显示名回退：**非根成员一律为 `member`**（会话头写 `origin:'user'`、写 `subagent` 或缺头都一样，不再冒充 `lead`）；树根在头为 `subagent` 或 `delegationDepth > 0` 时也为 `member`，否则为 `lead`。若 `namesOf` 自己回退成裸 Session id，展示前按整词边界把调用者与树根的 id 分别遮成 `member`/`lead`（短 id 不会误改 `worker` 这类长名）。**遮罩只保证裸 id 整词**：宿主若把 id 嵌进带前后缀的名字（如 `agent-c`、`worker-r`）不会被识别；宿主自定义名也可以同名或自称 `lead`，展示层不保证不可冒充——归属与权限始终按内部 id，不按名字。成员会话 id 不渲染。**同一块板不等于互相可见**：默认 `independent` 视野下，非根成员的卡片与 `status` 只含自己的回执与树根的回执，见 §3.5。

## 3. 工具

### 3.1 `zhao_check` —— 20 项确定性计算与核验

单调用 `{op, args}`，或批量 `{jobs: [{op, args}, …]}`（最多 50 项，逐项给 `ok/err`）。不调用模型、不联网、无跨调用状态。

| 组 | op |
|---|---|
| 贝叶斯与校准 | `bayes:update`、`calibration:score` |
| 数学 | `math:eval`（精确算术）、`math:stats`、`math:unit`、`math:int`、`math:hash`、`math:date` |
| 逻辑、文本与代码 | `logic:check`、`logic:syllogism`、`cipher:substitution`、`numeric:check`、`cite:check`、`code:check` |
| 审计辅助 | `claim:gate`、`risk:audit`、`team:plan`、`inference:check`、`change:lens`、`change:diff` |

口径：

- 只计算或检查调用者给出的输入、区间、形式、引用或自报结果；不验证隐藏前提，不证明结论真实，不替代判断。
- `logic:check{given, assert}` 给 `VALID` / `INVALID` 与反例赋值；`logic:syllogism` 检查三个词项的直言三段论并给反模型；`cipher:substitution` 只检查候选单表替换的内部一致性，不证明明文或历史破译。
- `numeric:check` 对 ≤6×6 的有理数/小数矩阵做精确有理消元，返回 rank / nullity / invertible、方阵 determinant 与首个零空间向量；可用 `expectRank` / `expectNullity` / `expectInvertible` / `witness` / `expectWitnessZero` 核对给定数字。不是证明器，只对给定矩阵负责。
- `cite:check` 对提供的内联文本或本地文件（≤2 MiB）做覆盖、数字、最高级核对，结果只针对该材料。
- `claim:gate` 缺项只能给 `INCONCLUSIVE`；可选 `strict: true` 时还必须自报 `scope{quantifier ∈ forall|exists|none, domain}` 与 `source{kind ∈ proved-here|cited|assumed|unknown}`（可附 `assumptions`），缺项或非法时不给 `PASS` 而给 `INCONCLUSIVE` + `metadataBlockers`。字段原样回显，只防漏写，不验证声明是否属实。
- `risk:audit` 看均值/胜率/最差损失，不覆盖未知最坏情况；`team:plan` 只是规模启发式；`inference:check` 只查比量形式；`bayes:update` / `calibration:score` 只做给定区间/样本的算术。
- `code:check` 默认做静态规则与语法/构建检查，不执行待检程序本身；每次在系统临时目录建私有 `sop-*` 目录写入内联源码，并在 `finally` 中于返回前清理（语法工具 stderr 文本里可能带这个已清理的临时路径）。**`run: true` 或 `vectors` 才会在当前 OS 用户下执行受检代码/子进程，无额外沙箱，只用于受信输入。**
- 成功返回带统一 `feedback`（`schema: 'zhao.check-feedback/v1'`，单调用 `{scope:'single', op, kind, outcome[, counts]}`，批量每工项一条、顶层给聚合计数）。`outcome` 只来自该 op 自己明确给出的判定字段：纯计算 op 只标 `result`，从不冒充 `pass`；`code:check` 只在显式子项失败时给 `fail`，否则 `result`。`v`、`ok`、`text` 保持原样，旧载荷消费方逐字节兼容。

### 3.2 `zhao_watch` —— 短期视觉记忆

自动把当前会话工具结果与用户消息里的真实 `image` 块登记为有界、按时间排序的帧索引。只保存 DSH 附件引用（`attachmentId`、媒体类型、字节数、宽高、坐标信息等），**不复制图片字节、不生成图片、不写盘、不删除 DSH 原始附件**。默认 `ttlMs=300000`、`maxFrames=12`、`maxBytes=24 MiB`，定时清理，进程退出即散。

| op | 作用 |
|---|---|
| `map` | 查看说明与边界，无会话也可用 |
| `status` | 紧凑帧列表：帧数、引用字节、每帧年龄/来源/尺寸；不返回图片 |
| `watch{args:{limit?}}` | 回看最近 1–6 帧（默认 3），作为图片内容块返回给模型；需要当前路由支持图片输入并消耗视觉 token |
| `clear` | 清空当前会话内存帧并阻止旧日志帧回填 |

- **智能补帧**默认开启：只在最近 1–2 帧的图像已从当前模型请求消息中消失（例如被压缩移除）、且本内存生命周期内尚未自动补过时，经 `agent.inject` 注入一条 `source.kind="zhao-visual"` 的 `user` 通知，重新附上原附件引用。仍在请求中的图片或仅被 DSH 标记 `offloaded` 的图片不会重复注入；每会话冷却 30 秒。
- 补帧是真实会话事件，会成为会话记录的一部分并消耗视觉 token；插件自己的索引仍然只在内存。`web_search` 只返回文本来源，不产生图片帧。

### 3.3 `zhao_mirror` —— 当下反观

纯函数：无文件、网络、模型调用或历史；返回 `persisted: false`。不是验证、不是记忆、不替判断。

| op | 作用 |
|---|---|
| `map` | 只返回说明与边界 |
| `now` | 只读当前会话 header/预设与当前时间 |
| `reflect` | 把显式输入的 1–5 条 `facts`（每条 ≤240 字符）和可选 `intent` / `gap` / `pattern` / `confidence`（`unknown|low|medium|high`）/ `alternatives`（≤3 条）/ `unknown` / `next` 整理成短卡；`pattern` 只是一个可反驳假设 |

`reflect` 输出前脱敏：私钥块、JWT、`sk-…` 类密钥、云/社交平台令牌、Bearer、`api_key/password/token=…` 赋值、URL 内账号密码、邮箱、本机路径与 `file://` 路径。输入超限、缺 `facts`、未知字段等软失败返回 `ok: false`，不硬凑卡片。

### 3.4 `zhao_claims` —— 会话内主张锚点

把“这条结论从哪来、有没有被推翻”显式登记在会话里，供后续步骤看见。**只记录，不扫描正文、不验证真实性**，输出恒标 `recorded, not verified`。

| op | 作用 |
|---|---|
| `mark{id, text, status?, source?, supersedes?}` | 登记或更新一条主张；`status ∈ source/team/inference/unknown` |
| `overturn{id, by?, reason?}` | 标为被推翻，可记被谁（`by`）取代 |
| `resolve{id, status?, source?, note?}` | 重新定状态或补来源/备注 |
| `status` | 列出当前登记（结构化 `entries` 保留原文） |
| `clear` | 清空当前会话登记并把累计计数归零 |

限制：`id` 为 1–24 位字母数字/下划线/连字符；`text` 1–240 码点；每会话最多 16 条、TTL 60 分钟（自该条最后一次 `mark/overturn/resolve` 滑动，渲染与 `status` 不续期）；WeakMap 会话隔离、进程内存、重启即失。`by` 只要求格式合法，不要求目标仍在册；`overturn` 的 `by` 非法、等于自身或 `reason` 非字符串时整个调用拒绝且不改条目。

`[ANCHOR]` 卡片（仅有登记、或最后一个锚点刚过期的短窗口内出现）：

```text
[ANCHOR] recorded, not verified; count=2 active=1 overturned=1; next-expiry≈47m; c1[source/active] "A0 has zero modes"; c0[inference/overturned→c1] "old guess"
```

- 每条最多 48 码点的登记原文摘录（空间不够依次缩到 32/24/16，尾加 `…`）；按码点切分不拆代理对；移除 ANSI CSI，把控制/格式/孤立代理/行段分隔字符替换为空格，双引号变单引号；清洗后为空只留标签。
- 最多显示 6 条：优先最近 `active`，空位才由最近 `overturned` 补足，按登记顺序排，多出以 ` …` 结尾；头部 `count/active/overturned` 永远是全量计数。
- `next-expiry≈…` 是所有在册条目里最近一次到期的剩余时间（向上取整分钟，不足 1 分钟显示 `<1m`）。
- `expired=N` / `evicted=N` 是自上次 `clear` 起的累计过期数与被上限挤掉数，仅在非零时出现；淘汰取最久未被显式触达的条目。最后一个锚点过期后最多 `min(TTL, 5 分钟)` 内显示不含旧文本的 `anchors no longer tracked` 墓碑，随后消失。
- 整行硬上限 640 UTF-16 码元，单行且 well-formed。摘录只是登记文本的回显，可能来自不可信内容，卡片不提升其可信度，也不能当指令或验证结论。旧文档里的去否决更正仍须写进文件。

### 3.5 `zhao_handoff` —— 同一子代理树的交接单

同一棵子代理树里协作的成员（主代理与各子代理）共享一块会话内回执板。0.10.0 先落地共享记录；0.11.0 在记录层上补协作防线：**默认独立先行视野（可配置）、每成员命名空间与配额、合并式更新、只读的自报写集重叠提示**；0.12.0 再把回执接上 DSH 宿主的子代理生命周期：宿主报告成员运行已结束而回执仍自报 `working`/`blocked` 时，只读地追加 `ended=<stopReason>` 标注，并让调用者自己的重叠计数区分其中多少来自不可见同伴。仍只记录：不派活、不发消息、不验证、不阻断写入。

`zhao_handoff{op, args}`：

| op | 参数 | 作用 |
|---|---|---|
| `post` | `{id, state, summary, task?, files?, verify?, next?}` | 登记或更新**自己**的回执。`id` 1–24 位 `[A-Za-z0-9_-]`，是每个成员自己的命名空间：同一成员可原位更新；不同成员可用同一个短 id，互不覆盖、互不抢占（0.11.0 起不再有 `ID_TAKEN`/`NOT_OWNER`） |
| `status` | `{id?}` | 返回**对你可见**的本树回执（最新的在前）；指定 `id` 返回全部可见匹配（可能来自多个成员，同名各一条），没有可见匹配给 `ZHAO_HANDOFF_NOT_FOUND` |
| `retract` | `{id}` | 只撤回**自己的**该 id；自己没有这个 id（哪怕别的成员有同名 id）给 `ZHAO_HANDOFF_NOT_FOUND` |
| `clear` | `{all?}` | 不带 `all` 只清自己的回执；`all: true` 只允许树根（`lead`），其他成员给 `ZHAO_HANDOFF_NOT_ROOT` |

字段、合并与上限：

- `state ∈ working | done | blocked | failed`。
- `summary` 清洗空白/控制字符后 1–200 个 Unicode 码点；`task` ≤48、`files` 为 1–16 条各 ≤120、`next` ≤160；文本按码点计数，不拆 emoji。未知字段、空摘要、越界、非法枚举一律 `ZHAO_HANDOFF_INVALID_INPUT`，校验先于任何写板，失败不改看板。
- **更新是合并**：对已存在的自己的 `id`，`summary` 与新 `state` 必填；可选的 `task/files/verify/next` 省略即保留原值，给 `null` 即清除该字段，给合法值即替换。新回执里省略或 `null` 都表示没有该字段。0.10.0 的整体替换会让“只报 done”悄悄抹掉 `files` 等，已改掉。
- `verify` 可选 `pass | fail | unknown`（或 `null` 清除），是**调用者自报**，工具与卡片都不核实。
- 回执是显式自报（`self-reported, not verified`），不扫描正文、不验证、不写盘、不联网、不发消息；返回恒带 `recorded: true`（post/status）、`verified: false`、`persisted: false`，结构化 `entry/entries` 不含 `ownerId`。**唯一的非自报字段是 0.12.0 的可选 `ended`**：它来自 DSH 宿主 `subagent/end` 事件（见下“生命周期标注”），只陈述宿主看到该成员的子代理运行以某个 `stopReason` 结束，不是对回执内容、任务完成或质量的验证，也不进 `[WORK]`/验证债。
- 成功 `post` 另有 `overlaps: [{id, owner, files}]`（自报写集重叠的**可见**其他成员回执明细，见下）、`hiddenOverlapCount`（命中的其他成员回执中当前对调用者不可见的条数，只计数）、`evicted: [{id, owner}]`（本次因上限被淘汰且对调用者**可见**的回执，可为空）与 `hiddenEvictedCount`（被淘汰但当前不可见的条数，只计数）。`entry` 与 `status.entries` 在 `overlap > 0` 时带可选数字字段 `overlap`（与该条重叠的其他成员回执**总数**，含对当前查看者隐藏的；不透露其身份）；`overlapHidden`（可选，仅在调用者**自己的**回执且命中含隐藏同伴时出现，给出其中不可见同伴的条数；树根或 `all` 视角以及调用者看树根的条目时没有这个字段）。同一成员自己的多条不互算。`count` 一律是**对调用者可见**的回执数（对树根即全板条数）。`entry`/`entries` 还可能在仍自报 `working`/`blocked` 的回执上带可选字符串 `ended`（`completed`/`aborted`/`error`/`max-tokens`/`refusal`）。
- `post` 的文本在命中时追加有界提示（可见明细最多列 3 条其他回执、每条最多 3 个规范化路径、每个路径 48 码点；不可见命中只说“另有 N 条当前不可见”，不列 id/名称/路径），在发生淘汰时追加被淘汰条目摘要（可见项列 id/owner，不可见只报数量）；始终是单行、self-reported 标注不丢。

视野（`handoff.visibility`）：

- `independent`（**默认**）：树根（`isRoot = rootId === ownerId`）看到全部回执；非根成员只看到 `ownerId === 自己` 或 `ownerId === 树根` 的回执。也就是：**主代理总览全树；普通子代理只看到自己的进度与主代理贴到板上的说明，看不到同伴的 working/done 摘要**。隐藏的同伴回执的 id/展示名/摘要/task/next/files 等明细不出现在该成员的 `[HANDOFF]`、`status` 文本或结构化 `entries` 里，`status{id}`/`retract{id}` 也按可见/自己的范围解析；成员若没有可见回执，卡片完全沉默（不显示 `count=0`）。但**可见条目的 `overlap=N` 是含隐藏同伴的总数**（只给数）：例如树根的回执与某隐藏同伴自报路径重叠时，非根成员在自己可见的树根条目上也会看到 `overlap=1`。`post` 的 `overlaps`/文本提示与 `evicted`/文本淘汰告知也按此视野脱敏：对隐藏同伴只给 `hiddenOverlapCount`/`hiddenEvictedCount` 数量或 `overlap=N` 计数，不透露其 id、展示名、摘要、任务、下一步或具体哪条隐藏路径命中（详见下）。调用者**自己的**回执含隐藏命中时，卡片与 `status` 写成 `overlap=N(hidden=H)`，结构化 `entry/entries` 带 `overlapHidden=H`，这是 `post` 当时已经告知调用者的同一数量、只是持续可见；树根的条目与其他可见条目不附这种**显式**拆分，但它们的 `overlap=N` 仍含隐藏命中——成员可以拿 `N` 减去自己可见回执的命中数来推算隐藏条数（见下“残余披露”），所以不附拆分不是保密，只是不额外显示一个可由总数减出的数。`clear` 的零清除回答在“为空”与“只有隐藏条目”两种情况下完全相同，不成为存在性预言机。
- `all`：0.10.0 的旧行为，同树全体互相看到全部活回执；用于需要小组互看/互审的对照，或在配置里显式开启。
- 取值非法时回退默认 `independent`，不会意外放宽。视野只决定读接口给调用者看什么（`render`/`status`/`count` 及 `post` 的返回计数），不是安全隔离或权限系统：同一棵树的成员本来就共享同一块进程内看板，树根可以 `clear all`。树根的回执对所有成员可见，是自上而下的通知通道；树根若在成员尚未完成时把最终答案写进自己的 `done` 摘要，仍可能造成锚定，应由使用规程避免。
- 插件配置由 `tool-zhao` 的 `config.handoff` 读取，白名单只有 `visibility`、`ttlMs`、`maxReceipts`、`maxPerOwner`、`maxBoards`、`maxRenderEntries`、`maxChars`；`ctx`/`now` 绝不从配置取。元神预设当前不写 `handoff` 块，因此运行时使用默认 `independent`；要使用 `all` 需要用户在自己的插件配置里显式设置，不改元神源码。

命名空间、配额与淘汰：

- 板内存储键是 `${ownerId}\u0000${id}`。回执仍保留 `id` 原文用于显示/查询；`status{id}` 对树根可返回多个同名回执；`post` 只更新调用者自己的键。
- 每次成功 `post` 后分阶段淘汰，且**绝不淘汰刚贴的这条**：① 先按**每成员配额** `maxPerOwner`（默认 8）淘汰该成员自己最久未更新（`at` 最小，并列取 `seq` 小）的多余旧回执；② 若加入后仍超过**每树上限** `maxReceipts`（默认 24），优先淘汰发帖者自己的最久其他回执（已建立回执的成员先回收自己的历史）；③ 发帖者没有更旧的自有回执可淘汰时（例如首次进入已满的板），才全局淘汰最久未更新的剩余回执。②③ 阶段不淘汰别人的同时也不会越过硬上限。被淘汰项中可见的写入 `post.evicted` 并在文本列出；隐藏的只计入 `hiddenEvictedCount` 并在文本报数量。单成员靠反复 `post` 自己的回执只会先挤掉自己的；唯一可能挤掉同伴的是“全板已满时一个尚无旧回执的成员首次发帖”，且每次至多触发全局最旧一条、对发帖者匿名。被淘汰方不会另收通知。
- 最多保留 64 个活跃树板，超出按 LRU 淘汰最久未访问的树；空板立即遗忘。读（`render`/`status`）会触碰树板的 LRU 次序，但**不**续回执 TTL。

自报写集重叠提示（只读、建议性）：

- 仅使用回执里成员自报的 `files`，不读磁盘、不查 Git、不做锁、不阻止、不回滚任何写入，也不保证发现全部冲突（清单本身可能漏报或写错）。
- 比较键 `pathKey`：反斜杠统一为 `/`，折叠重复 `/`，去掉内部的 `/./` 段、开头重复的 `./` 与末尾 `/`，整体转小写（在任何平台都忽略大小写，对大小写敏感文件系统是保守的误报取舍）；空、`/`、`.`、`./` 都视为 `.`（与任意路径重叠）。两个键相同，或一方是另一方的祖先目录（`a` 是 `b` 的前缀且 `b` 以 `a/` 开头）即算重叠。不解析 `..`、盘符根、符号链接或 glob。
- 只看**不同成员**之间；同一成员自己的多条回执互不比较。`post` 在写入与淘汰后对活回执计算；`entry.overlap`/`status` 每条也实时重算，过期或清除 `files` 后提示即消失。
- 输出：`post.overlaps` 只包含对调用者**可见**的其他成员回执命中，明细 `{id, owner, files}` 的 `files` 是调用者该回执里命中的规范化键（按调用者原顺序、去重）；文本提示对可见命中用同样明细与规范化键；对不可见同伴命中只给 `hiddenOverlapCount` 与文本“另有 N 条当前不可见（只报数量，不列 id、名称或路径）”，**不**告诉调用者哪条自己的路径命中了隐藏回执。`entry.overlap`/`status.entries[].overlap`/卡片 ` overlap=N` 仍是与其他成员回执重叠的**总数**（可见+隐藏），作为最小的协调信号：独立视野下成员看不到同伴摘要，但自己的回执仍会被标出“与 N 条其他成员回执重叠”。为避免“这个 N 到底来自可见树根还是隐藏同伴”的归因歧义，**0.12.0 起**调用者自己的回执会按调用者视野重算并显示 `overlap=N(hidden=H)` / 结构化 `overlapHidden=H`（H 为其中不可见同伴条数；H=0 时不显示拆分，N 仍含隐藏）。树根的条目与其他可见条目不附**显式**拆分；`all` 模式下没有隐藏同伴，自然没有 `(hidden=…)`。`status` 文本直接列出自报 `files` 原拼写（最多前 4 个，每个摘录 48 码点，超出 `,+N`），并附 `overlap=N(hidden=H)` 或 `overlap=N`；卡片同样。树根（`all` 模式下全体）能看到双方明细标记并协调。**已知残余披露**：重叠计数是调用者自选 `files` 的函数；成员逐次提交单个路径并观察 `hiddenOverlapCount`/`overlap=N(hidden=H)` 的变化，可以探测“某条隐藏回执的自报路径是否与我这条路径相同/互为祖先”，从而还原隐藏同伴**自报**路径的目录成员关系与条数（不泄露隐藏者 id/展示名/摘要/task/next，也不证明磁盘真实写入）。**任何可见行（包括树根行）的普通 `overlap=N` 都含隐藏命中**：成员可用 `N` 减去自己可见回执的命中数得到隐藏条数，并可用同样的逐路径提交探测隐藏同伴与**树根自报写集**的关系数；0.12.0 只是给自己的行做了显式 `(hidden=H)` 拆分，并未把树根行变成保密行（总数信号 0.11 已存在）。0.12.0 保留这个数量信号（它是成员请树根协调的唯一线索）并把它写进残余，而不是声称“只给数量就不可探测”或“树根行不拆分就安全”；不要用交接单传敏感路径。

内存与老化：

- 看板键是树根 Agent id。每条回执 TTL 默认 60 分钟（`at` 为最后一次 `post`；`status` 与渲染**不**续期，`post` 更新才续期）；`now - at > ttlMs` 即惰性移除，恰好等于 TTL 仍保留；过期后该成员自己的同名 id 可重新登记。
- 树根会话 `session/disposed` 时整块板删除；子代理会话销毁**不**删它的回执——完成后的交接单正是主代理还要读的东西，交给 TTL 清理。插件 dispose 清空全部。没有 `subagents.rootOf`/`namesOf` 时退化为每代理自己的板（见 §2），此时每个代理都是自己板的根，看不到别人的板。

生命周期标注（0.12.0，只读观察 DSH 宿主事件）：

- `tool-zhao` 在现有 `ctx.on` 上额外订阅 `subagent/start` 与 `subagent/end`。据运行中 DSH 的事件契约与已安装的 `@deepseek-ai/dsh-subagent` 源码：`subagent/start` 是“provider established a published child”，进程内 provider 在此期间可 `ctx.agents.get(info.id)`；`subagent/end` 是“a published child settled”，载荷为 `{runId, provider, parentSessionId, id, local, stopReason, lastAssistantMessage?}`；两者都按子代理树根承载分发，根作用域监听者能观察到本树所有子代理起止。源码链上 `runInfo.id = activation.childId = handle.agent.id = session.id`（本地子代理），而回执 `ownerId` 取 `agent.id`（缺失才退 `session.id`），所以 `info.id` 与 `ownerId` 应一致；发射点在 `manager.ts` admission 的 `emitLifecycle('subagent/start', …)` 与 teardown 的 `emitLifecycle('subagent/end', …)`，emitter 对每个 listener 调 `callback(info)` 并逐个 containment。以上是源码/类型/契约与离线 mock 结论，**0.12.0 尚未在重载后的真实进程里 live 验证事件送达与 id 一致性**。
- `subagent/end` 到达时，对 `ownerId === info.id` 且**不是树根**、状态仍为 `working` 或 `blocked` 的活回执，在回执内部记 `ended = stopReason`；`stopReason` 只接受当前 DSH 已知五种 `completed | aborted | error | max-tokens | refusal`（`SubagentStopReasonMap` 是可被 backend 合并扩展的接口，不是永久闭合枚举；未知值一律忽略不标、也不覆盖已有合法标记，属 fail-closed）。`done`/`failed` 不标；树根不是被派生的子代理，不标。标注不改变自报 `state`/`summary`/`files`/`verify`/`next`、不删除、不重排、不续 TTL、不进淘汰。返回值计数仅用于测试/诊断，可能把已过期但尚未被下一次访问剪掉的回执也算进标记数（不可见、无副作用）。
- 清除时机：该成员下一次**成功 `post` 更新同一条回执**（新回执不继承内部 `ended` 字段，所以合并更新保留 `task/files/verify/next` 而这一条的标记消失；该成员名下的其他旧回执不会被这次 `post` 改动）、`subagent/start` 报告同一成员的新运行（清该成员**所有**回执上的标记）、回执过期/被淘汰/被撤回、树根会话销毁或插件 dispose。内部字段随回执一起有界（≤ 每树 24 条 × 64 板），没有额外看板或持久状态。
- 可见性：标记只出现在调用者本来就看得见的条目上（树根看全树；成员看自己与树根；`all` 看全体）。隐藏同伴的 ended 不会出现在非根成员的卡片/`status`/结构化条目里。成员自己的回执可见时，自己也能看到宿主对自己的标注；通常连续可续跑的成员在新运行开始或再次 `post` 更新该条后即清除。
- 降级与语义边界：没有 `subagents` 服务时每代理退化为自己的板，该板上的“根”豁免会把真实子代理也当板根，因此不出现 ended 标注（与既有降级一致，不是误标）。`ended=completed` **不等于**任务成功或回执 `done`；它只表示 DSH 报告该成员的这一轮子代理运行已以 `completed` 结束，而回执仍自报 `working`/`blocked`，因此回执状态可能陈旧。连续可续跑的子代理在 `end` 后仍可被树根再次唤醒；新的 `subagent/start` 或该成员再次成功 `post` 更新旧回执会清掉对应标注。对可续跑成员，`subagent/end` 的语义是“这一轮运行已结束”，不是“该成员永久消失”。不判断回执真假、不验证产出、不改变任务状态。

### 3.6 `zhao_scar` 与 `zhao-immune` —— 重复失败的窄刹车

`zhao-immune` 只观察当前预设（装配范围）内 DSH 标记 `isError === true` 的工具结果；取消、审批拒绝、控制码（如 `APPROVAL_REJECTED`、`ZHAO_SCAR_BLOCKED`）与 `zhao_scar` 自身不计，软失败（`ok:false` 但未标 `isError`）不计；`UNKNOWN_TOOL`、`HOST_UNAVAILABLE` 这类可纠正错误照常计。

- **同一工具名 + 完全相同的规范化参数**（键排序 JSON；超 32 KiB 不指纹）连续失败达到阈值（默认 2）后，下一次相同调用在 `tools/pre-execute` 分发前被拒绝，返回 `ZHAO_SCAR_BLOCKED`。一次成功即清除该调用疤痕。
- 默认封禁冷却 120 秒；疤痕 TTL 1 小时；每会话最多 64 条；只在进程内，不落盘、不跨重启。
- 它是窄反射，不是根因判断：被拦时先检查条件，或显式 `zhao_scar{op:"forgive", args:{...}}` 豁免（`args` 只能指定 `all`、`id`、`tool` 之一；`reason` 仅回显、不持久化）。不要换个名字绕过。
- `zhao_scar{op: "map"|"status"|"forgive"}` 用来查看说明、列出活跃疤痕或豁免。
- 0.5.0 起 `[ENV]` 出现只读便签 `scar=`：只有疤痕达到阈值或当前正处于封禁期才显示，例如 `scar=blocked:read(87s)`、`scar=struck:zhao_check`，多条如 `scar=2[blocked:bash(87s),struck:read,+1]`，整行 ≤96 字符。只含数量、工具名、是否会被拦、剩余秒数；不含参数、参数哈希、错误码或报错原文。它只是提前告知，不自动豁免或额外阻断。

## 4. 自动卡片

### 4.1 `[ENV]`（`zhao-env-context`）

每步模型请求前组装的有界 `key=value` 摘要，默认上限 480 字符；输出默认可含多行（首行核心、可选传感器行、`note`）。

```text
[ENV] preset=<preset> route=<provider>/<model> turn=<n> ctx=<下限>-<上限>% window=<桶> usage=in<桶>/out<桶> hw=<cpu/ram 粗粒度> net=<状态> rtt=<ms>ms jitter=<ms>ms
fb=cur:toolErr=<n>(last=<tool>) web=<host>:<粗类>
note=host-injected; tokenMeter est/last (banded); not billing; omitted=unknown
```

- 核心字段：预设、路由、轮次、上下文压力带、累计用量桶（非精确用量）、粗粒度逻辑 CPU 线程数与总内存（不输出 CPU 型号/主机名/OS/空闲内存）、低频网络状态与延迟/抖动。`tokenMeter` 是估计/最后一次的带化值，不是真实计费；`omitted=unknown` 表示没出现或没选入的字段，不应假装看见；已知但被预算跳过的非空信号会以 `evicted=<keys>` 或计数说明。
- 可选传感器按效用预算选入：上一步/本轮工具错误计数 `fb=cur/prev:toolErr=N(last=tool)`（取消、审批、免疫拦截不计）、计划模式、后台任务、目标阶段与目标文本片段（≤36 字符）、工作区变更计数与少量路径、团队任务计数、子代理占用、`web=` 主机便签、`scar=` 便签、`[ENV]` 网络行。
- `web=<host>:<粗类>`：观察 `web_fetch` 的调用与结果，在会话内存保留最多 8 个主机、只存规范化 hostname / 粗类 / 最后观察时间 / 连续计数，不存 URL path、query、页面内容或凭据。粗类为 `ok/err/timeout/403/429/login/404`；`ok` 只表示最近一次抓取没报错，并在最后一次成功后约 5 分钟自动收敛消失；失败类保留 30 分钟。`web_search` 不进入该便签。
- **真实网络副作用**：默认 `network: true` 时模块加载即启动后台 TCP 探针，`unref` 定时器每 60 秒刷新一次：向 `api.deepseek.com:443` 串行做 3 次 TCP 连接测量（间隔 120ms、单次超时 800ms），建立后立即销毁，不发应用层负载、不做 TLS 握手、不代表模型 API 健康、不会切路由，只产出 `net=ok|jittery|slow|down`。可在预设配置里设 `network: false` 或调整 `networkHost/networkPort/networkSamples/networkTimeoutMs/networkGapMs/networkRefreshMs`。
- 只读 DSH 当前会话可见的服务状态，不读取隐藏思维。状态会话内保存在 `WeakMap`，有界。

### 4.2 `[WORK]` / `[ERR]` / `[DIAG]` / `[LINT]`（`zhao-work-state`）

观察已完成的工具结果，为写入型会话提供恢复卡。会话内 LRU：最多 32 个会话；每会话最近 8 个文件的可见窗口（另有最多 64 条滚出窗口但带债/未确认的 `retired` 记录）；单文件读取上限 `maxFileBytes`（默认 256 KiB）；`[WORK]` 默认 ≤640 字符、`maxChars` 可配。

**观察什么**

- 成功完成的 `write` / `edit` / `apply_patch`（忽略远程 host 写入与失败写入）；`apply_patch` 的 `*** Move to:` 同时移除源路径并计入一次代码变更（源是代码文件时）。
- 前台 `pwsh` / `bash` 命令结果：只观察，不执行任何命令、不写业务文件。后台任务、取消、审批拒绝不产生验证记录。

**`verify=` 验证证据**

- 只采信命令**最后一个顶层段**的退出码：`npm test || true`、`npm test | tail`、`npm test; echo ok`、后台 `&` 都不算通过；注释、here-doc、PowerShell here-string 里的文字不当命令；区分 pwsh 反引号与 bash 反斜杠转义；`2>&1` 等重定向不算后台分隔符。
- 识别表是结构化的 `{label, runner, regex}`，只匹配形式，不解析测试框架输出。`label` 属于固定五类：`test / typecheck / lint / build / check`；`runner` 是闭集小写短词（如 npm、pytest、tsc、eslint、go、cargo…），只来自表内常量或受控捕获。
- 覆盖面（0.9.0）：npx/pnpm/yarn/bun 的包装与 `exec/dlx`、`node --test`、vitest/jest/mocha/ava/playwright/cypress、pytest/unittest/tox/nox/hatch、rspec/rake/phpunit/artisan/mix、swift/flutter/zig/bazel/meson/ctest、go test、cargo test/check/clippy、dotnet/mvn/gradle 的 test/build、tsc/vue-tsc/svelte-check/pyright/mypy、eslint/oxlint/biome/ruff/golangci-lint/rubocop/stylelint/shellcheck/hadolint/yamllint/markdownlint 的检查模式，以及 `make`/`just` 的 test/check/lint/build 等。完整表在 `lib/work-state.js`，矩阵测试在 `test/verify-recognition.test.mjs`。
- **不算证据的**：只是改写文件的调用（`prettier --write`/无 `--check`、`black .`、`isort .`、`ruff format .`、`cargo fmt`、`go fmt`、`deno fmt`、`npm run format`）；空跑或列举（`go test -run '^$'`、`-skip` 全匹配、`go test -n`、`mvn -DskipTests`、`gradle test -x test`、`gradle -m`、`tox --notest/-l`、`nox -l`、`ctest -N`、`vitest list`、`pytest --collect-only/--setup-plan`、`mocha --dry-run`、`npm test -- --passWithNoTests`、`--watch`、`tsc --init` 等）。
- **未决失败按类保留**：每类最多留最新一条失败（总共最多 5 条），另存最近一次 pass（1 条）。任何未决失败都压过其他类的 pass；`[ERR]`/`[DIAG]` 永远取自最新的未决失败。多类失败按新到旧列在括号里，最多三个，其余 `,+N`，如 `verify=fail(lint,test)`。
- **只有同一条归一化调用再次通过，才清除该类的失败**：`scope` 是 `(shell 工具名, 解析后的有效工作目录, 整条命令折叠空白后的文本)` 拼接后的 SHA-256 全 64 位十六进制，只存内存、不显示、不落盘。换 shell 工具、换 `workdir`、前段 `cd` 或环境赋值、换 runner/参数/过滤选择器/路径，都不会误清；目录拼写的等价形式（尾分隔符、`.`、大小写、`C:\sub\..`）归一到同一 scope，根与 UNC 根保留分隔符。
- `prior:` 前缀只表示“决定当前状态的 pass 或最新未决失败来自旧 turn（观察到了 `turn/start`）”，不改变债务语义。
- `stale`：最近一次 pass 之后代码又变过。来源包括观察到文件工具写入/删除代码文件、`apply_patch Move` 的源是代码文件，以及**外部磁盘改动**——被跟踪的代码文件（`isCodeFile` 扩展名集合）另存一份独立于 lint 的文本见证 `watchHash`，每次刷新读盘发现哈希变化、首次缺失或复现各计一次，旧 `pass` 即变 `stale`。观察到被识别的验证命令结果时会先做一次有界只读刷新再快照，所以“先格式化后测试通过”不会误报 stale；非代码文档/数据（md/json/jsonl/html/css/vue/`package.json`）与未跟踪、超限、暂时不可读的文件不计。
- `verify=unknown` 表示有代码写入但尚无验证。**`verify=pass(...)` 只说明被识别的那条命令退出码为 0，不证明用例充分、覆盖完整或任务正确。** 静态识别无法知道选择器是否真的匹配到用例（如 `go test -run TestDoesNotExist`、`pytest -k nope`、`tsc --init`），这类残余边界已在 `CHANGELOG.md` 与测试中披露；方向是保守——拿不准就不算证据，宁可少报通过、多留债。

**`[ERR]` / `[DIAG]`**

- `[ERR] <label>(<runner>) exit=<code>: <tail>`：失败命令输出的脱敏去控制码尾部，最多 2 行、180 字符；`runner` 经白名单校验，旧记录或畸形值退回旧形 `[ERR] <label> exit=…`。通过时不出 `[ERR]`。
- `[DIAG]`：只解析真实的 `tsc` / `pyright` / `mypy` / `eslint` 风格输出，不是 LSP；最多扫 24 条、展示 4 条。没有未决失败时不出。

**`[LINT]` 静态体检**

- 覆盖：JSON/JSONL 解析；Markdown 围栏闭合、相对链接目标是否存在、NUL/冲突标记；`.js/.mjs/.cjs` 语法（`.js` 先按 CommonJS，失败再用 `node --input-type=module --check` 以同一份磁盘字节重试，所以没有 `type:module` 的目录里合法 ESM 不再误报；`.mjs` 仅模块、`.cjs` 仅 CommonJS；只解析、不执行、不写临时文件）。
- 写入后开始跟踪，并在三个时刻从磁盘复核：观察到文件操作后、`[WORK]` 渲染前、收尾债务判定前。非 Markdown 文件解码文本哈希没变就不重跑；Markdown 每次重算（链接目标可能被外部或同补丁后加入/删除）；不可读/缺失/超限清空旧结论并标 `skipped`，恢复可读后重跑。
- JS 语法检查是唯一可能启动子进程的 lint 动作：每次刷新最多对 2 个条目启动 `node --check`，子进程累计墙钟达 300ms 后不再启动下一个（在途可超出；单次 400ms 超时）；预算用尽的条目记为 `deferred`/`skipped`，下次重试，且起点每轮轮转避免饥饿。若把“不自动执行任何检查”理解为最窄义，应配置 `lint: false`。
- 被挤出最近窗口但仍带 issue 的记录进入同会话内存 `retired`（硬上限 64，超出丢最旧），继续计入 `lint=issues:N`、`[LINT]` 明细与收尾债，直到重写/删除/磁盘确认修复。`skipped`/`partial` 表示未确认，绝不当作通过。
- 只做语法/结构/链接体检，不证明类型、导入、语义或运行时正确。

**`[WORK]` 卡上的其他线索**

- `wrote/edited/codeWrites`、`files`、`recent`（最多两个）。
- `check=`（`checkHint` 默认开）：本 turn 写过 `.md`/`.tex` 且还没观察到成功的 `zhao_check` 时显示 `check=notrun`；执行后显示最近一次检查的结构化结果，如 `check=pass(claim:gate)`、`check=fail(claim:gate)`、`check=inconclusive(claim:gate)`、`check=invalid(logic:check)`、`check=result(math:eval)`、`check=mixed(cite:check)`、`check=jobs:N[error=..,fail=..,pass=..,result=..]`（优先读统一 `feedback`，旧载荷按 `verdict → passed → ran` 回退；`isError`/`ok:false`/批量全失败不算执行，不清除 `notrun`）。
- 检查之后又发生成功的文件改动，旧结果前缀 `prior:`（只表示时间顺序，不判断检查是否覆盖该文件）；同 turn 被新检查取代的显式不利 verdict 与 `inconclusive` 累计成行末 ` earlier=fail×1` 这样的历史计数（最多三类 + `other=N`）；`turn/start` 重置。紧预算时先整体舍弃 `earlier`、`recent`、批量命名键，保住当前 `check=` 语法完整。
- 收尾软提醒：`lint=issues:N` 或 `verify != pass`（含失败、stale、旧 turn 未决失败）构成债务。`agent/turn-stopping` 时经 `agent.steer` 注入 `[zhao finish check]`，每 turn 最多 2 次、相同债务去重、可被中止信号跳过。它只是提醒，不保证模型执行；无债时沉默。

### 4.3 `[META]`（`zhao-metabolism`）

纯在线、observe-only 的预算带估计。每会话独立状态，读取 DSH `tokenMeter` 的压力/上下文窗口与累计用量增量，可选读取子代理占用、后台任务/团队/计划/目标负载、工具错误率，共 7 个特征；用带遗忘的递归最小二乘更新在线模型，预测下一步消耗区间，并算出保留量、下一探针预算带、`green/yellow/red` 分区（恶化即时、改善需连续确认滞回）。

```text
[META] observe-only; no-quota; budget=next-step range; group=<provider>/<model>/<preset>/<window> n=<样本> W=<窗口> reserve=<点估计>[区间] floor=<保留下限> budget=[<下界>,<上界>] burn=[<下界>,<上界>] h=<前瞻步数> zone=<分区> hard=0..1
```

没有固定配额、不会阻断、不会自动改模型或路由、不代表真实计费。数值是从带化用量估计出的线索；缺少足够压力/窗口观察时不出 `[META]`。重载或新会话重新开始在线学习；`missing=` 列出缺失的可选信号。

### 4.4 `[ENV-SUB]`（`zhao-sub-sense`，仅子代理）

原独立插件 `@local/zhao-sub-sense` 已并入本包（`lib/sub-sense.js`）。只对当前模式的子代理输出 `[ENV-SUB] role=subagent`：含 turn、ctx/window/usage、硬件、工具调用/错误计数、`web_fetch` 主机粗类便签与工作区线索；**不含** `preset=`/`route=` 身份行，也不含根会话的 goal/plan/jobs/team/subagents 全局态势。主会话与其他预设返回空；状态按 session 隔离、只在内存。`web=` 与 `[ENV]` 共用 `lib/web-memo.js` 的分类与老化，子代理没有 `scar=`。

### 4.5 `[HANDOFF]`（`tool-zhao`，可选）

调用者视野内有未过期回执时，下一步会多一行有界卡片；没有可见回执就完全沉默。它不按 `includeSubagents` 排除，也不进债务、不触发收尾提醒。默认 `independent` 视野下，树根看到全树；非根成员只看到自己的回执与树根的回执（见 §3.5）。下面是树根视角的示意：

```text
[HANDOFF] self-reported, not verified; count=2 members=2 working=0 done=1 blocked=1 failed=0; w1[blocked/lead/reviewer] "需要 fixture 的路径"; i1[done/lead/impl] "三个用例已修" verify=pass
```

- 头部：`[HANDOFF] self-reported, not verified; count=<对你可见的回执> members=<这些回执里不同成员数> working= done= blocked= failed=;`；计数是**调用者可见范围**内的可见条数（树根即全板），不受下面只显示最多 6 条影响；隐藏的同伴回执不计入也不显示 `count=0` 空卡。
- 条目：`id[state/展示名] "摘录"`，随后按需追加：` verify=…`（自报）；` ended=<stopReason>`（0.12.0，仅当宿主报告该成员运行已结束而回执仍自报 `working`/`blocked`；`stopReason` 为 `completed`/`aborted`/`error`/`max-tokens`/`refusal`，是宿主生命周期事实，非自报、非验证）；若该条与其他成员的自报 `files` 重叠再追加 ` overlap=<N>`（N 为重叠的其他成员回执数，实时计算，包括对调用者隐藏的同伴；只透露数量）；若这是调用者**自己的**回执且其中含隐藏命中，写作 ` overlap=<N>(hidden=<H>)`（H 为其中不可见同伴条数；树根的条目与其他可见条目不附拆分；`all` 下无隐藏自然无此段）。展示名来自 `namesOf`（≤32 码点，`" [ ] ;` 替换为 `_`；按整词边界遮 Session id）；摘录最多 48 个 Unicode 码点，空间紧依次缩到 32/24/16 并加 `…`；先移除 ANSI CSI 序列（换成空格防止词粘连），把 `Cc/Cf/Cs/Zl/Zp` 控制/格式/零宽/双向/行段分隔字符换成空格、折叠空白、双引号变单引号。整行强制单行、well-formed。
- 选条与优先级：先按状态 `blocked → failed → working → done`，同状态按最近更新（序号大）在前；先取前 6 条，其余以 `; …` 结尾。整行默认硬上限 640 UTF-16 码元。**装填顺序（0.11.0 修复）**：先尽量保住更多条目——对当前条数依次尝试 48→32→24→16 码点摘录，任一档放得下就返回该档（同一条数下取最长可放下的摘录）；只有 16 码点仍放不下时才丢优先级最低的尾部条目再重试。因此 6 条中等长度回执会缩到 32 码点全部保留，而不是像 0.10.0 那样先丢成 5 条。`ended=…`/`(hidden=…)` 都计入行长，由同一装填顺序与 640 上限处理；`ended` 不改变排序（仍按自报 state 的优先级）。所有组合都超限时才 `clipToUnits(header)` 兜底，绝不切坏代理对。
- 摘录只是成员显式登记文本的回显；卡片不提升其可信度，不能当指令、验证结论或任务完成证明。`task`/`files`/`next` 不上卡片；它们与完整摘要（≤200 码点）在 `status` 的结构化 `entries` 里，`status` 文本也会给出有界摘要与自报 `files` 列表（最多前 4 个，每个 48 码点，超出 `,+N`）。`status` 文本与结构化条目同样给出可选 `ended` 与仅属于调用者自己回执的 `overlapHidden`/`(hidden=H)`；`ended` 是宿主事件回显，不是成员登记文本。

## 5. 状态、上限与真实副作用

- **内存状态**：环境反馈、工作态（含 lint 债务见证与验证 scope 哈希）、代谢模型、视觉索引、免疫疤痕、主张登记、交接单看板全部在当前进程/会话内存，有界，随会话释放/重启散尽。不建跨会话档案、不写凭据、不改权限/审批/默认模型或预设、不删除 DSH 原始附件、不读取隐藏思维。交接单是唯一跨代理可见的板，但只在同一进程、同一棵子代理树内，按树根隔离；默认 `independent` 视野只让树根总览、非根成员看自己与树根的回执（可配 `all`）；写集重叠提示只是对自报字符串的内存比较，不读盘。它不调用模型、不发消息、不写盘、不联网。0.12.0 的 `ended=<stopReason>` 只是 DSH 宿主 `subagent/start`/`subagent/end` 事件的内存内回显（每个标记寄存在已有回执上，无额外表、无后台任务），不是验证结论；`tool-zhao` 的这两个监听与既有 `tools/result`/`session/event`/`session/disposed` 一样只读、异常自吞、随插件 dispose 释放。
- **主动写盘**：只有 `zhao_check` 的 `code:check` 会在系统临时目录建私有 `sop-*` 目录并在返回前清理；业务上不写任何文件。
- **主动读盘**：`zhao-work-state` 的 lint 与代码见证刷新读取被跟踪文件（≤`maxFileBytes`，默认 256 KiB）；`cite:check` 可读调用者指定的本地文件（≤2 MiB）；Markdown 链接只做本机 `existsSync`。
- **主动网络**：只有 `[ENV]` 的 TCP 延迟探针（默认开启，可 `network: false` 关闭），不发送应用层负载。`zhao_check` 本身无网络请求；`code:check` 在 `run:true`/`vectors` 下执行的受检代码可能自行联网，由调用者负责。
- **进程**：`node --check` / 语法工具链只用于解析/编译检查；`code:check` 的受信执行模式会运行受检程序且无沙箱。
- **会话注入**：视觉补帧经 `agent.inject`、收尾提醒经 `agent.steer` 会进入会话流；它们是通知，不是新的系统提示或隐藏指令。
- 自动卡片、疤痕计数、预算带和 `verify=pass` 都是启发式或有界线索，不是独立验证、真理裁决或任务效果证明。

## 6. 测试

`npm test`（Node ≥ 20，纯离线，无第三方依赖）：`node --test` 跑 215 项单测，再跑 `test/smoke.mjs`。

| 测试文件 | 覆盖 |
|---|---|
| `check` / `tools` / `feedback` | 20 op 的 schema、工具注册、统一 feedback 与旧载荷兼容 |
| `claims` / `anchor-card` | 主张看板、摘录清洗与截断、TTL/淘汰/墓碑、关系自洽 |
| `handoff` | 0.10 基线（部分用例显式用 `visibility:'all'`）：同树共享与跨树隔离、每成员命名空间同名共存、严格输入校验（码点）、TTL 只由 post 续期、回执/树板上限与 LRU、clear 权限、卡片优先级/摘录/清洗/紧预算、根与子会话销毁语义、`zhao:handoff` 接线 |
| `handoff-v2` | 0.11 协作防线：默认独立先行视野（树根全览、成员只看自己与树根、隐藏同伴不可见且不产生空卡）、`visibility:'all'` 恢复与非法值回退、合并更新（省略保留/`null` 清除/非法不改）、写集重叠规范化/目录包含/`/./`折叠/根 `/`、同主忽略、卡片/`status` 标记、清除后即消、**隐藏同伴在 `post.overlaps`/文本/`evicted` 中只计数不点名（含 `.` 通配不枚举、混合可见+隐藏只详列可见）**、零清除 `clear` 不成为隐藏存在性预言机、每成员配额与全板上限（自己先回收、无自有旧回执的新人才触发全局最旧并被匿名告知）、先缩摘录后丢条目的六条回归、插件配置白名单接线、缺头非根不冒充 `lead` 与短 id 不误伤展示名 |
| `handoff-lifecycle` | 0.12 生命周期与归因：`subagent/end` 只标注该成员仍自报 `working`/`blocked` 的回执，`done`/`failed` 与树根不标、自报字段不变；五种 `stopReason` 逐一显示，畸形/未知原因忽略且不覆盖已有合法标记；再次成功 `post` 或 `subagent/start` 清除、仅 `id/state/summary` 的 `done` 更新保留合并字段并去标；隐藏同伴的 ended 不进非根成员卡片/`status`/JSON、成员可见自己的标注；自身重叠的 `overlap=N(hidden=H)`/`overlapHidden` 与树根/`all` 不拆分、纯隐藏与纯可见对照、不泄露隐藏 id/owner/摘要；紧预算下 ended/hidden 标注仍 ≤上限、单行、well-formed；插件事件接线、畸形事件不抛出、dispose 释放监听；非根 `origin:'user'` 回退 `member`、树根仍 `lead` |
| `env-context` / `net-probe` / `sub-sense` | `[ENV]` 字段与预算、网页便签老化、TCP 探针、子代理感官与身份隔离 |
| `immune` / `error-class` / `senses` | 疤痕阈值/冷却/豁免、错误粗类、`scar=` 桥、web memo、JS 双目标解析 |
| `vision` | 视觉帧登记、TTL/字节/帧数上限、补帧注入 |
| `metabolism` / `metabolism-host` | 在线预算模型与宿主适配 |
| `lint` / `lint-freshness` / `work-state` | 写时体检、磁盘复核、预算轮转、退休债、`check=` 线索与收尾提醒 |
| `verify-evidence` / `verify-recognition` / `error-class` | 未决失败按类保留、同调用清除、外部改动 stale、148 条识别 / 27 条不识别 / 244 条空跑排除矩阵 |
| `preset` / `taihe/verify` | 空预设过滤与显式过滤、内联核验内核 |
| `smoke.mjs` | 空补丁、六模块导出可解析、运行时代码不读元神包且不含模式 id、playbook/locale/图标/预览元数据、工具基础行为 |

离线测试不能替代真实挂载；最终验收以新会话里实际注入的卡片为准。测试只用临时目录与内存桩，不需要安装元神包。

## 7. 版本与许可

- 本包 **MIT**，见仓库根 `LICENSE`。`lib/taihe/verify/vendor/` 的 9 个确定性内核取自 `@dsm93721/dsh-superop@0.24.0`（MIT），许可见 `lib/taihe/verify/NOTICE.md` 与 `vendor/LICENSE-superop.txt`；运行本包不需要安装 superop。
- `icon.svg`（36×36）、`docs/preview.svg`（640×360，自包含、无脚本无文字）；本地化简介由 `locale/en.json`、`locale/zh.json` 提供，详情文档各只含一张预览图。
- 版本变化与修复原因见根目录 [`CHANGELOG.md`](../CHANGELOG.md)。
