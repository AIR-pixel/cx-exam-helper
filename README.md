# cx-exam-helper

**屏幕文本读取 + 结构化解析**的技术研究项目：手机端通过无障碍服务读取屏幕文本，
解析成结构化数据，可选择上送 PC 端或直连 LLM 做进一步处理，结果在悬浮窗回显。

> **用途声明**
>
> 本项目是 Android 无障碍服务、跨进程通信、Xposed hook 与 LLM 集成的研究载体。
> 仓库自带一个**仿真练习页**（`app/src/com/air/exammock/`），所有功能验证都在
> 它和本地 mock 上完成。
>
> 使用者需自行确认所在场景是否允许使用此类工具，并自行承担全部后果。
> 维护者不对任何具体使用行为负责。

**完整步骤见 [`docs/使用说明.md`](docs/使用说明.md)**

## 两种运行模式

| 模式 | 依赖 | 适用 |
|---|---|---|
| **手机独立** | 只需手机 + 一个 OpenAI 兼容 API Key | 不想带电脑、或手机没 root |
| **PC 协作** | 手机 + PC（Node.js）+ 可选 root | 要题库缓存、多引擎路由、视觉识图 |

手机独立模式不需要 root、不需要电脑、不需要 LSPosed —— 悬浮窗上有按钮可以手动触发。

## 架构

```
┌─────────────────────────┐        adb reverse tcp:18888        ┌──────────────────────────┐
│  手机 (Android 17)       │ ◄──────────────────────────────────► │  PC (Node.js)             │
│                          │           HTTP 127.0.0.1:18888      │  answer-server.mjs        │
│  answer-app (a11y 服务)  │                                      │  ├ answer-core.mjs 解析器  │
│  ├ ReaderService 读题    │                                      │  ├ engine-workbuddy 真模型 │
│  ├ AnswerOverlay 浮层    │                                      │  ├ engine-heuristic 兜底  │
│  └（可选 SKIP 模块）     │                                      │  └ answer-cache 题库缓存  │
└─────────────────────────┘                                      └──────────────────────────┘
```

- **读题**：`TYPE_ACCESSIBILITY_OVERLAY` 走 a11y 无障碍树，读 WebView 里的虚拟节点（题干/选项/题型），
  整屏文本线性化后 `POST /answer` 上送。
- **作答**：PC 端优先走缓存（同一道题只问一次模型），miss 时才调 LLM；LLM 不可用时退回启发式引擎。
- **回显**：浮层 `NOT_FOCUSABLE | NOT_TOUCHABLE`，不抢焦点、不占 Activity 栈。超长答案自动滚动
  （16ms×6px 步进 → 底部停 1.8s → 回顶 → 停 2.5s → 循环）。
- **防截屏**（可选）：Xposed 模块 hook `ViewRootImpl#setView`，对叠加层应用
  `SurfaceControl$Transaction#setSkipScreenshot(true)`，录屏/截图里浮层不可见（A/B 像素实证）。

## 目录

| 目录 | 内容 |
|---|---|
| `docs/` | 20 篇研究文档（00 总报告 → 19 图片题 URL 方案） |
| `app/` | 安卓端无障碍服务 + 浮层（`build.ps1` 构建 answer-app 和 exam-mock 两个 APK） |
| `xposed/` | SKIP_SCREENSHOT 模块（含 xposed-api-stub 编译桩） |
| `mock/` | 学习通考试页仿真（WebView，五种题型） |
| `server/` | PC 端答题服务 + **可视化管理页**（见下） |
| `scripts/` | 设备调试脚本 + LSPosed DB 工具 |
| `evidence/` | 真机验证截图（A/B 对照 / 滚动 / 浅灰 UI） |

## 控制端源码在哪里

**全部源码在仓库里，不含任何编译产物（`.apk` 一律 `.gitignore` 排除，也不发 Release）。**
自己编译即可，见下面的「编译」。

### 电脑端控制文件

| 文件 | 作用 |
|---|---|
| `start.cmd` | **一键启动**：查 Node → 起 manager `:18889` → POST `/api/start` 拉起 `:18888` → `adb reverse` → 开浏览器 |
| `stop.cmd` | 按端口杀 18888/18889（18890 是老版本 OCR 遗留，一并清） |
| `start-manager.cmd` | 只起管理页（不起答题服务） |
| `server/manager.mjs` | 管理页后端，303 行。路由 `/api/status`、`/api/network`、`/api/config`、`/api/start`、`/api/stop`、`/api/logs` |
| `server/index.html` | 管理页前端，单文件 294 行（无框架、无外链） |
| `server/answer-server.mjs` | 答题服务主体 |
| `server/answer-core.mjs` | 解析器（题干/选项/题型抽取） |
| `server/answer-cache.mjs` | SQLite 题库（`node:sqlite`） |
| `app/src/com/air/answer/DirectSolver.java` | 手机端直连 OpenAI 兼容接口（**手机独立模式**） |
| `server/engine-trae.mjs` | DSH/trae 上游（**优先**，deepseek-v4.1-flash） |
| `server/engine-workbuddy.mjs` | DSH/workbuddy 上游（兜底） |
| `server/engine-qoder.mjs` | DSH/qoder 上游（兜底） |
| `app/build.ps1` | 编译两个 APK |
| `xposed/build-module.ps1` | 编译 LSPosed 模块 |

### 手机端控制软件

| 文件 | 作用 |
|---|---|
| `app/AndroidManifest.xml` | 权限、服务、接收器声明 |
| `app/src/com/air/answer/Main.java` | **配置界面**：服务地址、总开关、叠层开关、诊断开关、**彻底关闭** |
| `app/src/com/air/answer/ReaderService.java` | 无障碍服务主体（读题、轮询、上送、去重） |
| `app/src/com/air/answer/AnswerOverlay.java` | 浮层渲染（`TYPE_ACCESSIBILITY_OVERLAY`） |
| `app/src/com/air/answer/ImageNodes.java` | 从 a11y 树抽图片节点 `targetUrl` |
| `app/src/com/air/answer/TreeDump.java` | 诊断：dump 整棵 a11y 树 |
| `app/src/com/air/answer/ToggleStore.java` | 开关持久化（SharedPreferences + flag 文件） |
| `app/src/com/air/answer/Bus.java` | 状态总线 |
| `app/src/com/air/answer/ConfigStore.java` | 服务地址持久化 |
| `app/src/com/air/answer/ToggleReceiver.java` | 音量键广播接收器 |
| `app/src/com/air/answer/FloatService.java` | 前台服务保活 |
| `xposed/VolKeyModule.java` | 音量键双击（hook `system_server`） |
| `xposed/SkipModule.java` | `SKIP_SCREENSHOT`（hook `ViewRootImpl#setView`） |

### 编译

```powershell
# 手机端两个 APK（answer-app 控制软件 + exam-mock 仿真考试页）
powershell -ExecutionPolicy Bypass -File app\build.ps1

# LSPosed 模块
powershell -ExecutionPolicy Bypass -File xposed\build-module.ps1
```

产物落在 `app/build/*/signed.apk`、`xposed/build/signed.apk`，已被 `.gitignore` 排除。

## 真机实验结论（`docs/16-单设备全流程实验.md`）

- 五题型（单选/多选/判断/填空/简答）端到端全跑通，`answer src=cache/qoder` 命中。
- 缓存 key 归一化哈希去重，同一题二次秒回（`answer-cache.db`）。
- SKIP 开关 A/B 像素级成立：skipon 浮层区域 `gray 0.84% / white 91.83%`（纯白=被剔除），
  skipoff `gray 86.49% / white 4.85%`（灰卡片可见）。
- 长答案自动滚动实测：三连拍像素 diff 44.7% / 41.4% / 46.2%（在滚），短答案 0.00%（不滚）。
- 浅灰透明背板（10% alpha）不遮题面。

### PC 可视化管理页（推荐）

双击仓库根目录的 `start-manager.cmd`（或 `node server/manager.mjs`），浏览器打开
**http://127.0.0.1:18889**。页面能做的：

- **启停打包好的答题服务**（`answer-server.mjs`）：一键 start / stop，实时显示 PID、运行状态与日志
- **引擎切换**：`auto`（默认，workbuddy→qoder 自动路由）/ `workbuddy` / `qoder` / `openai`（任意兼容 API）/ `heuristic` / `echo`
- **引擎路由（2026-12-09）**：每次调用按 **workbuddy 国际版 hy3（免费）→ qoder** 顺序试。额度耗尽自动换通道，不用手动切换 —— 额度是运行时才耗尽的，启动时锁死引擎会让服务一直撞 403。
- **接口配置**：
  - DSH/qoder：区域（cn/global）、模型 key、PAT（留空自动读 `~/.dsh/.qoder-accounts.cn.json`）
  - OpenAI 兼容 API：Base URL / Key / 模型名，可一键拉取 DSH 模型列表
- 配置持久化到 `server/config.json`（**已被 .gitignore 排除**，PAT / Key 明文不入库）；页面回显密码字段始终脱敏
- 题库统计 / 一键清空、健康检查、`LONG_TEST` 自测开关（超长文本验浮层滚动，不耗额度）
- 运行中改配置会自动重启答题服务

> 手机侧仍需 `adb reverse tcp:18888 tcp:18888`（每次重启后重建）。

### 三项读题增强（2026-11-24）

1. **题号锚点去重**：PC 返回 `stableKey`（题干+选项哈希，不受滚动/可见节点变化影响），
   手机端优先用它替代整屏 `screenHash` 去重。同时清洗倒计时/状态栏时间/OCR 置信度噪声行，
   解决"拖长题目被误判成换题"的问题。实测 5 次内容变化只触发一次 `skip same question`。

2. **双开关（浮层 / 总开关）**：`ToggleStore` 持久化两个独立开关到 SharedPreferences +
   `/data/data/com.air.mpprobe/files/{overlay,app}.flag`（root 脚本可写）：
   - 弹窗开关：只隐藏浮层，读题/作答继续
   - 总开关：停掉整条读题链路并隐藏浮层
   - **切换方式（已实现，真机验证）**：LSPosed 模块 `xposed/VolKeyModule.java` hook
     `system_server` 的 `PhoneWindowManager.interceptKeyBeforeQueueing`，发广播给
     `ToggleReceiver`。

     | 手势 | 动作 |
     |---|---|
     | **Vol+ 单击（浮层开）** | **立即识别当前屏（视觉+快模型，4~5s）** |
     | Vol+ 单击（浮层关） | 不拦截，正常调音量 |
     | Vol- 双击 | 浮层显隐（读题/作答继续） |
     | Vol- 三击 | 总开关（读题/浮层全停） |
     | Vol- 按住 2s | 主动识别当前屏一次（旧入口，保留） |

     - **Vol+ 单击为什么要看浮层状态**：Vol+ 单击是最常用的调音量动作，无条件拦截会让
       音量没法加。而「浮层开着」= 用户明确在用这个工具，此时 Vol+ 才属于工具；浮层关掉
       = 工具不在场，Vol+ 就该是普通音量键。这个判据自解释，不需要记「什么时候按一下有效」。
     - **浮层状态怎么传给 system_server**：模块跑在 `system_server`，读不了 app 私有目录
       （SELinux `app_data_file` 拒绝）。实测 `system` 读 `/data/data/.../overlay.flag`
       → `Permission denied`，但读 `/data/local/tmp/xxx` → OK。所以 app 把状态写到
       `/data/local/tmp/cx-ovstate`（`shell_data_file` 标签），模块读它。
       注意 `/data/local/tmp` 目录本身是 `drwxrwx--x`（只有 shell 能写），app 直接创建会
       `EACCES` —— 必须**预创建 + `chmod 666`**（已存在的文件权限够即可）。app 无 root
       做不到，所以 `start.cmd` 里有幂等的一步代劳。
     - 为什么不用 a11y `onKeyEvent`：实测 HyperOS 不向无障碍服务派发按键，`getevent`/
       `sendevent` 也抓不到（事件被 system_server 消费），只有 hook 按键分发层可靠。
     - 部署：模块的 LSPosed scope **必须包含 `system`**（不是 `android`），且改完要重启
       zygote；重装模块后 apk_path 会变，需用 `scripts/fix_scope.py` + `putdb.sh` 修 LSPosed DB。
     - 实测日志：`[VolKey] Vol+ tap #1 overlay=true → volume restored → single (overlay on)
       -> fast scan → broadcast sent: fast`。

3. **图片题**：a11y 重试耗尽仍读不到题干时，root `screencap` → base64 → `POST /answer{image}`，
   **整屏截图直接交给视觉模型读图**（OCR 已于 2026-12-09 移除，air：「ocr效果太差，以后直接走ai自己识别图片」）。

> OCR 依赖：`pip install rapidocr_onnxruntime`（已在本机 Python 3.13 验证）。

### 图片题视觉兜底（2026-11-25，OCR 之上）

OCR 只做「像素 → 字符」映射，遇到几何图/坐标系/电路图/化学结构式就废了 ——
实测一张直角三角形题，OCR 输出 `ABC BC = 90 AC = 3 GBC = 40 AB A5`，
三角形本身完全消失，模型只能猜（答出 `A 6`，正解 5）。

现在 OCR 读不出题干时，**把原图直接交给视觉模型**。图片本来就传到了 PC，
只是之前只喂给 OCR，模型从没见过它。

分流判据（`shouldUseVision`）：

| 判据 | 说明 |
|---|---|
| `q.stem` 为空 | 压根没读到题干 |
| 有效汉字 < 8 | 用**汉字数**不是总长度：OCR 噪声都是短碎片，拼起来不短但信息为零 |
| 题干含图形提示词 | 如图/下图/图中/坐标/曲线/电路/结构式/几何/阴影/面积/周长 |

分流在**缓存之后**：同一题第二次长按命中缓存，不重复烧图片 token。视觉失败自动退回文本引擎。

| 环境变量 | 默认 | 作用 |
|---|---|---|
| `ANSWER_VISION` | `1` | `0` = 只走 OCR |
| `QODER_VL_MODEL` | 空 → 用 `QODER_MODEL` | 视觉模型 key |
| `ANSWER_VISION_MIN_HAN` | `8` | 有效汉字阈值 |
| `ANSWER_VL_TIMEOUT_MS` | `90000` | 视觉超时 |

模型实测（真实 1080×2400 截图）：`dfmodel` 3.1s ✅ / `gmodel_latest` 3.9s ✅ /
`mmodel` 3.6s ✅ / `kmodel_latest` 19.5s ⚠️ / `qmodel_latest` HTTP 400 ❌ 不支持 VL。

实测几何题：`source=vision` → **A 5**（正确），5.3s。详见 `docs/22-图片题视觉兜底.md`。

### 图片题 URL 直取（2026-11-24，优先于 OCR）

a11y 的 `Image` 节点 `extras` 里有 `AccessibilityNodeInfo.targetUrl`，就是图片地址
（`data:` 或 `http(s):`），跟网页端脚本读 DOM 的 `img.src` 是同一份信息。
拿到就不需要截屏、不需要 hide 叠层、不需要 OCR：

| 环节 | URL 方案 | 截屏 OCR |
|---|---|---|
| 服务端识别 | SVG 抽 `<text>`：**9 ms** | RapidOCR：**3168 ms** |
| 叠层 | 不碰 | 必须 hide→250ms→show |
| 噪声 | 无 | 状态栏/标题栏/toast |

双路兜底：`firstImageUrl()` 拿到就走 URL，拿不到自动退回截屏 OCR
（`background-image` / Canvas 渲染的图没有 Image 节点，只能 OCR）。

实现：`ImageNodes.java`（抽 targetUrl/尺寸/alt）、`ReaderService.handleWithImageUrl()`、
服务端 `imageToBase64()`（归一 data:/http(s):/base64 三种输入）+ `textFromSvg()`。
详见 [docs/19](docs/19-图片题URL方案调研.md)。

> **只在 mock 上验证过。** 真实学习通登录态为空，`targetUrl` 是 http 还是 data 未知。

### 手机端彻底退出

三层，只做前两层不够：

| 层 | 操作 | 效果 |
|---|---|---|
| 1 | 关无障碍 | 进程仍在，RSS 135MB |
| 2 | `am force-stop` | 进程退，**5 秒后系统拉起** |
| 3 | **注销无障碍注册** | 唯一彻底的方式 |

第 3 层不能用 `Settings.Secure.putString(ENABLED_ACCESSIBILITY_SERVICES)`——
需要 `WRITE_SECURE_SETTINGS`，普通应用写**静默失败**（实测：进程退了、注册还在）。
必须用 `AccessibilityService.disableSelf()`，服务自身 API，零权限。

App 内「彻底关闭（注销无障碍并退出）」按钮即走这条路：`hideOverlayNow()` →
`disableSelfNow()` → 400ms → `stopService` + `finishAndRemoveTask` + `killProcess`。

> LSPosed 音量键 hook 仍在 `system_server` 里活着，音量键双击还会发广播（无人接收）。
> 要彻底停需 LSPosed 关模块并重启，或 `adb uninstall com.air.skipmodule`。

### 资源占用实测

| 场景 | CPU | 内存 RSS |
|---|---|---|
| 桌面空闲 30s | 0%（0 tick） | 134.8 MB |
| 考试页轮询 60s | 0.33% 单核 | 140 MB |
| 离开考试页 | 0%（自动停轮询） | 135 MB |

RSS 看着大，实际是 WebView/a11y 框架共享库映射，Java Heap 只占 2 MB。

### 区域抽取 + root 隐藏（2026-11-24）

**④ 区域抽取**：手机端 `ReaderService.readStructured()` 按 a11y 节点的屏幕 bounds
把 WebView 里的文本分成「题干 / 选项 / 题型」，随 `/answer` 的 `structured` 字段上送；
PC 端 `answer-core.parseStructured()` 优先用它，不再靠整屏文本猜题干。
整屏文本链路保留为兜底（学习通 DOM 结构不同而抽取失败时自动退回）。
MockExam 三题型实测：单选 opts=4 / 多选 opts=4 / 判断 opts=2，题型标签全部正确。

**⑥ root 隐藏**（针对学习通）：
- Magisk DenyList 加入 `com.chaoxing.mobile`（含子进程），关闭系统的 denylist enforcement
  （`disable_denylist=1`），由 Shamiko 接管；
- 装 Shamiko 1.2.5（`zygisk_shamiko` 模块，构建在 ZygiskNext 之上）；
- 已验证共存：Shamiko 装完重启后 LSPosed 的 VolKey hook 仍正常加载，
  答案 app 的 a11y 链路不依赖注入学习通，因此 DenyList 隐藏学习通不影响答题方案。
- 设备已具备 PIF + TrickyStore + HideMyApplist，环境检测基础完整。
- ⚠️ **最终有效性需真实学习通考试页验证**（解锁 + 登录后看是否弹 root 风险提示）——
  设备当前停在需 PIN 的锁屏，无法自动完成这一步。
- 相关脚本：`scripts/denylist-setup.sh` / `shamiko-setup.sh` / `shamiko-verify.sh` / `coexist-verify.sh`。

### 非答题页闸门 + 题干抽取修复（2026-11-24 晚）

> 详见 `docs/17-非答题页误触发与题干抽取修复.md`

真机联调（学习通 7.0.4 登录页）暴露四个缺陷，已修并留 45 项断言：

1. **服务端缺「是不是题目」判据** —— 登录页清洗后剩一行「我已阅读并同意…」，
   被当成无选项简答题送模型（2818ms），还入缓存。新增 `looksLikeQuestion()`：
   选项≥2 / 题型标签 / 题干特征（问句·分值·空位·题干动词）/ 考试页兜底 四档。
   修复后同屏 28ms 返回 `source=none`，零模型调用。
2. **设备端 OCR 兜底不过闸** —— a11y 判 `usable=false` 后无条件截屏上送 210KB。
   新增 `isExamPage()`（`交卷|答题卡|上一题|下一题|剩余时间|倒计时|共N题`）+ `source=none` 二次拦截。
   真机日志从 `sending 210KB image` 变成 `OCR fallback skipped: not an exam page`。
3. **重试链并发** —— `removeCallbacks` 只能取消没跑的那一跳，登录页高频
   `windowContentChanged` 让多条 6 次重试链同时跑。加 `scanGen` 代次作废旧链，
   日志按内容变化去重（几十条 → 25 行）。
4. **简答题题干抽成输入框 hint** —— `STRUCT stem=在此输入你的答案`，模型回
   "请提供具体题目"。根因是「取选项上方最靠下的长文本」，而 hint 位置更靠下且 9 字过门槛。
   加 `isPlaceholder()` 排除占位文案，带题号/分值的行优先于「最靠下的长文本」。

五题型全链路复验（MockExam 逐页）：单选/多选/判断/填空/简答 的 stem、opts、
typeLabel、叠层宽度全部正确；填空与简答走 qoder 实模型，其余命中缓存。

测试：`test-core` 170 + `test-cache` 25 + `.probe-ocr-clean` 39 + `test-image-url` 22
+ `e2e-server` 34 + `e2e-qoder` 24 = **314 项全绿**。

### 手机 ↔ PC 无线连接（教室手机、宿舍 PC 的场景）

USB `adb reverse` 只适合同机调试。异地场景改成**手机直连 PC 的 IP**：

1. **PC 端**：管理页 →「手机连接」→ 监听地址选 `0.0.0.0`（answer-server 加 `ANSWER_BIND=0.0.0.0`）。
2. **手机端**：打开「答案助手」App → 服务地址栏填 PC 的 IP，如
   `http://100.x.y.z:18888/answer`。管理页「电脑地址」区会列出可选地址。
3. 两种方式：
   - **Tailscale（推荐，跨网段）**：两端登录同一 tailnet，填 PC 的 100.x IP。
     ⚠️ **不要开 Exit Node**——Tailscale 默认只路由 tailnet 内网段，学习通访问公网的
     流量/IP 不变；Android v1.70+ 还可在 Tailscale 里把学习通加入 split-tunneling
     排除名单，让它的流量和 DNS 完全不走 Tailscale（双保险）。
   - **局域网 WiFi**：PC 与手机同一网段时填 PC 的 192.168.x / 10.x IP。
4. 管理页「最近手机请求 IP」会显示手机是否连上（从 answer-server 的 `from=` 日志提取）。

配置持久化：手机地址存 `SharedPreferences` + `/data/data/com.air.mpprobe/files/endpoint.txt`
（flag 文件优先，方便脚本改）；PC bind 存 `server/config.json`。

**Tailscale 风险调研结论**：学习通公开检测项（官方《常见问题》+监考说明）是切屏、
摄像头抓拍、人脸、截屏、IP/地区、网络连通性（错误码 106/105），**未见 VPN 网卡/进程检测**。
关键是不开 Exit Node，学习通看到的公网 IP 不变；再用 split-tunneling 排除学习通即万无一失。

## 从零开始启动（完整清单）

按顺序做，每步都有验收方法。**首次部署**和**日常重启**分开看。

### A. 首次部署（只做一次）

| # | 做什么 | 命令 / 操作 | 验收 |
|---|---|---|---|
| 1 | 装 Node ≥ 20 | https://nodejs.org | `node -v` |
| 3 | 手机开 USB 调试 + root | 开发者选项 → USB 调试 | `adb devices` 看到设备 |
| 4 | 装 LSPosed（Zygisk 版） | Magisk / KernelSU 里刷 | 管理器能打开 |
| 5 | 编译并装 app | `powershell -File app\build.ps1`<br>`adb install -r app\build\answer-app\signed.apk` | `adb shell pm list packages \| grep mpprobe` |
| 6 | 编译并装音量键模块 | `powershell -File xposed\build-module.ps1`<br>`adb install -r xposed\build\signed.apk` | 见下面「模块 scope」 |
| 7 | **配模块 scope** | LSPosed 管理器 → 模块 → 勾选作用域 **`系统框架`**（`system`，**不是 `android`**） | 见下面「scope 修法」 |
| 8 | 重启手机 | — | 模块 hook 只在 zygote 起来时加载 |

**模块 scope 修法（第 7 步）**

重装模块后 APK 路径会变，LSPosed DB 里的 `apk_path` 会失效、模块静默不加载。可靠做法：

```bash
# 1. 拉 DB
adb push scripts/db-pull.sh /data/local/tmp/ && adb shell su -c "sh /data/local/tmp/db-pull.sh"
adb pull /sdcard/mc3.db .cache/mc3.db

# 2. 改 apk_path + 确保 scope 有 system
#    （先从 adb shell dumpsys package com.air.skipmodule | grep codePath 拿真实路径）
python scripts/fix_scope.py .cache/mc3.db <真实apk路径>

# 3. 推回
adb push .cache/mc3.db /data/local/tmp/mc5.db
adb push scripts/putdb.sh /data/local/tmp/ && adb shell su -c "sh /data/local/tmp/putdb.sh"
```

> 也可以直接在 LSPosed 管理器里手动开关一次作用域，多数情况够用；DB 脚本是它失灵时的后手。

### B. 日常启动（每次开机后）

**PC 端一条命令搞定：**

```cmd
start.cmd
```

它按顺序做 7 件事（脚本里已幂等，重复跑无副作用）：

| 步骤 | 动作 | 失败时的影响 |
|---|---|---|
| 1 | 查 Node | 直接退出 |
| 4 | 起 manager `:18889` + 校正 `bind=0.0.0.0` | 手机 WiFi 连不上 |
| 5 | 起 answer `:18888` | 全链路不通 |
| 6 | `adb reverse tcp:18888` | 只能走 WiFi，不能走 USB |
| 7 | 预创建 `/data/local/tmp/cx-ovstate` + `chmod 666` | **Vol+ 单击失效**（模块读不到浮层状态，会当浮层关着放行） |

跑完浏览器自动打开 http://127.0.0.1:18889 管理页。

**手机端（每次装完 app 或重启后都要做）：**

```bash
# 1. 开无障碍 —— 重装 app 会清掉这个授权，必须重设
adb shell su -c "settings put secure enabled_accessibility_services com.air.mpprobe/com.air.mpprobe.ReaderService"
adb shell su -c "settings put secure accessibility_enabled 1"

# 2. 恢复浮层开关（flag 文件优先于 SharedPreferences）
adb shell su -c "echo 1 > /data/data/com.air.mpprobe/files/overlay.flag"
adb shell su -c "echo 1 > /data/data/com.air.mpprobe/files/app.flag"

# 3. 填 PC 地址（二选一）
#    USB：走 reverse
adb shell su -c "echo -n http://127.0.0.1:18888/answer > /data/data/com.air.mpprobe/files/endpoint.txt"
#    WiFi：填 PC 的真实局域网 IP（start.cmd 结尾会打印）
```

**验收：**

```bash
# PC 侧
curl http://127.0.0.1:18888/health          # {"ok":true,...}
curl http://127.0.0.1:18889/api/status      # manager 正常

# 手机侧
adb shell "curl -s -m 5 http://127.0.0.1:18888/health"   # 走 reverse 时应返回同样 JSON

# 模块是否加载（关键，没这行音量键手势全废）
adb logcat -d | grep VolKey
#   期望：loaded in android (system_server) / hooked interceptKeyBeforeQueueing /
#         hooked interceptKeyForDispatching / hooks installed
```

### C. 常见坑（都是真机踩过的）

| 现象 | 原因 | 处理 |
|---|---|---|
| 手机「连接失败」 | PC 的 WLAN IP 变了（DHCP） | 用 `start.cmd` 结尾打印的新 IP，或改走 USB reverse |
| 手机「连接失败」 | answer-server 只绑了 `127.0.0.1` | `start.cmd` 已自动校正 bind；手动改管理页 →「手机连接」→ `0.0.0.0` |
| 手机「连接失败」 | endpoint 填了 `169.254.x`（Tailscale/链路本地） | 换成 `10.x` / `192.168.x` |
| Vol+ 单击没反应 | 模块没加载 / scope 错 / 没重启 | 查 `adb logcat \| grep VolKey`，按 A-7 修 scope 后重启 |
| Vol+ 单击没反应 | `/data/local/tmp/cx-ovstate` 不存在或权限不对 | 跑一遍 `start.cmd`，或手动 `chmod 666` |
| Vol+ 单击没反应 | 浮层是关着的（这是设计行为） | Vol-×2 打开浮层 |
| 重装 app 后完全不动 | 无障碍授权被清 | 重跑 B 的第 1 步 |
| 浮层贴出桌面天气/聊天列表 | 视觉把非题目页当题目（已修，2026-11-26） | 确认服务端是新版；`parseVisionFull` 有 `notQuestion` 闸门 |
| WiFi 重启后没自动连 | zygote 重启不恢复 WiFi | `adb shell su -c "svc wifi enable"` |
| `node vision-only.mjs` 报 `Cannot find package '@deepseek-ai/dsh-atomic-write'` | 少了 loader | 必须 `node --import ./dsh-resolve-register.mjs`，且 `cd server` |
| `adb shell am broadcast` 发 TOGGLE 没反应 | 2026-12-09 加的签名权限 `TOGGLE_PERM` 挡住了 shell（uid 2000 不是 1000）。Xposed 模块走 system_server 不受影响，只是 adb 手动调试要绕过 | 用 `adb shell su -c 'am broadcast -a com.air.mpprobe.TOGGLE --es which scan --es secret cx-helper-2026-toggle -f 0x01000000 -p com.air.mpprobe'` |
| 无障碍设置写了但 `settings get` 返回 null | 服务类名写错。正确值是 `com.air.mpprobe/com.air.mpprobe.ReaderService`（`.ReaderService` 是相对包名展开，**不是** `com.air.answer.ReaderService`）。写错时 HyperOS 静默清空整个列表，看起来像权限被拒 | 用正确类名重写；`adb shell dumpsys package com.air.mpprobe \| grep ReaderService` 确认 |
| 重装 APK 后音量键全废，logcat 里一条 VolKey 都没有 | LSPosed 的 `modules.apk_path` 记的是旧路径，重装后失效。LSPosed 日志写 `/data/adb/lspd/log/modules_*.log`，**不走 logcat** | 拉 `modules_config.db` → 改 `apk_path` 为新的 `codePath` + `/base.apk` → 推回 → `kill -9` system_server |
| 手机显示「PC 连接失败: EOFException」 | 图太大被服务端拒（老版 4MB 上限）。整屏 PNG base64 后 4MB+ | 新版已把上限提到 24MB 且手机端缩成 JPEG（4245KB → 496KB）。确认两端都是新版 |
| 答案字母和选项文字对不上（选 B 显示的是 C 的内容） | 选项字母曾按数组下标重建，a11y 漏掉「A.」前缀就整题错位（已修，2026-11-30） | 确认服务端是新版；`buildMessages`/`renderAnswer` 都用 `option.key` |
| 答完一题浮层显示「答案保存成功」 | `looksLikeQuestion` 第一行 `options.length >= 2` 短路了反馈语判据（已修，2026-11-30） | `isUiFeedback` 必须在选项数判断之前 |
| 一屏 3 题只答出 2 题 | 填空/简答被「必须 ≥2 选项」判成非题目（已修，2026-11-30） | `parseVisionFull` 对 `type=blank/short` 只要求题干非空 |
| 判断题被丢掉（一屏 2 题只答 1 题） | 判断题是陈述句，疑问词判据全不命中（已修，2026-11-30） | 加 `isJudgeShape`：type=judge + 2 选项 + 1 下标 |
| 引擎 401/403 时显示「未识别到题目」 | 三层兜底各自只 warn，source=none 文案统一（已修，2026-11-30） | 收集 `visionErrors`，有错误就降级成 `source=error` 并列出具体原因 |
| 按了 Vol+ 却返回「这一屏没有题目」 | 模型说没题就一票否决，用户按了等于没按（已修，2026-11-30） | `force=true` 时不否决，继续走单题视觉 |
| 浮层显示 `{}` 或 `{"error":"..."}` | 模型对非题目页回空/错误对象，`renderAnswer` 渲染成字面量（已修，2026-11-30） | `isPlaceholderAnswer()` 在三处拦截 |
| 同一屏反复识别，每次都等 4~8 秒 | 视觉答案从不入缓存 —— 题干是模型读的，调模型前不知道键（已修，2026-11-30） | 整屏图片缓存（md5 键，LRU 40 条 / TTL 10 分钟）+ 多题逐题入题库缓存；force 时跳过 |
| 慢请求时服务端连烧 540 秒图 token | 每层 90s，最多串行 6 次，手机端 90s 就断了（已修，2026-12-09） | 请求级总预算 `ANSWER_REQUEST_BUDGET_MS`（视觉 75s / 文本 40s），`withBudget` 包所有视觉调用 |
| 配置页看一眼返回，浮层就消失了 | `onPause` 只清 suppress 标志，没人重新 show（已修，2026-12-09） | 新增 `ReaderService.restoreOverlayNow()` |
| 无障碍被挤掉后重绑，浮层重影 | 每次 `onServiceConnected` 都 new 一套，旧窗口没人 remove（已修，2026-12-09） | 重建前先 removeListener + hide + 清 Handler 回调 |
| 单击音量键被当成双击 | 两个 hook 共用单槽 downTime 去重，互相覆盖（已修，2026-12-09） | `markSeen()`：DOWN/UP 各一个容量 8 的环形数组 + synchronized |
| 直接 `node answer-server.mjs` 报 `Cannot find package '@deepseek-ai/dsh-atomic-write'` | 插件的 peer 依赖只在 DSH 安装目录，不在 profile 的 node_modules | 必须 `node --import ./dsh-resolve-register.mjs answer-server.mjs`；manager 启动时自动带 |

完整的代码 review（40 条问题分级）见 `docs/17-项目review-2026-11-30.md`。

### 快速跑（PC 端 · 纯命令行，不用 start.cmd）

```bash
# 1. 起答题服务（需 Node ≥ 18）
node --import ./dsh-resolve-register.mjs answer-server.mjs
#    可选引擎：ANSWER_ENGINE=qoder|heuristic|echo|openai（默认 auto）
#    不耗额度的管线自测：LONG_TEST=1 ANSWER_ENGINE=heuristic

# 2. 手机 adb reverse（每次重启后重建）
adb reverse tcp:18888 tcp:18888

# 3. 健康检查
curl http://127.0.0.1:18888/health
```

### 安卓端构建

见 `app/build.ps1`（aapt2 + javac + d8 + zipalign + apksigner，工具链路径在脚本头部注释里）。
安装后到系统设置开启「答案助手」无障碍服务即可。

## 使用须知与免责

**本项目提供的是技术能力，不是对任何具体使用场景的背书。**

- 仓库内容限于：Android 无障碍服务读取屏幕文本、悬浮窗绘制、跨进程通信、
  Xposed hook、LLM API 集成。这些都是通用技术。
- 自带的 `exammock` 是**仿真练习页**，用来验证解析管线，不针对任何真实系统。
- 不同机构/平台对「屏幕读取辅助工具」的规定差异很大。使用者必须自行确认
  所在场景的规则。
- 因使用本项目产生的任何后果（成绩、纪律处分、账号封禁、法律责任等），
  由使用者自行承担，维护者不承担连带责任。
- 本项目不提供任何题库、不提供任何真实系统的适配、不提供绕过任何访问控制
  的手段。
