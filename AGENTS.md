# AGENTS.md — U2Editor

> 给接手本项目的 AI / 开发者：先读完本文再动代码。这是一个**直接改写真实游戏配置文件的本地工具**，数据安全约束优先于任何功能需求。
>
> **本文只写稳定的规范与事实**（安全红线、代码模式、文件/格式/引擎约束、验证流程）。具体功能的交互规则和接口行为以代码为准，不要在本文展开——功能是持续迭代的，写进这里很快就会失真。新增内容前先问：这条两年后还成立吗？

## 1. 项目是什么

U2Editor（原名「传世 DB 编辑器」）是一个 Node.js 本地 Web 应用，用图形界面浏览、检查、编辑《传奇世界》1.9.6 服务端的 `GameServer/Envir` 配置：数据库（`DB/*.db`）、NPC 列表与脚本、刷怪、爆率、地图、商城、任务、活动、玩家存档等。

- 纯本地、离线：只监听 `127.0.0.1`
- 零依赖：运行时只用 Node 内置模块；仅 `build/` 构建工具带 devDependencies（javascript-obfuscator），不随产品分发
- 无构建：前端是原生 HTML/CSS/JS，由 `server.js` 直接托管；发布给客户时可选混淆打包（`node build/build-dist.js`，产出 `dist/`）
- 本仓库：`D:\U2Server\Tools\DBEditor`；默认数据目录：`D:\U2Server\GameServer\Envir`

## 2. 数据安全红线（必须遵守）

1. **测试绝不碰真实数据**。任何写入、生成、删除的验证，都先复制一份临时数据目录（见 §8），用环境变量指过去。脚手架已机械化兜底：`tools/dev` 起服务前强制校验数据目录位于 `.tmp-test` 内；每次运行前后对真实 `Envir` 做 stat 快照比对，运行期间新增/修改/删除任何文件都会判失败。
2. **每次写入前自动备份**。写文件的代码必须调用 `backupFile()`（`lib/dbe.js`）或 `writeFileLines()`（`lib/configs.js`，内部已备份）。备份放在被改文件同目录的 `备份/` 下，命名 `原名.YYYYMMDD-HHMMSS.bak`。内容没有变化时不应产生备份。run.js 启动前会静态审计 `lib/` 与 `server.js` 的写盘调用（`tools/dev/lib/audit.js`）：每个 `fs` 写操作必须毗邻备份调用，或带 `audit-ok` 注释写明豁免理由（如新建文件无原文件可备份），否则运行直接判失败。
3. **保留原文件格式**：
   - 游戏文件一律 GBK/GB2312（`lib/gbk.js`），不要用 UTF-8 写；
   - 保留原换行符（CRLF/LF 自动探测）与末尾换行；
   - 注释、空行、未修改的行必须逐字节不变——按行号/token 打补丁，禁止“解析后整体重排再序列化”；
   - 写入内容必须能被 `gbk.encode` 无损编码，遇到无法编码的字直接报错；向导生成脚本还会额外做 `decode(encode) === 原文` 的往返校验。
4. **未经用户明确要求不要 commit / push**。历史上每次提交都由用户说「提交代码」触发。
5. 覆盖、删除、批量修改要保留一致性校验（`expected` / 内容签名），不一致返回 409，避免基于陈旧页面写错行。
6. **受控写入的固定前置链**（所有写存档/关键配置的接口共用）：进程检测（运行中拒绝，423）→ token / expected 一致性（409）→ 写前备份 → 原子替换（临时文件 + rename，失败回滚）→ 写后失效缓存。新写接口照此链路，不要省步骤。

## 3. 运行

要求 Node.js 18+（官方构建带完整 ICU，否则 `TextDecoder('gbk')` 不可用）。

```bat
启动编辑器.bat
```

或：

```bash
node server.js
```

- 默认端口 `8866`；被占用时自动 +1 重试，最多 10 次。
- Windows 下启动后自动打开浏览器；`DBEDITOR_NO_OPEN=1` 可禁止。
- 环境变量（测试时用来把数据目录指到临时副本）：

| 变量 | 作用 |
|---|---|
| `PORT` | 起始端口 |
| `DBEDITOR_ROOT` | 服务器根目录（默认 `Tools/DBEditor/../..`） |
| `DBEDITOR_ENVIR_DIR` | Envir 目录（默认 `<ROOT>/GameServer/Envir`） |
| `DBEDITOR_DB_DIR` | DB 目录（默认 `<ENVIR>/DB`） |
| `DBEDITOR_DROP_DIR` | 爆率目录（默认 `<ENVIR>/MonItems`） |
| `DBEDITOR_DBSERVER_DIR` | DBServer 存档目录（默认 `<ROOT>/DBServer`） |
| `DBEDITOR_NO_OPEN` | 非空则启动时不打开浏览器 |

## 4. 目录与模块地图

```
server.js            唯一入口：路径解析、workbench 组装、HTTP 路由分发、静态文件托管
启动编辑器.bat        Windows 启动脚本（优先用包内 node/node.exe，回退 PATH/NVM，校验 Node>=18）
build/               发布构建工具（devDep javascript-obfuscator；`node build-dist.js [--fast]` 产出 dist/，内含绿色版 Node）
dist/                混淆后的可分发产物（构建生成，gitignore，不提交）
tools/dev/           开发期验证脚手架（run.js 入口：临时副本 + 起服务 + CDP 驱动 + 断言；cases/ 稳定回归用例）
lib/                 后端：每类配置一个模块，负责解析、校验、写入
public/              前端：index.html + 每类配置一个视图脚本 + app.js 外壳
```

### 关键文件

| 文件 | 职责 |
|---|---|
| `server.js` | 全部 `/api/*` 路由手写分发（`handle()`）；`STATIC` 表登记前端静态文件；组装各 workbench；共享缓存（`itemNames` 等）与失效 |
| `lib/gbk.js` | GBK 编解码（TextDecoder 解码 + 自建编码表） |
| `lib/dbe.js` | DB 二进制格式的加载/保存/删除/备份（格式见 §7 领域事实） |
| `lib/dbserver.js` | DBServer 玩家存档：数据源动态发现、读取、体检、受控写入（两库联动）、跨源合并；Mir blob 只读解析。槽位偏移与存档结构以文件内注释为准 |
| `lib/configs.js` | 共享文本行 IO（`readFileLines` / `writeFileLines`）+ Mongen / MakeItem / appellation 解析保存 |
| `lib/npc.js` | `NPCList.txt` 解析保存；脚本商店 `parseShops` / `saveShops` |
| `lib/npccreator.js` | 「新建 NPC」向导后端：配置校验、脚本生成与编辑、元数据、NPCList 写入 |
| `lib/npctemplates.js` | 向导各模板的脚本生成器（纯字符串拼装）；`MODULE_LABELS` / `MODULE_CONSTS` 是模板清单的权威来源 |
| `lib/pysyntax.js` | 生成脚本的轻量语法检查 |
| `lib/dbrefs.js` | 跨库引用检查（物品 / 怪物被谁引用） |
| `lib/extra.js` | 扩展配置总表 `FILES`：服务器 / 地图 / 活动 / 充值 / 系统文本等杂项文件 |
| 其他 `lib/*.js` | 一类配置一个工作台；统一导出 `create(options)`，返回 list / detail / save / health / invalidate 等 |
| `public/app.js` | 前端外壳：全局 `S` 状态、`api()`、toast、页签与工作台导航（`WORK_GROUPS` / `BASIC_TABS`）、脏标记 |
| `public/index.html` | 所有视图的 DOM 骨架（`<section id="xxxView" class="view hidden">`）+ 按顺序加载全部脚本 |
| `public/labels.js` | 字段中文名映射 `FIELD_LABELS` |
| `public/dialog.js` | 通用弹窗（`uiConfirm`） |
| `public/styles.css` | 全部样式（暗色主题，单文件） |

前端每个功能对应 `#xxxView` 一个视图 + `public/<name>.js` 一个脚本；入口注册看 `app.js` 的 `WORK_GROUPS` / `BASIC_TABS`，不要在本文维护逐功能清单。

### 数据文件速查

根目录均指 `Envir/`（`GameServer.ini` 在上一级）。

| 文件 / 目录 | 内容 | 主要模块 |
|---|---|---|
| `DB/stditems.db` | 物品属性（定宽记录） | `dbe.js`、`itemwork.js` |
| `DB/Monster.DB` | 怪物属性 | `dbe.js`、`monster.js` |
| `DB/magic.db` | 技能 | `dbe.js`、`growth.js`、`npccreator.js` |
| `DB/Upgrade.DB` | 召唤兽/灵兽升级经验（怪物等级段或宠物类型 → 升级档位） | `growth.js` |
| `DBServer/{FDB,Backup}/{hum.db,Mir.db}` | 玩家存档（结构见 §7） | `dbserver.js` |
| `NPCList.txt` | NPC 分布，Tab 分隔；向导生成 10 列：`编号 脚本名(不含 .py) 地图 X Y 名称 0 形象编号 0 0`，其余内容按原样保留 | `npc.js` |
| `NPCScript/*.py` | NPC 脚本；`TaskConfig_*.py` 为任务定义 | `npc.js`、`npccreator.js`、`tasks.js` |
| `Mongen.txt` | 刷怪配置 | `configs.js`、`spawnwork.js` |
| `MonItems/*.txt` | 爆率文件（按怪物命名） | `monster.js`、`dropwork.js` |
| `MapInfo` | 地图规则（无扩展名：跳转 / 安全区 / 属性） | `mapinfo.js`、`mapwork.js` |
| `map/*` | 地图文件（测试复制 Envir 时可按需排除） | `spawnwork.js`、`mapwork.js` |
| `MakeItem.txt` | 合成配方 | `configs.js`、`shopwork.js` |
| `goodsconfig` | 商城商品 | `extras.js`、`shopwork.js` |
| `PTItems.xml` | 商城道具 | `mall.js` |
| `MonsterChain.ini` / `MonsterChild.ini` | 召唤 / 宝宝关系 | `extras.js` |
| `appellation.txt` | 称号配置 | `configs.js` |
| `itemdesc.txt` | 道具说明文本 | `textwork.js` |
| `GameServer.ini`（`Envir/../`） | 服务器启动、经验、出生点、账号 | `extra.js` |
| `Sabuk.txt` / `SabukPrizes.txt` / `WarDate.txt` / `Guildlist.txt`、`GuardList.txt`、`Herofightmappointlist.TXT` | 沙城、攻城、行会、守卫、英雄战场 | `castlework.js`、`extra.js` |
| `LineNotice.txt` / `FloatAD.txt` / `Bullitin.ini` / `bless.txt` / `qlib.TXT` / `宝盒设置.ini` / `newPlayerItem.ini` | 公告、题库、宝盒、新手礼包等运营配置 | `ops.js` |
| `MiniMap.txt` / `minmaplist.txt` / `globeparams.txt` / `MonsterDialog.txt` / `EmotionChat.txt` / `goaldelivery*.xml` / `rescueprincess*.xml` 等 | 其余杂项配置 | `extra.js` 的 `FILES` 表（以该表为准） |

## 5. 代码模式

### 后端

- 每个功能模块导出 `create(options)`，options 由 `server.js` 注入文件路径、共享缓存函数（如 `itemNames`）和 `invalidate` 回调；模块内部可缓存解析结果，写操作后必须 `invalidate()`。
- 路由在 `handle()` 中按 `method + pathname` 手写分发；错误用 `throw` 并带 `e.status`，外层统一转 JSON `{error}`。
- 请求体上限 8MB；POST 成功后 `finally` 会自动 `invalidateState()`，但**工作台内部缓存仍要自己失效**。
- 改 `stditems.db` 后要清 `cachedItemNames` / `cachedItemIndex`（见 `/api/db/save` 与 `invalidateItemConsumers()`），否则其他工作台继续用旧物品名。
- 写接口一般返回备份路径和 warnings，前端据此提示。
- 所有来自请求的文件名/目录名都要过 `safePath()` + 白名单/正则，禁止目录穿越。

### 前端

- 无框架、无模块系统：`index.html` 按顺序加载脚本，各文件用顶层全局变量/函数。新增文件必须同时加入 `index.html` 的 `<script>` 和 `server.js` 的 `STATIC` 表，否则 404。
- 网络统一走 `app.js` 的 `api(url, opts)`；失败抛错，错误对象带 `.status` 与 `.data`。
- 提示用 `toast(message, 'err'|'warn'|'ok')`；确认弹窗用 `dialog.js` 的 `uiConfirm`。
- 视图切换与侧栏入口由 `app.js` 的 `BASIC_TABS`、`WORK_GROUPS` 定义，每个入口对应一个 `#xxxView`，同一时间只显示一个 `.view`。
- 交互优先事件委托（容器上监听，`data-*` 标记动作），列表可整块重绘；重绘会丢输入状态，需要保留状态的场景用 display 切换而不是重建 DOM。

### 样式规范（styles.css）

- 全部样式只有 `public/styles.css` 一个文件（无 CSS 变量、无预处理器），色值直接写在规则里；新样式追加到该文件，不要新建 css 或引入构建。改完刷新页面即生效。
- 布局用 flex 撑满：`body` 纵向（topbar → data-bar → layout[侧栏 + 视图]）；滚动区用 `flex: 1; min-height: 0; overflow: auto`，不要写死高度。
- **硬性要求：相邻元素之间必须有合理间隔，不允许零间距贴在一起**。水平排列用 flex + `gap`（项目常用值：默认 8px，紧凑 4–6px，宽松 10–12px）；纵向堆叠用 `margin-bottom`（表单项 9px，区块之间 8–12px）；容器内容留 `padding`（常用 `8px 12px` / `10px 14px`）。写完任何新 UI 都要逐块自查一遍：工具行、按钮组、面板边缘、表格与上方工具栏之间是否留出了间隔。
- 调色板（新样式从这里取色，不要发明新色值）：
  - 背景：页面 `#11151c`，面板 `#141a23`/`#151b25`，更深一层 `#0f141c`，悬浮 `#1a2431`
  - 边框：主 `#263042`，次级 `#222b3a`
  - 文字：正文 `#dbe3ef`，次级 `#7f8da3`，弱化 `#6f7f95`，表头 `#9fb0c8`
  - 语义色：主题蓝 `#3f7df0`（焦点/高亮，选中底 `#1d2b44`）；成功 `#35c08b`（新增行底 `#16281f`）；警告 `#f0b429`（脏单元格底 `#3a2f16`）；错误 `#ef5b5b`（危险底 `#5a2630`）
- 字号：基准 13px，表格 12.5px，辅助文字 11.5px，角标 10px；数字列用 `td.num`（右对齐 + `tabular-nums`）。
- 复用现有组件，不要每个功能重造轮子：按钮 `.btn`（修饰符 `primary`/`danger`/`ghost`/`small`）、表单 `.field`（改动态 `.changed`）、表格全局样式（表头吸顶、hover、`tr.selected`/`tr.added`/`td.dirty`）、提示 `.toast.ok/.err` / `.field-hint` / `.muted`、角标 `.new-tag`/`.dup-tag`。
- 命名：通用组件用语义名；功能私有样式加工作台缩写前缀（`npwz-` 向导、`tsk-` 任务、`mon-` 怪物、`dbsv-` 存档、`spw-` 刷怪、`txw-` 文本等）；状态类沿用 `.active` / `.selected` / `.hidden` / `.changed`。
- 显示/隐藏统一用 `.hidden`（`display: none !important`）；行内标红、临时高亮这类瞬时态由 JS 加类 + 定时清除，不落持久状态。

### 数据层

- DB 文件：2048 字节/页，页头 6 字节；定宽字段；整数大端存储且最高位为标志（读取时 `& 0x7fff` / `& 0x7fffffff`）；字符串定宽 GBK、NUL 填充。
- 只能修改/新增/删除现有文件容量内的记录，不能扩容或改表结构；删除会压缩记录并重排页。
- 文本文件：`readFileLines` 返回 `{buf, text, lines, eol, trailing}`；保存用 `writeFileLines`，只改目标行。
- `gbk.decode()` 会截断 NUL 并 `trimEnd`，适合定长字段/单行；整段文本用 `gbk.decodeText()`，否则会丢末尾空白。
- 修改前按内容做一致性校验，不一致返回 409 让用户刷新。

## 6. NPC 向导（最复杂的子系统）

入口：NPC 工作台 → 「新建 NPC」/「编辑配置」（`public/npcwork.js` → `window.openNpcWizard` → `public/npcwizard.js`）。模板清单以 `lib/npccreator.js` 的 `MODULE_KEYS` 与 `lib/npctemplates.js` 的 `MODULE_LABELS` 为准。

结构不变量（改向导前必读）：

- 多选生成 `combined` 综合 NPC：`splitModule()` 把每个模板的 `def main` 改为 `def <key>_main`、`@main` 改为 `@<key>_main`，并给 `MODULE_CONSTS` 登记的常量加 `<key>_` 前缀；`compose()` 合并 `initialize`、丢弃子 `exit`、在总菜单中按勾选顺序串联，函数重名直接报错。
- 生成脚本为 GBK + CRLF + 末尾换行，首行是元数据注释 `# @npcwizard <ASCII JSON>`，内含正文（去首行、统一 LF）的 SHA1 `hash`；`hash` 不匹配视为手工改过，保存需二次确认（后端 409，`code:'handEdited'`）。
- **复制模板（`copy`）不重新生成**，原样保留源脚本字节（编码、换行、内容都不变），只去除旧元数据首行。
- 编辑校验 `expectedId` / `expectedScript`（身份锁），防止列表变化后写错行；脚本用临时文件 + rename 原子替换，失败回滚；生成脚本上限 5MB。

### 生成脚本的 DSL 速查

生成的是游戏内嵌的 Python 风格 DSL，**不是标准 Python 库环境**：只 `import user`（合成模板额外 `import random`），不要引第三方模块。

| 写法 | 含义 |
|---|---|
| `def initialize(npc):` | NPC 初始化，可空（`pass`） |
| `def main(player, npc):` | 点击 NPC 的入口 |
| `def exit(player, npc):` | 离开，通常 `user.closeDialog(player, npc)` |
| `def buy1(player, npc):` 等 | 菜单函数名任意；模板惯用 `buyN` / `buyNn` / `craftN` / `goN` |
| `msg += '<显示文字/@函数名>' + NL` | 菜单项语法 `<文字/@函数>` |
| `NL` | 生成脚本定义 `NL = '\\'`（游戏内换行标记），不要用 `\n` |
| `user.tell(player, npc, msg)` | 显示对话/菜单 |
| `user.getPlayerAttribute(player, 'Level')` / `'Gold'` 等 | 读玩家属性 |
| `user.giveItemToPlayer / takeItemFromPlayer / getSpaceInBag` | 给物品、扣物品（金币也是物品名）、查背包空位 |
| `user.learnSkill / repair / storage / sell / buy` | 技能、修理、仓库、买卖 |
| `user.playerMapMove / sendSysMessage / addExp / addGoods / closeDialog` | 传送、系统消息、经验、商店货品、关闭对话 |

双列菜单由 `menuRows()` 把条目两两拼进同一个 `msg +=`；完整可用 API 以 `lib/npctemplates.js` 中实际生成代码为准。

## 7. 领域事实（引擎/格式约束，不随工具迭代变化）

### DB 文件（lib/dbe.js）

见 §5 数据层。

### DBServer 玩家存档（lib/dbserver.js）

- `hum.db`：136 字节头（`0x68` 处 uint32LE 记录数，可能含尾部残条）+ 72 字节/条索引记录；`Mir.db`：14227 字节/条完整存档。两库按索引一一对应。
- 字段格式 = 1 字节长度前缀 + GBK 数据 + NUL 补满（读槽值先读长度再解码，不能整段 decode）。
- Mir blob 关键偏移：等级@0x3C、金币@0x38、HP/MP/MaxHP/MaxMP@0x48-0x4F、下线坐标@0x30/0x32、物品数组@0x37D 起步长 93B（0-12 装备、13-53 背包；wIndex 为引擎运行时序号 = `stditems.db` Idx+1，查名须减 1）、TDateTime 最后保存@0x378B。完整定义以 `lib/dbserver.js` 注释为准。
- **残条** = DBServer 保存中断留下的半条记录；稳定态两库应无残条且头部记录数与算术一致。残条行不可合并/克隆，可体检后对齐修剪。
- 数据源 = DBServer 目录下含 hum.db/Mir.db 之一的直接子目录（FDB/Backup 固定排前两，工具自己的「备份/」目录排除）；非 FDB 源可直接编辑，但要提醒用户改完复制回 FDB 才对游戏生效。

### NPC 脚本 DSL

见 §6 速查表。

## 8. 开发验证流程

验证基础设施沉淀在 `tools/dev/`（零依赖 node 直跑，随仓库提交，不随产品分发）。涉及机器差异的两处均有环境变量覆盖：Chrome 路径 `DBEDITOR_CHROME`（默认 `C:/Program Files/Google/Chrome/Application/chrome.exe`）、数据源目录 `DBEDITOR_REAL_ENVIR` / `DBEDITOR_REAL_DBSERVER`（默认跟随仓库相对位置）。首选入口：

```bash
node tools/dev/run.js                     # 全部用例(cases/*.js)
node tools/dev/run.js safety              # 指定用例
node tools/dev/run.js ui                  # 界面冒烟:遍历全部入口断言导航/视图/JS 异常
node tools/dev/run.js .tmp-test/dev-x.js  # 单跑一次性用例(用完即删)
node tools/dev/run.js --map safety        # 副本含 map 目录
node tools/dev/run.js --dbserver safety   # 副本含玩家存档
```

- run.js 全程托管：建 `.tmp-test/` 临时副本（复制真实 Envir，默认排除 `map`）→ 起服务（8903 起，端口占用自动让位）→ 顺序跑用例 → 清理（杀服务/Chrome；成功删 `.tmp-test`，失败保留现场供排查）。
- 红线守护：启动前静态审计写入链路（备份毗邻约定、`127.0.0.1` 绑定，见 `tools/dev/lib/audit.js`）；运行结束对真实 `Envir` 做 stat 快照比对（`env.js`），真实数据有任何变化都会出现在断言摘要里。
- stdout 只回传一行 JSON 断言摘要；过程日志在 `.tmp-test/last-run.log` 与 `server.log`，失败才读。
- node v20 需要 WebSocket flag，run.js 检测到缺失会自动带 `--experimental-websocket` 重启自身。

**验证纪律**（每轮适用，这是省 token 的关键）：

1. **断言数据驱动**：预期值一律从 API/磁盘现算（sha1、行数、记录数、字节流），禁止硬编码数据量——数据一变测试就误报，重试循环烧掉的 token 远超写对断言的成本。
2. **改哪测哪（默认策略）**：后端改动只写一个针对改动接口的临时用例（`.tmp-test/dev-<主题>.js`），用 `node tools/dev/run.js .tmp-test/dev-<主题>.js` 单跑，不跑全量；常规界面改动直接跑 `ui` 冒烟（`node tools/dev/run.js ui`，遍历全部入口断言导航/视图/无 JS 异常），有特定行为语义要验证时才写临时用例。基线：一次普通改动 = 1 个临时用例或 1 次 `ui` 冒烟；全量 `node tools/dev/run.js` 只允许两个场合——发 dist 前、命中下方升级清单。
3. **验证脚本后台跑**，只把摘要带回对话；过程输出落文件，失败才读。
4. **禁止擅自截图**：不得主动用截图验证页面（烧 token、不可断言、只能靠人眼判读）。页面验证一律走 `Runtime.evaluate` 程序化断言：数据正确性用 API 返回值；样式/布局正确性用 `getComputedStyle`（色值、字号、display）、`getBoundingClientRect`（相邻元素间距、零间距贴死）、`scrollWidth/scrollHeight` 与 `clientWidth/clientHeight`（溢出）、`elementFromPoint`（遮挡）判定。**只有用户明确要求截图时才允许截图**，且按需给最小窗口。
5. **大文件用 Grep 定位读片段**，不通读；稳定事实查本文对应小节，不重新考古。

**升级清单**（改动命中下表即扩大验证范围，不得只跑本次临时用例）：

| 改了什么 | 至少验证什么 |
|---|---|
| `lib/gbk.js`、`lib/configs.js`（`writeFileLines`）、`lib/dbe.js`（`backupFile`） | 涉及写文件的稳定用例：编码 / 换行 / 未改动行字节不变 / 备份正确 |
| `server.js` 的缓存与失效链路、`cachedItemNames` | 物品消费方相关用例 2-3 个（改 `stditems.db` 后各工作台不能读到旧名） |
| 前端 `app.js` / `styles.css` / `index.html` | `ui` 冒烟 + `style` 用例（间距 / 溢出 / 调色板） |
| 新增工作台 / 向导模板 | 该功能全链路（§9 手册中的验证项） |
| 发 dist（`build/build-dist.js`） | 全量用例 |

**临时用例分层**：一次性用例写 `.tmp-test/dev-*.js`（run.js 支持按文件路径单跑，副本重建时自动保活），用完即删；有长期价值的搬进 `tools/dev/cases/` 随功能提交。

无脚手架时的备用方法（手动起环境）：

```bash
cd /d/U2Server/Tools/DBEditor
mkdir -p .tmp-test/Envir
(cd /d/U2Server/GameServer/Envir && tar -cf - --exclude=map .) | (cd .tmp-test/Envir && tar -xf -)
# 涉及玩家存档时再复制:cp -r /d/U2Server/DBServer .tmp-test/DBServer

PORT=8903 DBEDITOR_ENVIR_DIR="D:/U2Server/Tools/DBEditor/.tmp-test/Envir" \
  DBEDITOR_DBSERVER_DIR="D:/U2Server/Tools/DBEditor/.tmp-test/DBServer" \
  DBEDITOR_NO_OPEN=1 node server.js
```

- 验证地图相关功能时不要排除 `map` 目录。
- 机器上装了多个 Node 时，用绝对路径指定 18+ 的版本启动测试服务（本机默认 `node` 可能是 v20，需要 `--experimental-websocket` 才有 WebSocket）。
- API 用 Node 内置 fetch 写临时脚本打 `/api/...`；**不要用 `curl -d` 直接嵌中文 JSON**——Git Bash 里中文会损坏成 U+FFFD，后端报 GBK 编码错误。
- UI 用无头 Chrome + CDP；`tools/dev/lib/chrome.js` 封装了 launch/eval/navigate/click/wait/screenshot/close（Browser.close 精确退出自己起的实例），可直接 require。验证一律用 eval 做数据断言（见验证纪律第 4 条）；样式/布局断言用 `tools/dev/lib/style.js`：`checkSpacing`（相邻元素间距）、`checkOverflow`（溢出）、`checkPalette`（调色板，默认白名单 = §5 核心色板 ∪ `styles.css` 声明色值，`strict:true` 只用核心色板），均返回 `{checked, violations}`。用户要求截图时，拍长列表直接给大窗口（如 `--window-size=900,2600`）整页拍，`scrollIntoView`/`clip` 都不可靠。
- 断言重点：生成文件为 GBK + 原换行 + 末尾换行；未改动行字节不变；备份数量/位置正确；非法输入返回 400；陈旧状态返回 409。
- 发布混淆构建（`node build/build-dist.js`）后，必须按本节流程用临时数据验证 dist 版：API 读取、原值写回、启动日志与页面正常。
- **验证结束必须**：确认服务/无头 chrome 已退出、`.tmp-test` 已清理（失败现场除外）、`git status` 只有预期源码改动、确认真实数据目录未被修改。

## 9. 扩展操作手册

### 新增一个工作台 / 视图

1. `lib/<name>.js`：导出 `create(options)`，实现读取/保存（写前 `backupFile` / `writeFileLines`，内部缓存 + `invalidate()`）。
2. `server.js`：顶部 `require`，在 workbench 组装区 `create({...})` 注入路径与共享函数（`itemNames` 等）。
3. `server.js` 的 `handle()`：增加 GET / POST 路由，错误带 `status`；写接口走 §2 第 6 条的固定前置链。
4. `public/index.html`：加 `<section id="xxxView" class="view hidden">`，并在 `app.js` 之后加 `<script src="<name>.js"></script>`。
5. `server.js` 的 `STATIC`：登记 `/<name>.js`。
6. `public/app.js`：在 `WORK_GROUPS` / `BASIC_TABS` 加入口；有健康检查时再补 `NAV_HEALTH_SOURCE` 和 `lib/healthwork.js` 的 sources。
7. 需要首页统计数字时，在 `getState()` 里汇总。
8. 用临时数据副本 + 无头 Chrome 验证读写、备份、编码与未改动行。

### 新增一个向导模板

1. `lib/npccreator.js`：`MODULE_KEYS` 加 key；新增 `normalizeXxx` 校验，并接入 `toWizardConfig()`、`buildModule()`、单模板分支。
2. `lib/npctemplates.js`：新增生成函数；更新 `MODULE_LABELS`、`MODULE_CONSTS`、`module.exports`。
3. `splitModule()` 会自动处理综合模板的 `main` / `@main` / 常量重命名；**新模板的顶层常量必须登记到 `MODULE_CONSTS`**，否则多模块组合会重名。
4. `public/npcwizard.js`：加表单块、`collectPayload`、`validateTemplateKey`、`npwzApplyEditMeta` 回填。
5. 验证 `create → editInfo → preview → update` 全链路；确认旧元数据缺新字段时兼容。

## 10. 常见坑

- 新前端文件忘了加 `STATIC` 或 `<script>` → 404 / 全局未定义；视图脚本必须排在 `app.js` 之后（依赖 `api()` / `toast` / `S`）。
- 写文件没用 `writeFileLines` / `backupFile` → 丢备份；用 UTF-8 写 → 游戏乱码。
- 解析后整体重新 join 输出 → 注释、空行、间距被改写，违反“未改动行逐字节一致”。
- 只 `invalidateState()` 没清工作台缓存 → 页面仍显示旧数据。
- 读定宽 GBK 槽没先看长度前缀 → 读出一串 NUL 或截断（存档槽位、DB 字段都如此）。
- 向导编辑时漏回填 ID / 脚本名 → 被后端身份锁 409 拒绝。
- 菜单文字必须过滤 `< > / @`，否则破坏 `<文字/@函数>` 菜单语法。
- 复制模板（`copy`）原样保留源字节，不要对它做 CRLF 或编码转换。
- 综合模板里模板常量若没登记到 `MODULE_CONSTS`，多模块组合会出现重名 / 串值。
- `.tmp-test/`、`备份/` 已在 `.gitignore`，不要提交；`.gitattributes` 的 `* -text` 防止 Git 改行尾，不要删。
- 改品牌名时涉及：向导生成脚本首行注释、`index.html` 标题与 logo、`server.js` 启动日志、`启动编辑器.bat` 标题。`public/growth.js` 里的「在 DB 编辑器中打开」指数据库页签，不是产品名。

## 11. 已知限制

- 只监听 `127.0.0.1`，无鉴权，不要暴露到公网或共享环境。
- 没有文件监听：`/api/state` 有约 2 秒缓存，外部直接改文件后需要刷新页面（本工具的写操作会主动失效缓存）。
- 没有 lint / 构建流程；验证仅靠 `tools/dev/` 开发期脚手架（node 直跑，不随产品分发）。
- 向导脚本上限 5MB，HTTP 请求体上限 8MB。
- DB 只能编辑、新增、删除现有容量内的记录，不能改表结构或扩容。
- Windows 优先（bat 启动、自动打开浏览器）；其他平台需手动 `node server.js`。
- 工具只改磁盘文件，不会操作运行中的游戏进程。

## 12. 提交约定

- 只在用户明确说「提交代码」时提交；提交后顺手 push 到远端，不积压本地提交。
- 提交信息风格（Conventional Commits + 中文描述）：`feat(npc): 向导脚本支持配置回填编辑与商品别名`、`fix: ...`、`chore: 项目更名为 U2Editor`。
- 一次提交只包含本次需求的改动；`tools/dev/` 稳定脚手架与回归用例随功能提交，`.tmp-test/` 一次性用例、截图、临时数据不提交。混入多个独立功能时拆成多次提交。

## 13. 改完配置如何在游戏里生效

本工具只负责改磁盘文件。要让 GameServer / 账号服务端读到新配置，需要在服务器侧重载/重启相应模块（NPC 脚本、NPCList 等通常重启 GameServer 或使用服务端提供的 GM 重载命令，具体以服务端版本为准）；DBServer 存档改动需复制回 FDB 并停服操作。工具不会、也不应直接操作正在运行的游戏进程。
