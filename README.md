# 照 · 识神（Zhao · Shishen）— DeepSeek Harness 验证、观察与免疫工具包

`@dsm93721/dsh-zhao-shishen` · **v0.4.0** · MIT · DeepSeek Harness `^0.4.0-rc.2`

> **照的独立工具、自动感知与操作手册插件包。模式归元神，能力归识神；识神不读取元神包、不校验身份契约，也不拥有模式名。**

本包是 [照 · 元神 `@dsm93721/dsh-zhao-agent`](https://github.com/DSM93721/dsh-zhao-agent) 的执行侧：提供可替换、可独立修改的机制实现和 `zhao-playbook` 技能。`cordis.patch.yml` 是**空补丁**——本包不声明预设、不自行挂载、不注册任何 Profile 全局 Host 行；只有进入“元神”模式（`id: zhao-yuanshen`）时，六个子模块才按元神预设的配置加载，工具由模型调用，自动反馈进入该模式的会话。

**只装识神不会激活任何东西**：它需要先装元神主包，并在新会话里选择预设 **元神**。

> **English:** Zhao · Shishen is the independent tool and automatic-perception plugin for the Zhao (照) dual-layer agent on DeepSeek Harness (DSH). It provides deterministic verification (`zhao_check`, 20 ops), bounded visual short-term memory (`zhao_watch`), a stateless current-session mirror (`zhao_mirror`), a session-local claim anchor (`zhao_claims` + `[ANCHOR]`), repeated-failure blocking (`zhao_scar` / `zhao-immune`), observe-only runtime context cards (`[ENV]`, `[WORK]`/`[ERR]`/`[DIAG]`/`[LINT]`, `[META]`), subagent-only sense (`[ENV-SUB]`), and the `zhao-playbook` skill. It does not read the Yuanshen package or verify any identity contract. The `zhao-yuanshen` mode declared by `@dsm93721/dsh-zhao-agent` mounts it as child plugins.

**中文搜索关键词 / Search keywords:** 照、识神、照识神、元神、DeepSeek Harness、DSH、DSH 插件、DSH bundle、AI agent 工具、确定性核验、zhao_check、zhao_watch、zhao_mirror、zhao_claims、zhao_scar、可观测性、自我监控、内感受、免疫反射、短期视觉记忆、重复失败阻断、主张锚点、子代理感官、无状态工具、运行时上下文卡片。

---

## 一眼看懂

| 类别 | 实际交付 |
|---|---|
| 工具 | `zhao_check`（20 项确定性计算/核验）、`zhao_watch`（短期视觉记忆）、`zhao_mirror`（当下反观）、`zhao_claims`（会话内主张锚点）、`zhao_scar`（免疫疤痕查看/豁免） |
| 自动上下文 | `[ENV]` 环境/内感受快照、`[WORK]` 工作卡与 `[ERR]` / `[DIAG]` / `[LINT]`、`[META]` observe-only 预算估计、仅有显式登记时出现的 `[ANCHOR]`、仅子代理的 `[ENV-SUB]` |
| 反射 | 视觉帧自动登记与缺帧补回；同工具同参数重复失败的会话内阻断 |
| 技能 | `skills/zhao-playbook/SKILL.md`：卡片含义、五个工具的正确用法与会话边界 |
| 模式关系 | 不声明预设、不硬编码模式 id、不读取元神包、不做身份闸门；由元神模式（`zhao-yuanshen`）按配置装入，配置默认 `presets: []` 跟随挂载模式 |
| 状态 | 业务状态仅当前进程/会话内存，有界、可清理、不跨会话；不写凭据、不删 DSH 原始附件 |
| 运行时依赖 | 仅 Node.js 内置模块；太和核验内核已内联在 `lib/taihe/verify/`，不需要安装旧包或第三方库 |

## 两个包如何组成一个「照」

| 包 | 角色 | 拥有什么 |
|---|---|---|
| [`@dsm93721/dsh-zhao-agent`](https://github.com/DSM93721/dsh-zhao-agent) | **元神 · 模式** | 冻结 7 行 persona、`yuanshen.json` 身份记录、预设「元神」的装配与配置。无 `lib`、无工具、无状态。 |
| `@dsm93721/dsh-zhao-shishen`（本仓库） | **识神 · 工具与感知插件** | 被装配的六个模块、五个工具、自动卡片、视觉与免疫反射、操作手册。 |

```text
preset zhao-yuanshen（元神模式，由元神包声明）
├── persona（仅静态本体文，complete: true；动态上下文 includeRuntimeContext: true）
├── DSH 原生能力
└── @dsm93721/dsh-zhao-shishen（独立运行的工具与感知插件）
    ├── tool-zhao        → zhao_check / zhao_watch / zhao_mirror / zhao_claims（+ [ANCHOR]）
    ├── zhao-env-context → [ENV]（根会话）
    ├── zhao-work-state  → [WORK] / [ERR] / [DIAG] / [LINT] + 收尾软提醒
    ├── zhao-metabolism  → [META]
    ├── zhao-immune      → 重复失败阻断 + zhao_scar
    ├── zhao-sub-sense   → [ENV-SUB]（仅子代理）
    └── skills/zhao-playbook
```

## 独立运行与身份边界

- 本包不包含 `lib/identity.js`，也不导出 `./identity`；六个模块的 `apply` 不做任何身份核验，入口不带身份闸门。
- 运行时不读取元神的 `yuanshen.json`、`persona.md` 或任何契约哈希，也不依赖 `DSH_ZHAO_YUANSHEN_DIR`。删除、移动或修改元神包文件不会阻止识神模块加载。元神身份资产仍由元神包自己声明与核对。
- **不硬编码模式 id**：各模块默认 `presets: []`，表示“跟随我被装配进去的模式”，空过滤返回匹配；显式配置非空 `presets` 时仍按原语义过滤。元神包在其预设配置里显式传入 `presets: [zhao-yuanshen]`，因此识神运行时代码既不知道也不拥有任何模式名。
- 元神 persona 由元神模式的静态 `prefix` 提供；识神不读取它也能启动。

## 工具

### `zhao_check`：确定性计算与核验

单调用 `{op,args}` 或批量 `{jobs:[{op,args}]}`（最多 50 项，逐项返回 `ok/err`）。共 **20 个 op**：

| 组 | op |
|---|---|
| 贝叶斯与校准 | `bayes:update`、`calibration:score` |
| 数学 | `math:eval`（精确算术）、`math:stats`、`math:unit`、`math:int`、`math:hash`、`math:date` |
| 逻辑、文本与代码 | `logic:check`、`logic:syllogism`、`cipher:substitution`、`numeric:check`、`cite:check`、`code:check` |
| 审计辅助 | `claim:gate`、`risk:audit`、`team:plan`、`inference:check`、`change:lens`、`change:diff` |

- 只计算或检查调用者给出的输入、区间、形式、引用或自报结果；**不验证隐藏前提、不证明结论真实、不替代判断**。`claim:gate` 缺项只能 `INCONCLUSIVE`；`team:plan` 只是规模启发式；`risk:audit` 不覆盖未知最坏情况；`bayes:update`/`calibration:score` 只做给定区间/样本的算术。不调用模型、不联网、无跨调用状态。
- `logic:check{given,assert}` 给 `VALID` / `INVALID` 与反例赋值；`logic:syllogism` 检查三个词项直言三段论并给反模型；`cipher:substitution` 只检查候选单表替换的内部一致性，不证明明文或历史破译。
- **`numeric:check`**：对 ≤6×6 的有理数/小数矩阵做精确有理消元，返回 rank/nullity/invertible、方阵 determinant 与首个零空间向量；可用 `expectRank` / `expectNullity` / `expectInvertible` / `witness` / `expectWitnessZero` 核对给定数字。它是可复核的精确算术，不是证明器，只对给定矩阵负责。
- `cite:check` 对提供的内联文本或本地文件（≤2 MiB）做覆盖、数字、最高级核对；结果只针对该材料。
- **`code:check` 的真实副作用**：每次检查在系统临时目录创建私有 `sop-*` 目录，把内联源码写入其中，并用 `finally` 在返回前清理；返回的 `file` 是逻辑名，语法工具 stderr 文本可能含该临时目录路径。默认静态仍会启动本机工具链做语法/构建检查（如 `node --check`、`python -m py_compile`），但**不执行待检程序本身**；`run:true` 或 `vectors` 才会在当前 OS 用户下执行受检代码/子进程，**无额外沙箱**，只用于受信开发输入。

> 实现透明：`lib/taihe/verify/vendor/cite.mjs` 保留了上游的 `mem()` 兼容导出，但本包的 `zhao_check` 只导入并调用只读的 `check()`，`mem()` 不在 20 个 op 中，不可通过工具调用。当前工具面不会写入 `~/.dsh/sop` 之类的持久记忆库。

### `zhao_watch`：短期视觉记忆

自动把当前会话工具结果与用户消息里的真实 `image` 块登记为有界、按时间排序的视觉帧索引；只保存 DSH 附件引用（`attachmentId`、媒体类型、字节数、宽高、坐标信息等），**不复制图片字节、不生成图片、不写盘、不删除 DSH 原始附件**。默认 `ttlMs=300000`、`maxFrames=12`、`maxBytes=24 MiB`，有定时清理，进程退出即散。元神模式为根会话启用它，并设置 `includeSubagents: false`。

| op | 作用 |
|---|---|
| `map` | 查看说明与边界，无会话也可用。 |
| `status` | 返回紧凑帧列表：帧数、引用字节、每帧年龄/来源/尺寸；不返回图片。 |
| `watch{args:{limit?}}` | 回看最近 1–6 帧（默认 3），作为图片内容块返回给模型；需要当前路由支持图片输入并消耗视觉 token。 |
| `clear` | 清空当前会话内存帧并阻止旧日志帧回填；新建的内存实例仍可能按 TTL 回填。 |

- **智能补帧**默认开启：只在最近 1–2 帧的图像已从当前模型请求消息中消失（例如被压缩移除）且本内存生命周期内尚未自动补过时，经 `agent.inject` 注入一条 `source.kind="zhao-visual"` 的 `user` 通知，重新附上原附件引用。仍在请求中的图片或 DSH 标记 `offloaded` 的图片不会重复注入；每会话冷却 30 秒。
- 该注入是真实会话事件，会成为会话记录的一部分并消耗视觉 token；插件自己的索引仍然只在内存。`web_search` 只返回文本来源，不产生图片帧。

### `zhao_mirror`：当下反观

纯函数，无文件、网络、模型调用或历史；返回 `persisted:false`。**不是验证、不是记忆、不替判断。**

| op | 作用 |
|---|---|
| `map` | 只返回说明与边界。 |
| `now` | 只读当前会话 header/预设与当前时间，报当前 preset、会话来源、时间。 |
| `reflect` | 把显式输入的 1–5 条 `facts`（每条≤240 字符）和可选 `intent` / `gap` / `pattern` / `confidence` / `alternatives`（≤3 条）/ `unknown` / `next` 整理成短卡。`pattern` 只是一个可反驳假设，置信度默认 `unknown`。 |

`reflect` 在输出前脱敏：私钥块、JWT、`sk-…` 类密钥、云/社交平台令牌、Bearer、`api_key/password/token=…` 赋值、URL 内账号密码、邮箱、本机路径与 `file://` 路径。输入超限、缺 `facts`、未知字段等软失败返回 `ok:false`，不会硬凑卡片。

### `zhao_claims`：会话内主张锚点

把“这条结论从哪来、有没有被推翻”显式登记在会话里，供后续步骤看见；**只记录，不扫描正文、不验证真实性**，输出恒标 `recorded, not verified`。

| op | 作用 |
|---|---|
| `mark{id,text,status?,source?,supersedes?}` | 登记或更新一条主张；`status ∈ source/team/inference/unknown`。 |
| `overturn{id,by?,reason?}` | 标为被推翻，可记被谁（`by`）取代。 |
| `resolve{id,status?,source?,note?}` | 重新定状态或补来源/备注。 |
| `status` | 列出当前登记摘要。 |
| `clear` | 清空当前会话登记。 |

`id` 为 1–24 位字母数字/下划线/连字符；`text` ≤240 字符；每会话最多 16 条、TTL 60 分钟、WeakMap 会话隔离、不落盘、重启即失。有登记时，`tool-zhao` 每步额外输出可选上下文 `[ANCHOR]`（order 238）：`count`、`overturned` 与最近条目的 `id[status/state→by]`，提醒旧主张已被推翻或待裁决。它不替代红队或落盘更正；旧文档里的去否决横幅仍须写进文件。

### `zhao_scar`：免疫疤痕控制

见下文 `zhao-immune`。`op ∈ map|status|forgive`；`forgive` 的 `args` 必须且只能指定 `all`、`id`、`tool` 之一，`reason` 仅回显、不持久化。

## 自动层

`[ENV]`、`[WORK]`、`[META]` 与子代理 `[ENV-SUB]` 的上下文提供者均以 `required: true` 注册，不会被 persona 的静态提示开关或 `includeRuntimeContext` 静默压掉；`[ANCHOR]` 以可选上下文注册，只在有显式登记时出现。识神代码不硬编码模式名：反馈进入哪个模式由装配它的预设配置决定。

### `zhao-env-context` → `[ENV]`

每步模型请求前由 DSH 组装的 `key=value` 摘要，默认上限 480 字符。会话内用 `WeakMap` 保存有界反馈状态：当前/上一轮工具调用数与错误数、最后错误工具名、工作区变更游标、最近 `web_fetch` 主机便签等。

```text
[ENV] preset=zhao-yuanshen route=<provider>/<model> turn=<n> ctx=<下限>-<上限>% window=<桶> usage=in<桶>/out<桶> hw=<cpu/ram粗粒度> net=<状态> rtt=<ms>ms jitter=<ms>ms
fb=cur:toolErr=<n>(last=<tool>) web=<host>:<粗类>
note=host-injected; tokenMeter est/last (banded); not billing; omitted=unknown
```

- 核心字段：预设、路由、turn、上下文压力带、累计用量桶（非精确用量）、粗粒度逻辑 CPU 线程数与总内存（不输出 CPU 型号/主机名/OS/空闲内存）、低频网络状态与延迟/抖动。
- 可选传感器按效用预算选入：上一轮/本轮工具错误、`[ENV]` 的网络行、计划模式、运行中后台任务、目标阶段与目标文本片段（≤36 字符）、工作区变更计数与少量路径、团队任务计数、子代理占用、`web_fetch` 主机粗类便签。
- **`web=` 主机便签**：观察 `web_fetch` 的调用与结果，在会话内存保留最多 8 个主机、TTL 30 分钟的粗类 `ok/err/timeout/403/429/login/404` 与连续同类计数；只存规范化 hostname、粗类与时间，不存 URL path/query、页面内容或凭据。它是可失败的最近线索，不是站点永久可达性结论，也不改变网络探测或失败疤痕。
- 只读 DSH 当前会话可见服务状态，不读取隐藏思维。`note` 明示：`tokenMeter` 是估计/最后一次的带化值，不是真实计费；未出现的字段表示未知或未选入，不应假装看见。
- **真实网络副作用**：默认 `network: true` 时，模块加载即启动后台 TCP 探针，并通过 `unref` 定时器每 60 秒刷新。它向 `api.deepseek.com:443` 串行做 3 次 TCP 连接测量（间隔 120ms、每次超时 800ms），只建立并立即销毁连接，**不发送应用层负载、不做 TLS 握手、不代表某个模型 API 健康、不会切换路由**。结果仅用于 `net=ok|jittery|slow|down`。可在元神模式的预设配置里设 `network: false` 或改 `networkHost/networkPort/networkSamples/networkTimeoutMs/networkGapMs/networkRefreshMs`。
- 子代理：元神模式把本模块设为 `includeSubagents: false`，根会话的 `[ENV]` 不覆盖子代理；子代理的 `[ENV-SUB]` 由 `zhao-sub-sense` 输出。`includeSubagents: 'perception'` 在其他配置下可用，此时子代理得到自己的无身份行感官卡。

### `zhao-work-state` → `[WORK]` / `[ERR]` / `[DIAG]` / `[LINT]`

观察已完成的工具结果，为写入型会话提供恢复卡；不自动运行测试、不阻断工具、不写盘。会话内 LRU：最多 32 个会话、每会话 8 个文件、单文件读取上限 256 KiB、默认卡片 ≤640 字符。

- 追踪成功完成的 `write` / `edit` / `apply_patch`（忽略远程 host 写入与失败写入），记 `wrote/edited/codeWrites` 与最近文件；`recent` 最多列最近两个。
- 写入后读取刚写的文件做有限 lint：JSON/JSONL 解析、Markdown 围栏闭合与本地相对链接存在性、NUL/冲突标记；`.js/.mjs/.cjs` 可额外经 `node --check` 仅解析语法。**这是有限规则，不是完整类型检查或语义证明；其他语言文件只记为 unsupported。**
- 观察前台 `pwsh`/`bash` 命令：只有命中内置保守正则（如 `npm/pnpm/yarn/bun test`、`node --test`、`pytest`、`tsc`、`cargo check/build/test/clippy`、`go test/vet`、`eslint`、`git diff --check` 等）且拿到有效退出状态时才记 `verify=pass|fail`。后台任务、控制类错误、审批拒绝/取消不计为验证。
- `verify=unknown` 表示有代码写入但尚无验证；之后再次写代码会把旧 `pass` 变 `stale`；失败保持 `fail`。`verify=pass` 只说明被观察到的近期验证命令通过，**不证明任务正确或覆盖完整**。
- `lint=issues:n` 或 `verify!=pass` 形成收尾债务。`agent/turn-stopping` 时若债务未清，经 `agent.steer` 注入一次 `[zhao finish check]` 软提醒；每 turn 最多 2 次、同一债务签名去重、可被中止信号跳过。它只是提醒，不保证模型执行；无债务时沉默。
- 子代理：元神模式以 `includeSubagents: perception` 运行本模块——子代理拥有各自会话的 WORK/ERR/DIAG/LINT（按 session 隔离），但不触发根会话式收尾提醒。
- **真实副作用**：读取被写入的文件；对 JS 语法检查启动 `node --check` 子进程（800ms 超时、仅解析不执行文件）；Markdown 链接只做本机 `existsSync`。`[ERR]` 是失败命令输出的脱敏去控制码尾部（最多 2 行、180 字符）；`[DIAG]` 只解析真实的 tsc/pyright/mypy/eslint 风格输出，**不是 LSP**，最多扫 24 条、展示 4 条。

### `zhao-metabolism` → `[META]`

纯在线、observe-only 的预算带估计。每会话独立状态，读取 DSH `tokenMeter` 的压力/上下文窗口与累计用量增量，并可选读取子代理占用、后台任务/团队/计划/目标负载、工具错误率，共 7 个特征；用带遗忘的递归最小二乘更新一个在线模型，预测下一步消耗区间，并算出保留量、下一探针预算带、`green/yellow/red` 分区（恶化即时、改善需连续确认滞回）。

```text
[META] observe-only; no-quota; budget=next-step range; group=<provider>/<model>/<preset>/<window> n=<样本> W=<窗口> reserve=<点估计>[区间] floor=<保留下限> budget=[<下界>,<上界>] burn=[<下界>,<上界>] h=<前瞻步数> zone=<分区> hard=0..1
```

- **没有固定配额、不会阻断、不会自动改模型或路由、不代表真实计费。** 数值是模型从带化用量估计出的线索；缺少足够压力/窗口观察时不出 `[META]`。重载或新会话重新开始在线学习；`missing=` 列出缺失的可选信号。
- 子代理：元神模式以 `includeSubagents: perception` 运行，子代理按各自 session 独立产出/学习，不继承主会话状态。

### `zhao-immune` → 免疫反射

只观察当前模式下 DSH 标记 `isError === true` 的工具结果；取消、审批拒绝、控制码与 `zhao_scar` 自身不计。同一工具名 + 完全相同的 canonical 参数（键排序 JSON，超 32 KiB 不指纹）连续失败达到阈值（默认 2）后，在 `tools/pre-execute` 瀑布中于分发前拒绝下一次相同调用，返回 `ZHAO_SCAR_BLOCKED`；成功一次即清除该调用疤痕。默认封禁冷却 120 秒，疤痕 TTL 1 小时、每会话最多 64 条、只在进程内 WeakMap，不落盘、不跨重启。它是窄反射，不是根因诊断；遇到阻断应修正条件或显式 `zhao_scar{op:"forgive"}`，不要换名绕过。软失败（工具返回 `ok:false` 但 DSH 未标 isError）不计入。元神模式对免疫保持 `includeSubagents: false`，阻断不覆盖子代理。

### `zhao-sub-sense` → `[ENV-SUB]`（仅子代理）

原独立插件 `@local/zhao-sub-sense` 已并入本包（`lib/sub-sense.js`，导出 `./zhao-sub-sense`）；独立插件已弃用，不要同时安装，否则会重复注入。它只对当前模式的子代理输出 `[ENV-SUB] role=subagent`：含 turn、ctx/window/usage、硬件、工具调用/错误计数、`web_fetch` 主机粗类便签与工作区线索；**不含** `preset=`/`route=` 身份行，也不含根会话的 goal/plan/jobs/team/subagents 全局态势。主会话与其他预设返回空；状态按 session 隔离、只在内存、不落盘。`'perception'` 是“能力覆盖、身份不覆盖”。

## 操作手册 `zhao-playbook`

[`skills/zhao-playbook/SKILL.md`](skills/zhao-playbook/SKILL.md) 说明全部自动卡片（`[ENV]`、`[WORK]`、`[ERR]`、`[DIAG]`、`[LINT]`、`[ANCHOR]`、`[META]`、`[ENV-SUB]`、收尾软提醒）的含义、五个工具的正确用法与会话边界。元神预设只从已安装的识神包 `skills/` 目录发现它，不扫描或写入用户全局技能目录。

## 安装与验证

前置：DSH `^0.4.0-rc.2`、Node.js `>=20`；同时安装元神 `@dsm93721/dsh-zhao-agent` 与本包。

```powershell
git clone https://github.com/DSM93721/dsh-zhao-agent.git
git clone https://github.com/DSM93721/dsh-zhao-shishen.git
```

1. 在 DSH 中把两个目录分别作为 bundle 安装（`plugin_manager` 的 `install_bundle`，或 **Plugins → Add plugin**）。先装本包再装元神主包最稳妥；两包必须在同一 profile 可解析。
2. **新开一个会话**，选择预设 **元神**。旧会话保留原预设快照，不能代表新挂载。
3. 验收：可用工具出现 `zhao_check` / `zhao_watch` / `zhao_mirror` / `zhao_claims` / `zhao_scar`；技能含 `zhao-playbook`；真实上下文出现 `[ENV]`、`[META]`，写入或验证后出现 `[WORK]`；`zhao_mirror{op:"now"}` 报当前 preset 为 `zhao-yuanshen`。登记一条 `zhao_claims` 后，后续步骤应出现 `[ANCHOR]`；派生子代理时子代理应看到 `[ENV-SUB] role=subagent`，主会话不出现该前缀。
4. 卸载：在 Plugins 停用或移除本包；它不会改默认预设、模型或凭据。若只停用元神，模式声明消失，本包也不激活。

## 数据与安全边界（含真实副作用清单）

- **内存状态**：环境反馈、工作态、代谢模型、视觉索引、免疫疤痕、主张登记都在当前进程/会话内存，有界且随会话释放/重启散尽；不建跨会话档案、不写凭据、不改权限/审批/默认模型或预设、不删除 DSH 原始附件。
- **主动写盘**：仅 `zhao_check` 的 `code:check` 临时目录（返回前清理）及工作态对刚写文件的只读 lint。没有活跃的业务持久层。
- **主动网络**：仅 `zhao-env-context` 的 TCP 延迟探针（默认开启，可配置关闭）。`zhao_check` 本身无网络请求；`code:check` 在 `run:true`/`vectors` 时执行的受检代码可能自行联网，由调用者负责。
- **进程**：`node --check` 等本机工具链仅用于语法解析；`code:check` 受信执行模式会运行受检程序且无沙箱。
- **会话注入**：视觉补帧经 `agent.inject`、收尾提醒经 `agent.steer` 会进入会话流；它们是通知，不是新的系统提示或隐藏指令。
- 自动卡片、疤痕计数、预算带和 `verify=pass` 都是启发式或有界线索，不是独立验证、真理裁决或任务效果证明。

## 测试

```powershell
npm test
```

离线运行 `node --test` 108 项单测加 `test/smoke.mjs`：覆盖确定性核验（含 `numeric:check` 精确秩/零空间/见证）、主张锚点与 `[ANCHOR]`、工具注册、环境上下文（含 `web=` 主机便签）、工作态、视觉、免疫、代谢、子代理感官、预设过滤（空过滤跟随挂载模式、显式过滤仍生效）与太和核验内核；smoke 核对空补丁、六个独立模块导出、运行时代码不读取元神包且不含模式 id、playbook 导出、版本、元数据、工具基础行为与图片。测试用临时目录与内存桩，不需要安装元神包。离线测试不能替代真实挂载；最终验收以新会话实际注入的 runtime-context 为准。

## 搜索关键词与索引（GitHub / 机器检索）

本段用于帮助人类与代码搜索、包搜索、GitHub topic 检索找到本仓库；不含隐藏关键词或误导性别名。

**一句话定位**：DeepSeek Harness 上的**确定性核验 + agent 自我观察 + 短期视觉记忆 + 主张锚点 + 重复失败免疫 + 子代理感官**工具包；作为「照」的执行侧，在元神模式（`zhao-yuanshen`）里作为可替换的子插件运行。

| 类别 | 关键词 |
|---|---|
| 项目与工具名 | `照`、`Zhao`、`识神`、`Shishen`、`zhao_check`、`zhao_watch`、`zhao_mirror`、`zhao_claims`、`zhao_scar`、`zhao-playbook`、`@dsm93721/dsh-zhao-shishen` |
| 生态与包类型 | `DeepSeek Harness`、`DSH`、`dsh-plugin`、`dsh-bundle`、`Cordis`、`ai-agent`、`llm-agent`、`agent-tools`、`runtime-context`、`agent-preset subplugin` |
| 核验与计算 | `确定性核验`、`deterministic checking`、`verification tools`、`贝叶斯`、`校准`、`逻辑检查`、`三段论`、`引用核对`、`精确矩阵消元`、`rank`、`nullity`、`claim gate`、`risk audit`、`inference check`、`代码静态检查`、`math eval`、`cipher substitution` |
| 观察与自省 | `可观测性`、`observability`、`agent observability`、`自我监控`、`self-monitoring`、`introspection`、`反思`、`reflection`、`zhao_mirror`、`内感受`、`interoception`、`[ENV]`、`[WORK]`、`[META]`、`[ANCHOR]`、`[ENV-SUB]`、`env-context`、`work-state`、`metabolism`、`subagent-sense` |
| 记忆与免疫 | `短期视觉记忆`、`visual memory`、`short-term memory`、`bounded memory`、`有界记忆`、`不落盘`、`免疫反射`、`immune reflex`、`重复失败阻断`、`repeated failure blocking`、`ZHAO_SCAR_BLOCKED`、`疤痕`、`scar`、`主张锚点`、`claim anchor`、`recorded not verified` |
| 架构与边界 | `无状态工具`、`stateless tools`、`无跨会话记忆`、`session-local memory`、`独立运行`、`模式无关`、`presets 空过滤`、`子代理感知`、`perception-only`、`不读取元神包` |
| 技术实体 | `zhao_check`（20 个 op）、`zhao_watch`（TTL/帧数/字节预算）、`zhao_mirror`（map/now/reflect）、`zhao_claims`（mark/overturn/resolve/status/clear）、`zhao_scar`（map/status/forgive）、`lib/sub-sense.js`、`lib/claims.js`、`lib/taihe/verify/` |

**适合谁搜索到**：想给 DSH/LLM agent 增加确定性核验、引用/逻辑/数学/矩阵检查的人；研究 agent 可观测性、内感受、运行时上下文预算或重复失败阻断的人；需要短期视觉帧索引但不希望复制图片或写盘的人；想在子代理里保留轻量感知但不泄漏主会话全局态势的人；想参考“工具插件不绑定模式、由模式配置装配”的 DSH 插件设计的人。

**English search phrases:** `DeepSeek Harness verification tools`, `DSH observability plugin`, `LLM agent introspection tools`, `deterministic checker for agents`, `zhao_check`, `zhao_mirror`, `zhao_watch`, `zhao_claims`, `zhao_scar`, `agent immune reflex`, `bounded visual memory agent`, `observe-only runtime context`, `session-local claim anchor`, `subagent perception only`, `stateless agent tools`.

**相关检索**：姊妹仓库 [`dsh-zhao-agent`](https://github.com/DSM93721/dsh-zhao-agent)（元神：冻结 persona、身份契约、模式声明与装配）。若你搜的是“冻结人格 / 身份契约 / 无记忆 agent preset / 如何声明 agent 模式”，请从元神仓库进入。

---

## 版本与许可

- 当前版本 **0.4.0**：模式身份归还元神，识神成为不读取元神包、不校验身份的独立工具与感知插件；新增 `zhao_claims` + `[ANCHOR]`、`numeric:check`（20 op）、`[ENV] web=` 主机便签、`includeSubagents: 'perception'` 三档与并入的 `zhao-sub-sense`；移除身份闸门与硬编码模式 id；挂载注入修复。详见 [`CHANGELOG.md`](CHANGELOG.md)。
- 本包代码与文档为 **MIT**，见 [`LICENSE`](LICENSE)。
- `lib/taihe/verify/vendor/` 的 9 个确定性内核取自 [`@dsm93721/dsh-superop`](https://github.com/DSM93721/dsh-superop) 0.24.0（MIT），保留原许可；详见 [`lib/taihe/verify/NOTICE.md`](lib/taihe/verify/NOTICE.md) 与 `LICENSE-superop.txt`。本包运行时不需要安装 superop。

姊妹仓库：[照 · 元神 `dsh-zhao-agent`](https://github.com/DSM93721/dsh-zhao-agent)
