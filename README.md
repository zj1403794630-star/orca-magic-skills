# 魔法技能（Magic Skills）

> 原名称「Skill Panel / 技能面板」，插件 key 原为 `local.skill-panel`，现更名为 **魔法技能**，插件 id 为 `magic-skills`（本地文件夹安装后的插件 key 为 `local.magic-skills`，面板 id 为 `magic-skills-panel`）；旧插件已停用并保留其存储备份。

Orca 右侧栏插件：扫描并管理 Orca bot 的技能，提供**确认弹窗后直接执行的写操作**、**直接启用/停用/删除**、**整目录快照/回退**、**独立禁用目录**、**文件级差异**、跨 bot 共享检测、以及技能之间的关联关系图。旧版遗留的待发布提案仍可在「待发布」页兼容查看/发布/丢弃。面板 UI 全中文。

> 核心机制：
> - **写操作模型（确认弹窗 → 直接执行）**：编辑保存、新建技能、导入技能（本地目录 / ZIP 压缩包）、共享（复制/软链接）、回退到历史版本、从回收站恢复、修改会话的「完成并记录版本 / 放弃修改 / 恢复检查点」点击后**不再生成待发布提案/不跳转待发布页**，而是先弹出全视口确认弹窗：展示操作摘要、风险检查、冲突/失效校验以及文件级差异/内容预览（支持分页加载更多）；可选填写操作说明。确认后由 worker 先重新校验再**直接复用原发布/提交逻辑**写入磁盘并记录版本（需要时自动快照当前整目录；失败报错且不写盘；取消不做任何改动并释放预览）。停用/启用仍为直接操作，删除需二次确认并移入 `.trash`。
> - **协议/数据兼容**：原有 `proposal.create/preview/discard/publish` 接口与 `sp.proposals` 数据保持兼容，面板不再为新操作生成提案；「待发布」页签只用于展示/处理旧版本遗留提案（可发布或丢弃，无遗留时显示空说明）。新增直接操作协议：`operation.prepare`（内存准备预览、不存提案）、`operation.preview`（分页预览）、`operation.execute`（再次校验并直接执行）、`operation.discard`（取消释放）。
> - **导入技能 = 选目标 bot → 打开文件夹（系统原生选择框）→ 自动预览 → 确认弹窗 → 直接导入**：`import.pickFolder` / `import.pickZip` 由 trusted-worker 在 Windows 上以 PowerShell `-STA` 弹出置顶的原生文件夹/文件选择框（异步、带超时、可单测 mock spawn；取消返回空路径），非 Windows/失败时保留折叠的「手动输入 / 粘贴路径」兜底。`import.inspect` 自动识别来源类型（目录或 `.zip`），先校验来源（SKILL.md frontmatter、路径安全、文件数/大小限制、风险检查、目标冲突）并返回分页预览；点击导入后 `operation.prepare` 把来源整棵树（含脚本、资源与二进制）快照到内容寻址 blob store 并生成确认弹窗预览，确认后 `operation.execute` 再次校验并直接写入目标 bot/`全局` 的 `skills/` 目录、记录 `import` 版本；目标已存在同名技能/目录时拒绝且绝不覆盖。
> - **版本快照覆盖整个技能目录**：SKILL.md + scripts/、references/、assets/ 等所有子目录与文件（递归，含二进制），内容寻址去重存储；回退时把整个目录还原到该版本状态（新增/修改/删除文件全部处理）。
> - **显式技能修改会话（`.skill-edit.json`）与自动会话**：会话标记位于技能目录内（内容可选 JSON `{ "author"?: string, "note"?: string }`，空文件/非法 JSON 仍视为打开会话）；插件自动开启的会话额外写入 `"auto": true`。刷新看到标记时**绝不追加版本**，只把当前整树保存为「检查点」（写入 blob store，可查看/恢复）；标记消失且此前有打开的会话时，按与最新版本的净差异只追加 **1 个** `session` 版本（无差异不记版本），并清理检查点与会话状态。**自动开启**：manifest 声明 `contributes.hooks`（`agent.tool.before` / `agent.tool.after` / `editor.save.before`），worker 用 `orca.hooks.on` 观察 agent 写类工具与 Orca 编辑器保存；识别到命中全局/bot 技能目录时，由插件自行创建 `.skill-edit.json`（`author` 为 bot 名称/id、agent 名或 `Orca 编辑器`，`note` 标明“自动开启”，不依赖 qoder-cn 消费 hook 返回值）；路径匹配支持绝对路径、`~` 展开以及能落到已知技能根目录的相对路径，无法解析的 workspace 相对路径与 SSH/WSL agent 交由兜底处理。**自动收尾**：`auto: true` 的会话在最后写入后空闲默认 **15 分钟**（可在面板「自动策略设置」修改并立即生效，或由环境变量覆盖）时，会在刷新/定时检查/worker 启动空闲清理扫描中自动删除标记并记录 1 个自动会话 `session` 版本；bot 自己创建的无 `auto: true` 标记按原协议永不自动收尾。**兜底自动记录**：hook 观察不到的直写（bash/外部程序）或无标记改动，刷新时自动补记 `origin: auto-write` 的「直写自动记录」版本；默认 **5 分钟**防抖窗口内的连续改动合并到同一个自动版本（可在设置区调整，0=关闭）；手动「记录为新版本」（结构化错误状态 + 历史页内联错误）仍可用。删除技能会清理活动会话标记与 `sp.session.<id>`，回收站恢复不会复活旧会话。
> - **操作前自动快照**：任何会改动已有技能目录的操作（编辑/新建/导入/共享/回退/恢复/会话操作确认执行，以及停用/启用/删除直接操作）都会先把当前整目录树记录为版本（若尚未快照）；写入只对**之后新开的会话**生效，运行中的旧会话不受影响。
> - **停用 = 移动整个技能目录到独立禁用目录**：`<技能根目录>-disabled/<目录名>/`（默认 `~/.orca/skills-disabled/`、`~/.orca/bots/<bot>/skills-disabled/`），不被扫描加载；面板有「已停用技能」区域可查看并直接启用（移回生效目录）。旧的 `SKILL.md.disabled` 机制继续兼容显示，也可直接启用恢复。
> - **刷新响应瘦身 + 懒加载分页**：`skills.refresh` 只返回摘要（名称、描述、路径、状态、计数、哈希、提案摘要），不再内联文件正文、base64 blob、版本列表或完整文件级 diff；SKILL.md 正文、资源清单、版本时间线、待处理差异、版本对比与提案完整预览都按需 lazy 请求并分页/设上限，单个响应远小于 256KiB。
> - **文件内容 blob 落盘**：因 Orca `orca.storage` 单个 value 上限 262144 字节，文件内容（含 >256KiB 的二进制）改为存放在宿主机插件数据目录 `~/.orca/skill-panel/blobs/<sha256>.json`（可用 `sp.config.blobDir` 或环境变量 `SKILL_PANEL_BLOB_DIR` 覆盖），`orca.storage` 只保留版本清单、遗留提案、来源、回收站、自动策略等小元数据；旧版遗留的 `sp.blob.*` 会在刷新时清理。
> - **刷新失败停止自动重试**：`skills.refresh` 一旦失败就暂停事件驱动的自动刷新，界面展示错误与手动「重试」按钮，避免失败后紧循环触发面板帧限流（`请求过多`）；手动重试成功后才恢复自动刷新。

## 功能

面板顶部分为五个页签：技能 / 待发布 / 版本与变更 / 共享 / 关系图。

1. **技能**
   - 扫描：
     - 各 bot 私有生效技能：`~/.orca/bots/<bot>/skills/<技能目录>/SKILL.md`
     - 全局生效技能：`~/.orca/skills/<技能目录>/SKILL.md`（默认全局目录已从 `~/.qoder-cn/skills` 调整为所有 bot 共用的 `~/.orca/skills`；旧目录若存在已安全复制、未移动/未删除）
     - 禁用目录：`~/.orca/skills-disabled/`、`~/.orca/bots/<bot>/skills-disabled/`（全部标记为已停用）
     - 旧停用文件：生效目录下只有 `SKILL.md.disabled` 的目录（兼容显示为「旧停用文件」）
   - 收集整棵技能目录树：逻辑 `SKILL.md`（旧停用文件读取 `SKILL.md.disabled`）+ 其余所有非点开头文件；文本按 UTF-8、二进制按 base64 记录哈希与内容；忽略以 `.` 开头的文件/目录（如 `.git`）；单个技能最多 500 个资源文件。同一 id 同时出现在生效目录与禁用目录时生效目录优先并给出扫描警告。
   - **显式修改会话标记**：扫描时另行读取技能目录（`dirPath`）下的点开头标记文件 `.skill-edit.json`（生效目录、禁用目录、旧 `SKILL.md.disabled` 技能都适用），仅把「是否存在、author/note 字段、mtime」作为会话状态；标记是点开头文件，**绝不进入资源清单、文件快照、树哈希、风险检查、导入或回退内容**（回退/恢复也不会触碰它，只由会话结束/放弃/恢复流程显式处理）。
   - **并排布局与展开**：默认列表/详情并排，各自限高 **480px**（较原 600px 更低，减少矮窗口双重滚动）；工具栏提供「展开详情（隐藏列表）」切换，展开后详情占满宽度并随外层页面单页滚动，可一键「恢复并排布局」。
   - **自动策略设置与迁移引导**：技能页顶部提供「自动策略设置」折叠区（查看当前生效值/来源、编辑空闲窗口与直写防抖窗口、校验 0/小数/范围、保存后立即生效并提示环境变量覆盖）；首次启动若检测到旧 `local.skill-panel` 存储或旧 `~/.qoder-cn/skills`（当前全局目录为空）会显示明确的迁移引导卡片而不是静默空列表。
   - **启用中技能列表**：按 bot / 全局分组，显示 name、description、来源、是否软链接、版本数、资源数、遗留提案数、未快照改动；支持来源筛选与搜索。手工会话显示「修改中（未完成）」，hook 自动开启的会话显示「自动修改中（空闲自动收尾）」（均带会话 note 摘要）。刷新提示会区分自动收尾的自动会话数、新自动记录的直写版本数、被防抖合并的更新数以及仍在修改中的技能数。
   - **列表与详情并排**：宽面板时左侧为可独立滚动的技能列表（含已停用技能区域），右侧为当前所选技能的详情面板；点击列表项高亮选中并即时切换详情，支持「关闭详情」回到空状态提示；面板较窄时右侧详情自动换行到列表下方，窄屏下仍保持各自可滚动可用。
   - **确认弹窗与始终可见反馈（无原生弹窗组件的降级方案）**：Orca components 面板没有 Modal/Dialog/Overlay 或 position/fixed/sticky 能力（只有流式 Box/Stack/Row 等）。所有写操作（编辑保存、新建、导入、共享、回退、回收站恢复、会话操作，以及停用/启用/删除/记录新版本/说明修改/遗留提案发布或丢弃）的确认统一渲染为**全视口模态层**：覆盖当前面板视口、居中卡片、自身可滚动，主滚动内容被替换，不会随滚动消失。直接操作确认弹窗展示操作摘要、风险检查、冲突/失效校验与文件级/内容预览（分页懒加载），可选填写操作说明；阻断项或失效状态禁用确认按钮，并在 worker 端再次校验。取消会调用 `operation.discard` 释放准备数据且不做任何改动。成功/失败/进行中反馈统一渲染在滚动区域之外的**面板级固定反馈区**，任何滚动位置都可见。代码集中在 Panel 根布局与 `renderConfirm`。
   - **已停用技能区域**（始终显示 `已停用技能（N）`）：列出禁用目录与旧停用文件中的技能（位置、来源、停用方式、遗留提案数），**条目可点击选中并高亮**，在右侧/下方详情面板展示完整详情（状态、版本、来源、停用方式、位置、遗留提案、会话等）；卡片提供「查看」「启用（直接生效）」入口，删除统一放在详情面板中（「删除」按钮二次确认后移入对应根目录 `.trash`，适用于禁用目录与旧 `SKILL.md.disabled`）；没有已停用技能时显示为空提示。
   - 技能详情明确显示状态：
     - **当前生效版本**：`vN`（生效目录整棵树的哈希匹配到的最新版本；匹配不到显示「未记录」）/ 已停用技能显示「当前记录版本」；
     - SKILL.md 哈希、目录树哈希、大小、资源数、最后修改时间、目录位置（禁用技能显示禁用目录/旧文件位置）；
     - **修改中 / 自动修改中**：检测到 `.skill-edit.json` 时显示徽标与独立提示卡片（author/note、开始/最近更新时间、检查点文件数与目录树哈希；`auto: true` 时标题/列表标注“自动修改中（空闲自动收尾）”），并提供「完成并记录版本」「放弃修改」「查看检查点」「恢复检查点」（点击后均先弹出确认弹窗，确认即直接执行）；
     - **SKILL.md 预览按需加载**：详情只带最多 2000 字符的截断预览，选中技能不会立刻循环读取完整文件；点击「查看完整内容」、切换源码或进入「编辑草稿」时才请求完整 `skills.fileContent`（最多 300000 字符并截断提示），减少刷新/切换读取量。
     - 该技能的历史遗留待发布提案（如旧版本遗留；内联卡片可发布或丢弃，新操作不再生成提案）。
   - 操作按钮：
     - **编辑草稿**：在编辑器里修改草稿并实时风险检查；点击「保存并应用修改（确认后执行）」弹出确认窗口（含文件级差异、风险检查与基准冲突校验），确认后直接写入生效目录并记录版本；取消保留草稿。
     - **停用 / 启用（直接开关）**：点击后直接调用 worker `skills.setEnabled`，立即把整个技能目录移动到禁用目录或移回生效目录（旧停用文件则恢复为 `SKILL.md`）；操作前自动快照并记录 `disable` / `enable` 版本，不生成提案。点击后显示处理中、成功/失败提示并刷新列表与详情；仅对新会话生效。
     - **共享给其他 bot**：跳到共享页，点击共享后弹出确认窗口并直接执行。
     - **删除（直接操作，需确认）**：点击后先显示「确认删除技能」二次确认卡片；确认后直接调用 worker `skills.delete`，把整个技能目录移入所在根目录的 `.trash/` 回收站（不硬删，可在回收站恢复），记录 `delete` 版本，不生成提案。已停用技能（禁用目录下的目录与旧 `SKILL.md.disabled`）同样支持该删除入口，分别移入对应 `skills-disabled/.trash` 或原技能根目录 `.trash`。取消不会产生任何改动。
     - **版本历史**：跳到「版本与变更」页。
   - 新建技能：填写表单后点击「新建技能（确认后执行）」弹出确认窗口（含生成的 SKILL.md 内容预览、目标冲突与风险检查）；确认后直接创建目录与 SKILL.md 并记录初始版本，取消关闭弹窗保留表单。
   - **导入技能**：工具栏「导入技能」打开极简导入区（不再有独立的「目标位置」「来源类型」字段）：
     - **第 1 步 选择目标 bot**：一个清晰的下拉选择，选项来自扫描到的 bots（`Bot：名称（id）`）另含「全局（~/.orca/skills）」；打开导入区时默认选中当前「来源筛选」的 bot（筛选为全局时默认全局），否则默认第一个扫描到的 bot。
     - **第 2 步 选文件夹**：主按钮「打开文件夹…」调用 `import.pickFolder`，由 worker 在 Windows 上用 PowerShell `-STA` 弹出系统原生 `FolderBrowserDialog`（置顶、异步 spawn 不阻塞其他请求、默认 110 秒超时后关闭，取消返回空路径且不报错）；次要入口「选择 zip 文件…」调用 `import.pickZip` 弹出原生 `OpenFileDialog`（过滤 `*.zip`）。非 Windows、超时或启动失败时在导入区内联显示清晰错误，并提供折叠的「手动输入 / 粘贴路径（备用）」兜底（可手动填写目录或 `.zip` 路径后点击「预览路径」）。
     - **第 3 步 自动预览**：选中路径后自动调用 `import.inspect`（**不再要求选择来源类型**：由 worker 按来源路径自动识别——目录按本地技能目录，`.zip` 文件按 ZIP 压缩包，支持 `.ZIP` 大写扩展名；其他文件/不存在路径返回清晰错误）。同时保留显式 `sourceKind: 'dir' | 'zip' | 'auto'` 参数以兼容旧调用方。预览卡片显示技能名称/描述、来源类型徽标、规范化后的目录名与目标路径、文件数/总大小/资源与二进制数量、风险检查结果、目标冲突提示，以及**分页文件清单**（每页最多 40 个，支持「加载更多文件」）与 SKILL.md 内容预览；响应保持远小于 256KiB。切换目标 bot 会自动按新目标重新预览。
     - **第 4 步 导入**：确认预览有效后点击「导入技能（确认后执行）」弹出确认窗口（`operation.prepare` 快照来源整棵树并生成文件级预览/内容预览/风险检查），确认后 `operation.execute` 再次校验并直接写入目标目录、记录 `import` 版本；取消不做任何改动且保留导入表单。预览不可导入时按钮禁用并显示原因。
     - 来源支持**本地技能目录**（目录根下直接含 `SKILL.md` 及 scripts/、references/、assets/ 等资源）和 **`.zip` 压缩包**（`SKILL.md` 位于压缩包根目录或唯一顶层目录内，支持 stored/deflate 条目）。
     - 校验：来源必须含合法 `SKILL.md`（frontmatter 非空 `name` 与 `description`）；目录名按 frontmatter `name`（回退来源目录/压缩包名）规范化为安全小写目录名（仅 `[a-z0-9._-]`，≤64 字符，规避 Windows 保留名）；限制与快照一致：最多 501 个文件（含 SKILL.md，即最多 500 个资源）、单文件 ≤ 25MB、总大小 ≤ 50MB、ZIP ≤ 100MB 且条目 ≤ 2000；跳过 `.` 开头条目/目录与 `__MACOSX`；目录来源中的符号链接必须解析在来源目录内（逃逸即拒绝），ZIP 中的符号链接/加密/分卷/ZIP64 条目直接拒绝；路径穿越（`..`）、绝对路径、重复路径、Windows 非法文件名字一律拒绝。
     - 目标冲突：目标目录已存在同名目录，或目标 bot/全局已存在同 `name`（不区分大小写）或同目录名技能时，预览显示冲突且「导入技能（确认后执行）」禁用；确认窗口与 `operation.execute` 也会再次校验并返回 `conflict`，**绝不静默覆盖**。
     - 确认导入后新技能出现在技能列表与详情：列表/详情标记「从本地目录导入 / 从 ZIP 压缩包导入」，详情「导入来源」记录显示来源类型、来源路径、文件数与导入时间；版本时间线记录 `import` 版本（来源信息写入版本说明）。
   - 回收站：列出删除到 `.trash/` 的目录，点击「恢复技能（确认后执行）」弹出确认窗口，确认后直接移回原位置并记录恢复版本；取消不做任何改动。

2. **待发布**（仅历史遗留提案）
   - 新操作不再写入待发布提案；此页签只保留展示和处理旧版本遗留提案（无遗留时显示「没有遗留待发布提案」说明）。每条卡片显示：
     - 类型标签（编辑草稿/新建技能/导入技能/共享技能/停用/启用/删除/回退/恢复）、标题、创建时间、可发布状态；
     - 操作描述、目标路径/来源/禁用目录/回收站等详情；
     - **风险检查**（通过 / 提示 / 阻止发布）；
     - **文件级差异预览**（新增/修改/删除文件、大小、二进制标记；新增/删除/修改的 UTF-8 文本文件行级 diff，按 GitHub 风格显示绿色新增行、红色删除行、中性上下文行、行号与 hunk 头；新建/共享附 SKILL.md 内容预览）；
     - 失效原因（如基准过期、目标冲突、版本已一致、回收站记录不存在等）。
   - 遗留提案完整预览（文件级差异分页 + SKILL.md 行级 diff + 新建/共享的内容预览）默认按需加载：点击卡片上的「加载文件级预览」或在发布确认时自动请求 `proposal.preview`；刷新里的提案只带摘要与统计（新增/修改/删除文件数、是否可发布、失效原因）。
   - 遗留提案「发布提案」打开确认卡片：展示同样的预览 + 可编辑「发布说明」+「发布只对新会话生效」提示；确认执行后才会真正写磁盘/记录版本；存在阻断错误或失效时不可发布（兼容旧数据，行为与之前一致）。
   - 「丢弃提案」需二次确认，只删除提案记录，不改动生效目录与版本历史。

3. **版本与变更**
   - 首次扫描（无标记且无任何版本）自动建立整目录基线快照；之后编辑/新建/导入/共享/回退/恢复/启停/删除直接执行（或历史遗留提案发布、`publish`/`create`/`import`/`disable`/`enable`/`delete`/`restore`/`rollback`）、执行/回退前自动保留（`backup`）、手动记录（`manual`）、显式/自动修改会话结束或空闲收尾（`session`）以及直写兜底（`auto-write`）都会记录为整目录版本。旧数据里已有的 `external` 版本仍正常显示为「外部修改（旧）」。
   - **显式/自动修改会话**：刷新看到 `.skill-edit.json` 时进行中不产生版本，只保存检查点；标记消失且此前记录了打开的会话时，与最新版本比较，有净差异只追加 1 个 `session` 版本（手动结束备注 `会话结束：...`；空闲自动收尾备注 `自动会话收尾（空闲 15 分钟，作者：...；说明：...）：...；文件变化：新增 x、修改 y、删除 z`），无差异不记版本，并清理检查点与会话状态。从未有任何版本的新技能首次被扫到且带标记时也不建基线，结束时把最终状态记为第一条 `session` 版本。`auto: true` 的标记由 hook/插件自动开启，空闲超时也会走同一收尾逻辑。
   - **未声明的直接写盘（兜底）**：没有 `.skill-edit.json` 且无打开会话记录时，刷新发现整树变化会**自动补记** 1 个 `origin: auto-write` 版本，标签「直写自动记录」，备注含“检测到未声明直写（可能来自 bash/外部程序）”与文件变化统计；连续改动若距最近一个 `auto-write` 版本 **5 分钟**内，则原地合并更新该版本快照与时间（避免刷新刷屏），超过窗口才追加新版本。`history.recordCurrent`（手动「记录为新版本」）仍保留可用。插件自己的发布/回退/停用等操作仍照旧记版本并自动 backup；旧 `external` 仅作为历史标签兼容显示。
   - 时间线标记「最新」「当前生效」；`session` 版本显示为「会话提交」（自动收尾/自动会话结束的版本带「自动会话」徽标），`auto-write` 显示为「直写自动记录」。
   - **相邻版本对比（自动）与平滑切换**：进入「版本与变更」或点击时间线任一版本后，自动对比该版本与前一版本（最新版本默认对比 `vN-1 → vN`；最早的 `v1` 对比空基线，不再要求手动选两个版本）。顶部用 `v1 → v2` / `空基线 → v1` 按钮组切换相邻版本对；点击时间线卡片上的「对比 …」也会切换。切换时不会重新加载技能详情/版本列表，也不会触发刷新；旧的 diff 会保留到新 diff 加载完成后原地替换，对比区顶部有固定高度状态槽显示局部 loading（不使用会在滚动容器上方插入提示行的全局 busy 反馈），避免面板闪烁、高度塌陷和滚动位置跳动。每个技能+相邻版本对（含「加载更多差异文件」翻页后的合并结果）在面板内存中缓存最近 24 组，来回切换同步秒开、不重复请求 worker。已加载版本超过一页时，更早的相邻对会在「加载更多版本」后可对比。
   - **改动日期时间（本地时区）**：版本时间线卡片头部显示 `改动时间：YYYY-MM-DD HH:mm`（精确到分钟）与相对时间辅助，底部记录行补充 `记录时间：YYYY-MM-DD HH:mm:ss`；历史页顶部当前生效版本徽标也带该版本日期时间。相邻版本对比区域顶部显示 `对比版本时间：v1（YYYY-MM-DD HH:mm） → v2（YYYY-MM-DD HH:mm）`，diff 结果卡片头显示 `改动时间：v1（...） → v2（...）`，相邻对按钮 tooltip 同步带时间；历史版本详情中的「最新版本时间」与未记录差异检测区显示最新版本记录时间及 `当前目录检测参考时间`（扫描/刷新时间），pending diff 卡片头标明 `当前磁盘内容 vs 最新快照 vN（时间） · 检测于 时间`；技能详情 KeyValue 显示「最新版本时间」（含秒）。
   - **GitHub 风格代码 diff 卡片**：每个变更文件一张卡片，头部显示 `新增`（绿）/`修改`（黄）/`删除`（红）徽标、路径、大小与 `+N`/`-N` 行数徽标；有 diff 时逐行渲染，新增行绿色背景 + `+` 标记、删除行红色背景 + `-` 标记、上下文行中性、hunk 头（`@@ -old,count +new,count @@`）灰色条，每行带旧/新行号窗格：旧/新行号列按当前 diff 页最大行号位数统一计算固定像素宽度（至少 40px，例如 4 位数行号为 48px）并右对齐、`shrink={false}` + `minWidth/maxWidth` 锁定，删除行旧号有值新号留空占位、新增行旧号留空新号有值、上下文双列齐值；`+`/`-`/空格标记列独立固定 22px 居中且不收缩；正文列 `grow shrink minWidth=0`，长行折行只在正文列内续行，不会挤动行号/标记列。hunk 头与截断提示行复用相同的空行号/标记占位列，hunk 行使用 muted 背景 + 边框 + 纵向留白与代码行分离清晰。新增与删除的 UTF-8 文本文件同样返回行级 diff；二进制文件显示哈希变化且不显示行级 diff，超大文件/超出响应预算/规范化后内容一致都有明确说明。`SKILL.md` 的 diff 也使用同一卡片样式。因声明式面板组件不开放自定义 CSS/编辑器，颜色与布局使用 Orca 的 `Box background`（`success`/`danger`/`muted`/`card`）、`Badge`/`Text tone` 与固定宽度 `Box` 行号列实现，长行缩进用不换行空格保留。
   - **历史详情按需刷新**：只有当前在「版本与变更」页时才随后台刷新重载详情/版本列表/pendingDiff；在其他页时仅标记 dirty，切回历史页再加载，避免后台刷新重复请求。记录新版本失败等动作错误使用结构化 `lastActionErrorAtom`（kind+skillId+message），在历史页内联显示「记录未完成」，不依赖中文文案前缀匹配。
   - 与最新快照检测：无活跃修改会话时实时对比当前技能目录整树与最新快照，展示未记录的文件级变化与 SKILL.md 行级 diff，可「记录为新版本」（只写版本库，不改磁盘）；当处于手工或自动修改会话进行中时，改为展示会话状态（作者/说明/时间）与检查点信息，并提示“完成后或空闲后自动记录”，不显示未记录改动/手动记录，避免手动记录破坏会话单版本协议。
   - 写变更说明：可为任意历史版本补充/修改说明。
   - **回退到此版本（确认后直接执行）**：点击时间线按钮弹出确认窗口，展示目标版本与整树文件级差异（修改/新增/删除）和风险提示；确认时再次校验当前目录不等于目标，自动快照当前整树，整树还原到该版本（修改/新增文件恢复、目标不存在的文件删除、清理空目录、保留启用/停用状态、不触碰点开头文件），并记录 `rollback` 版本；取消不做任何改动。

4. **共享**
   - 同名技能分组（frontmatter `name` 或目录名相同）判定「内容一致」（SKILL.md 哈希相同）或「内容漂移」；标注全局来源、软链接、同路径、来源记录。
   - 共享表单点击后弹出确认窗口（`operation.prepare`）：软链接（目标 bot `skills/` 下创建指向源技能真实目录的目录链接；Windows 用 junction）或复制并记录来源（复制整个技能目录，记录来源/时间/哈希并记录 `import` 版本）；预览显示新增文件列表（复制）或链接目标（软链接）与源内容风险检查；确认后直接写入目标 bot 生效目录并记录版本，取消不做任何改动；目标存在同名目录/技能时窗口显示失效原因且拒绝执行。

5. **关系图**
   - 四类关系（`src/core/relations.ts` 纯函数、可单测）：
     - **提及/引用**：SKILL.md 以整词（`[A-Za-z0-9_-]` 边界，忽略大小写）提及另一技能 frontmatter name 或目录名（长度 ≥ 3）；同名技能自提及不计入（老板已认可保持现状）。
     - **共享资源**：两个技能含有内容相同（sha256 相同、非空）的资源/脚本文件。
     - **同 bot 共现**：同一个 bot 私有 `skills/` 目录下共同安装的技能。
     - **同名共享**：同名技能跨 bot 或全局 ↔ bot 安装（一致/漂移、是否软链接/同路径）。
   - 展示：以所选节点为中心的**关系树**（分支按关系类型分组，点击叶子切换中心并高亮邻居）+ **关系邻接图**（行/列=技能节点，格子=边类型符号，点击行列选择节点、点击格子查看来源）+ 节点详情 + 边明细与来源说明（提及行号摘录、共享资源路径/哈希、共现 bot、同名一致/漂移等）；支持按关系类型筛选。

## 显式技能修改会话协议（`.skill-edit.json`）

**给 bot / 写者的使用说明**：常规情况下可在修改前写入 `.skill-edit.json`（推荐 `{ "author": "bot 名称", "note": "这次改了什么" }`），改完后删除标记；即使写者不主动创建标记，插件也会在检测到写类工具调用时自动开启（`auto: true`），并在 hook 观察不到时用刷新兜底自动记录。下一次面板刷新（`skills.refresh` 或面板自动/手动刷新）即可把整个会话的净变化记录为 1 个版本；不要每改一步就删标记再重建，否则每次都会各记一个版本。

- **标记位置**：技能目录内（生效目录、`skills-disabled` 禁用目录、旧 `SKILL.md.disabled` 技能均读取 `dirPath/.skill-edit.json`）。
- **标记内容**：可选 JSON 对象，字段均可省略：`{ "author"?: string, "note"?: string, "auto"?: boolean }`（`author`/`note` 会 trim，最长 200 字符；插件自动开启时写入 `auto: true`）。空文件、非 JSON、数组或非法 JSON 一律仍视为**打开会话**，使用默认说明（界面显示「未填写」），不报错。
- **自动开启（Orca hook）**：manifest 的 `contributes.hooks` 声明 `agent.tool.before`、`agent.tool.after` 与 `editor.save.before`（Orca `>=1.4.248`，`src/core/hookWatcher.ts` 负责工具名/路径启发式匹配）：
  - 写类工具（如 `Write`/`Edit`/`MultiEdit`/`apply_patch`/`write_file` 等；`Read`、`Grep`、`Bash` 等不触发）的输入路径若落在 `globalSkillsDir`、`<botsDir>/<bot>/skills` 或其 `-disabled` 根目录内，且技能目录存在，worker 会在该技能目录创建/触碰 `.skill-edit.json`（`auto: true`），并写入最小 `sp.session.<id>`。
  - `author`：bot 技能优先使用 `bot.json` 名称与 bot id（如 `开发主管（bot-1）`），全局技能使用 hook 事件里的 agent 名（如 `qoder-cn`）；`note` 形如 `自动开启：<agent> 调用 <tool> 写入 <相对路径>（空闲 15 分钟自动收尾）`。`agent.tool.after` 再次触碰标记（把空闲计时从工具完成时刻开始）并在新建技能场景补创建标记。
  - **Orca 编辑器保存**：`editor.save.before` 的 `path` 命中技能目录时同样创建/触碰 `auto: true` 标记（`author: Orca 编辑器`，`note: 自动开启：Orca 编辑器保存 写入 ...`）；`.skill-edit.json` 自身保存会被忽略，不会覆盖手工标记。
  - 插件不消费/不依赖 hook 返回值（qoder-cn 等 agent 只上报、忽略 hook 结果），而是由 worker 自己写标记/维护会话；若已存在 bot 自己创建的**无 `auto: true`** 标记则保持不动。
  - **相对路径支持**：路径匹配会展开 `~/...`；对相对路径依次尝试直接拼到已配置的全局/bot 技能根目录及其父目录（如 `skill-a/SKILL.md`、`skills/skill-a/SKILL.md`），且只在目标技能目录确实存在 `SKILL.md`/`SKILL.md.disabled` 时命中。**仍无法解析**的情况：workspace 相对路径不在已知技能根目录下、SSH/WSL 上的 agent 工具（Orca 当前 agent hook 不覆盖远端）、shell 命令内写文件（bash/外部程序）或未安装 managed agent hooks 的运行时；这些情况由刷新时的直写兜底 `auto-write` 处理，不会丢改动。
- **自动收尾规则**：
  - 仅 `auto: true` 标记自动收尾；bot 手工创建的标记（无 `auto: true`）仍按原协议，不会被自动关闭。
  - **可配置策略（M5）**：默认空闲 **15 分钟**、直写防抖 **5 分钟**。保存值存放在插件自身 storage 的 `sp.autoPolicy`（`{ autoSessionIdleMinutes, autoWriteDebounceMinutes }`），可在面板「自动策略设置」里查看/修改；校验规则：数字、范围 `0–1440` 分钟、最多 2 位小数（`0.5`=30 秒）；**0 表示关闭**对应自动行为（空闲 0=不自动收尾，防抖 0=不合并直写批次）；保存后 worker 立即更新运行时策略并重排现有自动会话定时器（缩短窗口会尽快收尾，空闲 145 等超限拒绝并内联提示）。环境变量仍优先于界面保存值：`SKILL_PANEL_AUTO_SESSION_IDLE_MINUTES`/`SKILL_PANEL_AUTO_SESSION_IDLE_MS`、`SKILL_PANEL_AUTO_WRITE_DEBOUNCE_MINUTES`/`SKILL_PANEL_AUTO_WRITE_DEBOUNCE_MS`；面板会显示当前生效来源（环境变量/面板配置/默认值）并禁用被环境变量覆盖的输入，保存其他字段时只发送可编辑字段。
  - 空闲判定发生在**每次 `skills.refresh`**（含面板打开/手动刷新/事件刷新）、worker 为自动会话安排的 `setTimeout` 定时检查，以及 **worker 启动时的一次性空闲自动会话清理扫描**（防止 worker 被回收期间定时器丢失导致长期不收尾；只处理带 `auto: true` 的标记，不提前建立其他技能基线）；超时后自动删除标记、清理会话并对比最新版本：有差异/首次版本记录 1 个 `session` 版本（备注 `自动会话收尾（空闲 N 分钟，作者：...；说明：...）：...；文件变化：...`），无差异只结束不记版本。`RefreshResult.autoSessionRecorded` 统计自动收尾数量，面板提示并显示「自动会话」徽标。
- **删除与恢复的会话规则（M1）**：删除技能时先取消活动会话——移除目录内 `.skill-edit.json` 并清理 `sp.session.<技能id>`（包括检查点摘要），然后才把目录移入 `.trash` 并写 delete 版本；失败回滚时恢复原会话标记与存储状态。恢复回收站时也会防御性清理从旧回收站条目残留的标记与孤儿 `sp.session.<id>`，因此「会话中删除 → 恢复」不会复活旧会话、不会意外自动收尾，也不会误记 `session` 版本。
- **开始 → 修改中 → 结束**：
  1. 写者创建 `.skill-edit.json` → 写文件/改脚本/删资源（中间态可以任意多次）。
  2. 每次 `skills.refresh` 看到标记：**不追加任何版本**（即使技能从未有版本也不建 baseline），把当前整树写入 blob store 并记录检查点（`sp.session.<技能id>` 只存摘要，清单 `filesHash` 与内容在 blob store）；`SkillSummary` / `skills.detail` 的 `session` 字段返回 `{ active: true, markerFile, auto?, author?, note?, startedAt, updatedAt, checkpoint? }`；刷新响应带 `sessionsActive` / `sessionRecorded` / `autoSessionRecorded` / `autoRecorded` / `autoMerged`（`externalRecorded` 保留为 0 兼容旧字段）。
  3. 写者删除 `.skill-edit.json` → 刷新检测到「此前记录该技能处于打开会话且标记消失」：把当前整树与最新版本对比，**有差异只追加 1 个 `session` 版本**（时间线标签「会话提交」，备注含会话 author/note 与 `文件变化：新增 x、修改 y、删除 z`），**无差异不记版本**；随后清理检查点清单与 `sp.session.<技能id>`。从未有任何版本的新技能在此时把最终状态记为第一条 `session` 版本。
- **未声明的直接写盘（兜底自动记录）**：没有 `.skill-edit.json` 且 storage 中没有打开会话记录时，刷新发现整树与最新版本不同会自动补记 `origin: auto-write` 的「直写自动记录」版本（备注说明可能是 bash/外部程序，并含文件变化统计）；若最新版本本身是 `auto-write` 且距其 `at` 在防抖窗口内（默认 **5 分钟**，可在面板「自动策略设置」修改，或由 `SKILL_PANEL_AUTO_WRITE_DEBOUNCE_MINUTES`/`SKILL_PANEL_AUTO_WRITE_DEBOUNCE_MS` 覆盖；配置/环境变量为 0 时关闭合并，每次直写新建版本），则原地更新该版本的文件快照/哈希/时间/备注（“已自动合并连续改动”）而不是追加新版本；超过窗口才新建下一批。`RefreshResult.autoRecorded`/`autoMerged` 分别统计新建与合并数量。`history.recordCurrent`（手动「记录为新版本」）仍可用（例如刷新前刚发生新改动时手动留存，成为 `manual` 版本）。插件的发布/回退/停用等自有写操作仍照旧自动快照并记版本。
- **未关闭的手工会话（写者崩溃/忘记删标记）**：**手工会话**不会自动超时、不会自动记版本；面板持续显示「修改中（未完成）」，详情页提供手动操作（点击后弹出确认窗口展示差异/风险，确认后直接执行并写磁盘/记录版本）；**自动会话**（`auto: true`）会按上面的空闲规则自动收尾，同样保留这些手动兜底操作：
  - **完成并记录版本**（`session-commit`）：确认后直接删除标记并按最终状态记录 1 个版本（等价会话提交；无差异仅结束会话不记版本；从未有版本时记录第一条版本）。
  - **放弃修改**（`session-abandon`）：确认后直接删除标记；有历史版本时把整个目录恢复到最新版本状态且不新增版本；无历史版本时保守处理（不删除/不还原/不记录任何文件，仅删除标记并保留磁盘内容，给出清晰提示；下一次无标记扫描会按首次基线建立版本）。
  - **查看检查点 / 恢复检查点**（`session.checkpoint` 分页接口 + `operation.prepare/execute`）：查看当前会话检查点的元数据、分页文件清单与 SKILL.md 预览；确认窗口在准备时固定捕获检查点快照，确认后把整目录恢复到该检查点（不记版本、不删除标记，会话继续进行）。
- **响应大小**：`session` 摘要与检查点摘要都很小；`session.checkpoint` 按 `fileOffset`/`fileLimit`（默认 30、最大 50）分页并内联截断到 12000 字符的 SKILL.md 预览，满足 `< 262144` 字节；检查点清单不写入 `orca.storage` 单值。

## 「只对新会话生效」的机制与依据

- 面板的隔离机制：**编辑、新建、导入、共享、回退、恢复、会话操作点击后先弹出确认弹窗（`operation.prepare` 仅内存准备预览，不改动生效目录/版本；导入会快照来源到内容寻址 blob store）；只有确认（`operation.execute`）才重新校验并直接写磁盘/记录版本**。停用/启用与删除是直接操作（删除需二次确认），由 worker 立即执行并记录版本。所有操作都会提示「只对新会话生效，运行中的旧会话不受影响」。
- **并发防护**：所有会写盘/生成提案/发布/丢弃/启停/删除/会话操作/保存草稿/保存自动策略的按钮在 `busyAtom` 或 `refreshingAtom` 生效时统一禁用；`runRequest`/`createProposalAction` 入口还有并发守卫，重复点击会提示「已有操作正在进行中」并忽略，避免双击并发写盘或重复提案。
- 生效目录就是各 bot / 全局的 `skills/` 目录（禁用目录在 `-disabled` 同级目录，不被视为生效技能）；新会话启动时扫描 `skills/` 目录注入/读取技能清单，因此发布后才启动的新会话才会加载新结果。
- 运行中的旧会话不会因为提案生成/草稿保存而受到任何影响（提案完全不在生效目录里）；发布写入/移动后，面板不会重启或通知已有会话重新加载它们启动时拿到的技能上下文。
- 对 Orca 侧的核实：`resources/app.asar` 中可以看到 Orca 对 bot `skills` 目录的文件监听与目录链接同步逻辑（`skillsDir`/`watching`/`.claude/skills`、`.agents/skills` 链接）以及 Pi 的手动 reload 命令；不同 agent 运行时是否会在运行中重新读取 `SKILL.md` 并不一致。因此面板把「新会话重新扫描生效目录」作为隔离边界；如需保证任何运行时都不热更新旧会话，需要与 Orca/各 agent 运行时进一步确认（见「已知限制与待老板决定的问题」）。

## 风险检查（提案预览、发布前强制）

`src/core/risk.ts`（与面板共享同一套纯函数，编辑器实时显示，worker 在创建提案/发布时校验）：

- **阻断错误**
  - 内容为空 / 只有空白；缺少有效 frontmatter（必须以 `---` 开头并以 `---` 结束）或缺少 `name`。
  - 破坏性命令模式：删除根目录/家目录/系统目录/盘符的 `rm -rf`（含 `-r -f` 分开写法）、`mkfs*`、`format 盘符:`、`del /f /s /q 盘符`、`rd /s /q 盘符`、`Remove-Item -Recurse -Force 根路径`、`dd if=/dev/... of=/dev/sdX`、`chmod -R 777 /`、fork 炸弹。
  - **对哪些提案阻断**：`edit`（创建提案与发布都强制）、`create`（预览/发布强制）、`share`（源 SKILL.md 预览/发布强制）、`import`（预览显示并阻断发布会阻断生成按钮/发布）。`disable`/`enable`/`delete`/`rollback`/`restore` 的风险检查结果仅作提示，不阻断（例如用来停用/删除有风险内容的技能，或回退到历史版本）。
  - **导入的资源文件检查**（`analyzeResourceContent`，仅用于 `import`）：对导入的技能中的 UTF-8 文本资源（脚本、参考文档等，每个文件最多扫描前 200000 字符）同样执行破坏性命令正则（命中为 `resource-*` 阻断错误）与疑似私钥/API Key（`resource-possible-secret` 提示），避免把危险脚本静默带入目标 bot；二进制文件不做文本扫描。
- **提示（不阻止）**
  - `name` 不是小写字母/数字/连字符；缺少 `description`；frontmatter 之后正文为空；`name` 与目录名不一致；疑似私钥/API Key。
- 规则列表集中在 `src/core/risk.ts` 的 `DESTRUCTIVE_RULES`，可调整；范围删除（`rm -rf ./dist`、`/tmp/xxx`、`~/project/tmp`）不会误报。

## 直接操作确认流程与遗留提案兼容

- **确认弹窗后直接执行（新操作）**：面板点击编辑保存、新建、导入、共享、回退、回收站恢复、会话完成/放弃/恢复检查点时，调用 `operation.prepare(input)`；worker 在内存中构建操作草稿（**不写入 `sp.proposals`**）、复用原有 preview context 生成摘要（标题/描述/详情/风险检查/冲突失效）与首批文件级差异/SKILL.md diff/内容预览，并返回临时 token；token 保存在 worker 内存的有界 Map（30 分钟 TTL、最多 24 个，取消/执行后立即删除）。`operation.preview(token, fileOffset, fileLimit)` 按现有差异预算分页加载更多文件。确认弹窗展示摘要、风险检查、冲突/失效原因、文件级差异/内容预览、可选操作说明，阻断或失效时禁用确认按钮。
- **执行与安全**：确认时调用 `operation.execute(token, note)`；worker 先取出 token、调用 `validatePreparedOperation` 按当前磁盘/版本库重新计算预览并校验（阻断项 → `invalid_params`，失效/冲突 → `conflict`/`invalid_params`），通过后调用与旧提案发布共享的 `executePreparedOperation` 分支：复用 `publishEditForSkill`、`createSkillWithVersion`、`publishImportSkill`、`shareSkill`、`rollbackSkill`、`restoreTrash`、`commitSkillSession`、`abandonSkillSession`、`restoreSessionCheckpoint` 等既有原语（自动快照、版本记录、原子写与失败回滚保持原样）。失败抛出清晰错误，不写盘；成功后 `changed('operation-<kind>')` 让面板刷新。取消调用 `operation.discard(token)` 仅释放内存准备数据，不改动技能目录、版本或 `sp.proposals`（导入在 prepare 时仍会把来源快照写入内容寻址 blob store 以便预览/确认复用，取消不会写入目标目录或提案）。
- **遗留提案兼容**：`proposal.create/preview/discard/publish` 协议与 `sp.proposals` 数据格式保持不变；面板不再调用 `proposal.create`，仅在「待发布（仅历史遗留）」页展示已有提案并允许发布/丢弃。`publishProposal` 复用同一 `executePreparedOperation` 分支，旧数据行为不丢失。

## 遗留提案模型（旧数据兼容）

- 存储：历史遗留待发布提案保存在 `sp.proposals`（插件私有存储）；每条提案含 `id`、`kind`、`createdAt`、`note` 与类型载荷：
  - `edit { skillId, baseHash, baseTreeHash, content }`：同技能重复生成会更新已有编辑提案。
  - `create { scope, botId?, dirName, name?, description?, content? }`
  - `import { sourceKind: 'dir'|'zip', sourcePath, scope, botId?, dirName, name, description, filesHash, skillHash, treeHash, fileCount, resourceCount, binaryCount, totalBytes, issues }`：`filesHash` 指向 blob store 中用 utf8 保存的内容寻址文件清单（`TreeFile[]`）；来源文件内容在生成提案时存入 blob store，因此预览/发布内容固定、与来源后续变化无关；同目标（scope + botId + dirName）重复导入会替换已有 `import` 提案；`issues` 在创建时根据快照计算并随提案保存。
  - `share { sourceId, targetBotId, mode }`
  - `disable { skillId }` / `enable { skillId }` / `delete { skillId }`
  - `rollback { skillId, versionId }`
  - `restore { trashId, skillId }`
  - `session-commit { skillId }`：手动「完成并记录版本」；发布时删除 `.skill-edit.json`，有净差异（或此前没有任何版本）只追加 1 个 `session` 版本，无差异仅结束会话不记版本；清理检查点与会话状态。
  - `session-abandon { skillId }`：手动「放弃修改」；发布时删除标记；有历史版本则把整目录恢复到最新版本状态（不新增版本）；无历史版本时保守处理（不删除/还原/记录任何文件，保留当前磁盘内容并在结果中清晰提示，下一次无标记扫描会按首次基线处理）。
  - `checkpoint-restore { skillId, checkpoint }`：创建时固定当时的会话检查点（`SessionCheckpointSummary`），发布时把整目录恢复到该检查点内容（不记录版本、不删除标记、会话继续；检查点清单与内容来自 blob store，即使之后刷新更新了会话检查点也不影响本提案）。
- 预览在每次刷新时按当前磁盘/版本库实时计算：`title`、`description`、`details`、`issues`、`blocking`、`fileChanges`（新增/删除/修改文本文件均可用行级 diff）、`diff`、`contentPreview?`、`stale/staleReason`、`valid`。因此外部改动、路径冲突、目标已存在、版本已一致等情况会立刻在预览中显示为不可发布。
- 发布时重新执行实际操作并再次校验（如整树基准、目标不存在、源技能存在、回收站记录存在、版本存在、风险检查），成功后移除提案；失败则提案保留并回报错误（`conflict`/`invalid_params`/`not_found`）。`import` 发布时重新校验：目标目录/同名技能不存在（否则 `conflict`）、清单路径安全、blob 内容完整、风险检查通过（否则 `invalid_params`），然后写入整棵目录树并记录 `import` 版本（整目录快照，含资源与二进制；版本说明默认写明「从本地目录/ZIP 压缩包导入：<来源路径>」）。
- 操作前自动快照：`edit` 在 `commitPublish` 内、`rollback` 在 `commitRollback` 内，以及直接停用/启用/删除（或历史遗留的 `disable`/`enable`/`delete` 提案发布）在移动前，若当前目录树尚未是最新版本会先追加 `backup` 版本「发布前自动快照当前生效版本」（回退为「回退前自动保留当前版本」）；`create`/`share`/`restore` 目标此前不存在旧树，直接记录 `create`/`import`/`restore` 版本。导入同样只写入**此前不存在的新目录**（目标冲突即拒绝），因此不存在旧目标树需要备份；来源整棵树在 `operation.prepare`（或旧 `proposal.create`）时已被快照，确认执行/发布时按该快照整树落盘并记录为 `import` 版本（即新技能的首个整目录目标快照）。

## 停用目录与旧机制兼容

- 停用目标目录：技能根目录同级的 `<根目录名>-disabled`（全局 `~/.orca/skills-disabled/`，bot `~/.orca/bots/<bot>/skills-disabled/`）；禁用整个目录移动，技能 id 不变（`global/<目录名>` / `bot/<bot>/<目录名>`），版本历史、来源记录继续沿用。
- 扫描器同时扫描生效目录与 `-disabled` 目录：后者中的技能 `enabled=false`、`disabledLocation='disabled-dir'`；同一 id 冲突时生效目录优先并给出警告。
- 旧机制兼容：生效目录中只有 `SKILL.md.disabled` 的目录仍会被扫描为已停用（`disabledLocation='legacy-file'`），显示在「已停用技能」区域；对其执行启用（直接操作或旧提案发布）时，会把 `SKILL.md.disabled` 重命名回 `SKILL.md`（不自动迁移旧目录；如需迁入禁用目录，可先启用再停用）。
- 冲突处理：停用时禁用目录已存在同名目录 → 直接操作返回 `conflict`（旧提案预览失效且发布返回 `conflict`）；启用时生效目录已存在同名路径或旧文件下 `SKILL.md` 已存在 → 直接操作返回 `conflict`（旧提案同理）。
- 新建/共享/回退/恢复的目录操作与冲突检查：新建目标目录已存在、共享目标目录或同名技能已存在、恢复原位置被占用都会在预览标记失效并在发布时拒绝覆盖。

## 整目录快照与存储模型

- **文件内容寻址去重（落盘）**：每个文件的原始字节计算 sha256；文本（合法 UTF-8、无 NUL）以 `utf8` 存储，二进制以 `base64` 存储到宿主机插件数据目录 `~/.orca/skill-panel/blobs/<sha256>.json`（`sp.config.blobDir` 或 `SKILL_PANEL_BLOB_DIR` 可改，测试/check 指向临时目录）；相同文件只存一份。文件内容不再写入 `orca.storage`，因此单个二进制文件可以远超 Orca 的单值 262144 字节限制（v0.5.0 在真实 21 个技能/280 文件/3.85MB 数据上首次基线触发 `value exceeds 262144 bytes`，根因是 321KB 的 mp3 二进制 base64 blob 被当作单个 storage value 保存）。旧版遗留的 `sp.blob.*` 键在刷新时尽力删除。
- **版本记录**保存文件清单（路径、sha256、大小、编码）、整棵树的哈希 `treeHash`、SKILL.md 哈希与大小；`findActiveVersionId` 用 `treeHash` 认定当前生效/当前记录版本（只改脚本也会被识别）。
- **响应大小与分页上限**（`src/core/limits.ts`）：`skills.refresh` 只回摘要；`skills.detail` 最多内联前 30 个资源清单，其余走 `skills.files`（每页最多 50）；`skills.fileContent` 每次最多 32000 字符（面板按需循环读取 SKILL.md，超过 300000 字符标记截断），大二进制也按同上限分块 base64 返回；`history.versions` 默认每页 20（最大 50）；`history.diff` / `skills.pendingDiff` / `proposal.preview` 文件级差异默认每页 15 个文件（最大 40），单页内联行级 diff 预算约 140000 字节，单文件行级 diff 上限 8000 字符（新增/删除/修改的文本文件都受同一预算约束；超大/二进制/预算耗尽标记 `diffOmitted` 或 `binary`），SKILL.md 行级 diff 单独返回且上限 24000 字符；提案内容预览上限 12000 字符。刷新响应仅约数十 KB。
- **回退/发布**按文件级差异应用整树：新增/修改文件从 blob 还原（二进制按字节原样），删除目标版本不存在的文件，清理空目录；`.git` 等点开头条目不动；启用/停用状态保持（逻辑 `SKILL.md` 映射到当前生效文件名）。
- **草稿/提案**：只有 `edit` 提案修改 SKILL.md 内容（基于整棵目录树 `baseTreeHash`，任何资源文件变化都会使其过期）；资源文件可在详情中查看，面板暂不支持在提案里编辑资源/脚本内容（如需编辑脚本再发布需另行扩展）。

## 架构

```
src/
  protocol.ts          面板 ↔ worker 契约：
                       skills.refresh/detail/files/fileContent/pendingDiff/setEnabled/delete、
                       session.checkpoint、
                       import.inspect/pickFolder/pickZip、
                       operation.prepare/preview/execute/discard（新直接操作）、
                       proposal.create/preview/discard/publish（历史遗留兼容）、
                       history.diff/versions/annotate/recordCurrent、
                       autoPolicy.get/update、migration.status
  worker.ts            trusted-worker 入口：注册请求处理器、`contributes.hooks`（agent.tool.before/after、editor.save.before）
                       的自动会话 hook 与定时/启动空闲收尾、定期自动快照、扫描内容缓存、自动策略读写与旧数据检测，返回纯 JSON
  panel.tsx            components 面板：五个页签、全视口确认模态层 + 滚动区外固定反馈区、已停用区域（可点击选中）、
                       直接操作确认弹窗（摘要/风险/冲突/文件级 diff 与内容预览/分页/取消释放）、遗留待发布提案处理、
                       编辑器、SKILL.md 截断预览与按需加载、资源/版本/文件级 diff 懒加载、历史页按 Tab 懒加载、
                       自动策略设置/迁移引导、480px 并排与展开详情模式、结构化动作错误与并发按钮禁用、失败暂停自动刷新+手动重试、关系图
  types.ts             领域类型（仅 JSON，worker/panel/core 共享；含 Proposal/ProposalListItem/ProposalPreviewPage/FileChange/TreeSnapshot）
  node-builtins.d.ts   最小化的 node:fs/path/crypto/os 类型声明（插件无 @types/node）
  test-fixtures.ts     测试夹具（临时工作区 + 内存存储 + 内存 blob store + 文本树快照构造器）
  core/
    frontmatter.ts     纯 frontmatter 解析/序列化、技能名 token（面板也可引用）
    risk.ts            风险检查（纯函数，面板与 worker 共用）
    base64.ts / blobCodec.ts   纯 base64 与文本/二进制 blob 编码
    blobStore.ts       落盘内容寻址 blob store：~/.orca/skill-panel/blobs/<sha256>.json（原子写）
    blobs.ts           按文件清单读写 blob（缺内容保存/缺失报错）
    store.ts           StoreLike 与 Orca storage 适配（写入前 JSON 清理）
    limits.ts          响应大小/分页/截断上限常量、JSON 字节测量、运行时自动策略（sp.autoPolicy 配置 + 环境变量优先的自动会话空闲 / 直写防抖窗口、校验）
    scanner.ts         扫描生效目录 + -disabled 禁用目录 + 旧 SKILL.md.disabled；整树清单与内容；blobDir 配置；
                       大文件（≥16KiB）按 mtime/ctime/size 缓存内容，小文件每次重读避免同毫秒同大小改动漏检
    migration.ts       旧插件存储（local.skill-panel）与旧全局目录（~/.qoder-cn/skills）首次启动检测/引导
    tree.ts            树清单规范化、treeHash、文件级 delta 与摘要
    treeDiff.ts        文件级增删改 delta（历史工具模块）
    diff.ts            LCS 行级 diff 与 unified 输出（capped、无 lines 数组）
    diffPage.ts        文件级差异分页构造（新增/删除/修改文本文件的行级 diff 预算/省略标记、二进制标记、SKILL.md diff、空基线对比）
    diffView.ts        面板用纯解析：unified diff → 带旧/新行号的 hunk/上下文/新增/删除行、缩进保留
    session.ts         显式/自动修改会话：.skill-edit.json 标记解析/自动创建与触碰、会话状态存储、检查点清单/内容读写、摘要构造
    hookWatcher.ts     纯启发式：识别写类工具 + 从 tool input/patch/编辑器保存事件提取路径 + 绝对/~/技能根相对路径映射到
                       bot/global 技能目录与自动会话 author（无法解析的相对路径交由直写兜底）
    history.ts         整目录版本逻辑（按版本独立 key + 索引与旧聚合数据迁移、基线/会话检测/自动会话空闲收尾/未声明直写自动记录与防抖合并/发布/回退/说明/记录当前，blob 落盘）
    proposals.ts       操作预览/校验与原语执行分发：内存直接操作 prepare/preview/validate/execute（不存提案）；
                       历史遗留 sp.proposals 存储/去重/摘要/分页预览/丢弃/旧提案发布兼容
    sharing.ts         跨 bot 同名共享分组（一致/漂移/软链接）
    relations.ts       四类关系推导、配对索引、邻居查询
    relationNotes.ts   关系来源说明（纯函数，面板也可复用）
    pathSafety.ts      目录名/相对路径安全规则与导入目录名规范化（共享给新建/共享/导入）
    zip.ts             无依赖 ZIP 读取（stored/deflate、CRC 校验、拒绝穿越/绝对路径/符号链接/加密/ZIP64、zip bomb 大小与条目上限）
    importing.ts       导入来源自动识别与加载校验（本地目录/zip）、风险检查、目标冲突检查、import.inspect 预览、快照清单编解码
    fileDialog.ts      原生 Windows 文件夹/ZIP 文件选择框（PowerShell -STA WinForms 对话框、编码传参防注入、超时/取消/错误、可注入 spawn 单测）
    fsops.ts           文件系统操作：整树还原 applyTreeToDisk、编辑发布、导入发布、停用/启用移动、删除/恢复回收站（含失败回滚补偿与
                       活动会话标记/sp.session 清理、恢复时防御性清理旧会话）、共享（含失败回滚补偿）、新建、回退
  panel.check.ts       `orca plugin check` 三个固定夹具场景（普通、禁用目录+旧停用文件+软链接、待发布编辑提案）
  *.test.ts(x)         单元测试与面板交互测试
scripts/
  migrate-legacy.mjs  可重复/幂等的旧数据迁移脚本（备份旧/新 storage、按键校验复制 sp.*、安全复制旧全局技能目录、
                       校验 global/<目录名> 版本索引与 SKILL.md 哈希；支持 --dry-run/--help）
```

## 权限申请

- `execution: "trusted-worker"`：Orca 在宿主机上以**当前用户权限**启动独立 Node.js 进程运行 `src/worker.ts`。该进程可以直接读写用户有权限的文件（包括技能目录、禁用目录、回收站），**文件系统访问不需要也不存在单独的 capability**；安装/启用时用户审批的是「运行插件代码」本身。
- `capabilities: [{ "kind": "storage:own" }]`：插件私有存储保存版本清单、**历史遗留待发布提案**、来源记录、回收站索引与自动策略等；文件内容 blob 由 trusted-worker 以当前用户权限落盘到 `~/.orca/skill-panel/blobs/`（插件自己的数据目录，不需要额外 capability）。
- 不申请其他 capability（不读取 workspace/agent/terminal，不联网，不弹通知）。
- `engines.orca >= 1.4.248`（使用了 `Box` 等 1.4.248 的组件）。

## 数据安全设计

- 默认只读展示：面板加载只调用 `skills.refresh`、`skills.detail`、`skills.fileContent` 等读取请求（扫描技能目录 + 写入插件自己的存储基线/外部改动快照与 blob 缓存），不修改技能文件。
- 编辑/新建/导入/共享/回退/恢复/会话操作点击后先弹出确认窗口（`operation.prepare` 只在内存准备预览与必要的来源内容快照，不写 `sp.proposals`/不触碰生效目录）；只有确认（`operation.execute`）才重新校验并直接写磁盘/移动/记录版本，取消（`operation.discard`）不做任何改动；失败会报错且不写盘。停用/启用与删除为直接操作：立即校验路径安全与冲突、操作前自动快照、执行移动/重命名并记录版本；删除必须经过二次确认且只移入 `.trash/`。历史遗留 `proposal.*` 接口继续可用，仅处理已有 `sp.proposals` 数据。
- 磁盘与元数据一致性：`deleteSkill`/`restoreTrash`/`shareSkill` 在目录移动或共享链接/复制创建成功但后续回收站索引、provenance 或版本写入失败时执行回滚补偿（移回原目录、恢复回收站索引、移除已创建的共享目标并清理 provenance/未提交版本），保证不留下半写入状态。
- 生成/发布时均有校验：编辑草稿校验基准 SKILL.md 哈希与整目录树哈希（外部改动即 `conflict`）；发布再次校验目标/冲突/风险；不覆盖已存在目录/技能/回收站原位置。
- 发布前自动快照当前整目录（若未记录）；文件写入使用同目录临时文件 + 原子重命名（SKILL.md 为软链接时直接写目标以保留链接）。
- 删除只移动到 `.trash/`（同卷重命名），不硬删除；可恢复。
- 路径安全：目录名白名单校验（导入目录名自动规范化为安全小写目录名）；文件操作前校验路径位于允许的技能根目录（含 `-disabled` 与 bot 目录）或技能目录内；回退/发布的删除仅限技能目录内且不触碰点开头条目。导入来源额外校验：ZIP 条目拒绝路径穿越（`..`）、绝对路径、点开头条目、符号链接/加密/分卷/ZIP64、非法文件名字与超限大小（zip bomb 防护）；目录来源跳过点开头条目，拒绝解析到来源目录外的符号链接；发布写入时再次校验清单路径与目标不冲突（不覆盖）。

### 插件存储键（`orca.storage`）

| 键 | 内容 |
| --- | --- |
| `sp.config` | （可选，测试/check/自定义路径用）覆盖 `{ botsDir, globalSkillsDir, blobDir? }` |
| `sp.versionIndex.<技能id>` | 版本 id 索引数组（旧→新），单值很小；首次读取旧聚合数据时自动迁移生成，worker 首次刷新也会扫描并迁移不在当前扫描结果中的孤儿旧键（如回收站中的技能） |
| `sp.version.<技能id>.<versionId>` | 单个版本的元数据与整棵目录文件清单（不含正文），每个版本独立 key，避免 262144 字节单值上限 |
| `sp.versions.<技能id>` | 旧版聚合版本数组（仅兼容读取/迁移用；迁移写入全部独立版本 key 与索引后删除） |
| `sp.proposals` | 旧版本遗留待发布提案数组（仅兼容展示/发布/丢弃；新操作不再写入） |
| `sp.provenance.<技能id>` | 共享来源记录（来源技能、方式、时间、来源哈希） |
| `sp.import.<技能id>` | 导入来源记录（来源类型、来源路径、文件数、目录树哈希、导入时间） |
| `sp.autoPolicy` | 面板保存的自动策略 `{ autoSessionIdleMinutes, autoWriteDebounceMinutes }`（分钟，0=关闭；环境变量仍优先；未设置字段用默认 15/5） |
| `sp.trash` | 回收站记录（原路径、备份路径、时间） |
| `sp.session.<技能id>` | 打开中的显式/自动修改会话状态与检查点摘要（`open`、`auto?`、`author`、`note`、`startedAt`、`updatedAt`、`checkpoint: { at, treeHash, hash, size, fileCount, filesHash }`）；检查点清单（`filesHash`）与文件内容均保存在 blob store，不占 storage 单值；会话结束/放弃/自动收尾/删除技能时清理该键；从回收站恢复也会防御性清理旧条目残留 |
| `sp.tab` / `sp.contentMode` / `sp.skillFilter` / `sp.skillSearch` / `sp.shareMode` / `sp.graphFilter` / `sp.graphExpanded` / `sp.proposalPreviews` / `sp.proposalPreviewOpen` | 面板 UI 状态 |

文件内容 blob 不在 `orca.storage` 中，而是落盘在 `~/.orca/skill-panel/blobs/<sha256>.json`（可被 `sp.config.blobDir` 或 `SKILL_PANEL_BLOB_DIR` 覆盖）；旧版遗留的 `sp.blob.*` 键会在刷新时尽力清理。

技能 id 形如 `global/<目录名>` 或 `bot/<bot目录>/<技能目录名>`（生效与禁用目录共用同一 id）。

## 开发与测试

```sh
orca plugin types .
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
npx -y -p typescript@5.6.3 tsc -p .
orca plugin inspect . --json
```

测试覆盖（当前共 120 个用例）：

- `core/risk.test.ts`：frontmatter/空内容/破坏性命令阻断、提示项、安全命令不误报。
- `core/diff.test.ts` / `core/diffView.test.ts` / `core/text.test.ts`：行级 diff、unified diff 解析为带行号的行类型（hunk/上下文/增/删/截断提示）与缩进保留、frontmatter 解析与序列化、技能名 token。
- `core/scanner.test.ts`：生效/禁用/旧停用技能、资源与整树清单（treeHash、base64 二进制）、**同级 skills-disabled 目录扫描、旧 SKILL.md.disabled 兼容、重复 id 生效目录优先并告警**、目录软链接与失效软链接、**`.skill-edit.json` 标记读取（合法/空/非法 JSON）、生效/禁用目录/旧停用文件均适用、标记绝不进入资源清单/文件清单/树哈希**、**defaultRoots 默认全局目录为 `~/.orca/skills`（禁用目录 `~/.orca/skills-disabled`）并支持环境变量覆盖**、**大文件扫描内容缓存命中/失效与小文件同毫秒同大小改动不陈旧**。
- `core/migration.test.ts`：迁移脚本 dry-run 不写盘、真实迁移备份旧/新 storage、按键校验复制非冲突 `sp.*`、安全复制旧全局技能（跳过点文件）、版本哈希校验（一致/不一致告警）、二次运行幂等；首次启动检测旧 storage/旧全局目录并给出脚本提示。
- `core/relations.test.ts` / `core/sharing.test.ts`：四类关系推导与来源说明；共享分组一致/漂移/软链接同路径。

- `core/history.test.ts`：整目录基线、**按版本独立 key + 索引存储、旧 `sp.versions.<id>` 聚合数据首次读取自动迁移并删除旧键、annotate/append 只写单版本条目、多版本大清单（12×400 文件）单值仍 <262144 字节**、未声明直写自动记为 `auto-write` 且防抖窗口内合并（超窗新建）、自动会话空闲收尾并带自动备注、手工无 `auto` 标记不自动收尾、显式会话打开只存检查点且多次刷新不改版本、标记消失只记 1 个 `session` 版本（含作者/说明与净差异）、无差异结束不记版本、新技能带标记首次扫描不建基线、非法/空标记 JSON 容错、二进制 blob 与缺失 blob、发布（整树应用、自动快照当前树、风险阻断、基准冲突、幂等拒绝）、回退（整树恢复修改/新增/删除、自动保留当前树、同内容拒绝）、说明修改、记录当前树、按整树哈希识别版本。
- `core/fsops.test.ts`：失败注入回滚测试——`deleteSkill` 在回收站元数据/版本写入失败时恢复目录并撤销 trash 索引；`restoreTrash` 在版本写入失败时移回 `.trash` 并恢复回收站条目；`shareSkill` 在 provenance/版本写入失败时移除已创建的复制/软链接并保留源目录、清理 provenance 与未提交版本。
- `core/hookWatcher.test.ts`：写类工具识别（排除 Read/Grep/Bash）、结构化 `file_path`/数组路径与 apply_patch 文本路径提取、路径映射到 bot/global 技能目录与 author、忽略 `.skill-edit.json` 与根目录外路径、相对路径按已知技能根/父目录解析。
- `core/fsops.test.ts`：除失败注入回滚外，覆盖删除活动会话技能时清理标记/`sp.session`、失败删除回滚恢复会话、恢复回收站防御性清理旧标记/孤儿会话。
- `worker.test.ts`：真实临时目录的完整流程（既有历史遗留 proposal.create → proposal.publish/discard 兼容覆盖；新直接操作走 operation.prepare/preview/execute/discard；停用/启用/删除覆盖直接接口与历史遗留提案路径）：
  - refresh 扫描生效+禁用目录、基线、共享与关系；
  - 编辑提案隔离/替换/拒绝（风险、过期基准、无变化）、预览、发布、丢弃、资源变化使草稿过期；
  - 整目录回退：脚本被改、笔记被删、二进制被改、额外文件新增后发布回退提案全部恢复并清理空目录/新增文件；回退提案预览；同内容回退失效拒绝；
  - 停用/启用直接操作（`skills.setEnabled`）与历史遗留提案：整目录移入 `skills-disabled` 再移回、版本记录 `disable`/`enable`、旧 `SKILL.md.disabled` 兼容启用、禁用目录/生效目录冲突处理、不生成提案；
  - 新建/共享/删除/恢复：直接 `skills.delete` 立即移入 `.trash` 并记录 `delete` 版本、重复删除/冲突拒绝；禁用目录、bot 禁用目录与旧 `SKILL.md.disabled` 技能删除分别进入对应根目录 `.trash`；历史遗留 delete/restore 提案预览、发布与冲突拒绝、恢复记录 `restore` 版本；
  - **显式会话手动处理**（新增）：空/非法 JSON 标记仍打开会话；进行中多次刷新不产生版本仅更新检查点；手动「完成并记录版本」提案发布前后磁盘隔离、只记 1 个 `session` 版本、无差异不记版本；未关闭会话的「放弃修改」恢复最新版本且不新增版本；无历史版本放弃的保守处理与提示；检查点查看（分页）与恢复检查点（固定创建时检查点、跨刷新仍可恢复、不记版本不删标记）；新技能带标记首次扫描无基线、结束时记第一条版本。
  - **自动会话与兜底直写**（新增）：`agent.tool.before/after` hook 触发 bot/全局技能自动创建 `auto: true` 标记（Write/Edit 生效，Read/Bash 忽略，author 取 bot 名/id 或 agent，note 标明自动开启，发 `skills.changed`）；进行中刷新只更新检查点；将标记 mtime 置为 20 分钟前后刷新自动收尾并记 1 个自动 `session` 版本；无 `auto` 的手工旧标记保持打开；未声明直写（bash 模拟）刷新自动记 `auto-write`，窗口内连续改动合并为同一版本并更新快照，`history.recordCurrent` 手动记录仍可用。
  - **M1–M5 覆盖**：会话中删除技能清理标记/`sp.session`，恢复（含遗留回收站标记）不复活旧会话且不记 `session` 版本；`editor.save.before` 绝对/相对路径打开自动会话、启动空闲自动会话清理扫描；`autoPolicy.update` 校验/持久化并立即生效（防抖 0 关闭合并、空闲 0 关闭自动收尾、缩短窗口由重排定时器尽快收尾）；`skills.detail` 返回 ≤2000 字符截断预览而完整内容仍按需读取。
  - **直接操作确认/执行（新增）**：真实 worker 的 `operation.prepare/preview/execute/discard`：内存准备不写 `sp.proposals`、分页预览、取消 token 过期不执行；风险阻断预览 `blocking=true`/`valid=false` 且执行拒绝且不写盘；准备后外部改盘使执行返回 `conflict` 且不覆盖；有效编辑/共享/回退/回收站恢复/会话提交均直接执行并记录版本；`delete` 等不受支持类型在 `operation.prepare` 被拒绝。
  - **空基线与文件级行 diff**：最早版本与 `EMPTY_DIFF_REF`（空基线）对比时所有文件为新增且 SKILL.md/文本资源给出新增行 diff，二进制新增标记 `binary`；整树历史 diff 中新增/删除文本资源分别带 `+`/`-` 行级 diff。
  - **大数据响应大小**：320 个资源文件 + 320KB 二进制（base64 > 262144 字节）+ 超一页 SKILL.md + 50 个文件大改动的显式会话与回退提案；逐页验证 `skills.refresh`、`skills.detail`（含 `session`/检查点摘要）、`skills.files`、`session.checkpoint` 分页、`skills.fileContent`、`skills.pendingDiff`、`history.versions`、`history.diff`、`proposal.preview` 等每个响应 `JSON.stringify(...)` UTF-8 字节数均 `< 262144`，`orca.storage` 中不出现 `sp.blob.*`，blob 落盘且 >256KiB 二进制可完整回退恢复。
- `fileDialog.test.ts`（worker，mock spawn，不会弹出真实窗口）：`import.pickFolder` 成功返回所选路径且 PowerShell 参数含 `-STA -NoProfile -EncodedCommand`、`windowsHide`；标题/默认路径以 base64 UTF-8 嵌入脚本，绝不原样拼接（防注入）；取消返回 `{ path: '' }`；`import.pickZip` 使用 `OpenFileDialog` 并过滤 `*.zip`；超时关闭子进程并返回 `timeout` 错误，同时证明并发 picker 请求可并行启动（spawn 不阻塞其他 worker 请求）；非 Windows 返回 `unavailable` 清晰错误；spawn 失败（`error` 事件）与非零退出（含 stderr）返回清晰 `action_failed` 错误；`buildDialogScript` 不插入原始用户文本。
- `import.test.ts`（worker，真实临时目录与真实 ZIP 字节）：目录来源导入到指定 bot 的完整流程（`import.inspect` 分页与响应大小、规范化目录名、风险提示、快照后删除来源仍可预览/发布、资源与二进制完整复制、点开头条目未复制、refreshed 技能与 `import` 版本快照、丢弃提案）；ZIP 压缩包来源（唯一顶层目录、deflate/stored 混用、二进制、跳过 `.DS_Store`/`__MACOSX`）；**省略 `sourceKind`/`auto` 时按路径自动识别目录与 `.zip`（含大写 `.ZIP`）**，`proposal.create`/发布同样自动识别并记录正确来源类型；其他普通文件与不存在路径返回清晰错误；目标已存在同名技能（不同目录名）或同名目录时预览/创建拒绝 `conflict`、提案创建后出现冲突则预览失效且发布拒绝 `conflict` 不覆盖；非法来源（不存在、缺 SKILL.md、缺 name/description、符号链接逃逸、ZIP 路径穿越/绝对路径/符号链接条目/声明超大条目、缺少 SKILL.md 的 ZIP）拒绝；SKILL.md 与文本资源中的破坏性命令风险阻断预览与发布。
- `panel.test.tsx`：启用/已停用区域与页签、列表与详情并排布局（选中高亮/切换/关闭）、**修改中技能列表/详情标识、会话信息与检查点查看、手动完成/放弃/恢复检查点确认后直接执行、自动修改会话与直写自动记录/自动会话版本的界面区分、全视口确认模态层（记录新版本等）与滚动区外固定反馈区、后台刷新同步历史详情并清除过期确认、活跃会话期间历史页展示会话/检查点并隐藏未记录改动与手动记录**、编辑/新建/导入/共享/回退/恢复/会话操作全部改为确认弹窗（摘要+风险检查+冲突/失效+文件级 diff/内容预览+可选说明）取消不写盘/确认直接执行、实时风险阻断与阻断项禁用确认、执行失败清晰报错且不改磁盘/版本、**历史页自动加载最新相邻版本对比（v2 vs v1）与相邻对切换（空基线 → v1、点击时间线版本）；GitHub 风格 diff 结构断言（新增绿色背景行/删除红色背景行/中性上下文行、hunk 头、行号、`+`/`-` tone 标记、文件卡新增/修改/删除徽标与行数；**固定列对齐断言：4 位数行号 48px 旧/新列宽、22px 标记列、`shrink=false`/`minWidth`/`maxWidth` 锁定、新增/删除空行号占位、正文列 `grow/shrink/minWidth=0` 折行隔离、hunk 头同列结构与边框分隔**）；切换相邻对期间旧 diff 保持显示、局部 loading 状态槽更新、无全局 busy 行插入、根结构/滚动容器/版本时间线保持不变且不重新请求 detail/versions/refresh；切换回已加载版本对命中缓存、同步替换且不增加 `history.diff` 请求；单版本技能默认对比空基线；未记录差异检测与记录确认**、关系图交互；**导入技能（新极简流程）**：选目标 bot（默认跟随当前来源筛选）→ 点「打开文件夹…」模拟 `import.pickFolder` 返回路径 → 自动 `import.inspect` 预览（校验/文件数/目标路径/风险通过）→「导入技能（确认后执行）」确认弹窗（取消/确认直接执行、不生成提案）；确认无「目标位置」「来源类型」字段；取消选择返回空路径不报错、不触发预览；「选择 zip 文件…」走 `import.pickZip` 并自动按 ZIP 预览；切换目标 bot 自动重新预览；目标冲突与来源校验失败时显示提示且禁用导入；系统选择框失败显示内联清晰错误并可通过折叠的「手动输入 / 粘贴路径（备用）」继续预览；**刷新失败场景**：首次 `skills.refresh` 抛错后显示错误/手动「重试」、收到 `skills.changed` 事件不再自动刷新（不紧循环触发限流）、手动重试成功后恢复加载。 **M1–M8 面板覆盖**：动作进行中禁用写盘/提案/会话按钮；非历史 Tab 后台刷新标脏、切回历史页才 reload；SKILL.md 截断预览与编辑/查看完整内容按需加载 `fileContent`；自动策略设置校验/保存/环境变量覆盖；迁移引导卡片；结构化 `lastActionErrorAtom` 的「记录未完成」内联错误（不依赖文案前缀）；480px 并排高度与「展开详情/恢复并排布局」切换；**遗留待发布提案页签兼容展示/发布/丢弃，且新操作不调用 proposal.create/publish**；回收站恢复与旧数据兼容；**版本时间线/当前生效徽标/对比区域标题与 diff 卡片头/最新快照检测区/技能详情均显示具体本地日期时间（分钟精度，记录行含秒）**。
- `orca plugin check`：三个夹具场景（普通、禁用目录+旧停用文件+软链接、待发布编辑提案预览）均无 issues。

> 测试与 `check` 通过 `sp.config` 或环境变量 `SKILL_PANEL_BOTS_DIR` / `SKILL_PANEL_GLOBAL_SKILLS_DIR` / `SKILL_PANEL_BLOB_DIR` 指向临时夹具，不会触碰真实技能目录或真实 blob 目录。

## 本机安装与启用

插件显示名称为 **魔法技能**，manifest id 为 `magic-skills`（文件夹本地安装后的插件 key 为 `local.magic-skills`，面板 id 为 `magic-skills-panel`）。旧名称 `Skill Panel`/旧插件 key `local.skill-panel` 已停用并保留原存储备份；安装/升级时需按 Orca 授权流程确认 `trusted-worker` + `storage:own` + 面板 + hooks 权限。

**从旧 id / 旧全局目录迁移（自动化，可重复/幂等）**：Orca 的插件私有存储位于宿主机的 `plugins-data/<plugin-key>/storage.json`（键为 `sp.*` 平铺 JSON）。新插件首次启动/执行 `migration.status` 时会检测：

- 旧插件存储 `plugins-data/local.skill-panel/storage.json` 是否仍有 `sp.*` 键，且当前 `local.magic-skills` 存储尚无历史/回收站/提案数据；
- 旧全局技能目录 `~/.qoder-cn/skills` 是否有技能，而当前全局目录（默认 `~/.orca/skills`）为空。

命中时技能页顶部会显示迁移引导卡片（列出旧路径、键数/技能数、脚本命令），不会静默显示空列表。迁移推荐使用幂等脚本 `scripts/migrate-legacy.mjs`：

```sh
# 先预览（--dry-run 不写盘、不备份）
node scripts/migrate-legacy.mjs --dry-run
# 正式迁移（默认读取 %APPDATA%/orca/plugins-data/... 与 ~/.qoder-cn/skills、~/.orca/skills）
node scripts/migrate-legacy.mjs
# 测试/自定义目录可显式指定：
node scripts/migrate-legacy.mjs --old-storage <旧 storage.json> --new-storage <新 storage.json> \
  --old-global <旧全局目录> --new-global <新全局目录> --backup-dir <备份目录> [--force]
```

脚本行为：① 仅在确有变更时先把旧 storage 与已有新 storage 备份到 `%APPDATA%/orca/plugin-data-backups`（或 `~/.orca/plugin-data-backups`）；② 仅复制 `sp.*` 键，遇到新存储已有不同值的同键默认跳过并报告冲突（`--force` 才覆盖），写入后逐键回读深比较校验；③ 安全复制旧全局技能目录（跳过 `.` 开头文件/条目与符号链接，不覆盖已存在目录，不移动不删除旧目录）；④ 对每个 `global/<目录名>` 解析 `sp.versionIndex.*` / `sp.version.*`（兼容旧 `sp.versions.*`），校验索引引用的版本条目与最新版本 SKILL.md 哈希是否与磁盘一致并输出 warning；⑤ 重复执行第二次无复制、无备份、无覆盖。内容寻址快照 blob 继续沿用 `~/.orca/skill-panel/blobs/<sha256>.json`，原有版本/历史可直接回退；目录名不变因此 `global/<目录名>` 版本/提案/来源关联继续匹配。迁移完成后安装/启用新插件并点击刷新。步骤：

1. 审批前先查看插件将获得的权限：
   ```sh
   orca plugin inspect . --json
   ```
2. 开发调试（仅加载到开发插件区；首次会返回 `approval_required`，按提示展示 grants 后由用户批准 `--approve <fingerprint>`）：
   ```sh
   orca plugin dev watch . --check --shot .orca/shots --json
   # 或一次性加载
   orca plugin dev load . --json   # 若提示 approval_required，由用户确认后加 --approve <fingerprint>
   ```
3. 正式安装/启用时，先让 Orca 给出插件标识与授权指纹，再经老板同意后使用 `--approve`：
   ```sh
   orca plugin install . --approve <fingerprint> --json
   orca plugin restart local.magic-skills
   orca plugin open local.magic-skills --panel magic-skills-panel
   orca plugin disable local.skill-panel   # 防止旧插件重复运行；旧 plugins-data 保留备份
   ```
   注意：`trusted-worker` 会在宿主机以当前用户权限运行插件代码，审批时请确认授权清单为 `storage:own`、面板与 `agent.tool.before/after` + `editor.save.before` hooks。

## 发布到 Orca 社区目录

当前社区目录（`stablyai/orca-community-plugins`）的 `orca-catalog.json` 由目录 CI 自动生成，**不要手工编辑目录仓库或提 PR 修改 `orca-catalog.json`**；按 <https://onorca.dev/plugins/add/> 的流程在公开 GitHub 仓库打版本 tag 即可收录：

1. 在公开 GitHub 仓库根目录放置 `orca-plugin.json`（manifest format 2），并在 manifest 填写 `license`（SPDX 表达式）或仓库提供 `LICENSE` 文件（本仓库已同时提供 manifest `license: "MIT"` 与根目录 `LICENSE`）；插件 id `magic-skills` 不在保留前缀内，`publisher` 已省略（`engines.orca >=1.4.248` 时由仓库 owner 自动推导，install key 为 `<owner>.magic-skills`）。
2. 推送到公开 GitHub 仓库，给仓库添加 topic `orca-plugin`，并推送新的版本 tag `vX.Y.Z`（目录收录最新 `vX.Y.Z` tag 对应的确切 commit 与文件哈希；`releases.lock.json` 首次收录后版本不可变更/移动）。
3. 本地用 `orca plugin validate .` / `orca plugin test .` / `orca plugin check .` / `tsc -p . --noEmit` 预检，并用 `orca plugin release-entry . --json` 核对已提交 HEAD 会生成的目录条目（未提交改动不会进入 release；插件位于仓库子目录时输出 `source.path`）。
4. 在 <https://onorca.dev/plugins/<owner>/<repo>> 查看收录状态。

发布元数据核对（当前仓库状态）：

- 已完成：许可证为 MIT（`orca-plugin.json` 的 `license: "MIT"` + 根目录 `LICENSE`，版权人暂用中性署名 `2026 Magic Skills contributors`，GitHub 身份确定后可按需调整）；版本已定为 `1.0.0`，发布时打 tag `v1.0.0`。
- 待补/阻断项：公开 GitHub 仓库地址与仓库 owner、配置本地 git 提交身份、`git remote add origin` + push、`git tag -a v1.0.0 -m "v1.0.0"` + push、添加 topic `orca-plugin`；仓库地址确定后建议在 manifest 补充 `repository`（如 `https://github.com/<owner>/<repo>`）。
- 可选/建议项：`author`、`homepage`、根级 `icon`（square PNG/WEBP >=128×128、<=256KB）、`cover`（16:10 >=800×500）、最多 6 张 `screenshots`（>=1280×800）；不提供封面时目录会按贡献类型生成卡片图。面板图标当前使用内置 `blocks`，合法。
- 版本：manifest `version` 为 `1.0.0`，公开首个 tag 对应 `v1.0.0`；`releases.lock.json` 首次收录后版本不可变更/移动，提交与打 tag 前需保持 manifest 版本一致。

## 已知限制与待老板决定的问题

1. **Orca components 面板没有原生 Modal/Dialog/Overlay/position 能力**：类型与安装包 catalog 只提供 Box/Stack/Row/Grid/Tabs/Collapsible/Table/Tree 等流式组件，没有 fixed/sticky/absolute 或弹层 API。因此“弹窗”采用全视口模态层（根容器 `height="100%"`，确认时用居中的可滚动 Box/Card 替换主滚动区）与滚动区外的固定反馈区实现；不是真正的半透明遮罩覆盖在原内容之上，但能保证确认、错误、成功反馈始终在视口内可见。默认并排技能列表/详情限高 480px（较原 600px 降低双重滚动），并提供「展开详情（隐藏列表）」占满宽度、随外层单页滚动，适配较矮窗口。若后续 Orca 提供原生 Modal 组件可无痛替换。
2. **关系图的图形能力受 components 面板限制**：只能使用内置组件，不能绘制任意 SVG/Canvas 或自定义布局。关系图以「关系树 + 邻接矩阵图」呈现并配边明细与来源说明；若要力导向节点连线图需改用 `ui: "html"` 面板（自绘 SVG），会失去 `orca plugin check` 场景渲染与 `orca/testing` 的 `mount` 面板测试能力，请老板决定取舍。
3. **整目录快照的边界**：
   - 覆盖 SKILL.md 与技能目录内所有非 `.` 开头文件/子目录（递归，含二进制）；`.git` 等点开头条目被忽略且回退不会触碰；单个技能最多 500 个资源文件。
   - 启用/停用状态不进入快照内容：逻辑 `SKILL.md` 始终对应当前生效文件名（`SKILL.md` 或旧停用文件 `SKILL.md.disabled`）；启用时移回生效目录 / 恢复旧文件；停用只移动禁用目录，不产生新的内容版本（记录一条 `disable`/`enable` 审计版本）。
   - 资源目录内的符号链接在快照中按目标内容物化；回退时以普通文件/目录还原；技能目录本身的软链接（共享技能）保持链接路径，移动其链接本身（禁用/启用时把链接移入/移出禁用目录）。
   - blob 去重落盘在 `~/.orca/skill-panel/blobs/`（不是 `orca.storage`），历史不自动清理，删除/回收站不删除 blob；blob 只在出现新文件内容时增长。版本数据已拆为 `sp.versionIndex.<技能id>` + 每版本 `sp.version.<技能id>.<versionId>`（旧 `sp.versions.<技能id>` 聚合值首次读取自动迁移），避免单值 262144 字节上限；`sp.proposals`、`sp.provenance.*`、`sp.trash`、`sp.session.<技能id>`（仅摘要）、`sp.autoPolicy` 仍作为单值保存，提案/回收站数量极大时仍可能接近上限（当前刷新/内容/差异/预览响应均已瘦身分页）。扫描对 ≥16KiB 文件使用 mtime/ctime/size 内容缓存，小文件每次重读以避免 Windows 同毫秒同大小写入漏检；`skills.detail` 只内联 2000 字符 SKILL.md 预览，历史详情仅在历史 Tab 激活时刷新。
   - `edit` 提案编辑对象仍是 SKILL.md；提案基准是整棵目录树（资源文件变化会使提案过期），但面板暂不支持在提案里编辑资源/脚本内容；如需编辑脚本并随发布生效需扩展文件编辑 UI 与文件级风险检查。
4. **生效边界**：提案/草稿完全在插件存储；发布才写生效目录。运行中旧会话是否在运行中重读 SKILL.md 取决于各 agent 运行时与 Orca 自身的 bot skills 目录监听/链接同步（`app.asar` 可见 Orca 对 bot `skills` 的 watcher 与 `.claude/skills`/`.agents/skills` 链接，Pi 也有手动 reload 命令）；面板不控制这些运行时。若要求"无论运行时行为都绝不热更新旧会话"，需要进一步与 Orca 确认或关闭相关同步机制——请老板决定。
5. **禁用目录约定**：`<技能根目录>-disabled` 同级目录（全局 `~/.orca/skills-disabled/`、bot `~/.orca/bots/<bot>/skills-disabled/`）；改名/移动技能根目录时禁用目录需同步存在约定。旧 `SKILL.md.disabled` 只做兼容显示与启用恢复，不自动迁移；如需把旧停用技能迁入禁用目录，可先启用再停用。同一 id 在生效与禁用目录同时存在时生效目录优先并告警。全局默认目录从旧版 `~/.qoder-cn/skills` 迁到 `~/.orca/skills` 时只做复制（含 `tabbit`、`create-magic-app` 等原有技能及 `global/<目录名>` 版本关联），旧目录保留不删。
6. **提案为插件私有存储中的单个全局列表**（每技能最多一个编辑提案，其余同目标提案复用去重）；多台机器/多个 Orca 进程同时操作时没有跨进程合并，以最后一次刷新/发布时的实时校验为准（冲突会被拒绝）。
7. **风险检查是启发式**：frontmatter 只解析简单 YAML 子集；破坏性命令是正则匹配（可能漏报变形命令、也可能对文档中引用危险命令的说明误报并阻断 edit/create/share；disable/enable/delete/rollback/restore 只提示不阻断）；规则可在 `src/core/risk.ts` 调整。
8. **修改会话、自动会话与直写兜底**：会话检查点随每次刷新更新为当时整树（保存在 blob store，旧内容 blob 不自动清理）；「恢复检查点」操作在确认预览准备时固定当前检查点快照。标记文件损坏/为空仍视为打开会话（使用默认说明），不会被当作未声明处理。**自动会话**（`auto: true`）依赖 Orca 插件 hook 观察写类工具与 `editor.save.before`：绝对路径/`~/...` 以及能匹配已知技能根目录（含父目录的 `skills/...`）的相对路径会命中；workspace 相对路径但不在技能根内、bash/外部程序、SSH/WSL agent（Orca 当前未 hook）以及未安装 managed agent hooks 的运行时观察不到，由刷新时的直写兜底自动补记 `auto-write` 版本。自动会话默认空闲 15 分钟、直写防抖默认 5 分钟，可在面板「自动策略设置」调整（校验 0–1440 分钟/最多 2 位小数；0=关闭对应行为），环境变量 `SKILL_PANEL_AUTO_*` 优先于面板保存值；改变后立即生效并重排现有定时器，worker 启动时还会做一次空闲自动会话清理扫描，防止 worker 被回收期间定时器丢失。bot 手工创建且无 `auto: true` 的标记永不自动收尾，需手动完成或放弃（均先确认弹窗后直接执行）。删除技能会取消活动会话并清理标记/`sp.session`，回收站恢复不会复活旧会话。直写自动记录与自动会话收尾都会在版本时间线/列表/刷新提示中明确区分。
9. **提及关系为启发式整词匹配**（技能名/目录名长度 ≥ 3、不区分大小写），可能把普通英文词误判为提及；短于 3 个字符的技能名不会产生提及边（老板已认可保持现状；阈值可在 `src/core/relations.ts` 调整）。
10. **回收站位于各技能根目录的 `.trash/`**（生效目录与禁用目录各自有 `.trash`）；扫描忽略所有点开头目录；回收站不会自动清理。
11. **时间显示**：版本/检测时间均按运行面板的本地时区显示；主标题精确到分钟 `YYYY-MM-DD HH:mm`，时间线记录行/最新版本时间键值显示到秒，并保留相对时间辅助。未记录检测区的「当前目录检测参考时间」语义为最近一次扫描/刷新时间（`RefreshResult.scannedAt`），不是文件修改时间。
12. **写操作路径**：编辑保存、新建、导入、共享、回退、回收站恢复、会话完成/放弃/恢复检查点均采用「确认弹窗后直接执行」（`operation.prepare` 内存预览 → `operation.execute` 校验并执行）；停用/启用与删除直接生效（删除需二次确认并移入 `.trash`）。旧版 `proposal.*` 接口与 `sp.proposals` 只作为历史遗留数据兼容保留，新操作不写入提案。所有对生效目录或禁用目录的改动都只在之后新开的会话生效；对软链接指向的 SKILL.md 执行编辑会写入其目标，同时影响共享同一真实文件的技能。
13. **导入技能的限制与行为**：
    - 系统原生选择框目前仅支持 **Windows**（worker 通过 `powershell.exe -STA` 加载 WinForms `FolderBrowserDialog` / `OpenFileDialog`；对话框置顶、位于屏外的小 owner 窗口保证置顶，PowerShell 脚本经 `-EncodedCommand`（UTF-16LE base64）传入、标题/默认路径再以 base64 UTF-8 嵌入，避免参数注入）。默认超时 110 秒（面板请求超时 120 秒），超时/启动失败/非零退出会终止子进程并返回清晰中文错误；非 Windows 返回 `unavailable` 并提示使用折叠的「手动输入 / 粘贴路径（备用）」。选择框通过异步 `spawn` 打开，不阻塞 worker 的其他请求；取消选择返回空路径、不报错。Linux/macOS 如需原生对话框需另行添加平台实现（目前用手动路径兜底）。
    - 来源类型由 worker 自动识别：路径是目录按本地技能目录处理；路径是 `.zip` 文件（扩展名不区分大小写）按 ZIP 压缩包处理；其他文件或不存在的路径在预览/生成提案时返回清晰错误。仍可显式传 `sourceKind: 'dir' | 'zip'`（旧调用方兼容）或 `'auto'`。
    - 导入目标是**新技能目录**（某个 bot 的 `skills/<目录名>` 或全局 `skills/<目录名>`），已存在同名目录或同 `name`/同目录名技能一律拒绝（`conflict`），不支持覆盖或合并到已有技能；如确需替换，可先停用/删除旧技能再导入。
    - 来源在**点击导入生成确认预览时（`operation.prepare`，旧提案为 `proposal.create`）**被读取并快照到 blob store（含二进制），之后来源目录/压缩包被修改或删除不影响本次确认/执行；若想导入更新后的来源，取消/执行后重新发起即可。导入清单 blob 与快照内容 blob 一样不自动清理（仅在有新内容时增长）。
    - ZIP 仅支持普通单卷 ZIP（stored/deflate，最大 100MB、最多 2000 条目），不支持加密、分卷、ZIP64 与符号链接条目；解压前后校验声明大小、单文件 ≤25MB、解压总量 ≤50MB、CRC 与 inflate 输出上限，超出即拒绝（防止 zip bomb）。`SKILL.md` 必须在压缩包根目录或唯一顶层目录内。
    - 目录来源跳过所有 `.` 开头文件/目录；符号链接（含 junction）解析后必须仍在来源目录内，否则拒绝；来源中的文件/目录名必须是跨平台安全相对路径（拒绝 Windows 非法字符/保留名、路径穿越、绝对路径）。
    - 导入风险检查除 SKILL.md 外还会扫描 UTF-8 文本资源中的破坏性命令（阻断）与疑似密钥（提示），属于启发式检查；二进制资源不扫描。资源检查可能对文档中引用危险命令的说明误报，可调整 `src/core/risk.ts` 规则。
    - 单个导入操作/提案的完整文件清单存放在 blob store（按哈希寻址），`sp.proposals` 中只保留摘要，因此不会撑爆单个 storage value；预览/执行响应中的文件清单分页加载（`import.inspect` 每页最多 40，`operation.preview`/`proposal.preview` 复用差异分页上限 40）。
    - `import.pickFolder` / `import.pickZip` 是 trusted-worker 在宿主机上启动的本地进程调用（不需要额外 capability；与其它 worker 请求一样通过 `orca.panels.handle` 注册，面板以 120 秒超时调用）；测试通过注入 `spawn`/`platform`/`timeoutMs` 覆盖成功、取消、超时、错误路径，测试过程绝不弹出真实对话框。
