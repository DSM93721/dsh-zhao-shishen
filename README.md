# 照 · 识神（Zhao · Shishen）— DeepSeek Harness 验证、观察与免疫工具包

`@dsm93721/dsh-zhao-shishen` · **v0.3.0** · MIT · DeepSeek Harness `^0.4.0-rc.2`

> **照的受管工具、自动层与操作手册组件包。元神管理识神；识神只读核验元神，不能修改它。**

本包是 [照 · 元神 `@dsm93721/dsh-zhao-agent`](https://github.com/DSM93721/dsh-zhao-agent) 的执行侧：提供可替换的机制实现和 `zhao-playbook` 技能。`cordis.patch.yml` 是**空补丁**——本包不声明预设、不自行挂载、不注册任何 Profile 全局 Host 行；只有进入元神声明的「照识神」预设（`id: zhao-shishen`）时，五个受管子模块才按元神的配置加载，并只对该预设的非子代理会话生效。

**只装识神不会激活任何东西**：它需要先装元神主包，并在新会话里选择「照识神」。

> **English:** Zhao · Shishen is the managed tool, observation and immune-reflex package for the Zhao (照) dual-layer agent on DeepSeek Harness (DSH). It provides deterministic verification tools (`zhao_check`), bounded visual short-term memory (`zhao_watch`), a stateless current-session mirror (`zhao_mirror`), repeated-failure blocking (`zhao_scar` / `zhao-immune`), and observe-only runtime context cards (`[ENV]`, `[WORK]`, `[META]`). Every entrypoint verifies the frozen Yuanshen identity contract read-only before registering anything.

**中文搜索关键词 / Search keywords:** 照、识神、照识神、DeepSeek Harness、DSH、DSH 插件、DSH bundle、AI agent 工具、确定性核验、zhao_check、zhao_watch、zhao_mirror、zhao_scar、可观测性、自我监控、内感受、免疫反射、短期视觉记忆、重复失败阻断、身份闸门、fail-closed、无状态工具、运行时上下文卡片。

---

## 一眼看懂

| 类别 | 实际交付 |
|---|---|
| 工具 | `zhao_check`（19 项确定性计算/核验）、`zhao_watch`（短期视觉记忆）、`zhao_mirror`（当下反观）、`zhao_scar`（免疫疤痕查看/豁免） |
| 自动上下文 | `[ENV]` 环境/内感受快照、`[WORK]` 工作卡与 `[ERR]` / `[DIAG]` / `[LINT]`、`[META]` observe-only 预算估计 |
| 反射 | 视觉帧自动登记与缺帧补回；同工具同参数重复失败的会话内阻断 |
| 技能 | `skills/zhao-playbook/SKILL.md`：卡片含义、工具边界、身份核验与会话边界 |
| 身份 | 五个入口 `apply` 前只读核验元神冻结契约；不符即 `ZHAO_IDENTITY_INVALID[...]`，不注册任何机制 |
| 状态 | 业务状态仅当前进程/会话内存，有界、可清理、不跨会话；不写回元神、不写凭据、不删 DSH 原始附件 |
| 运行时依赖 | 仅 Node.js 内置模块；太和核验内核已内联在 `lib/taihe/verify/`，不需要安装旧包或第三方库 |

## 两个包如何组成一个「照」

| 包 | 角色 | 拥有什么 |
|---|---|---|
| [`@dsm93721/dsh-zhao-agent`](https://github.com/DSM93721/dsh-zhao-agent) | **元神 · 主** | 冻结 7 行 persona、`yuanshen.json` 机器契约、预设「照识神」装配与约束。无 `lib`、无工具、无状态。 |
| `@dsm93721/dsh-zhao-shishen`（本仓库） | **识神 · 从** | 被装配的五个模块、四个工具、自动卡片、视觉与免疫反射、操作手册。 |

```text
preset zhao-shishen（由元神声明）
├── persona（仅静态本体文）
├── DSH 原生能力
└── @dsm93721/dsh-zhao-shishen
    ├── tool-zhao        → zhao_check / zhao_watch / zhao_mirror
    ├── zhao-env-context → [ENV]
    ├── zhao-work-state  → [WORK] / [ERR] / [DIAG] / [LINT] + 收尾软提醒
    ├── zhao-metabolism  → [META]
    ├── zhao-immune      → 重复失败阻断 + zhao_scar
    └── zhao-playbook
```

## 运行时身份闸门

`lib/identity.js`（导出 `@dsm93721/dsh-zhao-shishen/identity`）是纯只读核验器。`tool-zhao`、`zhao-env-context`、`zhao-work-state`、`zhao-metabolism`、`zhao-immune` 的每个 `apply` 在注册任何东西之前都调用它，核对：

- 元神的 `yuanshen.json`：`id: zhao`、名称“照”、`generation: 2`、`assets` 恰为 `["persona"]`、`frozen: true`、`personaFile: persona.md`；
- 七项声明 `tools / hostRows / memory / state / mechanisms / externalAddressee / modelBinding` 全部为 `false`；
- 契约哈希与 `persona.md` 原始字节 SHA-256 都等于本版固定的 `3416d26aa454a6d6074fddbe437abdc1e3baa16afbd6dd683c85c46b74c2a7f7`。即使同时改写 persona 与契约里的哈希，只要不是这个已冻结身份，也会因固定值不符而拒绝。

不能定位契约、JSON 不可读、字段漂移或字节变化时抛 `ZHAO_IDENTITY_INVALID[...]`，机制不注册。核验无缓存、无状态、无网络、无写盘；显式 `DSH_ZHAO_YUANSHEN_DIR` 优先且失败不回落。它不是防篡改硬件，只把“同一元神”变成可失败关闭的运行时约束；识神没有写元神的代码路径。

定位顺序：显式环境变量 → Node 包解析（从本包或 DSH profile）→ 与源码并列的 `dsh-zhao-agent/` 目录。源码开发时把两个仓库克隆为并列目录 `dsh-zhao-agent/` 与 `dsh-zhao-shishen/` 即可；其他目录名可用 `DSH_ZHAO_YUANSHEN_DIR` 指定。

## 工具

### `zhao_check`：确定性计算与核验

单调用 `{op,args}` 或批量 `{jobs:[{op,args}]}`（最多 50 项，逐项返回 `ok/err`）。共 **19 个 op**：

| 组 | op |
|---|---|
| 贝叶斯与校准 | `bayes:update`、`calibration:score` |
| 数学 | `math:eval`（精确算术）、`math:stats`、`math:unit`、`math:int`、`math:hash`、`math:date` |
| 逻辑、文本与代码 | `logic:check`、`logic:syllogism`、`cipher:substitution`、`cite:check`、`code:check` |
| 审计辅助 | `claim:gate`、`risk:audit`、`team:plan`、`inference:check`、`change:lens`、`change:diff` |

- 只计算或检查调用者给出的输入、区间、形式、引用或自报结果；**不验证隐藏前提、不证明结论真实、不替代判断**。`claim:gate` 缺项只能 `INCONCLUSIVE`；`team:plan` 只是规模启发式；`risk:audit` 不覆盖未知最坏情况；`bayes:update`/`calibration:score` 只做给定区间/样本的算术。不调用模型、不联网、无跨调用状态。
- `logic:check{given,assert}` 给 `VALID` / `INVALID` 与反例赋值；`logic:syllogism` 检查三个词项直言三段论并给反模型；`cipher:substitution` 只检查候选单表替换的内部一致性，不证明明文或历史破译。
- `cite:check` 对提供的内联文本或本地文件（≤2 MiB）做覆盖、数字、最高级核对；结果只针对该材料。
- **`code:check` 的真实副作用**：每次检查在系统临时目录创建私有 `sop-*` 目录，把内联源码写入其中，并用 `finally` 在返回前清理；返回的 `file` 是逻辑名，语法工具 stderr 文本可能含该临时目录路径。默认静态仍会启动本机工具链做语法/构建检查（如 `node --check`、`python -m py_compile`），但**不执行待检程序本身**；`run:true` 或 `vectors` 才会在当前 OS 用户下执行受检代码/子进程，**无额外沙箱**，只用于受信开发输入。

> 实现透明：`lib/taihe/verify/vendor/cite.mjs` 保留了上游的 `mem()` 兼容导出，但本包的 `zhao_check` 只导入并调用只读的 `check()`，`mem()` 不在 19 个 op 中，不可通过工具调用。当前工具面不会写入 `~/.dsh/sop` 之类的持久记忆库。

### `zhao_watch`：短期视觉记忆

自动把当前会话工具结果与用户消息里的真实 `image` 块登记为有界、按时间排序的视觉帧索引；只保存 DSH 附件引用（`attachmentId`、媒体类型、字节数、宽高、坐标信息等），**不复制图片字节、不生成图片、不写盘、不删除 DSH 原始附件**。默认 `ttlMs=300000`、`maxFrames=12`、`maxBytes=24 MiB`，有定时清理，进程退出即散。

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

### `zhao_scar`：免疫疤痕控制

见下文 `zhao-immune`。`op ∈ map|status|forgive`；`forgive` 的 `args` 必须且只能指定 `all`、`id`、`tool` 之一，`reason` 仅回显、不持久化。

## 自动层

三个上下文提供者均以 `required: true` 注册，只匹配 `preset=zhao-shishen`、非子代理且有会话时产文。它们不会因 persona 的静态提示开关被静默过滤。

### `zhao-env-context` → `[ENV]`

每步模型请求前由 DSH 组装的 `key=value` 摘要，默认上限 480 字符。会话内用 `WeakMap` 保存有界反馈状态：当前/上一轮工具调用数与错误数、最后错误工具名、工作区变更游标。

```text
[ENV] preset=zhao-shishen route=<provider>/<model> turn=<n> ctx=<下限>-<上限>% window=<桶> usage=in<桶>/out<桶> hw=<cpu/ram粗粒度> net=<状态> rtt=<ms>ms jitter=<ms>ms
fb=cur:toolErr=<n>(last=<tool>)
note=host-injected; tokenMeter est/last (banded); not billing; omitted=unknown
```

- 核心字段：身份（preset、route）、turn、上下文压力带、累计用量桶（非精确用量）、粗粒度逻辑 CPU 线程数与总内存（不输出 CPU 型号/主机名/OS/空闲内存）、网络状态。
- 可选传感器按效用预算选入：上一轮/本轮工具错误、网络行、计划模式、运行中后台任务、目标阶段与目标文本片段（≤36 字符）、工作区变更计数与少量路径、团队任务计数、子代理占用。
- 只读 DSH 当前会话可见服务状态，不读取隐藏思维。`note` 明示：`tokenMeter` 是估计/最后一次的带化值，不是真实计费；未出现的字段表示未知或未选入，不应假装看见。
- **真实网络副作用**：默认 `network: true` 时，模块加载即启动后台 TCP 探针，并通过 `unref` 定时器每 60 秒刷新。它向 `api.deepseek.com:443` 串行做 3 次 TCP 连接测量（间隔 120ms、每次超时 800ms），只建立并立即销毁连接，**不发送应用层负载、不做 TLS 握手、不代表某个模型 API 健康、不会切换路由**。结果仅用于 `net=ok|jittery|slow|down`。可在元神的预设配置里设 `network: false` 或改 `networkHost/networkPort/networkSamples/networkTimeoutMs/networkGapMs/networkRefreshMs`。

### `zhao-work-state` → `[WORK]` / `[ERR]` / `[DIAG]` / `[LINT]`

观察已完成的工具结果，为写入型会话提供恢复卡；不自动运行测试、不阻断工具、不写盘。会话内 LRU：最多 32 个会话、每会话 8 个文件、单文件读取上限 256 KiB、默认卡片 ≤640 字符。

- 追踪成功完成的 `write` / `edit` / `apply_patch`（忽略远程 host 写入与失败写入），记 `wrote/edited/codeWrites` 与最近文件；`recent` 最多列最近两个。
- 写入后读取刚写的文件做有限 lint：JSON/JSONL 解析、Markdown 围栏闭合与本地相对链接存在性、NUL/冲突标记；`.js/.mjs/.cjs` 可额外经 `node --check` 仅解析语法。**这是有限规则，不是完整类型检查或语义证明；其他语言文件只记为 unsupported。**
- 观察前台 `pwsh`/`bash` 命令：只有命中内置保守正则（如 `npm/pnpm/yarn/bun test`、`node --test`、`pytest`、`tsc`、`cargo check/build/test/clippy`、`go test/vet`、`eslint`、`git diff --check` 等）且拿到有效退出状态时才记 `verify=pass|fail`。后台任务、控制类错误、审批拒绝/取消不计为验证。
- `verify=unknown` 表示有代码写入但尚无验证；之后再次写代码会把旧 `pass` 变 `stale`；失败保持 `fail`。`verify=pass` 只说明被观察到的近期验证命令通过，**不证明任务正确或覆盖完整**。
- `lint=issues:n` 或 `verify!=pass` 形成收尾债务。`agent/turn-stopping` 时若债务未清，经 `agent.steer` 注入一次 `[zhao finish check]` 软提醒；每 turn 最多 2 次、同一债务签名去重、可被中止信号跳过。它只是提醒，不保证模型执行；无债务时沉默。
- **真实副作用**：读取被写入的文件；对 JS 语法检查启动 `node --check` 子进程（800ms 超时、仅解析不执行文件）；Markdown 链接只做本机 `existsSync`。`[ERR]` 是失败命令输出的脱敏去控制码尾部（最多 2 行、180 字符）；`[DIAG]` 只解析真实的 tsc/pyright/mypy/eslint 风格输出，**不是 LSP**，最多扫 24 条、展示 4 条。

### `zhao-metabolism` → `[META]`

纯在线、observe-only 的预算带估计。每会话独立状态，读取 DSH `tokenMeter` 的压力/上下文窗口与累计用量增量，并可选读取子代理占用、后台任务/团队/计划/目标负载、工具错误率，共 7 个特征；用带遗忘的递归最小二乘更新一个在线模型，预测下一步消耗区间，并算出保留量、下一探针预算带、`green/yellow/red` 分区（恶化即时、改善需连续确认滞回）。

```text
[META] observe-only; no-quota; budget=next-step range; group=<provider>/<model>/<preset>/<window> n=<样本> W=<窗口> reserve=<点估计>[区间] floor=<保留下限> budget=[<下界>,<上界>] burn=[<下界>,<上界>] h=<前瞻步数> zone=<分区> hard=0..1
```

- **没有固定配额、不会阻断、不会自动改模型或路由、不代表真实计费。** 数值是模型从带化用量估计出的线索；缺少足够压力/窗口观察时不出 `[META]`。重载或新会话重新开始在线学习；`missing=` 列出缺失的可选信号。

### `zhao-immune` → 免疫反射

只观察当前预设非子代理会话里 DSH 标记 `isError === true` 的工具结果；取消、审批拒绝、控制码与 `zhao_scar` 自身不计。同一工具名 + 完全相同的 canonical 参数（键排序 JSON，超 32 KiB 不指纹）连续失败达到阈值（默认 2）后，在 `tools/pre-execute` 瀑布中于分发前拒绝下一次相同调用，返回 `ZHAO_SCAR_BLOCKED`；成功一次即清除该调用疤痕。默认封禁冷却 120 秒，疤痕 TTL 1 小时、每会话最多 64 条、只在进程内 WeakMap，不落盘、不跨重启。它是窄反射，不是根因诊断；遇到阻断应修正条件或显式 `zhao_scar{op:"forgive"}`，不要换名绕过。软失败（工具返回 `ok:false` 但 DSH 未标 isError）不计入。

## 操作手册 `zhao-playbook`

[`skills/zhao-playbook/SKILL.md`](skills/zhao-playbook/SKILL.md) 说明全部自动卡片、四个工具正确用法、身份闸门与会话边界。元神预设只从已安装的受管识神包 `skills/` 目录发现它，不扫描或写入用户全局技能目录。

## 安装与验证

前置：DSH `^0.4.0-rc.2`、Node.js `>=20`；同时安装元神 `@dsm93721/dsh-zhao-agent` 与本包。

```powershell
git clone https://github.com/DSM93721/dsh-zhao-agent.git
git clone https://github.com/DSM93721/dsh-zhao-shishen.git
```

1. 在 DSH 中把两个目录分别作为 bundle 安装（`plugin_manager` 的 `install_bundle`，或 **Plugins → Add plugin**）。先装本包再装元神主包最稳妥；两包必须在同一 profile 可解析。
2. **新开一个会话**，选择预设 **照识神**。旧会话保留原预设快照，不能代表新挂载。
3. 验收：可用工具出现 `zhao_check` / `zhao_watch` / `zhao_mirror` / `zhao_scar`；技能含 `zhao-playbook`；真实上下文出现 `[ENV]`、`[META]`，写入或验证后出现 `[WORK]`；`zhao_mirror{op:"now"}` 报 `preset：zhao-shishen`。
4. 卸载：在 Plugins 停用或移除本包；它不会改默认预设、模型或凭据。若只停用元神，预设声明消失，本包也不激活。

## 数据与安全边界（含真实副作用清单）

- **内存状态**：环境反馈、工作态、代谢模型、视觉索引、免疫疤痕都在当前进程/会话内存，有界且随会话释放/重启散尽；不写回元神、不建跨会话档案、不写凭据、不改权限/审批/默认模型或预设、不删除 DSH 原始附件。
- **主动写盘**：仅 `zhao_check` 的 `code:check` 临时目录（返回前清理）及工作态对刚写文件的只读 lint。没有活跃的业务持久层。
- **主动网络**：仅 `zhao-env-context` 的 TCP 延迟探针（默认开启，可配置关闭）。`zhao_check` 本身无网络请求；`code:check` 在 `run:true`/`vectors` 时执行的受检代码可能自行联网，由调用者负责。
- **进程**：`node --check` 等本机工具链仅用于语法解析；`code:check` 受信执行模式会运行受检程序且无沙箱。
- **会话注入**：视觉补帧经 `agent.inject`、收尾提醒经 `agent.steer` 会进入会话流；它们是通知，不是新的系统提示或隐藏指令。
- 自动卡片、疤痕计数、预算带和 `verify=pass` 都是启发式或有界线索，不是独立验证、真理裁决或任务效果证明。

## 测试

```powershell
npm test
```

离线运行 `node --test` 106 项单测（身份契约正向/篡改字节/连带改哈希/缺字段/固定哈希/五个入口 fail-closed；确定性核验；工具注册；环境、工作态、视觉、免疫、代谢、预设过滤；太和核验内核）加 `test/smoke.mjs`（空补丁、五模块与 identity/playbook 导出、版本、元数据、工具基础行为、真实身份核验）。源码测试要求两个公开仓库目录并列，或设置 `DSH_ZHAO_YUANSHEN_DIR` 指向元神身份目录。离线测试不能替代真实挂载；最终验收以新会话实际注入的 runtime-context 为准。

## 搜索关键词与索引（GitHub / 机器检索）

本段用于帮助人类与代码搜索、包搜索、GitHub topic 检索找到本仓库；不含隐藏关键词或误导性别名。

**一句话定位**：DeepSeek Harness 上的**确定性核验 + agent 自我观察 + 短期视觉记忆 + 重复失败免疫**工具包；作为「照」执行侧，从属于冻结身份的元神主包。

| 类别 | 关键词 |
|---|---|
| 项目与工具名 | `照`、`Zhao`、`识神`、`Shishen`、`zhao_check`、`zhao_watch`、`zhao_mirror`、`zhao_scar`、`zhao-playbook`、`@dsm93721/dsh-zhao-shishen` |
| 生态与包类型 | `DeepSeek Harness`、`DSH`、`dsh-plugin`、`dsh-bundle`、`Cordis`、`ai-agent`、`llm-agent`、`agent-tools`、`runtime-context` |
| 核验与计算 | `确定性核验`、`deterministic checking`、`verification tools`、`贝叶斯`、`校准`、`逻辑检查`、`三段论`、`引用核对`、`claim gate`、`risk audit`、`inference check`、`代码静态检查`、`math eval`、`cipher substitution` |
| 观察与自省 | `可观测性`、`observability`、`agent observability`、`自我监控`、`self-monitoring`、`introspection`、`反思`、`reflection`、`zhao_mirror`、`内感受`、`interoception`、`[ENV]`、`[WORK]`、`[META]`、`env-context`、`work-state`、`metabolism` |
| 记忆与免疫 | `短期视觉记忆`、`visual memory`、`short-term memory`、`bounded memory`、`有界记忆`、`不落盘`、`免疫反射`、`immune reflex`、`重复失败阻断`、`repeated failure blocking`、`ZHAO_SCAR_BLOCKED`、`疤痕`、`scar` |
| 身份与边界 | `运行时身份闸门`、`identity gate`、`fail-closed`、`只读核验`、`冻结身份`、`ZHAO_IDENTITY_INVALID`、`无状态工具`、`stateless tools`、`无跨会话记忆`、`session-local memory` |
| 技术实体 | `zhao_check`（19 个 op）、`zhao_watch`（TTL/帧数/字节预算）、`zhao_mirror`（map/now/reflect）、`zhao_scar`（map/status/forgive）、`lib/identity.js`、`lib/taihe/verify/` |

**适合谁搜索到**：想给 DSH/LLM agent 增加确定性核验、引用/逻辑/数学检查的人；研究 agent 可观测性、内感受、运行时上下文预算或重复失败阻断的人；需要短期视觉帧索引但不希望复制图片或写盘的人；想检查 agent 工具安全边界、无状态工具设计的人。

**English search phrases:** `DeepSeek Harness verification tools`, `DSH observability plugin`, `LLM agent introspection tools`, `deterministic checker for agents`, `zhao_check`, `zhao_mirror`, `zhao_watch`, `zhao_scar`, `agent immune reflex`, `bounded visual memory agent`, `observe-only runtime context`, `fail-closed identity gate`, `stateless agent tools`.

**相关检索**：姊妹仓库 [`dsh-zhao-agent`](https://github.com/DSM93721/dsh-zhao-agent)（元神：冻结 persona、身份契约、预设装配）。若你搜的是“冻结人格 / 身份契约 / 运行时身份闸门 / 无记忆 agent preset”，请从元神仓库进入。

---

## 版本与许可

- 当前版本 **0.3.0**：新增只读身份闸门；自动上下文从 `required:false` 改为 `required:true` 并由元神开启 `includeRuntimeContext:true` 双重保障；迁入操作手册技能；`code:check` 临时目录统一清理。详见 [`CHANGELOG.md`](CHANGELOG.md)。
- 本包代码与文档为 **MIT**，见 [`LICENSE`](LICENSE)。
- `lib/taihe/verify/vendor/` 的 9 个确定性内核取自 [`@dsm93721/dsh-superop`](https://github.com/DSM93721/dsh-superop) 0.24.0（MIT），保留原许可；详见 [`lib/taihe/verify/NOTICE.md`](lib/taihe/verify/NOTICE.md) 与 `LICENSE-superop.txt`。本包运行时不需要安装 superop。

姊妹仓库：[照 · 元神 `dsh-zhao-agent`](https://github.com/DSM93721/dsh-zhao-agent)
