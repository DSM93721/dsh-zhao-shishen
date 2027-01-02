# 照 · 识神变更记录

这里只记对使用者和开发者有意义的变化：每个版本解决什么真实问题、改了什么、边界在哪。更细的字段说明见 `README.md` 与 `docs/DETAIL.md`。

## 0.19.0 — 每个子代理自己的只读停滞感官

- **解决的问题**：只读 `loop=stall(...)` 此前只在主会话的 `[ENV]` 出现。大量执行命令的子代理只看到 `[ENV-SUB]` 的 `fb=`，而真实 DSH 对前台 shell 非 0 退出报告 `isError:false`，既不计入 `toolErr`，也不会触发子代理自己的 `loop=`。子代理可能在同一障碍上换参数、换命令连败很多步，自己的卡片却没有任何跨签名停滞线索。
- **设计取向**：借鉴“把加速/感知放进每个执行核、共享同一运行时语义”的原则，把主会话已有的只读停滞便签扩展到每个子代理会话核；不移植任何外部系统代码、数据或性能主张，也不把主代理的封禁权、全局视野或收尾身份复制给子代理。
- **默认行为（识神根入口）**：`immune.includeSubagents` 默认由 `false` 改为 `'perception'`。免疫只在 `tools/result` 观察路径放行只读子代理；对计入失败只写该子代理自己的内容无关行为账本 `{at,key}`（每会话至多 16 条、10 分钟窗），返回 `{kind:'recorded',perceptionOnly:true}`，**不创建疤痕桶（连空 Map 都不分配）、不武装、不设冷却、永不拦截**。`checkBeforeTool` 与 `zhao_scar` 不传观察标记，因此只读子代理永远不会因本功能被 `tools/pre-execute` 拒绝；`zhao_scar status/forgive` 对它仍报 `tracked:false`。独立加载 `zhao-immune` 模块的默认仍是 `false`。
- **子代理看到什么**：`lib/sub-sense.js` 在 `[ENV-SUB]` 的 `fb=` 行之后读取该会话私有的只读桥；默认只读档只能多一行与 `[ENV]` 同格式的 `loop=stall(fails=N,distinct=M,span=Km)`，不出现 `scar=`。`lib/sense-text.js` 从 `env-context.js` 抽出纯格式器供根与子代理共用，根 `[ENV]` 渲染不变。子代理路径固定 `feedback` 传感器、不受根 `[ENV]` 的 `optionalBudget` 裁剪，只受 `immune.behaviorCue:false` 与 `sub-sense` 自身 `maxChars` 约束；恶意或抛错的感官提供者只丢感官行，不破坏卡片其余内容。
- **三档语义**：`false` 完全不观察子代理；`'perception'`（根预设默认）只读行为账本、只显示私有 `loop=`；`true` 保留原有完整免疫，子代理可武装、可被拦截，卡上也可同时出现 `scar=blocked:<tool>(Ns)`。程序式显式传入 `includeSubagents: undefined` 会覆盖根默认并按归一为 `false`（`map` 会如实显示）；非法值同样归一为 `false`。
- **沿用且逐会话独立**：4 次计入失败 / 至少 3 种签名 / 10 分钟窗；只在刚计入失败后显示（活动性闸门），任何其它被跟踪结果先静默并保留账本，下一次计入失败按窗口重新评估；同签名成功只删该键事件；成功的内置写或词表内 shell 写清空该会话全部行为事件；`behaviorCue:false` 隐藏显示但仍记录。主会话 `[ENV]`、兄弟子代理、其他预设都看不到这份账本；不读命令、参数正文、输出或报错文本，不向后代/根上报谁的账本。
- **边界与已知取舍**：热重载时若旧实例是显式 `includeSubagents:true` 且尚未注销，而新 `'perception'` 实例还没为该子代理记录任何失败，按会话桥仍可能短暂显示/执行旧实例的 `scar=` 与拦截；旧实例注销后消失，干净重载或单实例不出现。`published` 按会话持有桥 disposer，依赖宿主 `session/disposed` 与插件 `dispose` 清理；未做长跑堆结论。只读档的停滞历史不能通过 `zhao_scar forgive` 清除，靠成功写或窗口到期；本功能不改变 `[WORK]`、`verify`、`[HANDOFF]`、`zhao_check`，也不保证子代理一定会采信提示。
- **测试**：新增 `test/subagent-sense.test.mjs` 11 项，覆盖根预设默认与独立模块默认、零配置根接线只给触发子代理自己的卡、只读档无疤痕桶/不武装/不拦截、`false`/`true` 档、跨会话隔离、活动性闸门与进展清空、`behaviorCue:false`、内容无关 16 条上限、恶意 provider 容错及真实器官 `apply`/`dispose` 接线。全量 **299/299** 离线单测 + `smoke PASS: zhao-shishen v0.19.0` 通过。没有任何真实模型对照或效果数据，不宣称能减少绕圈或提升成功率。

## 0.18.0 — pwsh 末端管道识别：给常见的测试输出管道补上验证证据

- **单一零配置根入口（两包责任彻底分开）**：识神对外只导出 `"."`（`lib/root.js`），根入口内部装配六个器官、自己拥有全部默认参数（含 WORK/META 的 `includeSubagents: perception` 与空 `presets` 跟随挂载模式），并通过 DSH `skills.register` 自己把 `zhao-playbook` 注册到当前预设层。旧六个子路径与 `./playbook` 不再是公开导出。元神预设只剩一行无 `config` 的 `@dsm93721/dsh-zhao-shishen` 挂载，不再点名器官、不传阈值、不扫描 profile 或解析识神包找技能目录。新增 `test/root.test.mjs` 3 项；全量改为 **288/288** 离线单测 + smoke。
- **解决的问题**：0.17.0 及以前，`[WORK]` 的 `verify=` 只认命令最后一个顶层段里的字面 runner 形态。真实会话里代理几乎总把测试输出接进 PowerShell 过滤器（如 `npm test 2>&1 | Select-Object -Last 25 | Out-String -Width 260`，或 `node --test test/a.test.mjs 2>&1 | Select-String -Pattern '^✖|^ℹ (tests|pass|fail)' -Context 0,4 | Select-Object -Last 140 | Out-String -Width 260`），旧识别不认，`[WORK]` 会长期停在 `verify=unknown`。
- **新增的窄层（仅 `pwsh`、仅证据识别）**：新增导出 `extractStructuredVerifyCommand(exec)`。先走收紧后的旧字面识别；失败且工具恰为 `pwsh`、非后台时，再走末端管道层。整条命令必须以一个 `|` 管道**结尾**；末端单管道里，被选中的 runner 必须是**第一个 stage，且是整个管道里唯一可识别的 runner**。它之后的每一级都必须在封闭窄集内（cmdlet 大小写不敏感、只认规范全名不认别名）：
  - `Select-Object -Last N`：仅此精确形态，`N ∈ [1, 2147483647]`；
  - `Select-String`：只允许 `-Pattern <引号非空字面量>`（单引号可写 `''`，双引号内不得有 `$(`）与可选 `-Context <a>,<b>`（`a,b ∈ [0, 1000]`，顺序任意、各至多一次）；其余开关、缩写、位置参数或数组模式一律不认；
  - `Out-String`：只允许空、`-Stream`、`-NoNewline`、`-Width N`（`N ∈ [2, 2147483647]`）、`-Stream -Width N`、`-NoNewline -Width N`（顺序可换）；拒绝 `-Stream -NoNewline` 同用、重复开关、`-Width 1` 与溢出；
  - `ForEach-Object` / `Where-Object`：仅限 `{ $_ }`、`{ $_.Prop }`、`{ $_.Method() }` 或纯属性 / 无参方法链（如 `{ $_.Line.Trim() }`）；带参数、运算符、赋值、多条语句等不认。
- **明确不认**：白名单外的 cmdlet 与参数（`Tee-Object`、`Out-File`、`tail`、`findstr` 等）；`-First` / `-Index` / `-Skip` / `-Property` 等会提前截断或改变输出的形态；任何尾随语句（`; echo done`、`; "exit=$LASTEXITCODE"`、显式 `; exit $LASTEXITCODE`）；赋值捕获（`$out = npm test ...`）；`&&` / `||` / `&` 条件或后台前缀；bash 的任何管道；here-doc / PowerShell here-string；畸形管道；引号或行注释之外的 `<#` 块注释；任何位置出现的弯引号（U+2018–U+201F）；可执行子表达式与复杂花括号。闭集比真实 PowerShell 窄得多，合法但不在闭集内的写法有意漏识。
- **新旧两层共同的命令级守卫**：单引号外任意位置的 `$(` / `@(`、双引号内的 `$(`、引号外的任何圆括号一律拒绝；引号外遇到 `{` 时，只有整个 `{...}` 严格是 `$_` 的属性链或零参方法链才作为不透明安全单元跳过，其余立即拒绝。原因是 PowerShell 会在 native 参数位求值哈希字面量与子表达式：`runner "$(exit 0)"`、`@{x={exit 0}.Invoke()}` 这类命令可能在 runner 启动前就退出 0 或抛错，不能算作测试通过或失败。旧层的前缀也同步收紧：环境赋值只接受单引号字面量、不含 `$` 或反引号的双引号字面量、纯数字；`cd` / `Set-Location` / `Push-Location` 只接受字面量路径；`node --version` / `-v`、单个 runner 阶段或白名单消费过滤器之外的前缀不认（旧层仍保留对无害 `echo` / `Write-Output` 字面量前缀的兼容）。
- **判分与证据门槛不变**：只有结果带结构化前台退出码（`value.kind === 'foreground'`，或旧式带有限 `exitCode` 的等价对象）才记证据；纯文本、旧式 `{ok:true}`、后台、控制结果按既有规则忽略；前台超时或非零退出仍记 `verify=fail(...)`。不读输出正文判分。`verify` 记录字段、整条命令归一化后的会话内 `scope`（不同过滤器是不同 scope，旧失败仍只由同一条归一化调用通过来清除）、`stale` / `prior` / 跨轮 / 失败证据 / 预算、`[ERR]` / `[DIAG]` 全部不变。
- **已知边界**：`cd` 目标不存在且 PowerShell 默认 `-ErrorAction Continue` 时，可能在旧工作目录继续执行并退出 0 而被记为 `pass(test)`；动态子表达式、`--%`、here-string 等形态保守漏识；畸形语法可能被归因为 `fail(test)`，但命令确实非零退出、runner 并未运行；白名单中零参方法不存在时只写 stderr、退出码仍可能为 0。`verify=pass` 仍只说明被识别的那条调用退出码为 0，不证明用例充分；`verify=unknown` 不证明没跑测试。
- **不做的事**：不新增工具、op、配置键、依赖、持久化、拦截、联网或新状态；不改免疫记账、交接单或任何卡片格式（除 `verify=` 证据外）。
- **测试**：新增 `test/verify-pipeline.test.mjs` 11 项，覆盖合法管道组合、提前截断、尾随语句、条件前缀、bash 管道、here-string、弯引号、块注释、子表达式与花括号求值形态。全量 **288/288** 离线单测 + `smoke PASS: zhao-shishen v0.18.0` 通过。没有真实模型对照数据，不宣称识别率提升会带来效果提升。

## 0.17.0 — 活动性闸门：`loop=stall` 只在最近一次被跟踪结果仍是计入失败时显示

- **解决的问题**：0.16.0 的 `loop=` 只按事件窗与清空规则显示。一旦亮起，只要没有新的成功写入，普通成功（读取文件、`Write-Output ok`、只读 `view`）、取消的编辑、控制结果或未完成结果都不会让它退场，提示会一直挂在 `[ENV]` 里，哪怕模型早已继续做别的事。
- **显示规则边沿化**：行为账本的每条会话记录由 `{events:[]}` 变为 `{events:[], settled:false}`。每次计入失败把 `settled` 置回 `false` 并追加 `{at,key}`；`observeToolResultInner` 在确认会话被跟踪后先把已有记录的 `settled` 置为 `true`，再走原分支。
  - 普通 / 软成功、取消或只读 `view` 等非进展结果、控制结果、未完成结果、无键被忽略的结果：不清事件，只先让便签静默；
  - 计入失败：`settled=false`，照常追加事件；窗口内仍满足 4 次 / 3 种签名时便签立即重新显示，旧失败也可能让新提示当步就成立；
  - 同签名成功：仍只删除该签名的事件，之后按剩余事件重新评估；
  - 成功的内置写或词表内 shell 写：仍清空全部事件。
- **不变的边界**：`behaviorCue:false` 仍然优先，永不显示；默认 `true` 时还须 `settled !== true`。被免疫忽略的工具（`zhao_scar` 自身等）不进入结果观察，不改变闸门。`forgive` 的残留提示继续按原始事件算术判断，所以便签静默时，只要账本仍达阈值，`forgive` 仍会披露“行为停滞便签的历史仍有残留”。没有新配置键、工具、op、拦截分支或持久化，只多一个布尔字段，仍在会话内存的有界结构里。
- **测试**：`test/immune-behavior.test.mjs` 由 18 项增至 20 项，覆盖活动性闸门与 `[ENV]` 桥接；旧用例按新显示语义更新（成功、取消、`view` 后摘要为 `undefined`，账本仍在，并在下一次计入失败且条件仍满足时重新点亮）。全量 **274/274** 离线单测 + `smoke PASS: zhao-shishen v0.17.0` 通过。这是显示层节流，不是进展判定；没有真实模型对照数据。

## 0.16.1 — 对照开关 `behaviorCue`：只隐藏 `loop=` 便签，不动疤痕与拦截

- `zhao-immune` 配置新增布尔键 `behaviorCue`，默认 `true`；非布尔值在加载时抛 `TypeError`。设为 `false` 时行为停滞摘要返回 `undefined`：`[ENV]` 不再出现 `loop=`，但行为事件仍按原规则在有界内存里记录，疤痕的武装、封禁、失效与 `forgive` 计数全部不变。`map` 文案新增说明，并在“当前配置”行显示实际值。
- 多个 provider 热重载重叠时，较新的 `behaviorCue:false` 实例用中性空摘要遮蔽旧 `true` provider 的 `loop=`；旧实例注销后恢复。已知取舍：若旧 `true` 实例已武装 `scar=`，新 `false` 实例发布中性摘要期间 `[ENV]` 暂不显示旧 `scar=`，但旧实例的 `pre-execute` 仍会真实拒绝，旧实例注销后 `scar=` 重现。干净重载或单实例不出现。
- `test/immune-behavior.test.mjs` 由 13 项增至 18 项：默认值与类型校验、关闭后摘要沉默但事件仍记录、疤痕照常武装并可被 `pre-execute` 拦、`[ENV]` 桥接只少 `loop=` 且 `scar=` 与真实拒绝不变、热重载遮蔽与注销恢复、`false` 下 `forgive` 残留披露仍按真实事件出现。全量 **272/272** 离线单测 + smoke 通过。它不改变默认行为，也不是效果数据。

## 0.16.0 — 行为停滞便签：跨签名的连败无进展会在 `[ENV]` 显示只读 `loop=stall(...)`

- **解决的问题**：`zhao_scar` 只看同一签名重复失败。如果模型在一个障碍上不断换参数、换命令、换工具，每个签名各失败一次，刹车不触发，`scar=` 也不出现；`fb=` 只按轮计数且真实 shell 非零退出不进它。挫败感在增加，卡片上看不到。
- **新增只读便签**：免疫模块另记一份内容无关的近期失败事件（时间戳 + 签名键；每会话至多 16 条，只看最近 10 分钟）。同一会话里**至少 4 次计入失败**、来自**至少 3 个不同签名**、且期间没有成功的内置写或成功的词表内 shell 写时，`[ENV]` 才可能出现 `loop=stall(fails=4,distinct=3,span=5m)`。它只含三个整数，不含工具名、命令、参数、错误码、输出正文或路径；受 `feedback` 开关与 `optionalBudget` 约束，排在 `scar` 之后，子代理不显示。
- **只提醒，不改变任何决定**：不创建、延长或清除疤痕，不改变放行或拦截，不新增工具、op 或配置键；失败事件与疤痕共用同一判定：`isError` 非控制错误，或 `pwsh`/`bash` 前台结构化非成功退出；控制、未完成、软失败、超 32 KiB 不计。成功的内置写或词表内 shell 写清空全部事件；同签名成功只去掉该签名的事件（之后提示仍可能再次成立）；`forgive all` 清空全部事件，`forgive id/tool` 清对应键的事件。若自定义更短 TTL 或更小上限让疤痕先消失，`forgive` 文案会提示仍有行为历史。
- **阈值是工程判断**：连续跑多个预期失败的诊断命令也会触发。受控 A/B 可用 0.16.1 的 `behaviorCue:false` 做单变量对照。
- **测试**：新增 `test/immune-behavior.test.mjs` 13 项：阈值与逐签名计数、10 分钟滑动窗口与 16 条上限、各类失败/非失败的计入规则、清空与单签名删除、`forgive` 三种范围、会话与预设/子代理隔离、`observe` 模式仍提示、`[ENV]` 桥接与释放、渲染格式与预算、`scar` 优先于 `loop`、抛错 getter 不拖垮卡片、非有限或回拨时钟不抹历史、孤儿事件的披露与清理。全量 **267/267** 离线单测 + smoke 通过。没有任何真实模型对照数据证明它能减少无效试错或提升成功率。

## 0.15.0 — shell 侧修改证据：成功的词表内 shell 写命令也让旧 shell 疤痕失效

- **解决的问题**：0.14.0 只在内置 `write` / `edit` / `apply_patch` 成功时让旧 shell 疤痕失效。真实会话里模型也常用 shell 改文件：`Set-Content` 写了文件、退出码 0，之前武装的 `pwsh` 疤痕却还在，下一次瞬时失败可能被陈旧计数拦住。
- **词表判定**：若一次 `pwsh`/`bash` 调用得到结构化正常成功（`isError !== true`，前台 `exitCode === 0`、无信号、未超时、非 aborted/stopped、非沙箱拒绝/运行器失败），并且 `exec.arguments.command` 的**开头命令词**命中固定词表，也视为可能修改了工作区，清除当前会话全部 `pwsh`/`bash` 疤痕（含该命令自己的旧疤；非 shell 保留）：
  - `file-command`：`Set-Content`、`Add-Content`、`Clear-Content`、`Out-File`、`Tee-Object`、`Set-Item`、`New-Item`、`Remove-Item`、`Move-Item`、`Copy-Item`、`Rename-Item`、`Clear-Item`、`*ItemProperty`、`Export-Csv`、`Export-Clixml`、`Compress-Archive`、`Expand-Archive` 及常用别名（`rm`/`ri`/`rmdir`/`rd`/`del`/`erase`/`mv`/`move`/`mi`/`cp`/`copy`/`cpi`/`ni`/`ac`/`clc`/`rni`/`si`/`tee` 等），以及 POSIX `mkdir`/`touch`/`truncate`/`dd`/`install`/`patch`/`ln`/`chmod`/`chown`/`chgrp`/`shred`/`unlink`/`rsync`/`tar`/`unzip`/`zip`；
  - `git-worktree`：`git` 后第一个非选项词为 `apply`/`am`/`checkout`/`switch`/`restore`/`reset`/`merge`/`rebase`/`cherry-pick`/`revert`/`pull`/`stash`/`clean`/`rm`/`mv`/`init`/`clone`；
  - `package-install`：`npm`/`pnpm`/`yarn`/`pip`/`pip3`/`pipx`/`poetry`/`cargo`/`dotnet`/`apt`/`apt-get`/`dnf`/`yum`/`apk`/`brew` 的安装、卸载、更新、清理类子命令。
- **只读否决**：命中后在首个简单命令内再看至多 24 个词（遇分隔符即停），见到 `--dry-run`、`--check`、`--list`、`--stat`、`--numstat`、`--shortstat`、`--summary`、`--simulate`、`--just-print`、`--recon`、`--no-act`、`--version`、`--help`、`-WhatIf` 等只读/预览标记即否决，退回 0.14.0 规则；`git`/`rsync` 的含 `n` 短开关、`tar` 的 `t`、`unzip` 的 `l`/`t`、`zip` 的 `s`、`apt` 的 `s` 以及 `git stash list`/`show` 同样否决。
- **只可能多清，不会多拦**：只看开头命令词，不解析后续语句、引号、重定向或参数；重定向写文件、`sed -i`、`cargo fmt`/`gofmt -w`/`prettier --write` 等格式化器、`python -c`/`node -e`、构建生成器、`sudo`/环境变量前缀、`xargs`、多行脚本、持久终端都不触发，属于已知欠覆盖；带取值选项的词法误读（如 `git -C checkout status`）可能把未实际改动的成功命令当作修改，方向只会多清 shell 疤痕，不会清非 shell、不会多拦。它不验证工作区真的变好。
- **测试**：新增 `test/immune-shell-mutation.test.mjs` 11 项：词表正反例、前导空白与大小写、分隔符、包装器、路径限定、脚本/重定向/sed/构建等欠覆盖边界、成功识别时清全部 shell 疤而保留非 shell、未识别成功至多清自己同族、失败/超时/信号/控制/未完成/旧式对象/`isError:true` 一律不失效、陈旧刹车可被成功 shell 写解除、`status`/`[ENV]`/拒绝原因不泄露命令与输出。全量 **254/254** 离线单测 + smoke 通过。没有真实模型对照数据证明误清或收益比例。

## 0.14.0 — 真实壳失败传感器与陈旧失效：听见 `pwsh`/`bash` 的失败，又不误伤改代码后的重跑

- **解决的问题**：真实 DSH 把前台 `pwsh`/`bash` 的非零退出报告为 `isError:false`，退出码放在结构化 `result.value` 里；0.13.0 只认 `isError === true`，所以真实 shell 失败从未武装疤痕。另一方面，一旦开始计 shell 失败，编辑-重跑循环又会被改代码前的旧失败拦住。
- **结构化失败判定（0.14.0 重写）**：对 `pwsh`/`bash`，若最终结果带结构化前台外壳（`value.kind === 'foreground'`，或无 `kind` 但带 `exitCode` 的等价外壳）：`aborted:true` 或 `stopped` 非空、`value.sandbox.denied === true`、`value.sandbox.runnerFailed === true`，以及 `isError:true` 的 `SANDBOX_UNAVAILABLE`、`SANDBOX_PREPARATION_FAILED`、`SANDBOX_INVALID_TEMP_ROOT`、`SANDBOX_ESCALATION_REJECTED`/`CANCELLED`/`UNAVAILABLE` 都是控制结果，不武装也不清除（`SANDBOX_ESCALATION_INVALID_ARGUMENT` 仍计失败，`ZHAO_SCAR_BLOCKED` 自身不计）。否则 `timedOut:true` 记 `TIMEOUT`；`signal` 非空优先记 `SIGNAL_<名>`（名称净化并截到 24 字符）；`exitCode === 0` 且无信号记成功；非 0 整数记 `EXIT_n`；`exitCode` 为 `null` 且无信号记 `NO_EXIT`。`kind:'background'`/`'promoted'`、未知或畸形外壳、`value` 为纯字符串（持久终端只返回渲染文本）都算未完成，不武装也不清除。只有正常前台退出 0 才清该签名。
- **不保存输出正文**：结构化失败的 `errorCode` 只取上述封闭错误码，`errorMessage` 留空；stdout/stderr 文本既不读取也不保存，不进入 `status`、`[ENV]` 或拒绝原因。`status` 仍会按旧逻辑显示截断的错误码/错误消息片段，摘要行 `[ENV] scar=` 不含这些字段。
- **陈旧失效**：观察到一次成功的内置工作区修改（`write`/`edit`/`apply_patch`，以及 `str_replace_editor` 的 `create`/`str_replace`/`insert`；`command:'view'` 只读、只写 Office 私有输出库的 `document_*` 不算）时，先清除本次调用自己的同参 exact 疤痕，再使当前会话全部 `pwsh`/`bash` 疤痕失效（族签名与精确签名都算；超大 `apply_patch` 也触发）。被取消或没有任何 `completed` 提交的调用不算成功；非 shell 疤痕保留；按会话隔离。它不验证工作区真的变好，也不覆盖持久终端或外部改动。
- **测试**：新增 `test/immune-shell-sensor.test.mjs` 14 项：真实 `pwsh` 前台 `isError:false` + `exitCode:1` 归为失败并进同一族、只有正常前台退出 0 清族、超时/信号/无退出码/负退出码、`bash` 的封闭结构化错误码、信号优先于数字退出码、控制结果与后台/提升/畸形外壳既不武装也不清除、旧式 `isError` 语义不变、`observe` 模式只记录、成功内置修改清当前会话 shell 疤痕而保留非 shell、失败或缺结果的写入不触发失效、部分 `completed` 的提交触发失效、stdout/stderr/命令正文不进入摘要与拒绝原因。全量 **243/243** 离线单测 + smoke 通过。失败判定依赖 DSH 当前的前台结果形状；没有真实模型对照数据。

## 0.13.0 — 壳命令族签名：只改空白或 `description` 不再重置免疫刹车

- **解决的问题**：0.12.0 以前 `zhao_scar` 只按“完全相同的参数”签名。同一个失败命令多打一个空格、换个末尾换行，或模型只重写了工具界面说明 `description`，就会被当成一条新命令重新计数，第三次换个写法仍然不会被拦。
- **保守壳命令族**：对 `pwsh`/`bash` 的单行 `command`，仅在小型扫描器可判定的语法子集内，把 ASCII 引号外未转义的空白/制表符数量、首尾空白以及 DSH 里只用于界面说明的 `description` 视为不构成差异。以下仍算不同签名或整条回退到精确签名：ASCII 引号内或转义空白、多行脚本/heredoc、`--%`、`${...}`、bash extglob、PowerShell 弯引号、紧贴裸词/命令名或位于分隔符之后经反引号转义的 `<#`、双引号内嵌套替换、`workdir`、`timeoutMs`、`run_in_background`、权限相关参数、`command` 的任何实际变化，以及 `bash`/`pwsh` 工具名差异。不确定或语法复杂时宁可分开。
- **清除与豁免**：任一写法成功都会清除整条签名记录；达到阈值（默认 2）后下一次匹配任一写法在分发前被阻断为 `ZHAO_SCAR_BLOCKED`。`forgive id` 豁免整个签名族。原始参数序列化超过 32 KiB 不指纹。
- **可观察性**：`zhao_scar status` 的普通条目新增整数 `forms`：同一签名下见过几种原始写法（饱和下界，最多计 8 种），不含命令、描述或哈希。既有 `status`/拒绝原因仍可能显示截断的错误码/错误消息片段；不含这些字段的 `[ENV] scar=` 摘要语义不变。
- **测试**：新增 `test/immune-family.test.mjs` 14 项：引号/转义/ANSI-C/PowerShell 反引号与未转义 token 起点注释的空白保持、多行/heredoc/`--%` 回退精确、`description` 只在合格壳命令上被忽略、多种空白写法共享一族、任一写法成功清整族、`workdir`/flag/工具/引号内容不串族、`forms` 有界计数与冷却后再武装、按 id 豁免整族、控制错误不武装与 TTL 清理、原始参数超 32 KiB 不指纹。全量 **229/229** 离线单测 + smoke 通过。它不是完整 shell 解析器，也不是命令语义或根因判断。

## 0.12.0 — 生命周期标注：成员运行已结束，回执不再一直显示成还在 working

- **解决的问题**：在 0.11.0 的真实 DSH 多子代理会话观察中，子代理已经结束、不再更新回执时，树根的 `[HANDOFF]` 仍会把它显示成 `working`，`working` 计数不减、还排在 `done` 前面，最长要等 60 分钟 TTL 才消失。宿主明明通过 `subagent/start` 与 `subagent/end` 知道子代理运行何时开始、以什么原因结束，回执层此前却没有接上这两个事件。同时，成员自己的 `overlap=N` 不区分来源是可见树根还是不可见同伴，容易造成归因歧义。
- **新增 `ended=<stopReason>` 生命周期标注**：`tool-zhao` 只读订阅宿主 `subagent/start` 与 `subagent/end`。当 `subagent/end` 报告某子代理这一轮运行以当前 DSH 已知的 `completed` / `aborted` / `error` / `max-tokens` / `refusal` 结束，而它的回执仍自报 `working` 或 `blocked` 时，该回执在卡片、`status` 文本与结构化 `entry` / `entries` 里追加 `ended=<stopReason>`。`done` / `failed` 不标，树根不标；`stopReason` 是可由 backend 合并扩展的接口，未知值一律忽略不标。标注只是**宿主生命周期事实**：不改自报的 `state` / `summary` / `files` / `verify` / `next`，不删除回执、不改排序、不续 TTL、不进 `[WORK]` 或验证债，也不验证产出；`ended=completed` 不等于任务成功或回执作废，可续跑成员仍可再次被唤醒。监听器异常自吞，插件卸载时随监听一起释放；没有新增状态表、后台任务、op 或配置键。
- **标注怎样消失**：该成员下一次成功 `post` 更新同一条回执时，只去掉被更新那一条的标注（合并更新仍保留 `task/files/verify/next`）；宿主报告同一成员的新 `subagent/start` 时，清除该成员所有回执上的标注；回执过期、被淘汰、被撤回、根会话销毁或插件卸载也会清掉。标注只出现在调用者本来就看得见的条目上，隐藏同伴的 `ended` 不进入非根成员的输出。没有 `subagents` 服务而退化为每代理自己的板时，不出现标注。
- **自己的重叠计数分出隐藏份额**：调用者**自己的**回执若含隐藏同伴命中，卡片与 `status` 写成 `overlap=N(hidden=H)`，结构化条目带可选数字字段 `overlapHidden=H`，帮助成员分清“与可见树根重叠”和“需要请主代理协调的不可见同伴信号”。树根与 `all` 视角不附这种显式拆分。任何可见行的普通 `overlap=N` 仍含隐藏命中，可由相减或逐路径提交推算隐藏同伴的自报写集关系；`(hidden=H)` 只是给自己那一行的归因补充，**不是保密边界**。
- **展示名回退修正与文档澄清**：缺少 `namesOf` 等目录信息时，非根成员一律回退为 `member`，不再因会话头写 `origin:'user'` 而显示成 `lead`；归属与权限始终按内部 Agent id。操作手册、README 与实现说明统一澄清：隐藏同伴的明细不进卡片、`status` 与结构化条目，也不计入可见状态计数，但可见行的总重叠数含隐藏同伴；不要把交接单当保密通道或传递敏感路径。
- **测试与验证边界**：新增 `test/handoff-lifecycle.test.mjs` 9 项，覆盖只标 `working`/`blocked`、五种已知 `stopReason` 与非法事件、`post`/`start` 的清除与合并字段保留（含多回执时 `post` 只去被更新那条）、隐藏同伴的标注不泄露、自身 `(hidden=H)`/`overlapHidden` 与树根/`all` 不显式拆分、紧预算有界与 well-formed、插件事件接线与异常释放、非根回退。最终 **215/215** 离线单测 + `smoke PASS: zhao-shishen v0.12.0`。0.11.0 的默认视野等机械行为已在真实 DSH 多子代理会话中观察；**0.12.0 的新代码只做了离线测试与插件事件接线测试**，尚未在重载后的真实多代理会话中确认 `subagent/end` 是否送达、事件里的成员 id 是否与回执所有者一致。仍没有任何真实模型对照数据，不能宣称协同效果已提升。
- **不做的事**：不改元神包；不新增写盘、网络、后台任务、消息发送、`agent.inject/steer`、持久化或锁；仍不派活、不发消息、不验证自报、不阻断写入。

## 0.11.0 — 协同防线：独立先行视野、每成员命名空间与配额、合并更新、自报写集重叠提示

- **背景**：0.10.0 首次让同树成员共享交接单，但全员互看时，独立作业的子代理第一步就可能读到主代理或同伴的 `done` 摘要，带来锚定风险；再次 `post` 会整体替换回执，只报完成就可能静默抹掉 `task/files/next`；同 id 可被他人占用，单个成员可灌满整板；卡片装填先丢条目再缩摘录，与手册不符。
- **默认改为独立先行视野（`handoff.visibility: independent`）**：树根（主代理）看到全树回执；非根成员只看到自己的回执与树根的回执，看不到同伴的摘要；没有可见回执时卡片完全沉默。`post.overlaps`、`evicted` 与文本明细也只列可见同伴，隐藏同伴只给数量。配置 `handoff.visibility: all` 可恢复全员互看，供需要小组互审时显式选择；非法值回退 `independent`。这是读接口视野与披露脱敏，不是权限或安全隔离；树根回执仍对全体可见，主代理不应在成员独立作业时把最终答案提前写进自己的回执。
- **每成员 id 命名空间**：不同成员可以用同一个短 id，互不覆盖、互不抢占；`status{id}` 可返回多个同名可见回执，`retract{id}` 只撤自己的。**行为变化**：不再出现旧版的 `ZHAO_HANDOFF_ID_TAKEN` 与 `ZHAO_HANDOFF_NOT_OWNER`。
- **每成员配额与可见淘汰**：每次成功 `post` 先按 `maxPerOwner`（默认 8）淘汰该成员自己最旧的多余回执；仍超过 `maxReceipts`（默认 24）时优先回收发帖者自己的更旧回执，只有没有自有旧回执可淘汰的新成员首次进入满板时才全局淘汰最久一条，绝不淘汰刚贴的这条。成功 `post` 新增 `evicted`（只列可见项）与 `hiddenEvictedCount`；隐藏项只报数量。
- **合并式更新**：对已有的自己的 `id` 再次 `post`，只更新给了的字段；可选 `task/files/verify/next` 省略即保留，传 `null` 清除，给合法值替换。校验仍先于任何写板，非法输入不改看板。**0.10.0 的整体替换语义作废。**
- **只读的自报写集重叠提示**：`post` 带 `files` 时，与其他成员活回执的自报路径做规范化比较（统一分隔符、去掉多余 `.` 段与前导 `./`、忽略大小写；相同路径或祖先/子目录关系算重叠；空、`/`、`.`、`./` 视为根）。命中会在 `post.overlaps`、卡片与 `status` 的 `overlap=N` 里提示；默认独立视野下，可见同伴列明细，隐藏同伴只计 `hiddenOverlapCount` 与数量文本。它只是提示：不读磁盘、不是锁、不阻止也不回滚写入、不保证查全，文件清单本身也是自报。
- **卡片装填顺序修复**：`[HANDOFF]` 先把摘录从 48 试到 32/24/16，尽量保住当前条数；只有 16 码点仍放不下才按 `blocked → failed → working → done` 丢尾部条目。紧预算下的有界截断与 well-formed 保证不变。
- **展示名回退与遮罩加固**：缺会话头时非根成员回退为 `member`，不再可能显示成 `lead`；短根 id 的整词遮罩不再误伤其他名字。归属与权限始终按内部 Agent id，不按展示名。
- **配置接线**：`tool-zhao` 的 `config.handoff` 只读取白名单 `visibility/ttlMs/maxReceipts/maxPerOwner/maxBoards/maxRenderEntries/maxChars`，非法值回退默认；元神预设不写 `handoff` 块时使用默认 `independent`。
- **测试**：新增 `test/handoff-v2.test.mjs` 10 项，并更新 `test/handoff.test.mjs` 10 项以匹配新语义；覆盖默认独立先行视野、`all` 恢复与非法值回退、合并更新、重叠规范化与可见/隐藏明细、隐藏淘汰脱敏、自己优先回收、零清除中性文案、六条装填回归、配置白名单与展示名回退。全量 **206** 项离线单测 + smoke 通过。发布时 0.11.0 新代码仅离线验证；随后在真实 DSH 多子代理会话中观察了默认独立先行视野、隐藏重叠只报数量、合并更新与树根总览，具体边界见 README「现在的成色」。

## 0.10.0 — 协同第一块：同一子代理树共享的交接单 `zhao_handoff` 与 `[HANDOFF]`

- **问题**：主代理带多个子代理并行时，各自只看见自己的 `[ENV-SUB]` / `[WORK]` / `[META]`，主会话的 `[ENV]` 只有团队与子代理粗计数；谁领了什么、做到哪、卡在哪、自报验证了什么，只能靠长对话或逐个追问。识神此前没有跨代理可见面。
- **新增工具 `zhao_handoff`**：同树成员（根 `lead` 与各子代理）共用一块会话内回执板，按 `subagents.rootOf(agent)` 的树根隔离。`post{id,state,summary,task?,files?,verify?,next?}` 登记自己的回执（`state ∈ working|done|blocked|failed`），`status{id?}` 查看，`retract{id}` 撤回自己的，`clear` 清自己的、树根可 `all:true` 清整板。输入严格校验，未知字段、空摘要、越界与非法枚举一律拒绝且不改看板。
- **自报而不是验证**：回执是成员显式自报，返回恒带 `recorded: true`（post/status）、`verified: false`、`persisted: false`，模型可见文本恒标 `self-reported, not verified`；不验证、不扫描正文、不发消息、不派活、不写盘、不联网、不进收尾债务。结构化条目不含成员会话 id。
- **自动卡片 `[HANDOFF]`**：同树看板有可见且未过期的回执时出现，无回执完全沉默。头部给可见范围里的 `count/members/working/done/blocked/failed`；最多 6 条 `id[state/展示名] "摘录"`（可附自报 `verify=`），优先级 `blocked → failed → working → done`，同状态按最近更新。摘录最多 48 个 Unicode 码点，紧时缩到 32/24/16；清洗 ANSI、控制/格式/零宽/双向等字符，双引号变单引号；整行默认 ≤640 UTF-16 码元，保持单行 well-formed。
- **有界内存**：每条 TTL 默认 60 分钟（仅 `post` 续期，`status` 与渲染不续期）；每树最多 24 条，最多保留 64 个活跃树板（LRU）；根会话销毁清整板，子代理销毁后回执仍在，交给 TTL。没有 `subagents` 服务时退化为每代理自己的板。
- **不改元神**：不读取或修改元神包；没有新持久化、后台任务、网络调用或消息发送。
- **测试与边界**：新增 `test/handoff.test.mjs` 10 项，覆盖同树共享与跨树隔离、归属与原子性、输入校验与码点边界、TTL、回执与树板 LRU、clear 权限、卡片优先级/上限/清洗/紧预算、根与子会话销毁语义、插件接线。全量 **196** 项离线单测 + smoke 通过。真实模型协作的对照实验尚未做，本版只交付并验证机制；其中全员互见、全局 id、整体替换等初始语义随后在 0.11.0 调整。

## 0.9.0 — 验证识别更准，失败能看出是谁挂的，等价目录归一

- **能认出更多真实的测试/检查命令**：识别表改为结构化规则 `{label, runner, regex}`，覆盖 `npx`/`pnpm exec`/`yarn dlx`/`bunx` 包装、`.venv/bin/…` 与 Windows 路径前缀，以及 tox、nox、hatch、rspec、phpunit、mix、swift、flutter、zig、bazel、meson、ctest、playwright、cypress、ava、go build、dotnet build、gradle build/check、mvn package/verify、ruff check、black --check、prettier --check、cargo fmt --check、golangci-lint、rubocop、stylelint、shellcheck、yamllint 等。
- **收敛假通过**：只是改写文件的调用不再算检查通过（`prettier --write`、`black .`、`isort .`、`ruff format .`、`cargo fmt`、`go fmt`、`npm run format` 等）；空跑、只列举、只编译不运行、watch 驻留的调用不再算验证（如 `go test -run '^$'`、`go test -skip` 全匹配、`go test -n`、`mvn -DskipTests`、`gradle test -x test`、`gradle -m`、`tox --notest`/`-l`、`nox -l`、`ctest -N`、`vitest list`、`pytest --collect-only/--setup-plan`、`mocha --dry-run`、`npm test -- --passWithNoTests`、`tsc -w` 等）；显式 `=false` / `--watch=false` 等真跑写法仍保留为证据。
- **失败归属可见**：`[ERR]` 变为 `[ERR] <label>(<runner>) exit=<code>: <tail>`，例如 `[ERR] test(npm) exit=1: …`、`[ERR] lint(eslint) …`。`runner` 只取识别表内的固定小写短词，不含参数、路径或选择器；旧记录与畸形值退回旧形 `[ERR] <label> exit=…`。
- **等价目录归一**：Windows 路径分隔符、尾分隔符、`.`、大小写、`C:\sub\..` 等写法归一到同一个验证 scope；根路径与 UNC 根保留分隔符；`workdir` 不再被 trim。
- **测试**：新增 `test/verify-recognition.test.mjs`，识别矩阵 148 条、不识别 27 条、空跑/非证据 244 条逐条断言；全量 186 项离线单测 + smoke 通过。残余边界（如 `go test -run TestDoesNotExist` 这类选择器碰巧不匹配、`[ERR]` 在极紧预算下可能被硬截断）已在测试与文档中披露。

## 0.8.0 — 验证证据分得清、抹不掉、跟得上磁盘

- **未决失败按类保留**：`verify=` 带固定五类标签 `verify=pass(test)`、`verify=fail(lint,test)`、`verify=stale(test)`、`verify=prior:pass(test)`、`verify=prior:fail(test)`，`verify=unknown` 不带标签。每类最多保留最新一条未决失败（总共最多 5 条）并另存最近一次 pass；任何未决失败压过其他类的 pass，`[ERR]`/`[DIAG]` 始终来自最新的未决失败。`npm run lint` 通过不再抹掉失败的 `npm test`。
- **只有同一条调用再次通过才清除**：scope = shell 工具名 + 解析后的有效工作目录 + 整条命令折叠空白后的文本，取 SHA-256 全 64 位十六进制，只存会话内存、不显示、不落盘。换 shell 工具、`workdir`、前段 `cd`/环境变量、runner、参数、过滤选择器或路径通过，只更新“最近一次通过”，不会清掉失败。
- **外部磁盘改动也算数**：被跟踪的代码文件另存一份独立于 lint 缓存的文本见证哈希（JS 语法解析被推迟也保留；ts/py/go 等 lint 不解析的代码同样读盘见证）。文件被外部格式化、生成器改写、删除或重新出现，各计一次代码变更，旧 `verify=pass` 变 `stale`。观察到验证命令结果时先做一次有界刷新再快照，所以“先格式化、后测试通过”不会误报 stale。非代码文档/数据、未跟踪或超限文件不计。
- **测试**：新增 `test/verify-evidence.test.mjs` 16 项，覆盖按类保留、同调用清除、跨目录不互清、外部改动恰好计一次、先改后测不误报等；全量 176 项离线单测 + smoke。

## 0.7.0 — 锚点卡自解释、有寿命、丢失有提示

- **`[ANCHOR]` 显示摘录**：每条从只有 `id[status/state→by]` 变为带登记原文摘录，最多 48 个 Unicode 码点，空间紧时依次缩到 32/24/16 并以 `…` 截短；按码点切分不拆 emoji；移除 ANSI 转义，清洗控制/格式/零宽/双向/孤立代理/行段分隔字符，双引号变单引号，整行单行且 well-formed、硬上限 640 字符。摘录只是显式登记文本的回显，仍标 `recorded, not verified`。
- **先显示现役锚点**：最多 6 条，优先最近 `active`，空位才给最近被推翻的；头部给全量 `count/active/overturned` 与 `next-expiry≈…` 最近到期剩余时间。
- **过期与淘汰可见**：自上次 `clear` 起累计 `expired=`（到期）与 `evicted=`（超过 16 条上限被挤掉，淘汰最久未显式触达者）；最后一个锚点过期后短暂显示不含旧文本的 `anchors no longer tracked` 墓碑（至多 `min(TTL, 5 分钟)`），随后消失。
- **关系自洽**：`resolve` 清除陈旧箭头；`overturn` 省略 `by` 清除箭头，非法或自指的 `by`、非字符串 `reason` 整个拒绝且不改条目；重新 `mark` 已有 id 会清除其它条目指向旧记录的入站箭头，除非新记录显式 `supersedes` 重建。`status` 新增结构化 `expired`/`evicted` 字段，模型可见文本同样清洗并加引号。
- **测试**：新增 `test/anchor-card.test.mjs` 10 项；全量 160 项离线单测 + smoke。

## 0.6.0 — 静态体检跟得上磁盘，旧债不再静默消失

- **`[LINT]` 从磁盘复核**：在观察到文件操作后、`[WORK]` 渲染前、收尾债务判定前重读已跟踪文件。非 Markdown 已检查且解码文本哈希未变不重跑；变了或上次语法检查被跳过才重算；Markdown 每次重算相对断链（外部创建/删除链接目标、同一补丁后加入目标都会更新结果）；不可读/缺失/超限清空旧结论并标 `skipped`，恢复可读后再查。
- **JS 语法检查有预算且不饿死**：每次刷新最多对 2 个条目启动只解析的 `node --check`，子进程累计墙钟达 300ms 后不再启动下一个（在途可超出；单次 400ms 超时）；预算用尽的条目 `deferred` 并下次重试，起点每轮轮转。
- **旧债有界保留**：被挤出最近 8 个文件窗口但仍带 issue 的记录进入同会话内存 `retired`（硬上限 64，超出丢最旧），继续计入 `lint=issues:N`、`[LINT]` 明细与收尾提醒，直到重写、删除或磁盘确认修复；暂时不可读保留为未确认。观察到删除代码文件、或 `apply_patch` Move 的源是代码文件，都让旧 `verify=pass` 变 `stale`；Move 不再在源路径留下幽灵条目。
- **口径披露**：刷新只复用写时已有的只读 lint 传感器，不运行项目测试/类型检查/构建、不调用 `zhao_check`、不阻断、不写盘；若把“不自动执行任何检查”理解为最窄义，可配置 `lint: false` 关闭。
- **测试**：新增 `test/lint-freshness.test.mjs` 16 项；全量 150 项离线单测 + smoke。

## 0.5.0 — 去掉假警报，收敛弱成功，提前看见疤痕

- **不再误报合法 ESM 的 `.js` 语法错**：`checkJsSyntax` 对 `.js` 先按 CommonJS 检查；失败且可读（≤1 MiB）时用同一份磁盘字节经 `node --input-type=module --check` 重试，任一目标通过即不报 `js-syntax`，两者皆失败才报错并给模块目标的出错行/token。`.mjs` 只按模块、`.cjs` 只按 CommonJS。只解析不执行、不写临时文件；消除无 `type:module` 目录中的假 `lint=issues` 假债。
- **网页便签统一并让弱成功收敛**：新增 `lib/web-memo.js`，`[ENV]` 与 `[ENV-SUB]` 共用分类/计数/老化。`ok` 只表示最近一次 `web_fetch` 没报错，并在最后一次成功后约 5 分钟自动消失；失败类（`timeout/403/429/login/404/err`）保留 30 分钟；新失败立即替换旧 `ok`。仍只存 hostname/粗类/时间/连续计数，不存 URL path、query 或页面内容；`web_search` 不进入便签。
- **`[ENV] scar=`**：新增只读桥 `lib/scar-sense.js`。只有同工具同参失败达到免疫阈值或正处于封禁期时出现，如 `scar=blocked:read(87s)`、`scar=struck:zhao_check`、`scar=2[blocked:bash(87s),struck:read,+1]`，整行 ≤96 字符；只含数量、工具名、是否会被拦、剩余秒数，不含参数、参数哈希、错误码或报错正文。不自动豁免、不额外阻断。
- **测试**：新增 `test/senses.test.mjs` 7 项；全量 134 项离线单测 + smoke。

## 0.4.4 — 线索的新鲜度、历史与预算透明

- **`check=` 标旧**：同一 turn 里检查之后又发生成功的文件改动，旧结果前加 `prior:`（只表示时间顺序，不判断检查是否覆盖该文件）；之后的新检查恢复为当前。`turn/start` 清空。
- **早先的坏消息不被无关好消息抹掉**：同 turn 被新检查取代的显式不利 verdict 与 `inconclusive` 累计成行末 ` earlier=fail×1` 这样的历史计数（最多三类 + `other=N`，不含执行错误/通过/纯计算）；只是历史，不是“当前稿仍未决”的断言。
- **跨 turn 标旧**：旧 turn 的 pass/fail 显示 `verify=prior:pass` / `verify=prior:fail`，债务语义不变。
- **验证识别更严**：只采信命令最后一个顶层段的退出码（`npm test || true`、管道接 `tail`、`; echo ok`、后台 `&` 不再假通过）；引号、注释、here-doc、PowerShell here-string 里的文字不当命令；`2>&1` 等重定向不算后台分隔符；扩面到 `uv/poetry/pdm/pipenv run`、`hatch run`、`python -m unittest`、`pnpm -r`、`yarn workspaces run`、`mvn -q clean test`、`mvnw`/`gradlew` 等；信息型参数（`--version/--help/--collect-only` 等）不算执行。
- **预算透明**：`[ENV]` 对被预算跳过的非空已知信号报 `evicted=<keys>` 或计数；取消、审批拒绝与免疫拦截不计入工具错误率。
- **测试**：全量 127 项离线单测 + smoke。

## 0.4.3 — `zhao_check` 统一结果摘要，全部 20 个 op 进入 `[WORK] check=`

- 新增纯函数 `lib/check-feedback.js`。`zhao_check` 成功返回附带 `feedback: {schema: 'zhao.check-feedback/v1', scope, op, kind, outcome[, counts]}`，批量每工项一条并给顶层聚合计数。`v`、`ok`、`text` 保持原样，模型直接看到的工具文本不增加 token。
- `outcome` 只来自该 op 自己明确给出的判定：`claim:gate` → `pass/fail/inconclusive`；`risk:audit` → `pass/fail/profile_only`；`numeric:check` 带 `passed` → `pass/fail`；`logic:syllogism` → `valid/invalid/premises-contradiction`；`cipher:substitution` → `consistent/inconsistent/underdetermined`；`logic:check` → `valid/invalid/premises-contradiction`；`inference:check` → `well_formed/ill_formed`；`cite:check` → `supported/weak/unsupported/mixed`；`code:check` 只在显式子项失败时给 `fail`，否则 `result`；纯计算 op 只给 `result`，从不冒充 `pass`。
- `[WORK] check=` 优先读 `feedback`，显示如 `check=result(math:eval)`、`check=invalid(logic:check)`、`check=inconclusive(claim:gate)`、`check=mixed(cite:check)`、`check=consistent(cipher:substitution)`、`check=ill_formed(inference:check)`，批量给 `check=jobs:N[error=..,fail=..,pass=..,result=..]` 计数；旧载荷回退到 `verdict → passed → ran`。批量中 `numeric:check` 的 `passed:false`、`logic:check` 的 `INVALID`、`cite:check` 的 `mixed` 等不再被吞成笼统的 `ran`。
- 测试：新增 `test/feedback.test.mjs` 5 项；全量 117 项离线单测 + smoke。

## 0.4.2 — `check=` 从“没跑”扩展为最近一次结构化结果

- 同一 turn 中执行过 `zhao_check` 后，`[WORK]` 行末显示最近一次检查的轻量结果（单调用如 `check=pass(claim:gate)`、`check=inconclusive(claim:gate)`、`check=invalid(logic:syllogism)`、`check=fail(numeric:check)`；批量如 `check=jobs:N[err=..,fail=..,pass=..,ran=..]`），无论是否写了文件、写的是文档还是代码。
- 失败的调用（`isError`、结构化 `ok:false`、批量全部工项失败）不算执行，不清除 `check=notrun`；批量部分成功计入已执行并保留 `err` 计数。
- 只回显工具返回的结构化字段，不解析自由文本；`check=ran` 不表示通过；仍是会话内每 turn 线索，不进债务、不阻断。`checkHint: false` 可关闭全部 `check=` 提示。
- 测试：全量 112 项离线单测 + smoke。

## 0.4.1 — 写作后的 `check=notrun` 提示；`claim:gate` 可选严格声明

- 本 turn 成功写过 `.md`/`.tex` 文档、而尚未观察到一次成功的 `zhao_check` 调用时，`[WORK]` 行末出现 `check=notrun`；观察到成功调用后消失，失败的调用不清除，`turn/start` 重置，只写代码/配置不触发。它只是在场线索，不阻断、不自动运行检查、不进债务。
- `claim:gate` 新增可选 `strict: true`：必须自报 `scope{quantifier ∈ forall|exists|none, domain}` 与 `source{kind ∈ proved-here|cited|assumed|unknown}`（可附 `assumptions`），缺项或非法时不能给 `PASS`，只能 `INCONCLUSIVE` 并给 `metadataBlockers`；已有必选判据为 `FAIL` 时仍 `FAIL`。字段原样回显，只防漏写，不验证声明真伪；不传 `strict` 的旧调用完全不变。
- 测试：全量 111 项离线单测 + smoke。

## 0.4.0 — 剥离模式身份，成为元神模式内的独立工具与感知插件

- **模式身份归还元神**：模式/预设归属为「元神」（`id: zhao-yuanshen`，由 `@dsm93721/dsh-zhao-agent@0.4.0` 声明）；识神不再自称预设，也不再是模式名，只是元神模式里可替换、可修改的工具与感知插件。
- **移除身份闸门与硬编码模式 id**：删除 `lib/identity.js`、`./identity` 导出与对应测试；六个模块的 `apply` 不再读取 `yuanshen.json`、`persona.md` 或任何契约哈希，也不依赖 `DSH_ZHAO_YUANSHEN_DIR`。各模块默认 `presets: []`，表示跟随其被装配的模式；空过滤返回匹配，显式非空 `presets` 仍按原语义过滤。模式 id 由元神预设配置显式传入，识神运行时代码不含该 id。
- **新增 `zhao_claims` 与 `[ANCHOR]`**：会话内主张锚点 `mark/overturn/resolve/status/clear`；显式登记 claim id、文本、状态 `source/team/inference/unknown`、来源、被谁取代。WeakMap 会话隔离、最多 16 条、TTL 60 分钟、可 clear、重启即失；输出恒标 `recorded, not verified`，不扫描正文、不验证真实性。
- **`[ENV]` 新增 `web=` 主机可达性便签**：观察 `web_fetch` 的调用与结果，在会话内存保留最多 8 个主机、TTL 30 分钟的粗类 `ok/err/timeout/403/429/login/404`；只存规范化 hostname、粗类、最近时间与连续同类计数，不存 URL path/query、页面内容、凭据或原始错误。只占可选预算，不阻断、不改变网络探测或失败疤痕。
- **`zhao_check` 新增 `numeric:check`（op 总数 19→20）**：对 ≤6×6 的有理数/小数矩阵做精确有理消元，返回 rank/nullity/invertible、方阵 determinant、首个零空间向量，并可用 `expectRank`/`expectNullity`/`expectInvertible`/`witness`/`expectWitnessZero` 核对给定数字；只对调用者输入负责，不是证明器。
- **子代理感知三档**：`includeSubagents` 支持 `false` / `'perception'` / `true`。`'perception'` 是“能力覆盖、身份不覆盖”：子代理得到自己的 `[WORK]/[ERR]/[DIAG]/[LINT]` 与 `[META]`（按 session 隔离，不触发根会话式 finish-check）、自己的 `[ENV-SUB]`；免疫阻断默认不覆盖子代理。`true` 才是完整共享，一般不建议。
- **合并子代理感官**：原独立插件 `@local/zhao-sub-sense` 迁入本包 `lib/sub-sense.js`，作为 `./zhao-sub-sense` 导出；只对当前模式的子代理注入 `[ENV-SUB] role=subagent`（turn/ctx/window/usage/hw、工具调用/错误、`web_fetch` 主机粗类便签、workspace），不含 `preset=`/`route=` 身份与主会话全局态势；主会话与其他预设返回空。状态按 session 隔离、只在内存。独立插件已弃用，不要同时安装，否则会重复注入。
- **挂载注入修复**：`tool-zhao` 的 `inject` 改为 `['tools', 'systemPrompt']`；此前在部分 DSH 版本下注册 `[ANCHOR]` 上下文会因未注入 `systemPrompt` 导致整个模式激活失败。
- **测试与文档**：默认配置断言改为空预设列表；新增“空过滤跟随挂载模式”“显式过滤仍生效”“运行时代码不含模式 id”等回归断言；共 108 项离线单测 + `test/smoke.mjs`。

## 0.3.0 — 身份闸门、自动层复活与手册迁移

重大修复，兼容原有四个工具名和五个模块导出；业务状态边界不变。

- **新增只读身份闸门**（0.3.4 起已移除，见 0.4.0）：固定元数据与原始 persona SHA-256，五个入口在任何注册前核验身份，失败关闭。
- **恢复真实上下文注入**：`zhao-env-context`、`zhao-work-state`、`zhao-metabolism` 注册从 `required:false` 改为 `required:true`，不会再被 persona 的静态运行时开关静默过滤。
- **迁入操作手册技能**：新增 `skills/zhao-playbook/SKILL.md`；包 manifest 将 `skills` 打入发布树并导出 `./playbook`；由元神预设只发现本受管包的技能目录。
- **收敛 `code:check` 临时副作用**：私有 `sop-*` 目录统一在 `finally` 删除，语法失败/受信执行/超时也不残留；`run:true`/`vectors` 的受信代码执行能力与安全说明不变。静态 JS/Python 语法检查仍会调用本机工具进程，不宣称零子进程。
- **测试升级**：共 106 项单测 + smoke；`verify.test.mjs` 增加 scratch 清理回归；三个上下文测试改断言 required。
- **文档/本地化重写**：README、DETAIL、中英文 locale 与操作技能写明真实能力、身份关系与边界。

## 0.2.0

- 识神变为受元神管理的组件包：空补丁，五模块作为元神预设子插件；新增 `zhao_mirror` 与当前预设解析。
- 该版迁入了旧工程模块却没有手工迁移旧操作手册，且 `required:false` 的三个上下文被元神的 `includeRuntimeContext:false` 静默过滤；离线测试只验证注册值和渲染函数，未发现集成失效。
