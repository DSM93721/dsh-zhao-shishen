# 照 · 识神 DETAIL（v0.19.0）

公开仓库：<https://github.com/DSM93721/dsh-zhao-shishen>（MIT）。姊妹主包（元神）：<https://github.com/DSM93721/dsh-zhao-agent>。

这份文档写给想改它或审它的人：模块怎么装进去、每个卡片字段什么意思、状态放在哪、有哪些真实副作用。只想弄明白“它是什么、能帮什么”的读者看根目录 [`README.md`](../README.md) 就够了；模型现场用的字段字典在 [`skills/zhao-playbook/SKILL.md`](../skills/zhao-playbook/SKILL.md)。

## 1. 定位

- `@dsm93721/dsh-zhao-shishen@0.19.0` 是**元神模式里的工具与自动感知插件包**，不是独立预设，也不是另一个人格。
- “元神”模式（id `zhao-yuanshen`）由 `@dsm93721/dsh-zhao-agent` 声明；它只在自己的预设里用一行零配置挂载本包唯一对外入口 `@dsm93721/dsh-zhao-shishen`。识神根入口（`lib/root.js`）在内部装配六个器官 + 自己注册一份操作手册，所有默认参数、卡片、免疫规则和技能登记都归识神自己；元神不点名器官、不传配置、不扫描技能目录。
- `cordis.patch.yml` 是**空补丁**（`[]`）：本包不声明预设、不注册任何 Profile 全局行、不自行激活。只安装识神不会自动出现任何模式；必须由某个预设（当前是「元神」）挂载根入口，器官才在该预设作用域内生效。
- 运行时**不读取**元神包（`yuanshen.json`、`persona.md` 或任何契约哈希），不做身份校验，也不导出 `./identity`；根入口和六个内部器官的注册前都没有身份闸门。元神身份只属于元神包自己。对外 `exports` 只有根入口和 locale/icon/package.json 资产；旧六个子路径与 `./playbook` 不再是公开导出。
- 各器官默认 `presets: []`，根入口不额外传 id，表示“跟随我被装配进去的那个模式”；模块自身仍保留显式非空 `presets` 的过滤能力。识神运行时不含也不硬编码任何模式 id；`zhao-yuanshen` 只出现在元神包的预设声明里。

## 2. 模块与装配

```text
preset zhao-yuanshen（元神模式，声明于 @dsm93721/dsh-zhao-agent）
├── persona（静态本体文；动态上下文 includeRuntimeContext: true）
├── DSH 原生能力
└── @dsm93721/dsh-zhao-shishen（一行、零配置；唯一公开入口 lib/root.js）
    ├── 内部装配 lib/index.js           zhao_check / zhao_watch / zhao_mirror / zhao_claims / zhao_handoff（+ 可选 [ANCHOR]、[HANDOFF]）
    ├── 内部装配 lib/env-context.js     [ENV]
    ├── 内部装配 lib/work-state.js      [WORK] / [ERR] / [DIAG] / [LINT] + 收尾软提醒
    ├── 内部装配 lib/metabolism-host.js [META]
    ├── 内部装配 lib/immune.js          重复失败阻断 + zhao_scar
    ├── 内部装配 lib/sub-sense.js       [ENV-SUB]（仅子代理）
    ├── 共用 lib/sense-text.js          根 [ENV] 与子代理感官的只读 scar=/loop= 格式器
    └── 自己注册 skills/zhao-playbook/SKILL.md → DSH skills.register（预设层 runtime skill）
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

这些 provider 与 hook 只挂在根入口所在的预设作用域里，因此反馈不会泄漏到其他预设；根入口在 `apply` 内逐个启动器官并收集 disposer，一个器官启动失败只记录 warning，不夺走其余器官。`required: true` 的上下文提供者不会被 persona 的静态提示开关或 `includeRuntimeContext` 静默压掉。

### 子代理分层

| 模块 | 识神根入口拥有的默认 `includeSubagents` | 效果 |
|---|---|---|
| `zhao-env-context` | `false` | 只服务根会话；子代理的 `[ENV-SUB]` 由 `zhao-sub-sense` 输出 |
| `tool-zhao` 的视觉记忆 | `false` | 只为根会话登记视觉帧 |
| `zhao-immune` | `'perception'`（0.19.0 起） | 子代理只被只读观察：命中计入失败只写内容无关行为账本，产出自己的 `loop=`；不建疤痕桶、不武装、永不拦截，`[ENV-SUB]` 默认没有 `scar=` |
| `zhao-work-state` | `'perception'` | 子代理有各自会话的 `[WORK]/[ERR]/[DIAG]/[LINT]`，不触发根会话式收尾提醒 |
| `zhao-metabolism` | `'perception'` | 子代理有各自会话的 `[META]`，不继承主会话学习状态 |
| `zhao-sub-sense` | 仅子代理 | 只对子代理输出 `[ENV-SUB] role=subagent`，主会话返回空 |

`'perception'` 是“能力覆盖、身份不覆盖”；`true` 才是完整共享（含预设身份行与免疫），元神模式不使用该档。0.19.0 起元神模式给 `zhao-immune` 选用只读的 `'perception'`：它只在 `tools/result` 观察子代理并按会话记录行为事件，不创建任何疤痕、不参与 `tools/pre-execute` 拦截；`[ENV-SUB]` 可有该子代理自己的 `loop=`，但没有 `scar=`，`zhao_scar status/forgive` 对它仍报 `tracked:false`。`includeSubagents:false` 完全不观察子代理；独立加载 `zhao-immune` 模块默认仍是 `false`；`true` 维持完整可武装/可拦截语义（此时 `[ENV-SUB]` 也可有 `scar=blocked:<tool>(Ns)`）。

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

### 3.6 `zhao_scar` 与 `zhao-immune` —— 重复失败的窄刹车与只读停滞便签

`zhao-immune` 只观察当前预设（装配范围）内被跟踪的工具结果与 `pwsh`/`bash` 的前台结构化退出状态；`zhao_scar` 自身等被免疫忽略的工具不进入观察。**失败信号（0.14.0 起）**：

- DSH 标记 `isError === true` 的工具错误计入；取消、审批拒绝、结构化控制码（如 `APPROVAL_REJECTED`、`SANDBOX_UNAVAILABLE`、`SANDBOX_PREPARATION_FAILED`、`SANDBOX_INVALID_TEMP_ROOT`、`SANDBOX_ESCALATION_REJECTED`/`CANCELLED`/`UNAVAILABLE`、`ZHAO_SCAR_BLOCKED`）不计；`UNKNOWN_TOOL`、`HOST_UNAVAILABLE` 这类可纠正错误照常计；软失败（`ok:false` 但未标 `isError`）按成功清签名，不计失败。
- 对 `pwsh`/`bash`，若最终结果带结构化前台外壳（`value.kind === 'foreground'`，或无 `kind` 但带 `exitCode` 的等价对象）：`aborted:true`、`stopped` 非空、`value.sandbox.denied === true`、`value.sandbox.runnerFailed === true` 都算控制结果，不武装也不清除。否则 `timedOut:true` 记 `TIMEOUT`；`signal` 非空优先记 `SIGNAL_<名>`（净化并截到 24 字符，优先于数字退出码）；`exitCode === 0` 且无信号记成功；非零整数记 `EXIT_n`；`exitCode` 为 `null` 且无信号记 `NO_EXIT`。`kind:'background'`/`'promoted'`、未知或畸形外壳、`value` 为纯字符串（持久终端只返回渲染文本）算未完成，不武装也不清除。只有正常前台退出 0 才清该签名。
- 结构化失败的 `errorCode` 只由上述封闭码生成，`errorMessage` 留空；stdout/stderr 文本既不读取也不保存，不进入 `status`、`[ENV]` 或拒绝原因。`status` 与拒绝原因仍会按旧逻辑显示截断的错误码/错误消息片段；`[ENV] scar=` 摘要不含这些字段。

**两层签名精度（0.13.0）**

- 普通工具与不合格的壳命令仍按**同一工具名 + 完全相同的规范化参数**（键排序 JSON）精确匹配；原始参数序列化超过 32 KiB 一律不指纹（包括合格壳命令）。
- `pwsh`/`bash` 只在原始参数不超限、`arguments.command` 为字符串且通过小型扫描器保守归一（`normalizeShellCommand`）时改用**壳命令族签名**：只在可判定的语法子集内折叠 **ASCII 引号外、未转义**的水平空格/制表符并去掉首尾空白；DSH 中仅作界面说明的 `arguments.description` 从族签名中移除。`command` 的任何实际变化、引号内或转义空白、多行脚本/heredoc、`--%`、`${…}`、bash extglob、PowerShell 弯引号、紧贴裸词/命令名或位于反引号转义分隔符后的 `<#`、双引号内嵌套替换、`workdir`、`timeoutMs`、`run_in_background`、权限/沙箱相关参数与工具名差异仍是不同签名或回退精确签名。它不是完整 shell 解析器，不确定时宁可分开。
- 同一签名失败达到阈值（默认 2）后，下一次匹配任一写法在 `tools/pre-execute` 分发前被拒绝，返回 `ZHAO_SCAR_BLOCKED`；`forgive id` 豁免整个签名族。默认封禁冷却 120 秒、疤痕 TTL 1 小时、每会话最多 64 条，只在进程内。`status` 的普通条目带整数 `forms`（同一签名见过几种原始写法，饱和下界最多 8 种，不含命令/描述/哈希）。

**清除与陈旧失效（0.14.0 / 0.15.0）**

- 任一写法正常成功清除整条签名记录。观察到成功的内置工作区修改（`write`/`edit`/`apply_patch`，或 `str_replace_editor` 的 `create`/`str_replace`/`insert`；`view` 只读与只写 Office 私有输出库的 `document_*` 不算；取消或没有任何 `completed` 操作的提交不算）时，先清除本次调用自己的同参 exact 疤痕，再使当前会话全部 `pwsh`/`bash` 疤痕失效（族与精确都算，超大 `apply_patch` 也触发）；非 shell 保留，按会话隔离。
- 成功的 shell 写命令同样可使旧 shell 疤痕失效：一次 `pwsh`/`bash` 得到结构化正常成功（前台退出 0、无信号、未超时、非 aborted/stopped、非沙箱拒绝/运行器失败），且 `command` **开头命令词**命中固定词表——文件命令（`Set-Content`/`Out-File`/`Remove-Item`/`rm`/`cp`/`mkdir`/`tee` 等及别名、POSIX 文件命令）、`git` 的工作区子命令（`apply`/`checkout`/`switch`/`restore`/`reset`/`merge`/`rebase`/`stash`/`clean` 等）、`npm`/`pnpm`/`yarn`/`pip`/`cargo`/`dotnet`/`apt` 等安装/卸载/更新/清理类子命令。只看开头词（子命令型程序跳过选项后的第一个非选项词），并检查首个简单命令内至多 24 个词，遇只读/预览标记（`--dry-run`/`--check`/`--list`/`--stat`/`--version`/`-WhatIf`、`git`/`rsync` 含 `n` 的短开关、`tar -t…`、`unzip -l/-t`、`zip -s…`、`apt -s`、`git stash list/show`）即否决、退回上一规则。
- 该判定**只可能多清 shell 疤痕，不会多拦**，也不会清非 shell。已知欠覆盖：重定向写文件、`sed -i`、`cargo fmt`/`gofmt -w`/`prettier --write` 等格式化器、解释器 `-e`/`-c`、构建生成器、`sudo`/环境变量前缀、`xargs`、`/bin/rm`、`cd x; rm y`、多行脚本与持久终端不触发；带取值选项的词法误读可能把未实际改动的成功命令当作修改。它不验证工作区真的变好。

**行为停滞便签（0.16.0 / 0.16.1 / 0.17.0 / 0.19.0，只读）**

- 免疫另记一份**内容无关**的近期失败事件（时间戳 + 签名键，每会话至多 16 条，只看最近 10 分钟）。同一会话至少 4 次计入失败、来自至少 3 种不同签名、且期间没有成功的内置写或词表内 shell 写时，`[ENV]` 才可能出现 `loop=stall(fails=N,distinct=M,span=Km)`。只含三个整数，不含工具名、命令、参数、错误码或正文；不创建/延长/清除疤痕，不改变放行或拦截，不新增工具或 op。根 `[ENV]` 的 `loop=` 受 `feedback` 与 `optionalBudget` 约束；0.16.0–0.18.0 默认档下子代理不显示，0.19.0 起子代理在默认只读档下显示在自己的 `[ENV-SUB]`（见下与 §4.4）。阈值是工程判断，预期失败的诊断命令也会触发。
- 成功的内置写或词表内 shell 写清空全部事件；同签名成功只删除该键事件；普通成功、取消或只读 `view`、控制、未完成、无键结果不删事件。`forgive all` 清空全部事件，`forgive id/tool` 清当前疤痕桶内对应键的事件；若自定义更短 TTL/更小上限使疤痕先消失，`forgive` 文案会提示仍有行为历史。
- `zhao-immune.behaviorCue`（布尔，默认 `true`；非布尔在加载时抛 `TypeError`）设为 `false` 时只隐藏便签：摘要返回 `undefined`，事件仍记录，疤痕、失效、拦截与 `forgive` 计数全部不变；`map` 的“当前配置”行显示实际值。热重载时若较新的 `false` 实例发布中性空摘要，会暂时遮蔽旧 `true` provider 的整张摘要（旧 `scar=` 也暂不显示，旧实例仍在拦截）；旧实例注销后恢复，干净重载或单实例不出现。
- 0.17.0 起活动性闸门：每条会话记录多一个 `settled` 布尔。每次计入失败置回 `false` 并追加事件；`observeToolResultInner` 确认会话被跟踪后先把已有记录置为 `true` 再走原分支。因此任何其它被跟踪结果（普通/软成功、取消、只读 `view`、控制、未完成、无键）先让便签静默但不删旧事件；下一次计入失败若窗口内仍满足阈值立即重新显示，旧事件过期或被同签名成功删到阈值以下则不亮。`behaviorCue:false` 永不显示；`forgive` 残留提示继续按原始算术判断，便签静默时仍可能披露“行为停滞便签的历史仍有残留”。这是显示层节流，不判定进展是否真实。被免疫忽略的工具不改变闸门。
- **0.19.0 子代理只读档**：根入口 `ORGAN_DEFAULTS.immune` 默认 `{includeSubagents:'perception'}`。`trackedSession(..., {forObservation:true})` 仅对 `tools/result` 观察路径放行只读子代理；`observeToolResultInner` 分类为计入失败后，在创建疤痕桶之前调用 `recordBehaviorFailure` 并返回 `{kind:'recorded',key,perceptionOnly:true}`。它只读已有 `state.sessions.get(session)` 取 `previous`，因此只读子代理连空疤痕 Map 都不分配；不写 `bucket.set`、不设 `blockedUntil`、`inspectScars`/`scarSenseSummary.entries` 为空、`checkBeforeTool` 与 `zhao_scar` 永不把它当疤痕跟踪。活动性闸门、同签名恢复、成功内置写/词表内 shell 写清空、`behaviorCue:false` 均按会话独立沿用。`zhao_scar map` 的“当前配置”行末尾追加 `includeSubagents=...`，`behaviorCue=... presets=...` 旧前缀顺序保留。
- **0.19.0 已知取舍**：默认档的只读子代理没有可 `forgive` 的疤痕账本，其行为历史靠成功写或窗口到期清空。若热重载时旧实例为显式 `includeSubagents:true` 且未注销、新 `'perception'` 实例尚未为该子代理记录任何失败，按会话桥仍可能短暂返回旧实例的 `scar=` 并由旧实例拦截；新实例首条 `recorded` 后以其摘要遮蔽，旧实例注销后清理。干净重载或单实例不出现。`published` 强 Map 按会话持有桥 disposer，依赖宿主 `session/disposed` 与插件 `dispose`；未做长跑堆结论。`immune:{includeSubagents:undefined}` 会覆盖根默认并归一成 `false`（`map` 如实显示），JSON 无法表达 `undefined`。

**工具、豁免与只读摘要**

- `zhao_scar{op: "map"|"status"|"forgive"}` 用来查看说明、列出活跃疤痕或豁免。`forgive` 的 `args` 只能指定 `all`、`id`、`tool` 之一；`reason` 仅回显、不持久化。被拦时先检查条件或显式豁免，不要换个名字绕过。
- 0.5.0 起 `[ENV]` 出现只读便签 `scar=`：只有疤痕达到阈值或当前正处于封禁期才显示，例如 `scar=blocked:read(87s)`、`scar=struck:zhao_check`，多条如 `scar=2[blocked:bash(87s),struck:read,+1]`，整行 ≤96 字符。只含数量、工具名、是否会被拦、剩余秒数；不含参数、参数哈希、错误码或报错原文。它只是提前告知，不自动豁免或额外阻断。
- 它是窄反射，不是根因判断、命令语义验证或安全边界；没有联网信誉、命令内容扫描、默认拒绝策略或审批引擎。没有真实模型对照数据证明它减少重试或提升成功率。

## 4. 自动卡片

### 4.1 `[ENV]`（`zhao-env-context`）

每步模型请求前组装的有界 `key=value` 摘要，默认上限 480 字符；输出默认可含多行（首行核心、可选传感器行、`note`）。

```text
[ENV] preset=<preset> route=<provider>/<model> turn=<n> ctx=<下限>-<上限>% window=<桶> usage=in<桶>/out<桶> hw=<cpu/ram 粗粒度> net=<状态> rtt=<ms>ms jitter=<ms>ms
fb=cur:toolErr=<n>(last=<tool>) web=<host>:<粗类>
note=host-injected; tokenMeter est/last (banded); not billing; omitted=unknown
```

- 核心字段：预设、路由、轮次、上下文压力带、累计用量桶（非精确用量）、粗粒度逻辑 CPU 线程数与总内存（不输出 CPU 型号/主机名/OS/空闲内存）、低频网络状态与延迟/抖动。`tokenMeter` 是估计/最后一次的带化值，不是真实计费；`omitted=unknown` 表示没出现或没选入的字段，不应假装看见；已知但被预算跳过的非空信号会以 `evicted=<keys>` 或计数说明。
- 可选传感器按效用预算选入：上一步/本轮工具错误计数 `fb=cur/prev:toolErr=N(last=tool)`（取消、审批、免疫拦截不计）、计划模式、后台任务、目标阶段与目标文本片段（≤36 字符）、工作区变更计数与少量路径、团队任务计数、子代理占用、`web=` 主机便签、`scar=` 便签、只读 `loop=stall(fails=N,distinct=M,span=Km)` 行为停滞便签（仅主会话；只有同一会话 10 分钟内至少 4 次计入失败、来自至少 3 种签名且无成功写入时存在，并只在最近一次被跟踪结果仍是计入失败后显示；不含工具名、命令、参数或输出正文）、`[ENV]` 网络行。
- `web=<host>:<粗类>`：观察 `web_fetch` 的调用与结果，在会话内存保留最多 8 个主机、只存规范化 hostname / 粗类 / 最后观察时间 / 连续计数，不存 URL path、query、页面内容或凭据。粗类为 `ok/err/timeout/403/429/login/404`；`ok` 只表示最近一次抓取没报错，并在最后一次成功后约 5 分钟自动收敛消失；失败类保留 30 分钟。`web_search` 不进入该便签。
- **真实网络副作用**：默认 `network: true` 时模块加载即启动后台 TCP 探针，`unref` 定时器每 60 秒刷新一次：向 `api.deepseek.com:443` 串行做 3 次 TCP 连接测量（间隔 120ms、单次超时 800ms），建立后立即销毁，不发应用层负载、不做 TLS 握手、不代表模型 API 健康、不会切路由，只产出 `net=ok|jittery|slow|down`。可在预设配置里设 `network: false` 或调整 `networkHost/networkPort/networkSamples/networkTimeoutMs/networkGapMs/networkRefreshMs`。
- 只读 DSH 当前会话可见的服务状态，不读取隐藏思维。状态会话内保存在 `WeakMap`，有界。

### 4.2 `[WORK]` / `[ERR]` / `[DIAG]` / `[LINT]`（`zhao-work-state`）

观察已完成的工具结果，为写入型会话提供恢复卡。会话内 LRU：最多 32 个会话；每会话最近 8 个文件的可见窗口（另有最多 64 条滚出窗口但带债/未确认的 `retired` 记录）；单文件读取上限 `maxFileBytes`（默认 256 KiB）；`[WORK]` 默认 ≤640 字符、`maxChars` 可配。

**观察什么**

- 成功完成的 `write` / `edit` / `apply_patch`（忽略远程 host 写入与失败写入）；`apply_patch` 的 `*** Move to:` 同时移除源路径并计入一次代码变更（源是代码文件时）。
- 前台 `pwsh` / `bash` 命令结果：只观察，不执行任何命令、不写业务文件。后台任务、取消、审批拒绝不产生验证记录。

**`verify=` 验证证据**

- **两类识别入口（0.18.0）**：旧字面识别 `extractVerifyCommand(exec)` 在常规输入上仍只认命令**最后一个顶层段**的字面 runner 形态，`npm test || true`、`npm test | tail`、`npm test; echo ok`、后台 `&` 都不算通过；注释、here-doc、PowerShell here-string 里的文字不当命令；区分 pwsh 反引号与 bash 反斜杠转义；`2>&1` 等重定向不算后台分隔符。新导出 `extractStructuredVerifyCommand(exec)` 先走收紧后的旧层，失败且工具恰为 `pwsh`、非后台时再走下面的末端管道层。
- 识别表是结构化的 `{label, runner, regex}`，只匹配形式，不解析测试框架输出。`label` 属于固定五类：`test / typecheck / lint / build / check`；`runner` 是闭集小写短词（如 npm、pytest、tsc、eslint、go、cargo…），只来自表内常量或受控捕获。
- 覆盖面（0.9.0）：npx/pnpm/yarn/bun 的包装与 `exec/dlx`、`node --test`、vitest/jest/mocha/ava/playwright/cypress、pytest/unittest/tox/nox/hatch、rspec/rake/phpunit/artisan/mix、swift/flutter/zig/bazel/meson/ctest、go test、cargo test/check/clippy、dotnet/mvn/gradle 的 test/build、tsc/vue-tsc/svelte-check/pyright/mypy、eslint/oxlint/biome/ruff/golangci-lint/rubocop/stylelint/shellcheck/hadolint/yamllint/markdownlint 的检查模式，以及 `make`/`just` 的 test/check/lint/build 等。完整表在 `lib/work-state.js`，矩阵测试在 `test/verify-recognition.test.mjs`。
- **不算证据的**：只是改写文件的调用（`prettier --write`/无 `--check`、`black .`、`isort .`、`ruff format .`、`cargo fmt`、`go fmt`、`deno fmt`、`npm run format`）；空跑或列举（`go test -run '^$'`、`-skip` 全匹配、`go test -n`、`mvn -DskipTests`、`gradle test -x test`、`gradle -m`、`tox --notest/-l`、`nox -l`、`ctest -N`、`vitest list`、`pytest --collect-only/--setup-plan`、`mocha --dry-run`、`npm test -- --passWithNoTests`、`--watch`、`tsc --init` 等）。
- **未决失败按类保留**：每类最多留最新一条失败（总共最多 5 条），另存最近一次 pass（1 条）。任何未决失败都压过其他类的 pass；`[ERR]`/`[DIAG]` 永远取自最新的未决失败。多类失败按新到旧列在括号里，最多三个，其余 `,+N`，如 `verify=fail(lint,test)`。
- **只有同一条归一化调用再次通过，才清除该类的失败**：`scope` 是 `(shell 工具名, 解析后的有效工作目录, 整条命令折叠空白后的文本)` 拼接后的 SHA-256 全 64 位十六进制，只存内存、不显示、不落盘。换 shell 工具、换 `workdir`、前段 `cd` 或环境赋值、换 runner/参数/过滤选择器/路径，都不会误清；目录拼写的等价形式（尾分隔符、`.`、大小写、`C:\sub\..`）归一到同一 scope，根与 UNC 根保留分隔符。
- `prior:` 前缀只表示“决定当前状态的 pass 或最新未决失败来自旧 turn（观察到了 `turn/start`）”，不改变债务语义。
- `stale`：最近一次 pass 之后代码又变过。来源包括观察到文件工具写入/删除代码文件、`apply_patch Move` 的源是代码文件，以及**外部磁盘改动**——被跟踪的代码文件（`isCodeFile` 扩展名集合）另存一份独立于 lint 的文本见证 `watchHash`，每次刷新读盘发现哈希变化、首次缺失或复现各计一次，旧 `pass` 即变 `stale`。观察到被识别的验证命令结果时会先做一次有界只读刷新再快照，所以“先格式化后测试通过”不会误报 stale；非代码文档/数据（md/json/jsonl/html/css/vue/`package.json`）与未跟踪、超限、暂时不可读的文件不计。
- `verify=unknown` 表示有代码写入但尚无验证，或没有拿到可采信的识别证据（不等于没跑测试）。**`verify=pass(...)` 只说明被识别的那条命令退出码为 0，不证明用例充分、覆盖完整或任务正确。** 静态识别无法知道选择器是否真的匹配到用例（如 `go test -run TestDoesNotExist`、`pytest -k nope`、`tsc --init`），这类残余边界已在 `CHANGELOG.md` 与测试中披露；方向是保守——拿不准就不算证据，宁可少报通过、多留债。

**0.18.0 末端管道层（仅 `pwsh`，只扩证据识别）**

- **命令级守卫（新旧两层共同入口）**：任何位置出现 U+2018–U+201F 智能引号（即使在引号内或合法模式内）整条不认；引号/行注释之外的 `<#` 块注释使整条不认（合法块注释也保守漏识）；单引号外任意位置的 `$(` / `@(`、双引号内的 `$(`、引号外的任何圆括号一律拒绝；引号外遇到 `{` 时，仅当整个 `{...}` 严格匹配 `$_` 的属性链/零参方法链（如 `{ $_ }`、`{ $_.Line.Trim() }`）才作为不透明安全单元跳过，其余立即拒绝。单引号内一律字面量；双引号内的 `@{}` 等是字面量。原因是 PowerShell 会在 native 参数位求值子表达式与哈希字面量：`runner "$(exit 0)"`、`node --test fail.test.mjs @{x={exit 0}.Invoke()}` 等可能在 runner 启动前就退出 0 或抛错，不能记为 `pass(test)` 或 `fail(test)`。
- **前缀收紧（旧层同步）**：最后一段之前每段只允许前缀闭集、一个 runner 阶段或白名单消费过滤器。前缀闭集只含环境赋值（单引号字面量、不含 `$`/反引号的双引号字面量、纯数字）、`Set-Location`/`cd`/`Push-Location` 的字面量路径、`node --version`/`-v`；旧层额外保留无害的 `echo`/`Write-Output` 字面量词前缀（无引号、`$`、括号、开关、重定向）。`exit 0;`、`throw ...;`、条件块、`cd x -ErrorAction Stop;`、`&&`/`||` 条件前缀一律不认；`echo ok | npm test` 等旧兼容形态仍认。
- **管道形状**：整条命令必须以一个 `|` 管道**结尾**；末端单管道里，被选中的 runner 必须是**第一个 stage，且是整个管道里唯一可识别的 runner**（前面有其它 stage 或出现多个 runner 一律不认；bash 的任何管道不认——会掩盖 runner 退出码）。前缀不放宽到新层。runner 之后每一级都必须落在封闭白名单（cmdlet 名大小写不敏感，只认规范全名、不认别名）：

| 允许的末段过滤器 | 精确形态 |
|---|---|
| `Select-Object` | 仅 `-Last N`，`N ∈ [1, 2147483647]` |
| `Select-String` | 只允许 `-Pattern <引号非空字面量>`（单引号可 `''`，双引号内不得有 `$(`）与可选 `-Context <a>,<b>`（`a,b ∈ [0, 1000]`，顺序任意、各至多一次）；不是 Int32 上限 |
| `Out-String` | 只允许空、`-Stream`、`-NoNewline`、`-Width N`（`N ∈ [2, 2147483647]`）、`-Stream -Width N`、`-NoNewline -Width N`（顺序可换）；拒绝 `-Stream -NoNewline` 同用、重复开关、`-Width 1`、溢出 |
| `ForEach-Object` / `Where-Object` | 仅 `{ $_ }`、`{ $_.Prop }`、`{ $_.Method() }` 或纯属性/无参方法链；带参数、运算符、赋值、多条语句、`break` 等不认 |

- **拒绝表（节选）**：`Select-Object -First/-Index/-Skip/-Property` 等提前截断或改变输出的形态（实测 `-First` 可能让失败 runner 的管道退出 0）；任何尾随语句（`; echo done`、`; "exit=$LASTEXITCODE"`、显式 `; exit $LASTEXITCODE`）；赋值捕获（`$out = runner ...`）；`&&`/`||`/`&` 条件或后台前缀；here-doc / PowerShell here-string；畸形管道；白名单外的 `Tee-Object`、`Out-File`、`tail`、`findstr` 等；其它 `Select-String`/`Out-String` 参数与缩写。合法但不在闭集内的写法有意漏识。
- **结构化退出码前置**：只有结果带结构化前台退出码（`value.kind === 'foreground'`，或旧式带有限 `exitCode` 的等价对象）才记证据；纯文本、旧式 `{ok:true}`、后台、控制结果忽略或按既有规则处理；前台超时或非零仍记 `verify=fail(...)`。不读输出正文判分。记录的 `scope` 是整条规范化命令的会话内 SHA-256（不同过滤器是不同 scope），同一失败仍只由同一条归一化调用通过来清除；`stale` / `prior` / 跨轮 / 失败证据 / 预算、`[ERR]` / `[DIAG]` 生成规则不变，不新增工具、op、配置键、依赖、持久化、拦截或联网。
- **已知残余（低）**：`cd` 目标不存在且默认 `-ErrorAction Continue` 时可能在旧工作目录继续执行、退出 0 而记 `pass(test)`；动态子表达式、`--%`、here-string 等保守漏识；畸形语法可能归因为 `fail(test)`，但命令确实非零退出、runner 未运行；白名单中不存在的零参方法只写 stderr、退出码仍可能为 0 而记 `pass(test)`；对性能余量敏感的长命令可能触及预算。`verify=pass` 永不证明用例充分或任务正确。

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

原独立插件 `@local/zhao-sub-sense` 已并入本包（`lib/sub-sense.js`）。只对当前模式的子代理输出 `[ENV-SUB] role=subagent`：含 turn、ctx/window/usage、硬件、工具调用/错误计数、`web_fetch` 主机粗类便签与工作区线索；**不含** `preset=`/`route=` 身份行，也不含根会话的 goal/plan/jobs/team/subagents 全局态势。主会话与其他预设返回空；状态按 session 隔离、只在内存。`web=` 与 `[ENV]` 共用 `lib/web-memo.js` 的分类与老化。

0.19.0 起，`buildText` 在 `fb=` 之后、`web=` 之前用独立 `try/catch` 读取该 session 的只读桥 `readScarSense(session)`，并用 `lib/sense-text.js` 的共享格式器追加感官行：先 `scar=` 后 `loop=`。默认根预设的 `'perception'` 只产生该子代理自己的 `loop=stall(...)`，没有 `scar=`；`includeSubagents:true` 的完整档可同时显示 `scar=blocked:<tool>(Ns)`。子代理路径固定 `SENSE_RENDER_CONFIG={sensors:['feedback']}`、不受根 `[ENV]` 的 `optionalBudget` 裁剪，只受 `immune.behaviorCue:false` 与 `sub-sense.maxChars` 约束。提供者缺失、抛错或返回恶意 getter/Proxy 时只丢感官行，不破坏卡片其它字段。根 `[ENV]` 的 `renderScarLine`/`renderLoopLine`/`safeSignalText`/`MAX_LOOP_LINE` 原样迁入 `lib/sense-text.js`，根渲染与 0.18.0 字节一致。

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

- **内存状态**：环境反馈、工作态（含 lint 债务见证与验证 scope 哈希）、代谢模型、视觉索引、免疫疤痕与行为事件账本（每会话至多 16 条事件 + 一个 `settled` 布尔；另有不单独上卡片的派生摘要）、主张登记、交接单看板全部在当前进程/会话内存，有界，随会话释放/重启散尽。不建跨会话档案、不写凭据、不改权限/审批/默认模型或预设、不删除 DSH 原始附件、不读取隐藏思维。交接单是唯一跨代理可见的板，但只在同一进程、同一棵子代理树内，按树根隔离；默认 `independent` 视野只让树根总览、非根成员看自己与树根的回执（可配 `all`）；写集重叠提示只是对自报字符串的内存比较，不读盘。它不调用模型、不发消息、不写盘、不联网。0.12.0 的 `ended=<stopReason>` 只是 DSH 宿主 `subagent/start`/`subagent/end` 事件的内存内回显（每个标记寄存在已有回执上，无额外表、无后台任务），不是验证结论；`tool-zhao` 的监听与既有 `tools/result`/`session/event`/`session/disposed` 一样只读、异常自吞、随插件 dispose 释放。0.14.0 起对结构化 shell 结果只读取退出码、信号、超时、中止/停止与沙箱标记，不保存 stdout/stderr；0.15.0 的 shell 侧修改判定只读取命令开头词与只读否决标记并在内存中返回规则名/计数，不保存命令正文。
- **主动写盘**：只有 `zhao_check` 的 `code:check` 会在系统临时目录建私有 `sop-*` 目录并在返回前清理；业务上不写任何文件。
- **主动读盘**：`zhao-work-state` 的 lint 与代码见证刷新读取被跟踪文件（≤`maxFileBytes`，默认 256 KiB）；`cite:check` 可读调用者指定的本地文件（≤2 MiB）；Markdown 链接只做本机 `existsSync`。
- **主动网络**：只有 `[ENV]` 的 TCP 延迟探针（默认开启，可 `network: false` 关闭），不发送应用层负载。`zhao_check` 本身无网络请求；`code:check` 在 `run:true`/`vectors` 下执行的受检代码可能自行联网，由调用者负责。
- **进程**：`node --check` / 语法工具链只用于解析/编译检查；`code:check` 的受信执行模式会运行受检程序且无沙箱。
- **会话注入**：视觉补帧经 `agent.inject`、收尾提醒经 `agent.steer` 会进入会话流；它们是通知，不是新的系统提示或隐藏指令。
- 自动卡片、疤痕计数、预算带和 `verify=pass` 都是启发式或有界线索，不是独立验证、真理裁决或任务效果证明。

## 6. 测试

`npm test`（Node ≥ 20，纯离线，无第三方依赖）：`node --test --test-concurrency=4` 跑 299 项单测（含 `root.test.mjs` 3 项、`subagent-sense.test.mjs` 11 项），再跑 `test/smoke.mjs`（`smoke PASS: zhao-shishen v0.19.0`）。

| 测试文件 | 覆盖 |
|---|---|
| `check` / `tools` / `feedback` | 20 op 的 schema、工具注册、统一 feedback 与旧载荷兼容 |
| `claims` / `anchor-card` | 主张看板、摘录清洗与截断、TTL/淘汰/墓碑、关系自洽 |
| `handoff` | 0.10 基线（部分用例显式用 `visibility:'all'`）：同树共享与跨树隔离、每成员命名空间同名共存、严格输入校验（码点）、TTL 只由 post 续期、回执/树板上限与 LRU、clear 权限、卡片优先级/摘录/清洗/紧预算、根与子会话销毁语义、`zhao:handoff` 接线 |
| `handoff-v2` | 0.11 协作防线：默认独立先行视野（树根全览、成员只看自己与树根、隐藏同伴不可见且不产生空卡）、`visibility:'all'` 恢复与非法值回退、合并更新（省略保留/`null` 清除/非法不改）、写集重叠规范化/目录包含/`/./`折叠/根 `/`、同主忽略、卡片/`status` 标记、清除后即消、**隐藏同伴在 `post.overlaps`/文本/`evicted` 中只计数不点名（含 `.` 通配不枚举、混合可见+隐藏只详列可见）**、零清除 `clear` 不成为隐藏存在性预言机、每成员配额与全板上限（自己先回收、无自有旧回执的新人才触发全局最旧并被匿名告知）、先缩摘录后丢条目的六条回归、插件配置白名单接线、缺头非根不冒充 `lead` 与短 id 不误伤展示名 |
| `handoff-lifecycle` | 0.12 生命周期与归因：`subagent/end` 只标注该成员仍自报 `working`/`blocked` 的回执，`done`/`failed` 与树根不标、自报字段不变；五种 `stopReason` 逐一显示，畸形/未知原因忽略且不覆盖已有合法标记；再次成功 `post` 或 `subagent/start` 清除、仅 `id/state/summary` 的 `done` 更新保留合并字段并去标；隐藏同伴的 ended 不进非根成员卡片/`status`/JSON、成员可见自己的标注；自身重叠的 `overlap=N(hidden=H)`/`overlapHidden` 与树根/`all` 不拆分、纯隐藏与纯可见对照、不泄露隐藏 id/owner/摘要；紧预算下 ended/hidden 标注仍 ≤上限、单行、well-formed；插件事件接线、畸形事件不抛出、dispose 释放监听；非根 `origin:'user'` 回退 `member`、树根仍 `lead` |
| `env-context` / `net-probe` / `sub-sense` | `[ENV]` 字段与预算、网页便签老化、TCP 探针、子代理感官与身份隔离 |
| `immune` / `error-class` / `senses` | 疤痕阈值/冷却/豁免、错误粗类、`scar=` 桥、web memo、JS 双目标解析 |
| `immune-family` | 0.13 壳命令族签名（14 项）：ASCII 引号内/转义/反引号与 ANSI-C 空白保持、多行/heredoc/`--%` 回退精确、`description` 仅对合格壳命令忽略、多种空白写法共享一族、任一写法成功清整族、`workdir`/flag/工具/引号内容不串族、`forms` 有界计数与冷却后再武装、按 id 豁免整族、控制错误不武装、原始参数超 32 KiB 不指纹 |
| `immune-shell-sensor` | 0.14 真实壳失败传感器与陈旧失效（14 项）：`isError:false` + 结构化 `exitCode:1` 计失败、只有正常前台退出 0 清族、超时/信号/无退出/负退出码、`bash` 错误码、信号优先、控制/后台/提升/畸形外壳/纯字符串不武装不清除、旧式 `isError` 语义不变、成功内置修改清当前会话 shell 疤而保留非 shell、失败或缺结果的写入不触发、部分 `completed` 触发、超大 `apply_patch` 仍失效、输出与命令正文不泄露 |
| `immune-shell-mutation` | 0.15 shell 侧修改证据（11 项）：`shellMutationOf` 正反词表（文件命令、`git` 工作区子命令、安装/卸载/更新类）、只读否决、包装器/路径限定/脚本/重定向/格式化器的欠覆盖、成功识别清全部 shell 疤而保留非 shell、未识别成功至多清自己同族、失败/控制/未完成/旧式对象不失效、陈旧刹车可被成功 shell 写解除、摘要不泄露命令与输出 |
| `immune-behavior` | 0.16.0 行为停滞便签、0.16.1 `behaviorCue` 与 0.17.0 活动性闸门（20 项）：4 次/3 种签名阈值与逐签名计数、10 分钟窗与 16 条上限、壳结构化失败与 `isError` 计入而控制/未完成/软失败不计、进展清空与同签名恢复、`forgive` 三种范围、会话/预设/子代理隔离、`observe` 仍提示、`[ENV]` 桥接与释放、渲染与预算、`scar` 优先、异常 getter/非有限时钟、`behaviorCue:false` 只隐藏便签而疤痕照常武装拦截、热重载遮蔽与恢复、闸门静默后重新点亮 |
| `subagent-sense` | 0.19.0 子代理只读停滞感官（11 项）：根预设默认 `'perception'`、独立免疫模块默认仍 `false`、非法值归一与 `map` 配置行；零配置根接线只让触发子代理自己的 `[ENV-SUB]` 出现 `loop=`；只读档在 `strikeThreshold:1`/`enforce` 下仍不建疤痕桶（`state.sessions.has(sub)===false`）、不武装、永不 `deny`、`zhao_scar status` 报 `tracked:false`；`false` 不观察、`true` 保留完整拦截与 `scar=blocked` 卡；每会话账本与活动性闸门独立、普通成功静默保留账本、再失败重亮、内置写/词表内壳写清空；`behaviorCue:false` 隐藏仍记录；24 次封顶 16 条且摘要只含三个整数、无命令/输出；恶意/抛错 provider 只丢感官行；真实 `applyImmune`+`applySubSense` 接线与 `dispose` 清理 |
| `vision` | 视觉帧登记、TTL/字节/帧数上限、补帧注入 |
| `metabolism` / `metabolism-host` | 在线预算模型与宿主适配 |
| `lint` / `lint-freshness` / `work-state` | 写时体检、磁盘复核、预算轮转、退休债、`check=` 线索与收尾提醒 |
| `verify-evidence` / `verify-recognition` / `error-class` | 未决失败按类保留、同调用清除、外部改动 stale、148 条识别 / 27 条不识别 / 244 条空跑排除矩阵 |
| `verify-pipeline` | 0.18.0 `pwsh` 末端管道识别（11 项）：`Select-Object -Last N` / `Select-String -Pattern` 可选 `-Context` / `Out-String` 选项组合 / 简单 `ForEach-Object`/`Where-Object` 的正例；`-First`/`-Index`/`-Skip`、尾随语句、赋值捕获、`&&`/`||`/后台前缀、bash 管道、here-string、here-doc、畸形管道、白名单外 cmdlet 的反例；块注释、智能引号、可执行子表达式、`@{}`/哈希字面量求值与嵌套方法调用的命令级守卫；无结构化退出码不记证据；旧层前缀收紧与旧兼容形态 |
| `preset` / `taihe/verify` | 空预设过滤与显式过滤、内联核验内核 |
| `root` | 单一公开根入口：元数据、自读并注册 playbook、零配置聚合六个工具/六个自动卡片 provider/事件订阅、无 skill 服务时仍工作、disposer 全部回收、不读元神或模式 id |
| `smoke.mjs` | 空补丁、单一根导出可解析且旧子路径不再公开、运行时代码不读元神包且不含模式 id、playbook/locale/图标/预览元数据、工具基础行为 |

离线测试不能替代真实挂载；最终验收以新会话里实际注入的卡片为准。测试只用临时目录与内存桩，不需要安装元神包。

## 7. 版本与许可

- 本包 **MIT**，见仓库根 `LICENSE`。`lib/taihe/verify/vendor/` 的 9 个确定性内核取自 `@dsm93721/dsh-superop@0.24.0`（MIT），许可见 `lib/taihe/verify/NOTICE.md` 与 `vendor/LICENSE-superop.txt`；运行本包不需要安装 superop。
- `icon.svg`（36×36）、`docs/preview.svg`（640×360，自包含、无脚本无文字）；本地化简介由 `locale/en.json`、`locale/zh.json` 提供，详情文档各只含一张预览图。
- 版本变化与修复原因见根目录 [`CHANGELOG.md`](../CHANGELOG.md)。
