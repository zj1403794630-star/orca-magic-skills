# Skill Panel（技能面板）

Orca 右侧栏插件：扫描并管理 Orca bot 的技能，提供**统一待发布提案（草稿→发布）**、**整目录快照/回退**、**独立禁用目录**、**文件级差异**、跨 bot 共享检测、以及技能之间的关联关系图。面板 UI 全中文。

> 核心机制：
> - **所有写操作统一走「待发布提案 → 确认发布」**：编辑、新建技能、导入技能（本地目录 / ZIP 压缩包）、共享（复制/软链接）、停用/启用、删除、回退、恢复都先只生成一条待发布提案（保存在插件存储，不改动生效目录/技能文件）；每条提案带**文件级差异预览、风险检查与有效性检查**。只有点击「发布提案」并在确认框中再次确认后，才会写入磁盘/移动目录并记录版本；提案可随时丢弃。
> - **导入技能 = 选目标 bot → 打开文件夹（系统原生选择框）→ 自动预览 → 确认导入 → 提案 → 发布**：`import.pickFolder` / `import.pickZip` 由 trusted-worker 在 Windows 上以 PowerShell `-STA` 弹出置顶的原生文件夹/文件选择框（异步、带超时、可单测 mock spawn；取消返回空路径），非 Windows/失败时保留折叠的「手动输入 / 粘贴路径」兜底。`import.inspect` 自动识别来源类型（目录或 `.zip`），先校验来源（SKILL.md frontmatter、路径安全、文件数/大小限制、风险检查、目标冲突）并返回分页预览；生成导入提案时把来源整棵树（含脚本、资源与二进制）快照到内容寻址 blob store 并固定为提案内容，发布时直接写入目标 bot/`全局` 的 `skills/` 目录并记录 `import` 版本；目标已存在同名技能/目录时拒绝且绝不覆盖。
> - **版本快照覆盖整个技能目录**：SKILL.md + scripts/、references/、assets/ 等所有子目录与文件（递归，含二进制），内容寻址去重存储；回退时把整个目录还原到该版本状态（新增/修改/删除文件全部处理）。
> - **发布前自动快照**：任何会改动已有技能目录的发布（编辑、停用/启用、删除、回退）都会先把当前整目录树记录为版本（若尚未快照）；发布只对**之后新开的会话**生效，运行中的旧会话不受影响。
> - **停用 = 移动整个技能目录到独立禁用目录**：`<技能根目录>-disabled/<目录名>/`（默认 `~/.qoder-cn/skills-disabled/`、`~/.orca/bots/<bot>/skills-disabled/`），不被扫描加载；面板有「已停用技能」区域可查看并一键生成启用提案移回。旧的 `SKILL.md.disabled` 机制继续兼容显示，可通过启用提案恢复。
> - **刷新响应瘦身 + 懒加载分页**：`skills.refresh` 只返回摘要（名称、描述、路径、状态、计数、哈希、提案摘要），不再内联文件正文、base64 blob、版本列表或完整文件级 diff；SKILL.md 正文、资源清单、版本时间线、待处理差异、版本对比与提案完整预览都按需 lazy 请求并分页/设上限，单个响应远小于 256KiB。
> - **文件内容 blob 落盘**：因 Orca `orca.storage` 单个 value 上限 262144 字节，文件内容（含 >256KiB 的二进制）改为存放在宿主机插件数据目录 `~/.orca/skill-panel/blobs/<sha256>.json`（可用 `sp.config.blobDir` 或环境变量 `SKILL_PANEL_BLOB_DIR` 覆盖），`orca.storage` 只保留版本清单、提案、来源、回收站等小元数据；旧版遗留的 `sp.blob.*` 会在刷新时清理。
> - **刷新失败停止自动重试**：`skills.refresh` 一旦失败就暂停事件驱动的自动刷新，界面展示错误与手动「重试」按钮，避免失败后紧循环触发面板帧限流（`请求过多`）；手动重试成功后才恢复自动刷新。

## 功能

面板顶部分为五个页签：技能 / 待发布 / 版本与变更 / 共享 / 关系图。

1. **技能**
   - 扫描：
     - 各 bot 私有生效技能：`~/.orca/bots/<bot>/skills/<技能目录>/SKILL.md`
     - 全局生效技能：`~/.qoder-cn/skills/<技能目录>/SKILL.md`
     - 禁用目录：`~/.qoder-cn/skills-disabled/`、`~/.orca/bots/<bot>/skills-disabled/`（全部标记为已停用）
     - 旧停用文件：生效目录下只有 `SKILL.md.disabled` 的目录（兼容显示为「旧停用文件」）
   - 收集整棵技能目录树：逻辑 `SKILL.md`（旧停用文件读取 `SKILL.md.disabled`）+ 其余所有非点开头文件；文本按 UTF-8、二进制按 base64 记录哈希与内容；忽略以 `.` 开头的文件/目录（如 `.git`）；单个技能最多 500 个资源文件。同一 id 同时出现在生效目录与禁用目录时生效目录优先并给出扫描警告。
   - **启用中技能列表**：按 bot / 全局分组，显示 name、description、来源、是否软链接、版本数、资源数、待发布提案数、未快照改动；支持来源筛选与搜索。
   - **已停用技能区域**（始终显示 `已停用技能（N）`）：列出禁用目录与旧停用文件中的技能（位置、来源、停用方式、待发布提案数），提供「查看」与「一键移回启用（生成提案）」；没有已停用技能时显示为空提示。
   - 技能详情明确显示状态：
     - **当前生效版本**：`vN`（生效目录整棵树的哈希匹配到的最新版本；匹配不到显示「未记录」）/ 已停用技能显示「当前记录版本」；
     - SKILL.md 哈希、目录树哈希、大小、资源数、最后修改时间、目录位置（禁用技能显示禁用目录/旧文件位置）；
     - 该技能的待发布提案（内联卡片，可直接发布或丢弃）。
   - 操作按钮全部生成待发布提案（不直接改动磁盘）：
     - **编辑草稿**：只在编辑器里修改草稿；实时风险检查；「保存为待发布草稿」生成 `edit` 提案（基于当前 SKILL.md 与整目录树基准）。已有编辑草稿提案时再次保存会更新它。
     - **停用（生成提案）** / **启用（生成提案）**：生成 `disable` / `enable` 提案；发布后移动整个技能目录到禁用目录或移回生效目录（旧停用文件则恢复为 `SKILL.md`）。
     - **共享给其他 bot**：跳到共享页生成 `share` 提案。
     - **删除（生成提案）**：生成 `delete` 提案；发布后把整个技能目录移入所在根目录的 `.trash/` 回收站（不硬删）。
     - **版本历史**：跳到「版本与变更」页。
   - 新建技能：表单生成 `create` 提案（含生成的 SKILL.md 内容预览、风险检查）；发布后才创建目录与 SKILL.md 并记录初始版本。
   - **导入技能**：工具栏「导入技能」打开极简导入区（不再有独立的「目标位置」「来源类型」字段）：
     - **第 1 步 选择目标 bot**：一个清晰的下拉选择，选项来自扫描到的 bots（`Bot：名称（id）`）另含「全局（~/.qoder-cn/skills）」；打开导入区时默认选中当前「来源筛选」的 bot（筛选为全局时默认全局），否则默认第一个扫描到的 bot。
     - **第 2 步 选文件夹**：主按钮「打开文件夹…」调用 `import.pickFolder`，由 worker 在 Windows 上用 PowerShell `-STA` 弹出系统原生 `FolderBrowserDialog`（置顶、异步 spawn 不阻塞其他请求、默认 110 秒超时后关闭，取消返回空路径且不报错）；次要入口「选择 zip 文件…」调用 `import.pickZip` 弹出原生 `OpenFileDialog`（过滤 `*.zip`）。非 Windows、超时或启动失败时在导入区内联显示清晰错误，并提供折叠的「手动输入 / 粘贴路径（备用）」兜底（可手动填写目录或 `.zip` 路径后点击「预览路径」）。
     - **第 3 步 自动预览**：选中路径后自动调用 `import.inspect`（**不再要求选择来源类型**：由 worker 按来源路径自动识别——目录按本地技能目录，`.zip` 文件按 ZIP 压缩包，支持 `.ZIP` 大写扩展名；其他文件/不存在路径返回清晰错误）。同时保留显式 `sourceKind: 'dir' | 'zip' | 'auto'` 参数以兼容旧调用方。预览卡片显示技能名称/描述、来源类型徽标、规范化后的目录名与目标路径、文件数/总大小/资源与二进制数量、风险检查结果、目标冲突提示，以及**分页文件清单**（每页最多 40 个，支持「加载更多文件」）与 SKILL.md 内容预览；响应保持远小于 256KiB。切换目标 bot 会自动按新目标重新预览。
     - **第 4 步 导入**：确认预览有效后点击「导入（生成待发布提案）」生成 `import` 待发布提案（来源整棵树快照写入 blob store，manifest 以内容寻址保存，提案只带摘要与来源信息），跳转「待发布」页签；发布前不会写入目标目录。可在「待发布」或提案卡片丢弃。预览不可导入时按钮禁用并显示原因。
     - 来源支持**本地技能目录**（目录根下直接含 `SKILL.md` 及 scripts/、references/、assets/ 等资源）和 **`.zip` 压缩包**（`SKILL.md` 位于压缩包根目录或唯一顶层目录内，支持 stored/deflate 条目）。
     - 校验：来源必须含合法 `SKILL.md`（frontmatter 非空 `name` 与 `description`）；目录名按 frontmatter `name`（回退来源目录/压缩包名）规范化为安全小写目录名（仅 `[a-z0-9._-]`，≤64 字符，规避 Windows 保留名）；限制与快照一致：最多 501 个文件（含 SKILL.md，即最多 500 个资源）、单文件 ≤ 25MB、总大小 ≤ 50MB、ZIP ≤ 100MB 且条目 ≤ 2000；跳过 `.` 开头条目/目录与 `__MACOSX`；目录来源中的符号链接必须解析在来源目录内（逃逸即拒绝），ZIP 中的符号链接/加密/分卷/ZIP64 条目直接拒绝；路径穿越（`..`）、绝对路径、重复路径、Windows 非法文件名字一律拒绝。
     - 目标冲突：目标目录已存在同名目录，或目标 bot/全局已存在同 `name`（不区分大小写）或同目录名技能时，预览显示冲突且「导入（生成待发布提案）」禁用；`proposal.create` 与 `publish` 也会再次校验并返回 `conflict`，**绝不静默覆盖**。
     - 发布后新技能出现在技能列表与详情：列表/详情标记「从本地目录导入 / 从 ZIP 压缩包导入」，详情「导入来源」记录显示来源类型、来源路径、文件数与导入时间；版本时间线记录 `import` 版本（来源信息写入版本说明）。
   - 回收站：列出删除到 `.trash/` 的目录，可「恢复（生成提案）」，发布后移回原位置并记录恢复版本。

2. **待发布**（统一提案中心）
   - 列出全部待发布提案；每条卡片显示：
     - 类型标签（编辑草稿/新建技能/导入技能/共享技能/停用/启用/删除/回退/恢复）、标题、创建时间、可发布状态；
     - 操作描述、目标路径/来源/禁用目录/回收站等详情；
     - **风险检查**（通过 / 提示 / 阻止发布）；
     - **文件级差异预览**（新增/修改/删除文件、大小、二进制标记、修改文本文件的行级 unified diff；新建/共享附 SKILL.md 内容预览）；
     - 失效原因（如基准过期、目标冲突、版本已一致、回收站记录不存在等）。
   - 完整预览（文件级差异分页 + SKILL.md 行级 diff + 新建/共享的内容预览）默认按需加载：点击卡片上的「加载文件级预览」或在发布确认时自动请求 `proposal.preview`；刷新里的提案只带摘要与统计（新增/修改/删除文件数、是否可发布、失效原因）。
   - 「发布提案」打开确认卡片：展示同样的预览 + 可编辑「发布说明」（写入版本时间线）+ 「发布只对新会话生效」提示；确认执行后才会真正写磁盘/记录版本；存在阻断错误或失效时不可发布。
   - 「丢弃提案」需二次确认，只删除提案记录，不改动生效目录与版本历史。

3. **版本与变更**
   - 首次扫描自动建立整目录基线快照；之后发布提案（`publish`/`create`/`import`/`disable`/`enable`/`delete`/`restore`/`rollback`）、发布/回退前自动保留（`backup`）、手动记录（`manual`）以及外部目录改动（`external`）都会记录为整目录版本。
   - 刷新扫描检测外部目录改动（SKILL.md 或任何资源文件的新增/修改/删除），自动记录为 `external` 版本并写明「文件变化：新增 x、修改 y、删除 z」；时间线标记「最新」「当前生效」。
   - 版本对比：任选两个版本或「当前目录内容」对比——文件级增删改列表 + 修改的 UTF-8 文本文件（200KB 内）行级 unified diff（二进制标注哈希变化、不显示行级 diff）；顶部汇总文件数与行数。
   - 与最新快照检测：实时对比当前技能目录整树与最新快照，展示未记录的文件级变化与 SKILL.md 行级 diff，可「记录为新版本」（只写版本库，不改磁盘）。
   - 写变更说明：可为任意历史版本补充/修改说明。
   - **回退到此版本（生成提案）**：生成 `rollback` 提案，预览目标版本与整树文件级差异（修改/新增/删除）；发布时再次校验当前目录不等于目标、自动快照当前整树、整树还原到该版本（修改/新增文件恢复、目标不存在的文件删除、清理空目录、保留启用/停用状态、不触碰点开头文件）、记录 `rollback` 版本。有未发布提案时页面会提示并可跳转「待发布」。

4. **共享**
   - 同名技能分组（frontmatter `name` 或目录名相同）判定「内容一致」（SKILL.md 哈希相同）或「内容漂移」；标注全局来源、软链接、同路径、来源记录。
   - 共享表单生成 `share` 提案：软链接（目标 bot `skills/` 下创建指向源技能真实目录的目录链接；Windows 用 junction）或复制并记录来源（复制整个技能目录，记录来源/时间/哈希并记录 `import` 版本）；预览显示新增文件列表（复制）或链接目标（软链接）与源内容风险检查；确认发布后才写入目标 bot 生效目录；目标存在同名目录/技能时提案失效并在发布时拒绝。

5. **关系图**
   - 四类关系（`src/core/relations.ts` 纯函数、可单测）：
     - **提及/引用**：SKILL.md 以整词（`[A-Za-z0-9_-]` 边界，忽略大小写）提及另一技能 frontmatter name 或目录名（长度 ≥ 3）；同名技能自提及不计入（老板已认可保持现状）。
     - **共享资源**：两个技能含有内容相同（sha256 相同、非空）的资源/脚本文件。
     - **同 bot 共现**：同一个 bot 私有 `skills/` 目录下共同安装的技能。
     - **同名共享**：同名技能跨 bot 或全局 ↔ bot 安装（一致/漂移、是否软链接/同路径）。
   - 展示：以所选节点为中心的**关系树**（分支按关系类型分组，点击叶子切换中心并高亮邻居）+ **关系邻接图**（行/列=技能节点，格子=边类型符号，点击行列选择节点、点击格子查看来源）+ 节点详情 + 边明细与来源说明（提及行号摘录、共享资源路径/哈希、共现 bot、同名一致/漂移等）；支持按关系类型筛选。

## 「只对新会话生效」的机制与依据

- 面板的隔离机制：**所有写操作都先生成待发布提案（插件存储），不改动生效目录；只有发布才写磁盘**。发布确认框与预览中都会提示「发布只对新会话生效，运行中的旧会话不受影响」。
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

## 统一提案模型

- 存储：全部待发布提案保存在 `sp.proposals`（插件私有存储）；每条提案含 `id`、`kind`、`createdAt`、`note` 与类型载荷：
  - `edit { skillId, baseHash, baseTreeHash, content }`：同技能重复生成会更新已有编辑提案。
  - `create { scope, botId?, dirName, name?, description?, content? }`
  - `import { sourceKind: 'dir'|'zip', sourcePath, scope, botId?, dirName, name, description, filesHash, skillHash, treeHash, fileCount, resourceCount, binaryCount, totalBytes, issues }`：`filesHash` 指向 blob store 中用 utf8 保存的内容寻址文件清单（`TreeFile[]`）；来源文件内容在生成提案时存入 blob store，因此预览/发布内容固定、与来源后续变化无关；同目标（scope + botId + dirName）重复导入会替换已有 `import` 提案；`issues` 在创建时根据快照计算并随提案保存。
  - `share { sourceId, targetBotId, mode }`
  - `disable { skillId }` / `enable { skillId }` / `delete { skillId }`
  - `rollback { skillId, versionId }`
  - `restore { trashId, skillId }`
- 预览在每次刷新时按当前磁盘/版本库实时计算：`title`、`description`、`details`、`issues`、`blocking`、`fileChanges`（含行级 diff）、`diff`、`contentPreview?`、`stale/staleReason`、`valid`。因此外部改动、路径冲突、目标已存在、版本已一致等情况会立刻在预览中显示为不可发布。
- 发布时重新执行实际操作并再次校验（如整树基准、目标不存在、源技能存在、回收站记录存在、版本存在、风险检查），成功后移除提案；失败则提案保留并回报错误（`conflict`/`invalid_params`/`not_found`）。`import` 发布时重新校验：目标目录/同名技能不存在（否则 `conflict`）、清单路径安全、blob 内容完整、风险检查通过（否则 `invalid_params`），然后写入整棵目录树并记录 `import` 版本（整目录快照，含资源与二进制；版本说明默认写明「从本地目录/ZIP 压缩包导入：<来源路径>」）。
- 发布前自动快照：`edit` 在 `commitPublish` 内、`disable`/`enable`/`delete` 在移动前、`rollback` 在 `commitRollback` 内，若当前目录树尚未是最新版本会先追加 `backup` 版本「发布前自动快照当前生效版本」（回退为「回退前自动保留当前版本」）；`create`/`share`/`restore` 目标此前不存在旧树，直接记录 `create`/`import`/`restore` 版本。导入同样只写入**此前不存在的新目录**（目标冲突即拒绝），因此不存在旧目标树需要备份；来源整棵树在生成提案时已被快照，发布时按该快照整树落盘并记录为 `import` 版本（即新技能的首个整目录目标快照）。

## 停用目录与旧机制兼容

- 停用目标目录：技能根目录同级的 `<根目录名>-disabled`（全局 `~/.qoder-cn/skills-disabled/`，bot `~/.orca/bots/<bot>/skills-disabled/`）；禁用整个目录移动，技能 id 不变（`global/<目录名>` / `bot/<bot>/<目录名>`），版本历史、来源记录继续沿用。
- 扫描器同时扫描生效目录与 `-disabled` 目录：后者中的技能 `enabled=false`、`disabledLocation='disabled-dir'`；同一 id 冲突时生效目录优先并给出警告。
- 旧机制兼容：生效目录中只有 `SKILL.md.disabled` 的目录仍会被扫描为已停用（`disabledLocation='legacy-file'`），显示在「已停用技能」区域；对其生成启用提案发布时，会把 `SKILL.md.disabled` 重命名回 `SKILL.md`（不自动迁移旧目录；如需迁入禁用目录，可先启用再停用）。
- 冲突处理：停用时禁用目录已存在同名目录 → 提案失效且发布返回 `conflict`；启用时生效目录已存在同名路径或旧文件下 `SKILL.md` 已存在 → 提案失效且发布返回 `conflict`。
- 新建/共享/回退/恢复的目录操作与冲突检查：新建目标目录已存在、共享目标目录或同名技能已存在、恢复原位置被占用都会在预览标记失效并在发布时拒绝覆盖。

## 整目录快照与存储模型

- **文件内容寻址去重（落盘）**：每个文件的原始字节计算 sha256；文本（合法 UTF-8、无 NUL）以 `utf8` 存储，二进制以 `base64` 存储到宿主机插件数据目录 `~/.orca/skill-panel/blobs/<sha256>.json`（`sp.config.blobDir` 或 `SKILL_PANEL_BLOB_DIR` 可改，测试/check 指向临时目录）；相同文件只存一份。文件内容不再写入 `orca.storage`，因此单个二进制文件可以远超 Orca 的单值 262144 字节限制（v0.5.0 在真实 21 个技能/280 文件/3.85MB 数据上首次基线触发 `value exceeds 262144 bytes`，根因是 321KB 的 mp3 二进制 base64 blob 被当作单个 storage value 保存）。旧版遗留的 `sp.blob.*` 键在刷新时尽力删除。
- **版本记录**保存文件清单（路径、sha256、大小、编码）、整棵树的哈希 `treeHash`、SKILL.md 哈希与大小；`findActiveVersionId` 用 `treeHash` 认定当前生效/当前记录版本（只改脚本也会被识别）。
- **响应大小与分页上限**（`src/core/limits.ts`）：`skills.refresh` 只回摘要；`skills.detail` 最多内联前 30 个资源清单，其余走 `skills.files`（每页最多 50）；`skills.fileContent` 每次最多 32000 字符（面板按需循环读取 SKILL.md，超过 300000 字符标记截断），大二进制也按同上限分块 base64 返回；`history.versions` 默认每页 20（最大 50）；`history.diff` / `skills.pendingDiff` / `proposal.preview` 文件级差异默认每页 15 个文件（最大 40），单页内联行级 diff 预算约 140000 字节，单文件行级 diff 上限 8000 字符（超大/二进制/预算耗尽标记 `diffOmitted` 或 `binary`），SKILL.md 行级 diff 单独返回且上限 24000 字符；提案内容预览上限 12000 字符。刷新响应仅约数十 KB。
- **回退/发布**按文件级差异应用整树：新增/修改文件从 blob 还原（二进制按字节原样），删除目标版本不存在的文件，清理空目录；`.git` 等点开头条目不动；启用/停用状态保持（逻辑 `SKILL.md` 映射到当前生效文件名）。
- **草稿/提案**：只有 `edit` 提案修改 SKILL.md 内容（基于整棵目录树 `baseTreeHash`，任何资源文件变化都会使其过期）；资源文件可在详情中查看，面板暂不支持在提案里编辑资源/脚本内容（如需编辑脚本再发布需另行扩展）。

## 架构

```
src/
  protocol.ts          面板 ↔ worker 契约：
                       skills.refresh/detail/files/fileContent/pendingDiff、
                       import.inspect/pickFolder/pickZip、
                       proposal.create/preview/discard/publish、
                       history.diff/versions/annotate/recordCurrent
  worker.ts            trusted-worker 入口：注册请求处理器，返回纯 JSON（清空 undefined 字段）
  panel.tsx            components 面板：五个页签、待发布提案卡片/懒加载预览与确认、已停用区域、
                       编辑器、懒加载 SKILL.md/资源/版本/文件级 diff、失败暂停自动刷新+手动重试、关系图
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
    limits.ts          响应大小/分页/截断上限常量与 JSON 字节测量
    scanner.ts         扫描生效目录 + -disabled 禁用目录 + 旧 SKILL.md.disabled；整树清单与内容；blobDir 配置
    tree.ts            树清单规范化、treeHash、文件级 delta 与摘要
    treeDiff.ts        文件级增删改 delta（历史工具模块）
    diff.ts            LCS 行级 diff 与 unified 输出（capped、无 lines 数组）
    diffPage.ts        文件级差异分页构造（行级 diff 预算/省略标记、二进制标记、SKILL.md diff）
    history.ts         整目录版本逻辑（基线/外部检测/发布/回退/说明/记录当前，blob 落盘）
    proposals.ts       统一待发布提案：存储、创建/去重、摘要预览、分页完整预览、丢弃、发布分发
    sharing.ts         跨 bot 同名共享分组（一致/漂移/软链接）
    relations.ts       四类关系推导、配对索引、邻居查询
    relationNotes.ts   关系来源说明（纯函数，面板也可复用）
    pathSafety.ts      目录名/相对路径安全规则与导入目录名规范化（共享给新建/共享/导入）
    zip.ts             无依赖 ZIP 读取（stored/deflate、CRC 校验、拒绝穿越/绝对路径/符号链接/加密/ZIP64、zip bomb 大小与条目上限）
    importing.ts       导入来源自动识别与加载校验（本地目录/zip）、风险检查、目标冲突检查、import.inspect 预览、快照清单编解码
    fileDialog.ts      原生 Windows 文件夹/ZIP 文件选择框（PowerShell -STA WinForms 对话框、编码传参防注入、超时/取消/错误、可注入 spawn 单测）
    fsops.ts           文件系统操作：整树还原 applyTreeToDisk、编辑发布、导入发布、停用/启用移动、删除/恢复回收站、共享、新建、回退
  panel.check.ts       `orca plugin check` 三个固定夹具场景（普通、禁用目录+旧停用文件+软链接、待发布编辑提案）
  *.test.ts(x)         单元测试与面板交互测试
```

## 权限申请

- `execution: "trusted-worker"`：Orca 在宿主机上以**当前用户权限**启动独立 Node.js 进程运行 `src/worker.ts`。该进程可以直接读写用户有权限的文件（包括技能目录、禁用目录、回收站），**文件系统访问不需要也不存在单独的 capability**；安装/启用时用户审批的是「运行插件代码」本身。
- `capabilities: [{ "kind": "storage:own" }]`：插件私有存储保存版本清单、**待发布提案**、来源记录与回收站索引；文件内容 blob 由 trusted-worker 以当前用户权限落盘到 `~/.orca/skill-panel/blobs/`（插件自己的数据目录，不需要额外 capability）。
- 不申请其他 capability（不读取 workspace/agent/terminal，不联网，不弹通知）。
- `engines.orca >= 1.4.248`（使用了 `Box` 等 1.4.248 的组件）。

## 数据安全设计

- 默认只读展示：面板加载只调用 `skills.refresh`、`skills.detail`、`skills.fileContent` 等读取请求（扫描技能目录 + 写入插件自己的存储基线/外部改动快照与 blob 缓存），不修改技能文件。
- **所有写操作先生成待发布提案**（只写插件存储 `sp.proposals`），不触碰生效目录；生成提案不改历史；**只有确认发布才执行磁盘写入/移动并记录版本**；丢弃提案只删提案记录。
- 生成/发布时均有校验：编辑草稿校验基准 SKILL.md 哈希与整目录树哈希（外部改动即 `conflict`）；发布再次校验目标/冲突/风险；不覆盖已存在目录/技能/回收站原位置。
- 发布前自动快照当前整目录（若未记录）；文件写入使用同目录临时文件 + 原子重命名（SKILL.md 为软链接时直接写目标以保留链接）。
- 删除只移动到 `.trash/`（同卷重命名），不硬删除；可恢复。
- 路径安全：目录名白名单校验（导入目录名自动规范化为安全小写目录名）；文件操作前校验路径位于允许的技能根目录（含 `-disabled` 与 bot 目录）或技能目录内；回退/发布的删除仅限技能目录内且不触碰点开头条目。导入来源额外校验：ZIP 条目拒绝路径穿越（`..`）、绝对路径、点开头条目、符号链接/加密/分卷/ZIP64、非法文件名字与超限大小（zip bomb 防护）；目录来源跳过点开头条目，拒绝解析到来源目录外的符号链接；发布写入时再次校验清单路径与目标不冲突（不覆盖）。

### 插件存储键（`orca.storage`）

| 键 | 内容 |
| --- | --- |
| `sp.config` | （可选，测试/check/自定义路径用）覆盖 `{ botsDir, globalSkillsDir, blobDir? }` |
| `sp.versions.<技能id>` | 版本元数据数组（含整棵目录文件清单，不含正文） |
| `sp.proposals` | 待发布提案数组（编辑/新建/导入/共享/停用/启用/删除/回退/恢复） |
| `sp.provenance.<技能id>` | 共享来源记录（来源技能、方式、时间、来源哈希） |
| `sp.import.<技能id>` | 导入来源记录（来源类型、来源路径、文件数、目录树哈希、导入时间） |
| `sp.trash` | 回收站记录（原路径、备份路径、时间） |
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

测试覆盖（当前共 71 个用例）：

- `core/risk.test.ts`：frontmatter/空内容/破坏性命令阻断、提示项、安全命令不误报。
- `core/diff.test.ts` / `core/text.test.ts`：行级 diff、frontmatter 解析与序列化、技能名 token。
- `core/scanner.test.ts`：生效/禁用/旧停用技能、资源与整树清单（treeHash、base64 二进制）、**同级 skills-disabled 目录扫描、旧 SKILL.md.disabled 兼容、重复 id 生效目录优先并告警**、目录软链接与失效软链接。
- `core/relations.test.ts` / `core/sharing.test.ts`：四类关系推导与来源说明；共享分组一致/漂移/软链接同路径。
- `core/history.test.ts`：整目录基线/外部树变化、二进制 blob 与缺失 blob、发布（整树应用、自动快照当前树、风险阻断、基准冲突、幂等拒绝）、回退（整树恢复修改/新增/删除、自动保留当前树、同内容拒绝）、说明修改、记录当前树、按整树哈希识别版本。
- `worker.test.ts`：真实临时目录的完整流程（**全部通过 proposal.create → proposal.publish/discard**）：
  - refresh 扫描生效+禁用目录、基线、共享与关系；
  - 编辑提案隔离/替换/拒绝（风险、过期基准、无变化）、预览、发布、丢弃、资源变化使草稿过期；
  - 整目录回退：脚本被改、笔记被删、二进制被改、额外文件新增后发布回退提案全部恢复并清理空目录/新增文件；回退提案预览；同内容回退失效拒绝；
  - 停用/启用提案：整目录移入 `skills-disabled` 再移回、版本记录 `disable`/`enable`、旧 `SKILL.md.disabled` 兼容启用、禁用目录/生效目录冲突处理；
  - 新建/共享/删除/恢复提案：预览（文件级新增、内容预览、风险阻止）、发布与冲突拒绝、删除进 `.trash` 并记录 `delete` 版本、恢复记录 `restore` 版本；
  - **大数据响应大小**：320 个资源文件 + 320KB 二进制（base64 > 262144 字节）+ 超一页 SKILL.md + 50 个文件大改动的外部版本与回退提案；逐页验证 `skills.refresh`、`skills.detail`、`skills.files`、`skills.fileContent`、`skills.pendingDiff`、`history.versions`、`history.diff`、`proposal.preview` 等每个响应 `JSON.stringify(...)` UTF-8 字节数均 `< 262144`，`orca.storage` 中不出现 `sp.blob.*`，blob 落盘且 >256KiB 二进制可完整回退恢复。
- `fileDialog.test.ts`（worker，mock spawn，不会弹出真实窗口）：`import.pickFolder` 成功返回所选路径且 PowerShell 参数含 `-STA -NoProfile -EncodedCommand`、`windowsHide`；标题/默认路径以 base64 UTF-8 嵌入脚本，绝不原样拼接（防注入）；取消返回 `{ path: '' }`；`import.pickZip` 使用 `OpenFileDialog` 并过滤 `*.zip`；超时关闭子进程并返回 `timeout` 错误，同时证明并发 picker 请求可并行启动（spawn 不阻塞其他 worker 请求）；非 Windows 返回 `unavailable` 清晰错误；spawn 失败（`error` 事件）与非零退出（含 stderr）返回清晰 `action_failed` 错误；`buildDialogScript` 不插入原始用户文本。
- `import.test.ts`（worker，真实临时目录与真实 ZIP 字节）：目录来源导入到指定 bot 的完整流程（`import.inspect` 分页与响应大小、规范化目录名、风险提示、快照后删除来源仍可预览/发布、资源与二进制完整复制、点开头条目未复制、refreshed 技能与 `import` 版本快照、丢弃提案）；ZIP 压缩包来源（唯一顶层目录、deflate/stored 混用、二进制、跳过 `.DS_Store`/`__MACOSX`）；**省略 `sourceKind`/`auto` 时按路径自动识别目录与 `.zip`（含大写 `.ZIP`）**，`proposal.create`/发布同样自动识别并记录正确来源类型；其他普通文件与不存在路径返回清晰错误；目标已存在同名技能（不同目录名）或同名目录时预览/创建拒绝 `conflict`、提案创建后出现冲突则预览失效且发布拒绝 `conflict` 不覆盖；非法来源（不存在、缺 SKILL.md、缺 name/description、符号链接逃逸、ZIP 路径穿越/绝对路径/符号链接条目/声明超大条目、缺少 SKILL.md 的 ZIP）拒绝；SKILL.md 与文本资源中的破坏性命令风险阻断预览与发布。
- `panel.test.tsx`：启用/已停用区域与页签、编辑生成提案→懒加载文件级预览→发布确认（风险+差异预览+仅新会话生效）、实时风险阻断、已停用技能查看与一键生成启用提案并发布、停用/删除/回退/新建/共享均生成提案、丢弃提案、风险阻断预览禁用发布、历史版本文件级 diff 与未记录差异检测、关系图交互；**导入技能（新极简流程）**：选目标 bot（默认跟随当前来源筛选）→ 点「打开文件夹…」模拟 `import.pickFolder` 返回路径 → 自动 `import.inspect` 预览（校验/文件数/目标路径/风险通过）→「导入（生成待发布提案）」→ 跳转待发布 → 发布确认 → 确认执行；确认无「目标位置」「来源类型」字段；取消选择返回空路径不报错、不触发预览；「选择 zip 文件…」走 `import.pickZip` 并自动按 ZIP 预览；切换目标 bot 自动重新预览；目标冲突与来源校验失败时显示提示且禁用导入；系统选择框失败显示内联清晰错误并可通过折叠的「手动输入 / 粘贴路径（备用）」继续预览；**刷新失败场景**：首次 `skills.refresh` 抛错后显示错误/手动「重试」、收到 `skills.changed` 事件不再自动刷新（不紧循环触发限流）、手动重试成功后恢复加载。
- `orca plugin check`：三个夹具场景（普通、禁用目录+旧停用文件+软链接、待发布编辑提案预览）均无 issues。

> 测试与 `check` 通过 `sp.config` 或环境变量 `SKILL_PANEL_BOTS_DIR` / `SKILL_PANEL_GLOBAL_SKILLS_DIR` / `SKILL_PANEL_BLOB_DIR` 指向临时夹具，不会触碰真实技能目录或真实 blob 目录。

## 本机安装与启用

**本仓库未在本机 Orca 中正式安装或启用插件**（需要老板授权后执行）。当前插件 id 为 `skill-panel`（插件 key 为 `local.skill-panel`，旧 `orca-skill-panel` 是官方保留前缀会被 Orca 拒绝）。安装前先运行 `orca plugin inspect . --json` 把授权摘要（插件名、版本 0.6.0、`needsApproval`、grants：`trusted-worker` + `storage:own`、贡献的面板、文件数/总大小与内容哈希）给老板确认；重新安装/升级（例如从 0.5.0 升到 0.6.0）会再次要求 `--approve`。步骤：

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
   orca plugin enable <plugin-key> --approve <fingerprint> --json
   orca plugin open <plugin-key> --panel orca-skill-panel
   ```
   注意：`trusted-worker` 会在宿主机以当前用户权限运行插件代码，审批时请确认授权清单只有 `storage:own` 与该面板。

## 已知限制与待老板决定的问题

1. **关系图的图形能力受 components 面板限制**：只能使用内置组件，不能绘制任意 SVG/Canvas 或自定义布局。关系图以「关系树 + 邻接矩阵图」呈现并配边明细与来源说明；若要力导向节点连线图需改用 `ui: "html"` 面板（自绘 SVG），会失去 `orca plugin check` 场景渲染与 `orca/testing` 的 `mount` 面板测试能力，请老板决定取舍。
2. **整目录快照的边界**：
   - 覆盖 SKILL.md 与技能目录内所有非 `.` 开头文件/子目录（递归，含二进制）；`.git` 等点开头条目被忽略且回退不会触碰；单个技能最多 500 个资源文件。
   - 启用/停用状态不进入快照内容：逻辑 `SKILL.md` 始终对应当前生效文件名（`SKILL.md` 或旧停用文件 `SKILL.md.disabled`）；启用时移回生效目录 / 恢复旧文件；停用只移动禁用目录，不产生新的内容版本（记录一条 `disable`/`enable` 审计版本）。
   - 资源目录内的符号链接在快照中按目标内容物化；回退时以普通文件/目录还原；技能目录本身的软链接（共享技能）保持链接路径，移动其链接本身（禁用/启用时把链接移入/移出禁用目录）。
   - blob 去重落盘在 `~/.orca/skill-panel/blobs/`（不是 `orca.storage`），历史不自动清理，删除/回收站不删除 blob；blob 只在出现新文件内容时增长。`orca.storage` 仍有单值 262144 字节上限：`sp.versions.<技能id>`、`sp.proposals`、`sp.provenance.*`、`sp.trash` 仍作为单值保存，技能文件数极多（每版本清单数百文件）或同时保留大量版本/提案/大段编辑草稿时可能接近上限（当前刷新/内容/差异/预览响应均已瘦身分页，不受此限制；如未来版本元数据过大需拆分配置存储键）。
   - `edit` 提案编辑对象仍是 SKILL.md；提案基准是整棵目录树（资源文件变化会使提案过期），但面板暂不支持在提案里编辑资源/脚本内容；如需编辑脚本并随发布生效需扩展文件编辑 UI 与文件级风险检查。
3. **生效边界**：提案/草稿完全在插件存储；发布才写生效目录。运行中旧会话是否在运行中重读 SKILL.md 取决于各 agent 运行时与 Orca 自身的 bot skills 目录监听/链接同步（`app.asar` 可见 Orca 对 bot `skills` 的 watcher 与 `.claude/skills`/`.agents/skills` 链接，Pi 也有手动 reload 命令）；面板不控制这些运行时。若要求"无论运行时行为都绝不热更新旧会话"，需要进一步与 Orca 确认或关闭相关同步机制——请老板决定。
4. **禁用目录约定**：`<技能根目录>-disabled` 同级目录（全局 `~/.qoder-cn/skills-disabled/`、bot `~/.orca/bots/<bot>/skills-disabled/`）；改名/移动技能根目录时禁用目录需同步存在约定。旧 `SKILL.md.disabled` 只做兼容显示与启用恢复，不自动迁移；如需把旧停用技能迁入禁用目录，可先启用再停用。同一 id 在生效与禁用目录同时存在时生效目录优先并告警。
5. **提案为插件私有存储中的单个全局列表**（每技能最多一个编辑提案，其余同目标提案复用去重）；多台机器/多个 Orca 进程同时操作时没有跨进程合并，以最后一次刷新/发布时的实时校验为准（冲突会被拒绝）。
6. **风险检查是启发式**：frontmatter 只解析简单 YAML 子集；破坏性命令是正则匹配（可能漏报变形命令、也可能对文档中引用危险命令的说明误报并阻断 edit/create/share；disable/enable/delete/rollback/restore 只提示不阻断）；规则可在 `src/core/risk.ts` 调整。
7. **外部改动自动记录**：每次刷新会把检测到的外部整树改动记为 `external` 版本并追加进历史；如果希望外部改动只提示、不自动入库，可调整。
8. **提及关系为启发式整词匹配**（技能名/目录名长度 ≥ 3、不区分大小写），可能把普通英文词误判为提及；短于 3 个字符的技能名不会产生提及边（老板已认可保持现状；阈值可在 `src/core/relations.ts` 调整）。
9. **回收站位于各技能根目录的 `.trash/`**（生效目录与禁用目录各自有 `.trash`）；扫描忽略所有点开头目录；回收站不会自动清理。
10. **新建/导入/共享/删除/恢复/停用/启用/回退/编辑全部经提案发布**；其中发布创建/导入/共享/恢复/删除/启停/回退对生效目录或禁用目录的改动只在之后新开的会话生效；对软链接指向的 SKILL.md 发布编辑会写入其目标，同时影响共享同一真实文件的技能。
11. **导入技能的限制与行为**：
    - 系统原生选择框目前仅支持 **Windows**（worker 通过 `powershell.exe -STA` 加载 WinForms `FolderBrowserDialog` / `OpenFileDialog`；对话框置顶、位于屏外的小 owner 窗口保证置顶，PowerShell 脚本经 `-EncodedCommand`（UTF-16LE base64）传入、标题/默认路径再以 base64 UTF-8 嵌入，避免参数注入）。默认超时 110 秒（面板请求超时 120 秒），超时/启动失败/非零退出会终止子进程并返回清晰中文错误；非 Windows 返回 `unavailable` 并提示使用折叠的「手动输入 / 粘贴路径（备用）」。选择框通过异步 `spawn` 打开，不阻塞 worker 的其他请求；取消选择返回空路径、不报错。Linux/macOS 如需原生对话框需另行添加平台实现（目前用手动路径兜底）。
    - 来源类型由 worker 自动识别：路径是目录按本地技能目录处理；路径是 `.zip` 文件（扩展名不区分大小写）按 ZIP 压缩包处理；其他文件或不存在的路径在预览/生成提案时返回清晰错误。仍可显式传 `sourceKind: 'dir' | 'zip'`（旧调用方兼容）或 `'auto'`。
    - 导入目标是**新技能目录**（某个 bot 的 `skills/<目录名>` 或全局 `skills/<目录名>`），已存在同名目录或同 `name`/同目录名技能一律拒绝（`conflict`），不支持覆盖或合并到已有技能；如确需替换，可先停用/删除旧技能再导入。
    - 来源在**生成提案时**被读取并快照到 blob store（含二进制），之后来源目录/压缩包被修改或删除不影响已生成提案的预览与发布；若想导入更新后的来源，重新生成提案即可（同目标会替换待发布提案）。导入清单 blob 与快照内容 blob 一样不自动清理（仅在有新内容时增长）。
    - ZIP 仅支持普通单卷 ZIP（stored/deflate，最大 100MB、最多 2000 条目），不支持加密、分卷、ZIP64 与符号链接条目；解压前后校验声明大小、单文件 ≤25MB、解压总量 ≤50MB、CRC 与 inflate 输出上限，超出即拒绝（防止 zip bomb）。`SKILL.md` 必须在压缩包根目录或唯一顶层目录内。
    - 目录来源跳过所有 `.` 开头文件/目录；符号链接（含 junction）解析后必须仍在来源目录内，否则拒绝；来源中的文件/目录名必须是跨平台安全相对路径（拒绝 Windows 非法字符/保留名、路径穿越、绝对路径）。
    - 导入风险检查除 SKILL.md 外还会扫描 UTF-8 文本资源中的破坏性命令（阻断）与疑似密钥（提示），属于启发式检查；二进制资源不扫描。资源检查可能对文档中引用危险命令的说明误报，可调整 `src/core/risk.ts` 规则。
    - 单个导入提案的完整文件清单存放在 blob store（按哈希寻址），`sp.proposals` 中只保留摘要，因此不会撑爆单个 storage value；预览/发布响应中的文件清单分页加载（`import.inspect` 每页最多 40，`proposal.preview` 复用差异分页上限 40）。
    - `import.pickFolder` / `import.pickZip` 是 trusted-worker 在宿主机上启动的本地进程调用（不需要额外 capability；与其它 worker 请求一样通过 `orca.panels.handle` 注册，面板以 120 秒超时调用）；测试通过注入 `spawn`/`platform`/`timeoutMs` 覆盖成功、取消、超时、错误路径，测试过程绝不弹出真实对话框。
