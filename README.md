# Skill Panel（技能面板）

Orca 右侧栏插件：扫描并管理 Orca bot 的技能，提供版本历史与差异、跨 bot 共享检测、以及技能之间的关联关系图。面板 UI 全中文，所有写操作都需要二次确认。

## 功能

面板顶部分为四个页签：

1. **技能**
   - 扫描两类来源：
     - 各 bot 私有技能：`~/.orca/bots/<bot>/skills/<技能目录>/SKILL.md`
     - 全局共享技能：`~/.qoder-cn/skills/<技能目录>/SKILL.md`
   - 按 bot / 全局分组列出技能，显示 name、description、来源、是否软链接、启用状态、版本数、共享来源记录；支持按来源筛选与搜索。
   - 查看 SKILL.md（Markdown 渲染 / 源码切换）、元信息、资源文件清单（不含 SKILL.md 的脚本/参考资料等）。
   - 新建技能（全局或指定 bot，自动生成带 frontmatter 的模板或使用给定内容）。
   - 编辑 SKILL.md（保存时校验磁盘哈希，若已被外部修改会拒绝覆盖，避免静默覆盖）。
   - 启用 / 停用：把 `SKILL.md` 重命名为 `SKILL.md.disabled`（或反向恢复），内容保留、可随时启用。
   - 删除：**不硬删**，把整个技能目录移动到技能根目录下的 `.trash/` 回收站，并保留版本历史；面板底部「回收站」可一键恢复到原位置（原位置被占用时拒绝恢复）。

2. **版本与变更**
   - 每个技能在**首次扫描时自动建立基线快照**；之后的编辑保存、一键回退、共享导入都会记录版本。
   - 刷新扫描时会检测外部目录改动（SKILL.md 内容或资源文件清单变化），并自动记录为「外部修改」版本。
   - 版本时间线：按时间倒序展示版本号、来源（基线/编辑/外部修改/回退/自动保留/新建/共享导入/手动记录）、变更说明、时间、哈希、资源数。
   - 版本对比：任选两个版本或「当前磁盘内容」计算逐行差异（unified diff，+新增/-删除行数）。
   - 检测与最新快照的差异：`skills.detail` 实时对比磁盘内容与最新快照；未记录的外部改动可填写说明后「记录为新版本」。
   - 写变更说明：可为任意历史版本补充或修改说明。
   - 一键回退：回退到任一历史版本；**回退前自动保留当前版本**（若当前磁盘内容尚未快照，会先记录为「回退前自动保留当前版本」），回退动作本身也会记录为一个新版本，历史不会丢失。

3. **共享**
   - 同名技能检测：frontmatter `name`（或目录名）相同的技能出现在不同 bot 或全局目录时列为一组，判定「内容一致」（SKILL.md 哈希相同）或「内容漂移」（哈希不同）。
   - 标注是否全局来源、是否软链接、是否指向同一真实目录（同路径）、来源记录（复制/软链接自哪个技能及时间）。
   - 把技能共享给其他 bot：
     - **软链接**：在目标 bot 的 `skills/` 下创建指向源技能真实目录的目录链接（Windows 使用 junction，通常无需管理员权限；其他系统为目录符号链接）。
     - **复制并记录来源**：复制技能目录文件到目标 bot，并记录来源技能、方式、时间与来源哈希。
     - 目标已存在同名技能或同名目录时拒绝，不会覆盖。

4. **关系图**
   - 四类关系自动推导（`src/core/relations.ts`，纯函数、可单测）：
     - **提及/引用**：技能 A 的 SKILL.md 以整词（`[A-Za-z0-9_-]` 边界，忽略大小写）提及技能 B 的 frontmatter name 或目录名（长度 ≥ 3）；同名技能之间的自提及不计入。
     - **共享资源**：两个技能包含内容相同（sha256 相同、非空且非超大占位）的资源/脚本文件。
     - **同 bot 共现**：同一个 bot 私有 `skills/` 目录下共同安装的技能。
     - **同名共享**：同名技能跨 bot，或全局 ↔ bot 安装（标注一致/漂移、是否软链接/同路径）。
   - 展示方式：
     - **关系图（以所选节点为中心）**：树形图，根节点=当前技能，分支按关系类型分组，叶子为邻居技能；点击叶子节点即切换中心并高亮其邻居，可展开/收起分组。
     - **关系邻接图**：行/列为技能节点，格子用符号表示边类型（提/资/共/名）；点击行/列标题选择节点并高亮其邻居，点击格子查看该对节点的关系来源说明。
     - 节点详情：来源、是否软链接、版本数、资源数、目录、哈希，可跳转技能列表。
     - 边明细与**关系来源说明**：提及到具体行号与摘录、共享资源的具体文件路径/大小/哈希、共现的 bot、同名共享的一致/漂移与哈希。
   - 支持按关系类型筛选。

## 架构

```
src/
  protocol.ts          面板 ↔ worker 请求/事件契约（声明合并到 orca 模块）
  worker.ts            trusted-worker 入口：注册全部请求处理器，返回纯 JSON
  panel.tsx            components 面板：四个页签、atoms 状态、二次确认
  types.ts             领域类型（仅 JSON，worker/panel/core 共享）
  node-builtins.d.ts   最小化的 node:fs/path/crypto/os 类型声明（插件无 @types/node）
  test-fixtures.ts     测试夹具（临时工作区 + 内存存储）
  core/
    scanner.ts         扫描技能、解析 frontmatter、资源哈希、软链接与失效链接处理
    diff.ts            LCS 行级 diff 与 unified 输出
    history.ts         版本快照存储逻辑（基线/外部检测/保存/回退/说明/记录当前）
    sharing.ts         跨 bot 同名共享分组（一致/漂移/软链接）
    relations.ts       四类关系推导、配对索引、邻居查询
    relationNotes.ts   关系来源说明（纯函数，面板也可复用）
    fsops.ts           文件系统写操作（新建/保存/启停/删除到回收站/恢复/共享/回退）
  panel.check.ts       `orca plugin check` 的两个固定夹具场景
  *.test.ts(x)         单元测试与面板交互测试
```

- 无构建步骤：Orca 加载 `.ts/.tsx` 时直接转译；`orca-plugin.json` 为 `trusted-worker`，面板 `ui: "components"`。
- 面板只通过 `plugin.request` 读写数据，不直接接触文件系统；worker 负责全部文件与存储操作。
- 状态保存在面板 atoms 与 worker 侧 `orca.storage`（`storage:own`）。

## 权限申请

- `execution: "trusted-worker"`：Orca 在宿主机上以**当前用户权限**启动独立 Node.js 进程运行 `src/worker.ts`。该进程可以直接读写用户有权限的文件（包括技能目录），**文件系统访问不需要也不存在单独的 capability**；因此安装/启用时用户审批的是"运行插件代码"本身。
- `capabilities: [{ "kind": "storage:own" }]`：使用插件私有存储保存版本快照、历史元数据、来源记录与回收站索引。
- 不申请其他 capability（不读取 workspace/agent/terminal，不联网，不弹通知）。
- `engines.orca >= 1.4.248`（使用了 `Box` 等 1.4.248 的组件）。

## 数据安全设计

- 默认只读展示：面板加载只调用 `skills.refresh`（读取技能目录 + 写入插件自己的存储基线/外部改动快照）与 `skills.detail`，不修改技能文件。
- 所有写操作（新建、保存、启停、删除、回退、写说明、记录当前内容、共享、恢复）都由按钮显式触发，并先出现「确认操作」卡片，点击「确认执行」才发请求。
- 保存时携带 `baseHash`；若磁盘内容在查看后已被外部修改，worker 返回 `conflict` 并拒绝覆盖。
- 写入 SKILL.md 采用同目录临时文件 + 原子重命名（若 SKILL.md 本身是软链接，则直接写入以保留链接）。
- 删除只移动到 `.trash/`（同卷重命名），不调用硬删除；可恢复。
- 新建/共享/恢复在目标已存在时拒绝（`conflict`），不会覆盖。
- 回退前自动保留当前磁盘版本；回退动作本身形成新版本，历史只增不减。
- 路径安全：所有目录名经白名单校验（禁止路径分隔符、`..`、Windows 保留名），所有文件操作前校验目标位于配置的技能根目录内。

### 插件存储键（`orca.storage`）

| 键 | 内容 |
| --- | --- |
| `sp.config` | （可选，仅测试/check 用）覆盖技能根目录 `{ botsDir, globalSkillsDir }` |
| `sp.versions.<技能id>` | 该技能的版本元数据数组（含资源清单，不含正文） |
| `sp.content.<技能id>.<版本id>` | 该版本的 SKILL.md 正文快照 |
| `sp.provenance.<技能id>` | 共享来源记录（来源技能、方式、时间、来源哈希） |
| `sp.trash` | 回收站记录（原路径、备份路径、时间） |

技能 id 形如 `global/<目录名>` 或 `bot/<bot目录>/<技能目录名>`。

## 开发与测试

```sh
# 生成类型（写入 .orca/types，已被 .gitignore 忽略）
orca plugin types .

# 校验 manifest
orca plugin validate . --json

# 运行单元测试（扫描/关系/共享/diff/历史/worker 全流程/面板交互）
orca plugin test . --json

# 用固定夹具渲染面板检查（空/异常状态、组件限制、refused 调用等）
orca plugin check . --json

# 类型检查（需要 TypeScript；npx 会临时下载）
npx -y -p typescript@5.6.3 tsc -p .

# 查看插件申请的能力
orca plugin inspect . --json
```

测试覆盖：

- `core/diff.test.ts`：行级 diff、CRLF 归一、hunk 上下文、空文本。
- `core/text.test.ts`：frontmatter 解析/序列化、技能名 token。
- `core/scanner.test.ts`：全局/bot 私有/禁用技能/资源、目录软链接、失效软链接告警、id 编解码。
- `core/relations.test.ts`：四类关系推导、边界匹配、自提及排除、配对索引、邻居查询、来源说明。
- `core/sharing.test.ts`：同名分组、一致/漂移、软链接同路径、大小写归一。
- `core/history.test.ts`：基线/外部检测、保存冲突、回退自动保留、说明修改、记录当前内容。
- `worker.test.ts`：基于真实临时目录的完整请求流程（refresh/detail/save/diff/external/rollback/annotate/disable/delete/restore/create/share copy & symlink、冲突与非法输入）。
- `panel.test.tsx`：面板列表与页签切换、编辑二次确认、删除取消/确认、历史对比与回退、关系图点击邻居与来源说明、共享确认。

> 测试与 `check` 通过 `sp.config` 或环境变量 `SKILL_PANEL_BOTS_DIR` / `SKILL_PANEL_GLOBAL_SKILLS_DIR` 指向临时夹具，不会触碰真实技能目录。

## 本机安装与启用

**本仓库未在本机 Orca 中正式安装或启用插件**（需要老板授权后执行）。以下为可选步骤：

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

1. **关系图的图形能力受 components 面板限制**：Orca 的 components 面板只能使用内置组件，不能绘制任意 SVG/Canvas 或自定义布局。因此关系图以「以节点为中心的关系树 + 邻接矩阵图」呈现，并配边明细与来源说明；还不是任意布局的节点连线图。若需要真正的力导向节点连线图，需要改用 `ui: "html"` 面板（自绘 SVG），但会失去 `orca plugin check` 的场景渲染与 `orca/testing` 的 `mount` 面板测试能力，请老板决定取舍。
2. **版本快照保存在插件私有存储中**（非 Git）。快照保存 SKILL.md 全文与资源文件清单（路径/大小/哈希），**不保存资源文件内容**；回退只恢复 SKILL.md，资源/脚本文件的回退需人工处理。也不对历史做自动清理（数据量小；版本很多时存储会增长）。
3. **共享软链接在 Windows 使用目录联接（junction）**，不依赖管理员权限，但只能指向本机目录；跨盘符仍可用。复制共享不包含 `.git` 目录。
4. **外部改动的自动记录**：每次刷新（面板打开、刷新按钮、写操作后、其他面板广播）都会把检测到的外部改动记为 `external` 版本；若在面板打开期间文件被外部修改但未刷新，可在「版本与变更」中看到未记录差异并手动记录。若希望外部改动不自动入库而只提示，需要老板决定。
5. **提及关系为启发式整词匹配**（技能名/目录名长度 ≥ 3、不区分大小写），可能把普通英文词误判为提及；短于 3 个字符的技能名不会产生提及边。可在 `src/core/relations.ts` 调整阈值。
6. **禁用方式为原地重命名** `SKILL.md` ↔ `SKILL.md.disabled`，不移动目录；技能目录仍会被扫描到并标记为「已禁用」。若期望移到独立禁用区或改变 Orca 加载行为，需要确认 Orca 对 `SKILL.md.disabled` 的识别约定。
7. **回收站位于各技能根目录的 `.trash/`**（`~/.qoder-cn/skills/.trash`、`~/.orca/bots/<bot>/skills/.trash`）；扫描会忽略所有点开头目录。回收站不会自动清理，长期未恢复的备份需要手动删除。
8. **编辑/回退不修改 frontmatter 语义**，完全按用户内容写入；`skills.save` 要求内容非空并拒绝与原内容相同。对 symlink 指向的 SKILL.md 直接写入（保留软链接），因此会同时影响共享同一真实文件的技能。
9. 面板一次只展示当前页签内容；版本历史与关系分析基于当前扫描结果，技能数量很多时刷新与渲染会变慢（当前机器 21 个全局技能扫描约 80ms）。
