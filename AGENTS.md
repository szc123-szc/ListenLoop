# AGENTS.md — ListenLoop 项目上下文与交接档案

> **最后更新时间**：2027-01-02
> **项目根目录**：`ListenLoop/`（项目根目录）
> **当前扩展版本**：`0.7.0`（Manifest V3）
> **当前进度总览**：**MVP 阶段 1 ～ 4、液态玻璃 UI、337 不规则动词还原与短语库扩容（17,047 条）、显示模式重构、`B` 键实时定位、广告切正文纯原生 CC 响应体拦截 + 多格式解析、`S` 键全局解耦、Phase 5（纯离线 FSRS-4.5 + 4 档评分 + JSON 导入合并）、Phase 6（双语字幕 + 原生 ⚙️ 菜单自动捕获）、Phase 7（可选 BYOK 大模型 API 增强 + 一键拉取模型 + Gemini 网页免 API 自动填充）均已完成实机验收并推送；Phase 8（`mobile/` 移动端纯前端离线 PWA 复习网页：复用 FSRS-4.5 与 3.5 万离线词库 + Service Worker 离线缓存 + Web Speech 发音 + 双向 JSON 智能合并）已完成编码与 6/6 手机视口（390×844）Edge 自动化 E2E 验证，待真机/本地预览验收。**

---

## 1. 项目目标与硬性约束

### 1.1 项目目标
构建一个配合 **桌面网页版 YouTube** 练英语听力的浏览器扩展（Edge / Chrome 通用），完整跑通 **「精听字幕 → 盲听/逐句暂停 → 点词/划短语/整句测短语收藏 → 纯离线三阶段复习」** 的本地闭环。

### 1.2 硬性约束
- **架构标准**：Chrome/Edge **Manifest V3**，仅匹配 `https://www.youtube.com/*`，在 `/watch` 视频页生效。
- **100% 纯本地离线**：所有词库、短语库、生词、造句与复习进度全部存储在本地（插件包 + `chrome.storage.local`），**禁止联网上传数据，禁止接入任何付费 API 或第三方在线词典接口**。
- **界面风格**：简洁深色面板，无花哨动画，使用 Shadow DOM 做彻底样式隔离，不遮挡视频核心播放区域。
- **分阶段验收纪律**：每阶段或大改动完成后停下来由用户在 Edge 实测，确认通过后再推进下一步。
- **排错原则**：遇到 YouTube 页面结构或字幕接口拿不到数据时，必须先如实汇报尝试过的方法与控制台报错，**严禁编造假接口或假数据**。
- **测试流程（Edge）**：
  1. 地址栏打开 `edge://extensions` → 开启「开发人员模式」；
  2. 点击「加载解压缩的扩展」选择本项目根目录；
  3. 每次改代码后，点击扩展卡片的 **「重新加载」**，再按 **F5 刷新 YouTube 标签页**测试。

---

## 2. 目录结构与文件清单（实测字节数）

```text
ListenLoop/
├── .gitignore                # 排除系统临时文件、构建产物与个人导出数据 (514 B)
├── AGENTS.md                 # 本交接文档
├── LICENSE                   # MIT License (1,080 B)
├── README.md                 # 项目说明、功能清单、安装步骤、快捷键表与致谢
├── manifest.json             # MV3 配置（name: ListenLoop, v0.7.0，storage 权限，可选 BYOK 域名 host_permissions，background SW，MAIN + ISOLATED 脚本，WAR 资源） (1,273 B)
├── data/
│   ├── dict.json             # 离线单词库：18,777 词，788,477 B (770.00 KB)，懒加载
│   └── phrases.json          # 离线短语库：17,047 条，634,861 B (619.98 KB)，懒加载
├── icons/
│   ├── icon16.png            # (409 B)
│   ├── icon48.png            # (942 B)
│   └── icon128.png           # (2,147 B)
├── index.html                # GitHub Pages 根入口，自动跳转 ./mobile/ 移动端 PWA (582 B)
├── mobile/
│   ├── index.html            # 移动端纯前端离线 PWA 单页壳（底部 4 Tab：复习 / 生词本 / 同步 / 设置） (3,607 B)
│   ├── manifest.webmanifest  # PWA 安装清单（standalone 全屏、主题色、SVG + PNG 图标） (690 B)
│   ├── icon.svg              # 移动端高清矢量应用图标 (1,207 B)
│   ├── shim.js               # localStorage 版 chrome.storage/runtime 垫片 + 可选浏览器直连 AI fetch，零修改复用 ../src/* 与 ../data/* (6,863 B)
│   ├── sw.js                 # Service Worker 离线缓存（预缓存外壳与核心算法 + Cache-First 懒缓存 3.5 万词库） (2,610 B)
│   ├── app.css               # 移动端深色液态玻璃触控样式表（安全区适配、≥44px 触控按钮、零横向溢出） (20,989 B)
│   └── app.js                # 移动端 FSRS 三阶段复习、生词检索/离线加词、JSON 文件与粘贴智能合并、TTS 朗读与可选 AI 设置 (73,803 B)
└── src/
    ├── background.js         # MV3 Service Worker：仅响应 YTLH_AI_REQUEST 的本地透明 CORS 代理（支持 GET/POST，仅放行 https:// 与本机 localhost/127.0.0.1，带超时控制） (4,351 B)
    ├── page-bridge.js        # MAIN world (document_start)：hook fetch/XHR 直接拦截 /api/timedtext 响应体（英/中文）、纯原生 CC 与 ⚙️ 菜单自动捕获中文、广告/videoId 监听 (48,288 B)
    ├── subtitle-parser.js    # json3/srv3/xml/vtt 自适应解析、ASR 标记清洗、自然句合并、双语时间重叠对齐 (24,051 B)
    ├── dict-service.js       # 单词/短语双库懒加载、337 不规则动词+后缀词形还原、短语归一化/包含匹配、整句扫描、复习干扰项抽取 (43,955 B)
    ├── fsrs.js               # 纯离线 FSRS-4.5 遗忘曲线调度器（4 状态、4 档评分、预览排期、向后兼容旧词条） (12,851 B)
    ├── vocab-store.js        # chrome.storage.local 生词本读写、去重、编辑/删除、JSON 导入智能合并、JSON & UTF-8 BOM CSV 导出 (15,161 B)
    ├── review-engine.js      # 纯离线 FSRS 优先级队列与三阶段复习逻辑（选择题、智能挖空、造句 + 4 档评分、今日进度持久化） (15,626 B)
    ├── ai-service.js         # 可选 BYOK OpenAI 兼容大模型引擎（默认关闭 0 请求、9 家预设含 Gemini、URL 归一化、GET /models 拉取模型、抗 <think> JSON 解析、数组报错兼容、语块拆解/按句精译/新语境挖空/三维批改、免 API Gemini 网页 Prompt 构建与会话缓存）
    ├── gemini-autofill.js    # 仅在 gemini.google.com 生效的一次性待填提示词自动填充脚本（60 秒 TTL、用完即删，零副作用）
    ├── liquid-glass.js       # 移植自 shuding/liquid-glass (MIT) 的 SVG 位移滤镜模块，仅作用于面板和弹窗 (13,545 B)
    ├── content.js            # ISOLATED world：窗口单面板 + 全屏独立单模块 + 统一悬浮小球 + 全局 S 键解耦 + 双语字幕(Z) + FSRS 复习 + 可选 BYOK AI 增强 UI (217,234 B)
    └── panel.css             # Shadow DOM 内独立深色液态玻璃样式表（含 FSRS 4 档评分、双语悬停模糊、浅色高对比 Toast 与 Phase 7 AI 弹窗/卡片样式） (51,239 B)
```

---

## 3. 离线词库与短语库实数与来源

> 两份词库均在 `manifest.json` 的 `web_accessible_resources` 中声明，**严格懒加载**（打开 YouTube 不触发网络/本地读取，仅在首次点词、划短语、按 `B` 测短语或进入复习抽干扰项时各加载一次并常驻内存）。

| 文件 | 路径 | 实际词条数 | 实际体积 | 数据来源与结构 |
| :--- | :--- | :---: | :---: | :--- |
| **单词库** | `data/dict.json` | **18,777 词** | **770.00 KB**（788,477 B，要求 < 800 KB） | 开源中学/四级/六级/考研/托福词表（12,581 词）+ MIT 开源 ECDICT 筛选四六级/考研/雅思/托福/GRE/Oxford/Collins/高频原词（6,196 词，已剔除 `0:原型` 纯变形条目）。格式：`{"word": "简明中文释义"}` |
| **短语库** | `data/phrases.json` | **17,047 条** | **619.98 KB**（634,861 B，要求 < 1 MB） | 开源词表短语字段（13,208 条）+ ECDICT 筛选（3,092 条）+ 精选高频播客口语核心（448 条）+ 动词+to 不定式搭配扩充（净增 299 条，含 `forget to`/`want to`/`need to`/`have to`/`going to`/`try to` 等）。格式：`{"phrase": "简明中文释义"}` |

---

## 4. 已完成并验收通过的功能清单（阶段 1 ～ 3）

### 4.1 阶段 1：插件骨架 + 字幕抓取与完整句列表（已验收通过）
- `/watch` 页面右下角注入深色「学习模式」浮动按钮，点击展开右侧深色面板（全屏或非 `/watch` 页面自动隐藏）。
- 监听 YouTube SPA 切页（`yt-navigate-finish` + `popstate` + URL 轮询兜底），切视频自动清空并重新加载字幕不串台。
- 双通道获取英文字幕（优先人工英文字幕，其次自动英文字幕），无字幕或无英文字幕时明确提示，异常时提供可折叠诊断日志（不编造数据）。
- 字幕合并为完整自然句并显示 `#序号` + `▶ 时间戳`，播放时实时高亮并平滑居中滚动（手动滚轮浏览时暂停自动滚动 4 秒），点击句子跳转到对应时间播放。

### 4.2 阶段 2：逐句暂停 + 无冲突快捷键 + 面板拖动调宽（已验收通过）
- **逐句暂停（默认开启）**：`requestAnimationFrame` 高精度监测 `video.currentTime`，句尾提前 35ms 自动暂停；带异步 `seeking` 防瞬停保护，并监听 `<video>` 的 `seeked`/`play` 事件与原生进度条/播放键保持同步。
- **单一职责快捷键**（仅学习模式开启、非输入框焦点生效，捕获阶段同时拦截 `keydown` + `keyup` 并 `blur()` 非输入按钮防连击）：
  - `Space`：专职 **播放 / 暂停**（句尾自动暂停时按 `Space` 继续播下一句；半句暂停时继续播本句）
  - `R` / `Enter`：专职 **重播当前句**
  - `←` / `→`：上一句 / 下一句
  - `S`：切换「逐句暂停」/「连续播放」
  - `V`：切换盲听模式（遮挡面板字幕文本且不塌陷卡片高度、不跳滚动条，同时透明隐藏 YouTube 原生 CC 字幕层 `.ytp-caption-window-container`）
- **面板体验改进**：
  - 按住顶部标题栏自由拖动移动位置，**双击标题栏**一键复位回默认右侧停靠；
  - 拖拽面板左边缘 8px 手柄调整宽度（280px～760px，右边缘锚定不漂移）；
  - 位置与宽度持久化存入 `chrome.storage.local`（键名 `ytlh_panel_layout`），窗口缩放自动钳制在可视范围内；拖动/调宽期间屏蔽视频快捷键与字幕列表滚动。

### 4.3 阶段 3：离线生词本 + 整句短语检测（已验收通过）
- **点词 & 划短语收藏**：字幕句容器改为 `<div>` 解决拖选卡顿；单击单词或鼠标拖选短语弹出收藏卡片并自动暂停视频。
- **离线查词与还原**：
  - 单词查 `dict.json`，支持不规则变形 + 后缀词形还原（`-s/-es/-ies/-ves/-ing/-ed/-er/-est/-ly` + 所有格 `'s`），命中原型时提供一键「改用原型」按钮；
  - 短语查 `phrases.json`，支持精确匹配 + 归一化匹配（`I'm/I am/was/were` → `be`、去掉口语副词、首词动词原型还原）+ 核心部分包含匹配（如划 `excited to → be excited to`、`forward to → look forward to`），卡片显示完整短语和释义，词条输入框保留原文，可一键「改用完整短语」。
- **生词本管理与导出**：
  - 数据存 `chrome.storage.local`（键名 `ytlh_vocab_list`），按 `term.trim().toLowerCase()` 去重并提示已存在；支持释义留空保存；
  - 「生词本」标签页支持实时搜索、就地编辑、删除、点击来源视频带 `&t=秒数` 精准回跳原句（同视频直接空降，异视频新标签打开）；
  - 支持导出标准 **JSON** 与带 **UTF-8 BOM (`\uFEFF`) + CRLF + RFC 4180 转义** 的 **CSV**（Windows Excel 双击不乱码、不串列）。
- **整句短语检测（`B` 键）**：
  - 选中/停在某句字幕按 `B` 键，自动暂停视频并扫描该句中的短语搭配，在面板下方弹出检测列表（未命中时明确提示「本句未检测到已知短语」），句中命中的短语在字幕原文内加下划线标记；
  - 支持 `↑`/`↓`/`Tab`/`Shift+Tab` 移动高亮（同步联动字幕下划线高亮）、`Enter` 打开收藏卡片、`Esc` 关闭列表，打开期间隔离 `↑`/`↓`/`Tab`/`Enter`/`Esc` 不触发视频快捷键。

---

## 5. 阶段 4 与输入框快捷键修复（已验收通过）

### 5.1 阶段 4：纯离线三阶段复习模式（已通过 Edge 实测验收）
- 入口：「生词本」工具栏新增 **「开始复习」** 按钮与 **「今日进度 X/Y」** 胶囊。
- **第 1 步 · 选择题（认义）**：目标词条 + 4 个去重中文释义（优先从生词本其他词抽干扰项，不足时从离线 `phrases.json` / `dict.json` 补齐）；支持鼠标或键盘 `1`～`4` 快选、`Enter` 进下一步；**空释义容错**：收藏时未填释义的词条自动跳过选择题并提示可顺手补充释义，不出现空白选项。
- **第 2 步 · 挖空填空（拼写与语境）**：`createClozeChallenge()` 支持原形、词形变形（如 `company` 挖掉 `companies`）、动词短语变形（`wing it` 挖掉 `winging it`）和 `be` 句型缩略（`be excited to` 挖掉 `I'm really excited to`），忽略大小写与多余空格判对错，支持「看答案」。
- **第 3 步 · 自主造句（输出）**：`<textarea>` 自造英文句并保存到 `item.review.userSentences`（支持 `Ctrl+Enter` 快速保存或「跳过造句」），回到「生词本」可在对应卡片展开 **「我的造句（N 条）」** 回看。
- **持久化**：复习记录写回 `ytlh_vocab_list`，今日进度写入 `ytlh_review_daily`（跨天自动重置，同词当日不重复计数）。

### 5.2 面板输入框快捷键冲突修复（已通过 Edge 实测验收）
- **问题现象**：此前在阶段 4 挖空填空输入框里打 `trendy` 并按 `Space`/`←`/`→`/`S`/`V`/`R` 时，按键冒泡出 Shadow DOM 后，YouTube 将 `e.target` 重定向为宿主 `<div id="yt-listening-helper-host">`，从而误触发 YouTube 原生快捷键（如 `t` 切剧场模式、`Space` 播放暂停、`←`/`→` 快进快退 5 秒）。
- **已实施并验收的修复**：
  - 在 `src/content.js` 中对 `shadowRoot` 和 `hostEl` 绑定冒泡阶段 `keydown`/`keyup`/`keypress` 监听（`stopPanelEditableBubble`），凡 `isPanelEditableEvent(e)` 为真即执行 `stopPropagation()` + `stopImmediatePropagation()`（不调用 `preventDefault()`，保证原生输入与光标移动）；
  - `window` 捕获阶段 `onGlobalKeyDown`/`onGlobalKeyUp` 在 `isEditableEvent(e)` 为真时直接放行，绝不触发插件自身快捷键；
  - 复习模式与收藏弹窗非输入框焦点时，拦截所有非组合键防止穿透到 YouTube。
- **后续回归排查备忘（若未来 YouTube 改版再次出现穿透）**：
  - 检查是否有 YouTube 监听器挂在 `document` 或 `window` 的 **捕获阶段（`capture: true`）**（在 `MAIN` world 先于 `hostEl` 收到事件）；若是如此，不能在 `window` 捕获阶段直接 `stopPropagation()`（会阻断输入），需检查具体触发的键与 YouTube 监听器类型，或在 `MAIN` world（`page-bridge.js`）针对面板输入框聚焦态做精确防护。

### 5.3 面板 UI 液态玻璃改版（已编码 & Edge 无头渲染截图 + 回归测试通过，待本机 Edge 重新加载验收）
- **SVG 位移滤镜模块**：新增 `src/liquid-glass.js`，移植 `https://github.com/shuding/liquid-glass` 的 `roundedRectSDF` / `smoothStep` + Canvas 位移贴图 + SVG `<feImage>` / `<feDisplacementMap>` 折射管线（完整保留 MIT License 声明 `Copyright (c) 2025 Shu Ding`），零框架、不改任何功能逻辑。
- **视觉规范落地**（`src/panel.css` + `src/content.js` 仅挂载滤镜钩子）：
  - 主面板（`.ytlh-panel`）：SVG 位移折射 + 半透明深色玻璃底，圆角 `20px`，`1px` 半透明白边框，柔和大阴影；
  - 字体：`-apple-system, "SF Pro", "PingFang SC", sans-serif`；
  - 字幕句卡片（`.ytlh-item`）：圆角 `14px` 半透明白底，当前句 `#0A84FF` 苹果蓝高亮 + 发光左侧指示条，`150ms` 过渡；
  - 按钮全胶囊形（`9999px`），主按钮 `#0A84FF`；标签页改 iOS 分段控件样式；输入框圆角 `12px` 聚焦蓝光晕；收藏弹窗（`.ytlh-card`）圆角 `24px` 玻璃质感并挂接专属 SVG 折射滤镜（关闭即销毁无残留）。
- **性能约束**：SVG 折射滤镜和 `backdrop-filter` **仅挂载在 `.ytlh-panel` 和 `.ytlh-card` 上**；字幕滚动区（`.ytlh-body` / `.ytlh-list` / `.ytlh-item`）和生词卡片零滤镜；窗口/面板调宽防抖更新贴图并限制离屏贴图尺寸（单次生成 < 2ms）。

### 5.4 显示模式重构（窗口单面板 + 全屏独立模块 + 统一液态玻璃悬浮小球，Edge 31/31 E2E 通过）
- **窗口模式**：所有功能合并在单个液态玻璃面板内，iOS 分段标签页切换 **「字幕 / 生词本 / 复习」**；打开视频页、F5 刷新或切新视频默认显示且不持久化隐藏状态；点顶部 `−` 最小化为右下角圆形液态玻璃悬浮小球，点小球恢复面板。
- **全屏模式**：自动切换为 4 个独立悬浮液态玻璃模块（`subtitles` / `detect` / `vocab` / `review`），同一时间只显示一个，默认显示字幕列表；全屏自动挂载宿主到 `document.fullscreenElement`，退出全屏自动切回窗口单面板；各模块拖动位置与宽度各自记忆（`ytlh_panel_layout` 的 `windowed` / `fs_subtitles` / `fs_detect` / `fs_vocab` / `fs_review` / `orb`）。
- **快捷键体系**：
  - **`Tab`**：拦截浏览器默认焦点跳转，循环切换 **`字幕 → 短语检测 → 生词本 → 复习 → 全部隐藏（小球）→ 字幕`**（`Shift+Tab` 反向）；
  - **`B`**：直接显示短语检测（按 `video.currentTime` 实时计算当前正在播的句子，不读取缓存的旧句索引，并同步校正逐句暂停/高亮状态），窗口模式再按 `B` 关闭抽屉回字幕，全屏模式再按 `B` 关闭短语并直接进入小球模式（只留小球，从小球状态按 `B` 直达短语）；短语同时也在 `Tab` 循环中；**播放联动**：通过 `B` 或 `Tab` 进入短语检测时若视频正在播放则自动暂停并记账（`detectPausedVideo`），关闭/离开短语时仅当暂停是由进入短语触发的才自动恢复播放（手动暂停或句尾已暂停均不误播）；
  - **`H`**：切换隐藏全部（缩成小球）/ 恢复显示；
  - 取消 `L`/`W`/`E` 显示快捷键；学习操作键 `Space`、`R`、`←`/`→`、`S`、`V` 不变；输入框与 YouTube 搜索框聚焦时所有快捷键均不触发。
- **可最小化快捷键说明栏 & 唯一悬浮小球**：说明栏右端新增 `−` 最小化按钮，点击后缩成右下角带键盘图标的圆形液态玻璃悬浮小球（可拖动、不挡字幕与视频控制条，刷新恢复展开）；面板最小化小球与说明栏小球复用**同一个 `.ytlh-orb` 元素**，任何状态下画面最多只出现一个小球。

---

## 6. 关键技术决策备忘

1. **MAIN World + `postMessage` 响应体直接拦截取字幕（`page-bridge.js`）**：
   - MV3 内容脚本运行在 `ISOLATED` 环境读不到 `window.ytInitialPlayerResponse`，故在 `document_start` 注入 `world: "MAIN"` 的 `page-bridge.js`；
   - **禁止复用 `pot` 重发请求 & 禁止调用 `player.setOption('captions', 'track'/'reload')`**：实测发现 YouTube 的 `pot` 与播放器请求绑定（复用重发返回 `HTTP 200, length=0`），且在广告刚结束时写入 `setOption('captions', 'track'/'reload')` 会干扰播放器字幕模块导致连原生 CC 也变空；
   - **当前生效方案**：`document_start` hook `fetch`（`res.clone().text()`）与 `XMLHttpRequest`（兼容 `text`/`json`/`document`/`arraybuffer`/`blob` 全部 `responseType`），直接拦截播放器自己的 `/api/timedtext` 非空响应体并记录 `fmt`/`bodyLength`/`rt`/`ct` 诊断日志；未命中缓存时仅通过点击原生 `.ytp-subtitles-button`（已开则先静等 `700ms`，无响应再关 → 等 `500ms` → 开；未开则直接开）触发请求，拿到响应体后恢复 CC 原状态；
   - **广告切正文与重试状态机（`page-bridge.js` + `content.js`）**：通过 `MutationObserver`（`ad-showing`/`ad-interrupting`）+ `player.getAdState()` 监听广告状态，广告期展示等待提示且不污染正文缓存；广告结束立即清缓存，延迟 `350ms` 若未自然收到新响应则重新拉取；监听 `<video>` `durationchange`/`loadedmetadata` 与播放器 `videoId` 变化自动重载；失败后间隔 `2s` 最多自动重试 `3` 次。
   - **多格式自适应解析（`subtitle-parser.js`）**：`detectSubtitleFormat()` 按响应体内容自动识别 `json3` / `srv3`（保留 `<s>` 缩略词间距）/ 经典 `xml` / `vtt`（兼容可选 `)]}'` 前缀），不依赖 URL `fmt` 参数。
   - **全局 `S` 键解耦与状态持久化（`content.js`）**：键盘监听统一挂在 `document` capture 层，`KeyS` 在 `hidden` 小球 / 全屏 / 生词本 / 复习（非输入框焦点）状态下均可独立切换句暂停并弹 Toast 提示；切换面板或缩成小球时不重置 `pausedAtSentenceIndex` 与 `targetSentenceIndex`，且 `isSyncLoopNeeded()` 在 `pauseMode === 'sentence'` 时保持 `rAF` 运行，确保小球模式下句尾自动暂停与切回后按 `S` 自动恢复播放均正常生效。
   - **双语字幕零侵入捕获与时间重叠对齐（`page-bridge.js` + `subtitle-parser.js` + `content.js`）**：
     - 中文获取顺序：已拦截缓存 → 只读直连自带中文轨 → 只读直连 `&tlang=zh-Hans` → **方案 A 原生菜单自动触发**（注入临时 `<style id="ytlh-stealth-yt-menu">` 防闪烁，自动点原生 ⚙️ 设置 → `字幕 / Subtitles/CC` → 优先自带「中文（简体）」否则进「自动翻译 / Auto-translate → 中文（简体）」，全程 0 次 `player.setOption` 写入，`finally` 自动关闭菜单并恢复 CC 原状态）；
     - `alignBilingualSubtitles(enSentences, zhCues)` 按最大时间区间重叠将细粒度中文 cue 精准挂到对应英文句（不按索引硬对齐，不重复、不漂移）；支持 `off`（仅英文）/ `peek`（悬停或单击单句解锁防依赖）/ `show`（常显双语）三种模式并联动盲听模式 `V`。
2. **ASR 标记清洗与例句兜底清洗（`subtitle-parser.js`、`vocab-store.js`）**：
   - 断句合并**之前**执行 `cleanSubtitleText()`：先解码 HTML 实体（把 `&gt;&gt;` 还原为 `>>`），再清除 `>>` / `>>>`、常见 ASR 音效标签（`[music]`、`[laughter]`、`[applause]`、`[ __ ]`、`(music)` 等）与音符 `♪`；
   - `vocab-store.js` 在 `buildVocabItem()` 时再次调用 `cleanSubtitleText()`，确保保存的例句无杂质。
3. **断句合并规则（`subtitle-parser.js`）**：
   - **轨道判别**：统计原始 cue 中句末标点占比（`>= 8%` 判定为带标点轨道）；带标点轨道信任 `.`/`?`/`!`，不因 0.9s 停顿或 18/28 词上限在句中腰斩；无标点老 ASR 保留停顿与字数切分；
   - **强制合并规则**：凡以逗号 `,` / 分号 / 冒号 / 破折号、未完搭配（`kind of`、`sort of`、`a lot of`、`there isn't`、`looking forward to` 等）、否定缩略（`isn't`、`aren't`、`don't`、`can't`、`won't` 等及所有 `*n't`，已兼容弯引号 `’`）或悬空助动词/介词/连词结尾时，**强制与下一句合并**；
   - **合并后兜底（`mergeStrandedFragments`）**：主循环结束后再扫一遍，杜绝半句残留。
4. **短语匹配与整句检测策略（`dict-service.js`）**：
   - 手动划词 `lookupPhrase()`：三层匹配（精确 → 归一化 → 核心包含匹配，含纯虚词防误报）；
   - **整句检测 `scanSentenceForPhrases()` 当前代码状态**：用户已明确要求**回退并保持在“Phase A 精确/归一化最长匹配 + Phase B 带冠词与介词尾过滤的核心包含匹配”版本**（即保留整句中 `excited to → be excited to`、`forward to → look forward to` 命中，同时过滤 `the day` / `the team` 等普通 `<冠词><名词>` 误报）。注：之前曾试验过“整句仅严格全词匹配 + 禁止 `the/a/an` 开头”版本，后按用户指令回退；新会话不要擅自改回严格模式，除非用户重新提出。
5. **本地存储键名与数据 Schema（`chrome.storage.local`）**：
   - `ytlh_panel_layout`：`{ windowed, fs_subtitles, fs_detect, fs_vocab, fs_review, orb }`（各自独立记忆拖拽位置与宽度；面板/说明栏显隐状态不持久化）
   - `ytlh_bilingual_mode`：`'off' | 'peek' | 'show'`（双语字幕显示模式偏好，默认 `'off'`）
   - `ytlh_vocab_list`：数组，单条结构：
     ```json
     {
       "id": "1766900000000_a1b2",
       "term": "wing it",
       "meaning": "即兴发挥；凭感觉临时应付",
       "sentence": "I'm just winging it most of the time.",
       "videoId": "dQw4w9WgXcQ",
       "videoTitle": "...",
       "timestamp": 312,
       "createdAt": 1766900000000,
       "review": {
         "count": 0,
         "correct": 0,
         "lastReviewedAt": null,
         "lastRating": null,
         "userSentences": [{ "text": "...", "createdAt": 1766900000000 }],
         "fsrs": {
           "state": 0,
           "stability": 0,
           "difficulty": 0,
           "elapsedDays": 0,
           "scheduledDays": 0,
           "reps": 0,
           "lapses": 0,
           "due": 1766900000000,
           "lastReview": null
         }
       }
     }
     ```
   - `ytlh_review_daily`：`{ date: "YYYY-MM-DD", reviewedIds: [], correctCount: 0, totalAnswered: 0 }`
   - `ytlh_ai_config`：`{ enabled: false, presetId: "deepseek", baseUrl: "...", apiKey: "", model: "...", temperature: 0.3 }`（默认关闭；Key 仅存本地 `chrome.storage.local`，由 `background.js` 直连用户指定端点）

---

## 7. 核心验收用例总表

### 7.1 断句合并与 ASR 清洗验收
- `">> there isn't"` + 1.6s 停顿 + `"a lot of"` + 1.5s 停顿 + `"[laughter] time left."` → 合并为单句 `"there isn't a lot of time left."`（不含 `>>` 和 `[laughter]`）。
- `"Honestly,"` + `"they aren’t"` + `"kind of"` + `"ready yet."` → 合并为单句（逗号、弯引号否定缩略、`kind of` 不断句）。
- 带标点长句（30+ 词且中间停顿 1.5s）→ 保持完整单句不被拆断。

### 7.2 单词库与短语库抽查验收
- **单词 7 词抽查（全部已验证命中）**：
  - `trendy` → `a. 随潮流的；时髦的`
  - `pragmatic` → `adj. 务实的；讲求实际的`
  - `nuance` → `n. 细微差别`
  - `complacent` → `a. 满足的；自满的`
  - `scrutiny` → `n. 详细检查；仔细观察`
  - `running` → 独立词条命中（`n. 运转；赛跑 / adj. 连续的；流动的`），且原型 `run` 在库中（`v. 跑；奔跑`）
  - `companies` → 词形还原命中原型 `company`（`n. 公司；陪伴 / v. 交往`）
- **短语 4 条抽查（全部已验证命中）**：
  - `check in` → `登记入住；办理登机；签到报到`（`checking in` / `checked in` 归一化命中）
  - `wing it` → `即兴发挥；凭感觉临时应付`（`winging it` 归一化命中）
  - `be excited to` → `对做某事感到兴奋/期待`（`I'm excited to` 归一化命中、`excited to` 包含命中）
  - `in terms of` → `就……而言；在……方面`

### 7.3 面板输入框快捷键冲突验收（已通过）
- 在阶段 4 挖空填空输入框（以及造句框、词条/释义编辑框、生词本搜索框）聚焦后，输入 **`trendy`** 并依次按 **`Space`、`←`、`→`、`S`、`V`、`R`**：
  - 预期：文字正常输入、空格正常插入、光标正常左右移动；**背后 YouTube 视频不播放/暂停、不快进/快退、不切剧场模式（`t`）、不调音量，且不触发插件自身学习快捷键**。

### 7.4 阶段 4 三阶段复习验收
- 仅 1～2 个生词时选择题仍能补足 4 个不重复中文选项；
- 空释义生词自动跳过选择题，不报错、不出现空白选项；
- 挖空填空兼容原型与句中变形，忽略大小写判对错；
- 自主造句保存后可在生词本对应卡片展开「我的造句」回看；
- F5 刷新页面后，今日进度（如 `2/5`）、复习次数与造句记录全部保留。

### 7.5 动词词形还原与动词 + `to` 不定式短语检测验收（已通过本地/Edge 自动化验证）
- 337 个不规则动词表（464 个变形词形，远超 200 词要求）：`forgot → forget`、`went → go`、`checking/checked → check`。
- `I like forgot to hold the microphone` → 命中 **`forget to`**（`忘记做某事`）。
- `I'm going to check this one first` → 命中 **`going to`**（`将要；打算做某事`）。
- 保留历史语义区分：`I'm really excited to ...` 命中 `be excited to`、`I'm used to ...` 命中 `be used to`、`I used to ...` 命中 `used to`。

### 7.6 显示模式重构与 `B`/`Tab` 播放联动验收（Edge 自动化通过 + 实机确认）
- **窗口模式**：打开/刷新/切新视频默认显示单面板（字幕 / 生词本 / 复习）+ 展开快捷键说明栏；点击面板 `−` 或说明栏 `−` 均缩成**同一个**右下角可拖动液态玻璃小球（任何状态下最多 1 个小球），点击小球恢复。
- **全屏模式**：进入全屏切为独立悬浮单模块（默认字幕列表），`Tab` 循环 `字幕 → 短语检测 → 生词本 → 复习 → 小球 → 字幕` 且不触发浏览器焦点跳转；退出全屏回单面板。
- **`B` 键实时当前句与播放联动**：逐句暂停（含句尾自动暂停）、连续播放、拖动进度条后（含全屏小球/生词本等非字幕视图），按 `B` 均严格按 `video.currentTime` 实时定位屏幕当前句（已通过 Edge 13/13 专项自动化验证：播到第 5 句按 `B` 显示第 5 句，拖到第 10 句按 `B` 显示第 10 句）；全屏按 `B` 直达短语检测，再按 `B` 直接进入小球模式，小球状态按 `B` 直达短语；播放中按 `B`/`Tab` 进短语自动暂停，关闭/离开短语自动恢复播放；手动暂停或句尾已暂停时不误播。
- **快捷键防冲突**：`L`/`W`/`E` 已取消；YouTube 搜索框与插件内所有输入框聚焦时 `Tab`/`B`/`H`/`S`/`Space` 等所有快捷键均不触发。

### 7.7 广告后字幕拦截与 `S` 键全局解耦验收（Edge 自动化 + 实机验收通过）
- **广告后字幕拦截（含 `Fdjri_v_T58`）**：广告期间提示等待不报错、不污染缓存；广告结束自动拦截播放器 `/api/timedtext` 响应体（`json3` / `srv3` / `xml` / `vtt` 自适应解析，零 `pot` 重发、零 `setOption`/`reload` 干扰），恢复 CC 原状态；无广告视频与 SPA 切页均正常。
- **失败自动重试与 `duration` 检测**：拉取失败间隔 `2s` 最多自动重试 `3` 次；`duration` 或播放器 `videoId` 变化自动清缓存并重载。
- **`S` 键全局解耦（Edge 14/14 自动化 + 实机通过）**：窗口小球与全屏小球状态下按 `S` 均能切换句暂停并弹 Toast 提示；句尾自动暂停触发后缩小再放大（或直接在小球状态），`pausedAtSentenceIndex` 不被重置，按 `S` 立即关闭句暂停并自动继续播放（无需先按空格）；YouTube 搜索框与插件输入框聚焦时按 `S` 不被拦截。

### 7.8 Phase 5：纯离线 FSRS-4.5 遗忘曲线 + 4 档评分 + JSON 导入合并验收（Edge 13/13 自动化 + 实机通过）
- **FSRS 调度数学与队列**：`forgettingCurve(S, S) === 0.9`，四档评分间隔严格递增（`Again < Hard < Good < Easy`），复习队列优先排期「到期学习/重学词 → 到期复习词 → 新词」，兼容历史无 `fsrs` 字段生词。
- **4 档评分交互**：第 3 步（造句与评分）展示 4 个彩色评分按钮及实时排期预览、推荐高亮；支持鼠标点击或非输入焦点的 `1`–`4` 快评（造句框聚焦时按 `1`–`4` 正常输入数字）；生词本卡片显示 `新词` / `待复习` / `X 天后` 状态徽章。
- **JSON 导入智能合并**：工具栏「导入 JSON」支持标准数组及 `{ items / vocabList / data }` 格式，按小写词条去重合并，保留本地记录、合并去重造句、取更新的 FSRS 排期并弹 Toast 统计（`新增 / 合并 / 跳过`）。

### 7.9 Phase 6：双语字幕 + 原生 ⚙️ 菜单自动捕获验收（Edge 自动化 + 实机通过）
- **时间戳对齐**：`json3`/`srv3`/`xml`/`vtt` 中文 cue 按最大时间区间重叠对齐英文自然句，无重复、无漂移，中文标点/汉字间无多余空格。
- **防依赖三模式（`Z` 键）**：`仅英文 (off) → 悬停中文 (peek) → 常显双语 (show)` 循环切换并持久化；`peek` 模式下悬停或单击单句解锁，不触发跳转；开启盲听 `V` 同步遮挡英中两行。
- **方案 A 原生菜单自动触发**：直连受 POT 限制时，自动静默点原生 ⚙️ 设置 → 字幕 → 原生中文 / 自动翻译 → 中文（简体）（兼容中/英文 YouTube 界面，0 次 `player.setOption` 调用），拦截响应体后自动关菜单并恢复 CC 原状态；浅色模式下 Toast 清晰可读。

### 7.10 Phase 7：可选 BYOK 大模型 API 增强验收（12/12 单测 + 6/6 Edge 无头 E2E + Edge 实机验收通过）
- **默认纯离线零干扰**：首次加载或关闭 AI 开关时，零外部网络请求、字幕行不显示 `AI 译` 按钮、原有全部离线功能照常运行。
- **BYOK 配置、拉取模型与防穿透**：点击顶部 `AI` 按钮弹出液态玻璃设置窗，支持 9 家 OpenAI 兼容预设（Google Gemini / DeepSeek / OpenAI / SiliconFlow / 智谱 GLM / 通义千问 / OpenRouter / 本机 Ollama 免 Key / 自定义），支持「拉取模型」一键查询 `GET /models` 实时选型、数组报错详情展示与测试连接，弹窗输入框内打字与按键零穿透 YouTube。
- **AI 语块拆解与一键收藏**：按 `B` 打开短语检测，点击「✨ AI 语块拆解」提取地道语块、意译与句式提示；点击「+ 收藏」打开收藏弹窗并自动预填 AI 语境释义，保存后状态立即切换为「已收藏」。
- **可选按句 AI 精译**：启用 AI 后字幕卡片右侧出现 `AI 译` 按钮，点击不跳转进度，结合前后句上下文在句末渲染 `[AI 译]` 与语气点拨，支持折叠、同会话缓存及盲听模式 `V` 同步遮挡。
- **复习 AI 新语境挖空 & 三维批改**：第 2 步可点「✨ AI 新语境」生成全新场景例句挖空（提交后展示新例句译文，支持「换一句」与「回原句」）；第 3 步可点「✨ AI 三维批改」查看用法/语法/地道度 3 维得分卡、地道润色版（「填入造句框」一键替换）与参考 FSRS 评分。

### 7.11 Phase 8：移动端纯前端离线 PWA 复习网页验收（6/6 手机视口 390×844 Edge E2E 通过，待真机/浏览器预览验收）
- **零重复复用与离线缓存**：通过 `mobile/shim.js` 100% 复用桌面端 `fsrs.js`、`vocab-store.js`、`review-engine.js`、`dict-service.js`、`ai-service.js` 与 `data/*.json`；`mobile/sw.js` 成功注册，预缓存核心壳并对词库懒缓存，390×844 手机视口零横向溢出。
- **完整移动端闭环**：空生词本支持一键加载 5 条示例词体验；三阶段 FSRS 复习（选择题 4 选项 + 语境挖空 + 造句与 4 档评分 + Web Speech 发音）落盘 `localStorage`；生词本手动加词自动调用 18,777 离线词库填中文释义；「同步」页支持 JSON 文件导入、粘贴 JSON 文本智能合并与导出 JSON/Excel CSV，刷新页面后进度与数据 100% 保留。

---

## 8. 后续迭代待办
- [x] ~~Phase 5：接入开源 FSRS 遗忘曲线算法 + 4 档评分 + JSON 导入合并~~（已完成，`v0.5.0`）
- [x] ~~Phase 6：双语字幕（原生中文轨 / 自动翻译 + 原生菜单自动捕获 + 悬停防依赖）~~（已完成，`v0.6.0`）
- [x] ~~Phase 7：接入大模型 API（BYOK 自填 Key）：AI 语块拆解、AI 新语境挖空例句、AI 三维批改造句、可选按句 AI 精译 + 一键拉取模型~~（已完成实机验收，`v0.7.0`）
- [x] ~~Phase 8：移动端纯前端离线 PWA 复习网页（JSON 双向导入/导出同步，复用 FSRS-4.5 与离线词库）~~（已完成推送，`v0.8.0`）
- [x] ~~Phase 9：安卓原生精听 App（`android/` 双 WebView 上下分屏 + 官方 YouTube 分享直达 `ACTION_SEND` + 原生无 CORS AI 代理 + GitHub Actions 自动构建 `.apk`）~~（已编码并配置云端 APK 构建，`v0.9.0`）
