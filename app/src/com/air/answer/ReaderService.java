package com.air.mpprobe;

import android.accessibilityservice.AccessibilityService;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * ReaderService v2 —— 读 WebView 节点树 → PC /answer → 叠层显示。
 *
 * v1 的问题（doc 13 遗留项 5）：
 *   · 用 `resp.indexOf("\"answer\"")` 抓裸字符串，拿不到 source/type/screenHash
 *   · 叠层是独立 Activity，被后启动的应用盖掉，实际不可用
 *
 * v2：
 *   1. 真 JSON 解析，消费 {answer, source, type, question, screenHash, ms}
 *   2. 叠层搬进本服务，走 TYPE_ACCESSIBILITY_OVERLAY（2032）压在所有应用之上
 *   3. screenHash 去重，翻页才重渲染
 *   4. 读题跳过 invisible 节点，减少 display:none 的噪声
 *   5. 错误分型上色：网络错 / source=error / 空答案
 */
public class ReaderService extends AccessibilityService {
    private static final String TAG = "AnsReader";
    private static final int DEBOUNCE_MS = 250;
    private static final int MIN_TEXT_LEN = 6;
    /**
     * 「有实质文字」的汉字门槛。
     *
     * 为什么不能只数字符：滚动式考试页的 a11y 树只暴露了「单选题(2分)」，
     * 6 个字符够了但一个字都不是题目。只看长度就会把 "(2分)" 送给模型，
     * 模型回「题目内容缺失」—— 用户看到的是「格式错误」。
     *
     * 取 6：滚动页抽出的标记（「单选题」「(2分)」「上一题」「答题卡」）
     * 汉字都在 3 个以内，6 足够区分；而实测有「缓存命中测试题」这种
     * 7 字的短题干，阈值再高会误伤。
     */
    private static final int MIN_HAN_LEN = 6;
    private static final int MAX_ATTEMPTS = 6;
    private static final int RETRY_STEP_MS = 400;

    /**
     * 截图文件大小上限。
     *
     * 一张 1080×2400 的 PNG 正常 200KB~2MB。超过 8MB 说明抓到了异常内容
     * （比如 screencap 把整块显存都吐出来了，或文件系统出错）。
     * 硬读会 OOM，而 OOM 会让 finally 不执行、inFlight 永久 true，
     * 之后所有扫描静默 —— 这个死法在 87-95 行的注释里已经承认过。
     */
    private static final long MAX_SCREENSHOT_BYTES = 8L * 1024 * 1024;

    /**
     * 截图上送前的目标宽度。
     *
     * ── 2026-12-09 air 反馈「一道题要 9-16 秒」后实测下调 ──
     *
     * 原来 1080 宽 + JPEG 85%（~420KB），实测端到端 8835ms。
     * 逐档实测同一张试卷图（服务端 workbuddy hy4flash-free）：
     *
     *   1080 宽 / q85   242KB   8835ms
     *    720 宽 / q60    89KB   5637ms   ← 省 3.2s，答案完全一致
     *    540 宽 / q50    53KB   6545ms   ← 反而更慢
     *
     * 540 反而更慢说明**瓶颈不在传输而在模型推理**：图越小，
     * 模型要自己猜的细节越多（字变糊），思考时间反而涨。
     * 720 是甜点 —— 汉字在这个尺寸下仍然清晰可辨。
     *
     * 端到端耗时里传输只占几十毫秒（242KB vs 89KB 差 153KB，
     * USB/WiFi 传这个量级可以忽略），省下的 3.2s 全部来自
     * 模型处理更小的图。
     */
    private static final int TARGET_SCREEN_WIDTH = 720;

    /**
     * JPEG 质量。60% 在 720 宽下汉字边缘仍然清晰，
     * 体积比 q85 小 63%（实测 242KB → 89KB）。
     */
    private static final int JPEG_QUALITY = 60;

    // 音量键双击开关
    private static final long DOUBLE_TAP_MS = 500;   // 两次短按间隔上限
    private static final long TAP_COOLDOWN_MS = 600; // 触发后静默，防连发
    /**
     * 同一物理按键去重窗口。
     * onKeyEvent 可能对一次按下收到多条事件（部分 ROM 的重复派发），
     * 且 Xposed 路径与 a11y 路径并存时也可能双触发。
     * 30ms 内同 keyCode 视为同一次按键。
     */
    private static final long KEY_DEDUP_MS = 30;
    private long lastVolDownDownAt = 0;
    private long lastToggleDownAt = 0;
    private int lastKeyCode = -1;
    private long lastKeyAt = 0;

    /**
     * 答题页专属界面元素。只出现在考试/作业答题页，
     * 登录页、首页、课程列表、消息页、个人中心都没有。
     * 用来把 OCR 兜底限制在真正的答题页上。
     */
    private static final java.util.regex.Pattern EXAM_CHROME = java.util.regex.Pattern.compile(
            "交卷|答题卡|上一题|下一题|剩余时间|倒计时|提交试卷|保存\\s*提交|共\\s*\\d+\\s*题");

    /**
     * 题干标记：行首题号（"5." "第5题"）或行内分值（"（5分）"）。
     * 带这两种标记的行一定是题干，哪怕字数不到 8 也收 —— 用长度门槛会把
     * "5.（5分）简述为什么…"（12 字）之外的短题干误杀。
     */
    private static final java.util.regex.Pattern STEM_MARK = java.util.regex.Pattern.compile(
            "^\\s*(?:第\\s*\\d{1,3}\\s*题|\\d{1,3}\\s*[.、．)）])|[(（]\\s*\\d+(?:\\.\\d+)?\\s*分\\s*[)）]");

    private final Handler h = new Handler(Looper.getMainLooper());
    /**
     * 待执行的延迟扫描任务。
     *
     * review 2026-11-30（C8/C9）：pending / scanGen / lastScanStartAt 这三个
     * 字段被两个线程访问 —— scheduleScan 在主线程（a11y 事件、pollTick）和
     * worker 线程（请求 finally 里的 flushDeferredScan）都会被调。
     * 非 volatile 时：
     *   · worker 写 lastScanStartAt，主线程读 → 读到过期值 → 节流判断失效
     *   · 两个线程同时 scanGen++ → 拿到同一个值 → 本该作废的旧重试链继续跑
     *   · pending 读到 null → 旧的延迟扫描没被取消 → 多链并发
     * 全部加上 volatile；scanGen 的自增改用 AtomicInteger（++ 不是原子操作）。
     */
    private volatile Runnable pending;
    /**
     * 上一次作答结果的稳定键（题干+选项哈希）。
     *
     * worker 线程写（handle* 的 finally 附近）、主线程读（handleWithOcr /
     * handleWithImageUrl 的去重判断）。非 volatile 时主线程读到过期值 →
     * 「同一屏不重复截图」误判成「不同屏」→ 每 2.5s 重截一次并闪屏；
     * 或反过来读到空 → 同一题反复上送，白烧额度。
     */
    private volatile String lastScreenHash = "";
    /**
     * 请求进行中标记。
     *
     * 用 AtomicBoolean 而不是 volatile boolean：四个入口都是
     * 「先查再置」的模式，volatile 只保证可见性、不保证 check-then-set 原子性。
     * 见 tryAcquireInFlight()。
     */
    private final java.util.concurrent.atomic.AtomicBoolean inFlight =
            new java.util.concurrent.atomic.AtomicBoolean(false);
    /**
     * inFlight 的起始时刻，用于超时自愈。
     *
     * 为什么必须有：inFlight 在各 handle* 的 finally 里复位，但 finally 只保证
     * 在「正常返回或抛 Exception」时执行 —— Error（OOM / StackOverflow）会让
     * 整个线程直接死掉，finally 不执行，inFlight 永久为 true。
     * 一旦卡住，之后所有 scan/attempt/handle* 全部在入口 return，**永久静默**，
     * 用户只能杀进程。加一个时间戳，超时后强制复位。
     */
    private volatile long inFlightSince = 0;
    /** inFlight 超时上限：OCR + 模型最慢实测约 30s，给到 90s 足够宽松 */
    private static final long IN_FLIGHT_TIMEOUT_MS = 90000;
    /** 上一次打日志时的整屏文本，用来压掉滚动/倒计时造成的重复日志 */
    private String lastLoggedText = "";
    /**
     * 扫描链代次：每次 scheduleScan 递增，旧链的下一跳发现代数变了就退出。
     *
     * 用 AtomicInteger 而不是 int：scheduleScan 会在主线程和 worker 线程
     * （flushDeferredScan）同时被调，`scanGen++` 是「读-改-写」三步，
     * 非原子 —— 两个线程可能拿到同一个新值，本该作废的旧链就不会自杀，
     * 日志里会看到 attempt#3/#1 交错。
     */
    private final java.util.concurrent.atomic.AtomicInteger scanGen =
            new java.util.concurrent.atomic.AtomicInteger(0);
    /** 请求在飞时被丢弃的扫描请求；请求结束后补跑，避免慢响应吞掉下一题 */
    private volatile boolean deferredScan = false;
    /** 周期性兜底扫描（图片题不产生 a11y 事件，只能靠轮询） */
    /** pollRunning / pollTick 跨线程可见（worker 线程的 finally 会调 flushDeferredScan） */
    private volatile boolean pollRunning = false;
    private volatile Runnable pollTick;
    /** 轮询间隔：够短能跟上翻页，够长不烧电 */
    private static final long POLL_MS = 2500;
    /**
     * 轮询的连续「非考试页」次数。
     *
     * 为什么不能一读到非考试页就停：翻页瞬间 a11y 树处于过渡态，
     * 交卷/上一题/下一题 这些按钮可能暂时消失，isExamPage() 返回 false，
     * 原代码直接 stopPoll() 且不再重排 —— 之后再也不轮询，除非用户手动切走再切回。
     * 给 3 次宽限（约 7.5 秒），连续 3 次都不是考试页才真停。
     */
    private int pollMissCount = 0;
    private static final int POLL_MAX_MISS = 3;
    /** 上一次做 OCR 时的 a11y 文本，用于同一屏去重（避免反复 hide/show 闪屏） */
    private volatile String lastOcrA11yText = "";
    /** 上一次成功作答的图片 URL；用于发送前拦截同一张图的重复请求 */
    private volatile String lastImageUrl = "";
    /**
     * lastImageUrl 的作答时刻。
     *
     * 原来判据是 url 相同 + lastScreenHash 非空，但 lastScreenHash 由
     * handleText / handleWithOcr 也会写，来源不同 —— 文本题答过之后
     * lastScreenHash 非空，切到图片题时即使 URL 是新的也可能被误挡。
     * 改成只认自己的时间戳，10 秒内的同 URL 才算重复。
     */
    private volatile long lastImageUrlAt = 0;
    /** 同一张图多少毫秒内允许跳过（超过就允许重试，防误锁） */
    private static final long IMAGE_URL_TTL_MS = 10000;

    private AnswerOverlay overlay;
    /** 静态引用，供 Main 配置页在 onResume 时直接撤掉叠层 */
    private static volatile AnswerOverlay sOverlay;
    /** 静态引用，供 Main 调 disableSelf() 真正注销无障碍 */
    private static volatile ReaderService sInstance;

    /**
     * 无障碍服务当前是否真的被系统绑定。
     *
     * 和 ToggleStore 的 flag 是两件独立的事：
     *   flag      = 用户「想」让浮层显示
     *   sRunning  = 服务真的在跑，浮层真的能创建
     *
     * 2026-11-27 踩到两者不一致：无障碍注册被别的 App 挤掉
     * （enabled_accessibility_services 里只剩一个健身 App），ReaderService
     * 没绑定、浮层没创建，但 Main 页照样显示「叠层：显示 / 弹窗已打开」——
     * 用户看到的是彻底的谎话。
     *
     * 用 onServiceConnected / onUnbind / onDestroy 维护，比读 Settings.Secure
     * 准：后者只表示"注册过"，不代表这次真的绑上了。
     */
    private static volatile boolean sRunning = false;

    /** 供 Main 页查询：服务是否真的在跑 */
    public static boolean isServiceRunning() { return sRunning; }

    /** 配置页用：立即撤掉已挂载的叠层（叠层层级高于普通 Activity，会盖住自己的 UI） */
    public static void hideOverlayNow() {
        AnswerOverlay o = sOverlay;
        if (o != null) o.hide();
    }

    /**
     * 配置页用：离开配置页时把叠层恢复回来。
     *
     * review 2026-11-30（C13）：onResume 里 hideOverlayNow() 把窗口从
     * WindowManager 摘掉了，Bus 的 suppress 标志只拦「新的 show」，
     * 不会把已撤掉的窗口变回来 —— 打开配置页看一眼再返回，浮层就消失了。
     *
     * 只在开关开着时恢复：总开关关着时浮层本来就不该显示。
     */
    public static void restoreOverlayNow() {
        AnswerOverlay o = sOverlay;
        if (o == null) return;
        if (!ToggleStore.appOn() || !ToggleStore.overlayOn()) return;
        o.show();
    }

    /**
     * 主动识别当前屏一次（Vol- 长按 2s 触发）。
     *
     * 和自动扫描的区别：
     *   · 不看 isExamPage() —— 这是「非学习通场景」的唯一入口，
     *     别的 App 没有 交卷/下一题 这些文案，判据必然不过
     *   · 不看 looksLikeQuestion() —— 用户已经明确说了「这一屏是题」，
     *     程序不需要再猜。猜错会让功能在陌生 App 上完全不可用
     *   · 不启动轮询 —— 只读这一次，松手后就结束，不会在别的界面乱识别
     *   · 强制带上 force 标记，让服务端也跳过闸门
     */
    public static void forceScanNow() {
        forceScanNow(false);
    }

    /**
     * @param fast true = 快速识别（Vol+ ×2），要求服务端用浅思考档
     */
    public static void forceScanNow(boolean fast) {
        forceScanNow(fast, null);
    }

    /**
     * @param fast   true = 快速识别，要求服务端用浅思考档
     * @param vision 视觉模式：null = 用服务端配置；"first" = 视觉优先；
     *               "only" = 只走视觉。整屏截图交给视觉模型，跳过 OCR + 几何恢复。
     */
    public static void forceScanNow(boolean fast, String vision) {
        ReaderService s = sInstance;
        if (s == null) {
            android.util.Log.w("ReaderService", "forceScan: service not connected");
            return;
        }
        s.doForceScan(fast, vision);
    }

    private void doForceScan(boolean fast, String vision) {
        // 总开关关着就什么都不做。
        //
        // review 2026-11-30（C11）：Xposed 侧原来只看 overlay 不看 app，
        // Vol+ 在「应用已暂停」状态下仍会发广播，这里也不检查 appOn()，
        // 结果是截图和上传继续发生，而 UI 上写着「应用已暂停」。
        // Xposed 侧已补 isAppOn()，这里再加一道 —— 双保险，
        // 因为广播也可能来自 ToggleReceiver 的 which=scan。
        if (!ToggleStore.appOn()) {
            Log.d(TAG, "force scan ignored: app off");
            Bus.publishStatus("应用已暂停（Vol-×3 恢复）", "off");
            return;
        }
        // 用户主动按的，不受冷却限制，但也要避开正在飞的请求
        if (inFlight.get() && System.currentTimeMillis() - inFlightSince < IN_FLIGHT_TIMEOUT_MS) {
            // 不丢弃：记下 deferredScan，让当前请求结束后补跑一次。
            // 原来这里直接 return，用户按了没反应，浮层停在「正在作答中」。
            deferredScan = true;
            Bus.publishStatus("正在作答中，稍后自动补扫", "busy");
            return;
        }
        // 超时或残留状态，强制放行。
        // token 也要清零 —— 否则老线程的 finally 里 releaseInFlight(老 token)
        // 会认为锁还是自己的，把新请求的锁误清掉（review 2026-11-30 C6）。
        inFlightToken.set(0);
        inFlight.set(false); inFlightSince = 0;
        forceNext = true;
        fastNext = fast;
        visionNext = vision;
        String busyText = vision != null ? "视觉识别中…（较慢）"
                : (fast ? "快速识别中…" : "正在识别当前页面…");
        Bus.publishStatus(busyText, "busy");
        // 走和自动扫描同一条链路，只是带上 force 标记
        scanGen.incrementAndGet();
        if (pending != null) { h.removeCallbacks(pending); pending = null; }
        attempt(0);

        // 兜底：attempt(0) 里若因 inFlight 被别的线程抢先而走 deferredScan 分支，
        // forceNext 会留在 true 但没有任何请求在跑，浮层就永久停在
        // 「正在识别当前页面…」。1.5s 后检查一次，还在就补扫。
        final int gen = scanGen.get();
        h.postDelayed(new Runnable() { public void run() {
            if (gen != scanGen.get()) return;    // 期间又有新的扫描，交给它
            if (!forceNext) return;              // 已被消费，正常路径
            Log.d(TAG, "force scan not consumed, retry");
            attempt(0);
        } }, 1500);
    }

    /** 下一次上送是否强制（跳过服务端闸门）。用完即清。 */
    private volatile boolean forceNext = false;

    /**
     * 下一次上送是否走快速档（浅思考）。用完即清。
     *
     * 为什么是一次性标志而不是全局开关：
     *   思考深度是「这一次请求」的属性。做成全局开关的话，用户想快一次就得
     *   进配置页打开、答完再关掉 —— 考试途中来回切页面，体验比慢更糟。
     *   一次性标志跟着手势走：Vol+ ×2 这一下快，下次正常按 Vol- 就恢复默认。
     */
    private volatile boolean fastNext = false;

    /**
     * 下一次上送是否走视觉模式（"first" / "only"）。用完即清。
     *
     * 和 fastNext 一样是一次性标志：视觉慢（3~15s vs 1.6~5.7s），
     * 但准确率高（OCR 会把「第十五个五年」读成「第十五人五年」、
     * 把「劳动收入」读成「劳动」）。做成一次性按钮，让用户按需选。
     */
    private volatile String visionNext = null;

    /**
     * 强制标记的线程级传递。
     *
     * handleText / handleWithImageUrl / handleWithOcr 各自在新线程里调 askPC，
     * 而自动扫描的请求可能同时在飞。用成员变量会让两条请求互相串味
     * （自动扫描被误标成 force，或主动识别丢了 force）。
     * ThreadLocal 只影响当前请求线程，天然隔离。
     */
    private static final ThreadLocal<Boolean> FORCE_TLS = new ThreadLocal<Boolean>();

    /**
     * 本次上送是否要求服务端走快速档（浅思考）。
     *
     * 和 FORCE_TLS 一样用 ThreadLocal：handleText / handleWithOcr 各在自己线程里
     * 调 askPC，成员变量会被并发的自动扫描串味 —— 用户按 Vol+×2 想快一次，
     * 结果把正在跑的自动扫描也改成了快档。
     */
    private static final ThreadLocal<Boolean> FAST_TLS = new ThreadLocal<Boolean>();

    /**
     * 视觉模式的 ThreadLocal，同 FAST_TLS 的理由。
     * 值："first" / "only"，null = 不指定（用服务端配置）。
     */
    private static final ThreadLocal<String> VISION_TLS = new ThreadLocal<String>();

    /**
     * 配置页用：真正注销无障碍服务。
     *
     * 不能用 Settings.Secure.putString 改 ENABLED_ACCESSIBILITY_SERVICES——
     * 那是 WRITE_SECURE_SETTINGS 权限，普通应用写会静默失败（实测进程退了、
     * 注册还在，系统随时会把服务拉回来）。
     * AccessibilityService.disableSelf() 是服务自己的 API，不需要任何权限。
     */
    public static void disableSelfNow() {
        ReaderService s = sInstance;
        if (s == null) return;
        try {
            s.disableSelf();
        } catch (Throwable t) {
            android.util.Log.w("ReaderService", "disableSelf: " + t);
        }
    }
    private Bus.Listener busListener;

    @Override public void onServiceConnected() {
        super.onServiceConnected();
        Log.d(TAG, "connected");
        sRunning = true;

        // 必须显式声明接收按键事件：a11y_config XML 里写 flagRequestFilterKeyEvents
        // 在部分 aapt2 版本上编不进去（实测 capabilities 仍为 1），代码里再补一刀。
        android.accessibilityservice.AccessibilityServiceInfo info = getServiceInfo();
        if (info != null) {
            info.flags |= android.accessibilityservice.AccessibilityServiceInfo.FLAG_REQUEST_FILTER_KEY_EVENTS;
            setServiceInfo(info);
            Log.d(TAG, "key filter flags=" + info.flags);
        }

        ToggleStore.init(this);
        ConfigStore.init(this);

        // review 2026-11-30（C14）：重连时不能再 new 一套。
        //
        // onServiceConnected 在这些场景会被再次调用：a11y 服务被系统解绑后
        // 重新绑定、配置变更导致服务重建、用户在设置里关掉再打开。
        // 原来每次都 new AnswerOverlay + new Bus.Listener：
        //   · 旧 overlay 的窗口还挂在 WindowManager 上 → 两个浮层叠在一起，
        //     文字重影，且旧窗口的 View 引用泄漏
        //   · Bus.setListener 只是覆盖引用，但旧 listener 仍被 Bus 内部持有
        //     （如果实现是 add 而非 set）→ 一次 status 更新画两遍
        // 先把旧的全清掉再建新的。
        if (busListener != null) {
            Bus.removeListener(busListener);
            busListener = null;
        }
        if (overlay != null) {
            try { overlay.hide(); } catch (Throwable ignore) { }
            overlay = null;
            sOverlay = null;
        }
        h.removeCallbacksAndMessages(null);
        pending = null;
        pollRunning = false;
        pollTick = null;
        inFlightToken.set(0);
        inFlight.set(false);
        inFlightSince = 0;

        overlay = new AnswerOverlay(this);
        sOverlay = overlay;
        sInstance = this;
        busListener = new Bus.Listener() {
            public void onUpdate(Bus.Msg m) {
                // 浮层开关关着时只更新 Bus（配置页还能看），不画浮层
                if (overlay != null && ToggleStore.overlayOn() && ToggleStore.appOn()) overlay.render(m);
            }
            public void onStatus(String text, String kind) {
                // 开关切换（来自音量键/Xposed 广播）时同步浮层显隐
                if ("toggle".equals(kind) && overlay != null) {
                    if (ToggleStore.appOn() && ToggleStore.overlayOn()) overlay.show();
                    else overlay.hide();
                }
                if (overlay != null && ToggleStore.overlayOn() && ToggleStore.appOn()) overlay.status(text, kind);
                // status 走的是 overlay.status()，不打 OVERLAY[ 那条日志，
                // 排查「浮层到底显示了什么」时需要单独一条。
                Log.i(TAG, "STATUS[" + kind + "] " + text);
            }
        };
        Bus.setListener(busListener);
        if (ToggleStore.appOn() && ToggleStore.overlayOn()) overlay.show();
        Bus.publishStatus("a11y 已连接 · 点「识别」或按音量加 · Vol-×2 弹窗 / Vol-×3 总开关", "ready");
    }

    @Override public void onAccessibilityEvent(AccessibilityEvent e) {
        if (e == null) return;
        // 总开关关着时，整条读题链路停摆
        if (!ToggleStore.appOn()) return;
        int t = e.getEventType();
        if (t != AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED
                && t != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED
                && t != AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED) return;
        scheduleScan();
        // 考试页启动周期兜底扫描：图片题换页不产生任何 a11y 文本变化事件，
        // 只靠事件驱动会彻底静默（实测从简答题翻到图片题，日志一条都没有）。
        if (!pollRunning && isExamPage(readAllWindows())) startPoll();
    }

    /**
     * 音量键双击开关（a11y 兜底路径；HyperOS 上音量键被 system_server 消费，
     * 实际生效的是 Xposed 模块 VolKeyModule，这里只在能收到键的 ROM 上兜底）。
     *   Vol- 双击 → 切浮层显隐（读题/作答继续）
     * Vol+ 不参与手势，完全放行。
     * 单击不拦截，正常调音量；双击窗口 500ms，触发后静默 600ms。
     */
    @Override public boolean onKeyEvent(android.view.KeyEvent e) {
        if (e == null) return false;
        int code = e.getKeyCode();
        // Vol+ 不接管：浮层显隐统一由 Vol- 双击负责
        if (code != android.view.KeyEvent.KEYCODE_VOLUME_DOWN) return false;
        // 只认按下，忽略抬起/长按重复
        if (e.getAction() != android.view.KeyEvent.ACTION_DOWN || e.getRepeatCount() > 0) return false;

        long now = System.currentTimeMillis();

        // ① 同一物理按键去重（部分 ROM 对一次按下派发多条事件）
        if (code == lastKeyCode && now - lastKeyAt < KEY_DEDUP_MS) return false;
        lastKeyCode = code;
        lastKeyAt = now;

        // ② 冷却
        if (now - lastToggleDownAt < TAP_COOLDOWN_MS) return false;

        boolean isDouble = now - lastVolDownDownAt <= DOUBLE_TAP_MS;
        lastVolDownDownAt = now;
        if (!isDouble) return false;

        lastToggleDownAt = now;
        boolean on = ToggleStore.toggleOverlay();
        if (overlay != null) {
            if (on && ToggleStore.appOn()) overlay.show(); else overlay.hide();
        }
        Bus.publishStatus("弹窗已" + (on ? "打开" : "关闭") + "（双击 Vol- 切换）", "toggle");
        Log.d(TAG, "KEY toggle overlay=" + on);
        // 返回 false：不吞键，音量照常变化（避免"按键坏了"的错觉）
        return false;
    }

    /** 上次真正启动扫描链的时刻，用于抑制高频 windowContentChanged 导致的链互相取代 */
    private volatile long lastScanStartAt = 0;
    /**
     * 两次扫描链启动的最小间隔。
     *
     * 为什么需要：scheduleScan 每次都 ++scanGen，正在跑的重试链下一跳发现
     * 代数变了就自杀。如果 windowContentChanged 持续高频触发（页面里有动画、
     * 倒计时每秒刷新），每条链都活不到 attempt#2 就被下一代取代 ——
     * 表现为「一直读不到完整内容」，日志里 attempt#1 反复出现但没有 #2/#3。
     * 500ms 内只允许启动一条链，多余的事件直接忽略（内容没变，重扫也没用）。
     */
    private static final long SCAN_MIN_INTERVAL_MS = 500;

    private void scheduleScan() {
        long now = System.currentTimeMillis();
        if (now - lastScanStartAt < SCAN_MIN_INTERVAL_MS) {
            Log.d(TAG, "scheduleScan throttled (" + (now - lastScanStartAt) + "ms)");
            // 被节流吞掉的这次调用不能就这么算了。
            //
            // review 2026-11-30（C5）：flushDeferredScan 先清 deferredScan
            // 再调 scheduleScan，如果这里直接 return，补扫就永久丢失。
            // 题库缓存命中（300ms 返回）时翻页正好落在这个窗口里，
            // 而图片题翻页不产生任何 a11y 事件 → 彻底静默，必须手动切页。
            //
            // 重新挂上标志，并精确补排一次到节流窗口之后。
            deferredScan = true;
            if (pending == null) {
                long wait = SCAN_MIN_INTERVAL_MS - (now - lastScanStartAt) + 20;
                pending = new Runnable() { public void run() { pending = null; scan(); } };
                h.postDelayed(pending, Math.max(50, wait));
            }
            return;
        }
        lastScanStartAt = now;
        if (pending != null) h.removeCallbacks(pending);
        // 作废正在跑的重试链（它内部的下一跳靠 scanGen 自杀）
        scanGen.incrementAndGet();
        pending = new Runnable() { public void run() { pending = null; scan(); } };
        h.postDelayed(pending, DEBOUNCE_MS);
    }

    private final java.util.concurrent.atomic.AtomicInteger inFlightToken =
            new java.util.concurrent.atomic.AtomicInteger(0);

    /**
     * 原子地获取「请求进行中」锁。
     *
     * review 2026-11-30（C7）：四个入口（handleText / handleWithImageUrl /
     * handleWithOcr / attempt）各自 `if (inFlight) return;` 然后
     * `inFlight = true;` —— check 和 set 之间不是原子的，两条链可以同时通过检查。
     * 后果：两个请求并发 → 各自写 lastScreenHash / lastImageUrl，去重判断互相踩；
     * 两个 OCR 线程同时对同一张临时图 hide/screencap/delete → 截屏失败或读到半张图。
     *
     * 用 AtomicBoolean.compareAndSet 把「检查+置位」合成一步，
     * 并返回本次请求的代号，供 finally 里 releaseInFlight(token) 用。
     *
     * @return 代号（>0）拿到锁，可以发起请求；0 表示已有请求在飞
     */
    private int tryAcquireInFlight() {
        if (inFlight.get()) return 0;
        if (!inFlight.compareAndSet(false, true)) return 0;
        int token = inFlightToken.incrementAndGet();
        if (token == 0) token = inFlightToken.incrementAndGet();   // 跳过 0（0 = 无锁）
        inFlightSince = System.currentTimeMillis();
        return token;
    }

    private void scan() {
        if (reclaimStuckInFlight()) {
            // 卡住的请求已被清理，继续往下走
        } else if (inFlight.get()) {
            // 关键：不能静默丢帧。
            // 模型响应慢（实测 qoder 3.5~5s）时 inFlight 长时间为 true，
            // 用户在这期间翻到下一题，scheduleScan 排的那一跳到这里就被 return 掉，
            // 而请求结束后没有任何机制重扫 —— 下一题永远读不到。
            // 图片题尤其明显：翻页后 a11y 事件只来一次，丢了就彻底静默。
            // 所以挂一个补偿扫描，等请求结束后再跑一次。
            Log.d(TAG, "scan deferred: request in flight");
            deferredScan = true;
            return;
        }
        attempt(0);
    }

    /**
     * 检测并清理「卡死的 inFlight」。
     *
     * @return true 表示刚刚清理了一个超时的 inFlight
     *
     * 场景：handle* 里的请求线程抛了 Error（OOM / StackOverflow），
     * finally 不执行 → inFlight 永久 true → 之后所有扫描全部静默。
     * 用户看到的现象是「翻页后浮层再也不更新」，只能杀进程恢复。
     */
    private boolean reclaimStuckInFlight() {
        if (!inFlight.get()) return false;
        long age = System.currentTimeMillis() - inFlightSince;
        if (age < IN_FLIGHT_TIMEOUT_MS) return false;
        // 记下被清理的代号。老线程的 finally 里会调 releaseInFlight(token)，
        // token 对不上就不会误清掉新请求的锁（review 2026-11-30 C6）。
        int stale = inFlightToken.get();
        Log.w(TAG, "inFlight stuck for " + age + "ms, force reclaim token=" + stale);
        // CAS：只有 token 没变（没有新请求抢先）才清
        if (!inFlightToken.compareAndSet(stale, 0)) {
            Log.w(TAG, "reclaim skipped: token already advanced");
            return false;
        }
        inFlight.set(false);
        inFlightSince = 0;
        Bus.publishStatus("上次请求超时，已恢复", "off");
        return true;
    }

    /**
     * 释放「请求进行中」锁。
     *
     * review 2026-11-30（C6）：原来 finally 里直接 `inFlight = false`，
     * 但 reclaimStuckInFlight 超时强制复位后，老线程还在跑 —— 它的 finally
     * 会把**新请求**的锁清掉，导致第三个请求并发进来。
     * 而视觉读超时（90s）和 IN_FLIGHT_TIMEOUT_MS（90s）完全相等，
     * 加上截图前 2s+ 等待，正常慢请求必然先触发 reclaim。
     *
     * 加代号：只有 token 匹配才释放。
     */
    private void releaseInFlight(int token) {
        if (inFlightToken.compareAndSet(token, 0)) {
            inFlight.set(false);
            inFlightSince = 0;
        } else {
            Log.w(TAG, "release skipped: token " + token + " != current "
                    + inFlightToken.get() + " (already reclaimed)");
        }
    }

    /** 请求结束后调用：如果有被推迟的扫描，补跑一次 */
    private void flushDeferredScan() {
        if (!deferredScan) return;
        deferredScan = false;
        Log.d(TAG, "flush deferred scan");
        scheduleScan();
    }

    /**
     * 周期性兜底扫描。
     *
     * 为什么必须有：图片题的题干是张 <img>，翻页时 DOM 里**没有任何文本节点
     * 发生变化**，a11y 的 TYPE_WINDOW_CONTENT_CHANGED 根本不触发。
     * 实测：从第 5 题（简答）点「下一题」到第 6 题（图片题）后，
     * AnsReader 一条日志都没有 —— 扫描器压根没被唤醒，OCR 链路自然也没机会跑。
     * 学习通的真实图片题同样如此。
     *
     * 只在考试页轮询（靠 EXAM_CHROME 判据），非答题页不烧 CPU 也不截屏。
     */
    private void startPoll() {
        if (pollRunning) return;
        pollRunning = true;
        pollMissCount = 0;
        pollTick = new Runnable() { public void run() {
            if (!pollRunning) return;
            if (!ToggleStore.appOn()) { stopPoll(); return; }
            // 只在最近一次读到的是答题页时才继续轮询
            String t = readAllWindows();
            if (isExamPage(t)) {
                pollMissCount = 0;
                Log.d(TAG, "poll tick (exam page, chars=" + t.length() + ")");
                scan();
            } else {
                // 翻页瞬间 a11y 树是过渡态，交卷/下一题 这些按钮可能暂时消失。
                // 原代码一读到 false 就 stopPoll() 且不重排，之后再也不轮询 ——
                // 用户必须手动切走再切回才能恢复。给几次宽限再停。
                pollMissCount++;
                Log.d(TAG, "poll miss " + pollMissCount + "/" + POLL_MAX_MISS
                        + " (not an exam page, chars=" + t.length() + ")");
                if (pollMissCount >= POLL_MAX_MISS) {
                    Log.d(TAG, "poll stop: " + POLL_MAX_MISS + " consecutive misses");
                    stopPoll();
                    return;
                }
            }
            h.postDelayed(pollTick, POLL_MS);
        } };
        h.postDelayed(pollTick, POLL_MS);
    }

    private void stopPoll() {
        pollRunning = false;
        pollMissCount = 0;
        if (pollTick != null) { h.removeCallbacks(pollTick); pollTick = null; }
    }

    /**
     * 带判据的多次重试读题。
     *
     * 为什么必须重试：WebView 的虚拟节点树不是随窗口一起出现的。
     * `am start` 之后立刻读，只能拿到 Activity 的原生视图（标题栏、按钮），
     * 需要等 WebView 完成首帧布局 + 无障碍节点构建，内容才挂上去。
     * 判据用「有选项标记或题干特征」，而不是简单的长度阈值 —— 长度 6
     * 用标题栏就能满足，会导致读到空壳就去问模型。
     *
     * 为什么带 gen：scheduleScan 只能取消**还没跑**的 pending Runnable，
     * 已经跑起来的那条重试链（内部 h.postDelayed 排的下一跳）取消不掉。
     * 登录页的 windowContentChanged 一秒来好几次，于是多条链同时跑，
     * 日志里出现 attempt#3/#5/#1 乱序交错，也浪费 CPU。
     * 每开一条新链就 ++scanGen，旧链的下一跳发现代数变了直接退出。
     */
    private void attempt(final int n) {
        attempt(n, scanGen.get());
    }

    private void attempt(final int n, final int gen) {
        if (gen != scanGen.get()) return;    // 这条链已被更新的扫描取代
        if (inFlight.get()) { deferredScan = true; return; }
        String text = readAllWindows();

        // ── 主动识别：用户按了，就截图交给模型，不做任何判断 ──────────
        //
        // air 2026-11-30 明确要求：「所有题目直接截图交给模型不就完了吗，
        // 为什么还要去识别问题，搞各种奇怪的判定，我都主动点击读题了，
        // 还需要机器来确认是否有题吗」
        //
        // 对。之前的实现一直在猜「这一屏有没有题」：
        //   countHan >= 6？有没有 ≥2 个选项？像不像题目？isExamPage？
        // 每个判据都踩过坑，而且每次修一个就踩坏另一个：
        //   · 「(2分) 答案保存成功」汉字 7 个 → 判成有内容 → 模型把提示语当题答
        //   · 「(2分)」汉字 2 个 → 判成没内容 → 走截图，反而对了
        //   · 滚动页 a11y 只有标记 → 各种误判
        //
        // 根本问题是**这些判断本来就不该存在**。用户主动按了按钮，
        // 就是明确说「读这一屏」—— 机器没有任何信息能比这个更权威。
        // 而且截图里本来就包含 a11y 能读到的全部文字，走文本路径没有任何优势，
        // 只是省几十 KB 上传 —— 换来一堆误判，完全不值。
        //
        // 所以：force 路径一律截图 → 视觉模型看整屏 → 它自己找题、自己判断
        // 有没有题。判错是模型的事，它比这些正则准得多。
        if (forceNext) {
            forceNext = false;
            final boolean fast = fastNext;
            fastNext = false;
            final String vision = visionNext;
            visionNext = null;
            Log.d(TAG, "FORCE scan: 直接截图交给模型（不做任何判定）chars=" + text.length()
                    + " fast=" + fast + " vision=" + vision);
            handleWithOcr(text, true, fast, vision);
            return;
        }

        boolean usable = looksLikeQuestion(text);
        // 图片题：页面上有选项和题型，但题干一个字都没有。
        // a11y 只能读到选项 —— 题干是张图，文字全在像素里。
        // 这种页面 looksLikeQuestion 返回 true（选项≥2），于是永远走不到
        // OCR 兜底，模型只能靠选项硬猜（实测第 6 题「IP 在哪一层」靠
        // A.传输层/B.网络层/C.数据链路层/D.物理层 猜出 B，答案对但纯属运气）。
        boolean imageStem = usable && isImageQuestion();

        // 只在内容变化时打日志：WebView 滚动/倒计时会每秒刷几十条，日志会淹掉证据
        if (!text.equals(lastLoggedText)) {
            lastLoggedText = text;
            Log.d(TAG, "attempt#" + n + " windows=" + windowCount()
                    + " chars=" + text.length() + " usable=" + usable
                    + (imageStem ? " imageStem=true" : ""));
        }

        if (!usable && n < MAX_ATTEMPTS) {
            h.postDelayed(new Runnable() { public void run() { attempt(n + 1, gen); } },
                    RETRY_STEP_MS);
            return;
        }
        if (!usable) {
            Log.d(TAG, "give up after " + n + " attempts, last="
                    + text.replace('\n', '|'));
            // 图片题兜底：a11y 读不到文字 → root screencap → PC OCR
            // 但必须先过页面闸门：登录页/首页/toast 也会走到这里，
            // 不过闸就会把整屏截图上送模型，烧额度还糊一屏废话。
            if (ToggleStore.appOn() && isExamPage(text)) {
                handleWithOcr(text, false, false, null);
            } else {
                Log.d(TAG, "OCR fallback skipped: not a question page");
                Bus.publishStatus("未识别到内容（当前页面没有题目）", "off");
            }
            return;
        }
        // 有选项但没题干 → 图片题，走 OCR 而不是让模型猜选项
        if (imageStem && ToggleStore.appOn()) {
            Log.d(TAG, "image question: options without stem, use OCR");
            // URL 优先：a11y 的 Image 节点 extras 里有 targetUrl，能直接拿图，
            // 比截屏 OCR 精确（没有状态栏噪声、没有缩放失真）。
            String imgUrl = firstImageUrl();
            if (!imgUrl.isEmpty()) {
                Log.d(TAG, "image url found: " + (imgUrl.length() > 80 ? imgUrl.substring(0, 80) + "…" : imgUrl));
                handleWithImageUrl(text, imgUrl, false, false, null);
                return;
            }
            Log.d(TAG, "no image url in a11y tree, fallback to screenshot OCR");
            // 诊断开关：排查真学习通拿不到 targetUrl 时打开，看 a11y 树里到底有什么。
            // 默认关闭——整棵树 dump 有几十行，每道图片题都打会把日志淹掉。
            if (ToggleStore.treeDumpOn()) {
                try {
                    Log.d(TAG, "TREE-DUMP-BEGIN\n" + TreeDump.dump(this) + "TREE-DUMP-END");
                } catch (Throwable t) {
                    Log.w(TAG, "tree dump failed: " + t);
                }
            }
            handleWithOcr(text, false, false, null);
            return;
        }
        handleText(text, false, false, null);
    }

    /**
     * 当前屏是不是「有选项但题干是图片」。
     *
     * 判据：readStructured() 抽出的 stem 为空，但选项 ≥2 且有题型标签。
     * 为什么不能只看「stem 为空」：作业页/答题卡页也可能只有选项没题干，
     * 那种页面没有题型标签，不该截屏。三个条件同时成立才认定图片题。
     */
    private boolean isImageQuestion() {
        // 保留这个无参重载给外部调用；主路径用 isImageQuestion(struct) 复用已抽好的 JSON，
        // 避免每轮扫描把整棵 a11y 树走两遍（readStructured 本身不便宜）。
        return isImageQuestion(readStructured());
    }

    /**
     * 数 structured JSON 里的选项个数。
     *
     * 用来判「a11y 文本里到底有没有题目结构」—— 客观题一定有选项，
     * 没选项就说明这一屏要么是图片题、要么只暴露了「(2分)」这类标记。
     * 比数汉字可靠：提示语（「答案保存成功」）汉字不少但没有选项。
     */
    private static int countOptions(String structured) {
        if (structured == null || structured.isEmpty()) return 0;
        try {
            org.json.JSONObject j = new org.json.JSONObject(structured);
            org.json.JSONArray arr = j.optJSONArray("options");
            return arr == null ? 0 : arr.length();
        } catch (Throwable t) {
            return 0;
        }
    }

    /** 复用已抽好的 structured JSON 判断，省掉一次全树遍历 */
    private boolean isImageQuestion(String structured) {
        try {
            if (structured == null || structured.isEmpty()) return false;
            org.json.JSONObject j = new org.json.JSONObject(structured);
            String stem = j.optString("stem", "").trim();
            org.json.JSONArray arr = j.optJSONArray("options");
            int opts = arr == null ? 0 : arr.length();
            String typeLabel = j.optString("typeLabel", "").trim();
            return stem.isEmpty() && opts >= 2 && !typeLabel.isEmpty();
        } catch (Throwable t) {
            return false;
        }
    }

    /**
     * 当前屏是不是答题页。
     *
     * 判据：出现考试页专属的界面元素（交卷/答题卡/上一题/下一题/剩余时间/共N题）。
     * 这些文案只在考试/作业答题页出现，登录页、首页、课程列表、消息页都没有。
     *
     * 为什么 OCR 兜底必须过这道闸：a11y 会把前台应用的任意页面都读进来。
     * 实测学习通登录页清洗后只剩「我已阅读并同意学习通《隐私政策》和《用户协议》」，
     * looksLikeQuestion 正确地判了 false，但 OCR 兜底没再校验，直接把 210KB
     * 截屏送进模型，模型回了一段"该内容并非课程题目"糊到叠层上 —— 白烧一次调用。
     * 同理「跳过1s」这类 toast 也会触发。
     */
    private static boolean isExamPage(String t) {
        if (t == null || t.isEmpty()) return false;
        return EXAM_CHROME.matcher(t).find();
    }

    /**
     * 数汉字个数（只数 CJK 统一表意文字）。
     *
     * 为什么不用 length()：滚动式考试页只暴露「单选题(2分)」这种标记，
     * 字符数 6 够门槛但汉字只有 3 个（单选题），不是题目。
     * 用汉字数才能区分「有标记」和「有题目」。
     */
    private static int countHan(String t) {
        if (t == null || t.isEmpty()) return 0;
        int n = 0;
        for (int i = 0; i < t.length(); i++) {
            char c = t.charAt(i);
            if (c >= 0x4E00 && c <= 0x9FFF) n++;
        }
        return n;
    }

    /** 够不够像一道题：出现选项字母标记，或出现分值/空号/题号特征 */
    private static boolean looksLikeQuestion(String t) {
        if (t == null) return false;
        if (t.length() < 12) return false;
        // A. / A、 / A) / (A) 这类选项标记
        if (java.util.regex.Pattern.compile("(?m)^\\s*[\\(（]?[A-J][\\.、\\)）]\\s*\\S")
                .matcher(t).find()) return true;
        // 分值 "（2分）" / "2分"、填空 ____、题号 "第1题"
        //
        // 但分值单独不算数：「(2分) 答案保存成功」也命中这个正则。
        // 剥掉分值/题型标记后必须有实质内容，否则这屏只有标记没有题。
        // 2026-11-30 踩到：滚动式考试页答完一题弹提示，被当题目送去模型。
        if (java.util.regex.Pattern.compile("[(（]\\s*\\d+(\\.\\d+)?\\s*分\\s*[)）]")
                .matcher(t).find()) {
            String bare = t.replaceAll("[(（]\\s*\\d+(\\.\\d+)?\\s*分\\s*[)）]", " ")
                    .replaceAll("单选题|多选题|判断题|填空题|简答题|不定项", " ")
                    .replaceAll("[\\s\\p{Punct}]", "");
            return bare.length() >= MIN_HAN_LEN;
        }
        if (t.contains("____") || t.contains("（ ）")) return true;
        return false;
    }

    private int windowCount() {
        try {
            int n = 0;
            for (android.view.accessibility.AccessibilityWindowInfo w : getWindows()) {
                if (w != null && w.getType() == android.view.accessibility
                        .AccessibilityWindowInfo.TYPE_APPLICATION) n++;
            }
            return n;
        } catch (Throwable t) { return -1; }
    }

    /**
     * 把叠层窗口自己的无障碍节点树读回来。
     *
     * 这是独立于 screencap 的证据通道：SKIP_SCREENSHOT 让像素级抓取看不到叠层，
     * uiautomator dump 又不含 TYPE_ACCESSIBILITY_OVERLAY 窗口，只有无障碍服务
     * 自己能同时看到「窗口存在」和「节点里的文字」。
     *
     * 同时验证一个关键约束：叠层必须是 NOT_FOCUSABLE 且不属于当前活动窗口，
     * 否则会干扰 ReaderService 读考试页。
     */
    private String dumpOwnOverlayWindow() {
        try {
            StringBuilder sb = new StringBuilder();
            for (android.view.accessibility.AccessibilityWindowInfo w : getWindows()) {
                if (w == null || w.getType() != 2032) continue; // TYPE_ACCESSIBILITY_OVERLAY
                android.graphics.Rect r = new android.graphics.Rect();
                w.getBoundsInScreen(r);
                sb.append("win{id=").append(w.getId())
                  .append(" layer=").append(w.getLayer())
                  .append(" active=").append(w.isActive())
                  .append(" focused=").append(w.isFocused())
                  .append(" bounds=").append(r.toShortString()).append('}');
                AccessibilityNodeInfo root = w.getRoot();
                if (root != null) {
                    StringBuilder t = new StringBuilder();
                    collectOverlayText(root, t, 0);
                    sb.append(" text=[").append(t.toString().replace('\n', '/')).append(']');
                } else {
                    sb.append(" text=<root null>");
                }
            }
            return sb.length() == 0 ? "no 2032 window" : sb.toString();
        } catch (Throwable t) {
            return "dump failed: " + t;
        }
    }

    private void collectOverlayText(AccessibilityNodeInfo n, StringBuilder sb, int d) {
        if (n == null || d > 20) return;
        CharSequence c = n.getText();
        if (c != null && c.length() > 0) {
            String s = c.toString().trim();
            if (!s.isEmpty()) sb.append(s).append('\n');
        }
        int cnt = Math.min(n.getChildCount(), 100);
        for (int i = 0; i < cnt; i++) collectOverlayText(n.getChild(i), sb, d + 1);
    }

    /** 合并所有应用窗口的文本，去重后按出现顺序拼接 */
    private String readAllWindows() {
        StringBuilder sb = new StringBuilder();
        java.util.LinkedHashSet<String> seen = new java.util.LinkedHashSet<>();

        try {
            for (android.view.accessibility.AccessibilityWindowInfo w : getWindows()) {
                if (w == null) continue;
                if (w.getType() != android.view.accessibility.AccessibilityWindowInfo
                        .TYPE_APPLICATION) continue;
                AccessibilityNodeInfo r = w.getRoot();
                if (r == null) continue;
                walk(r, sb, seen, 0);
            }
        } catch (Throwable t) {
            Log.w(TAG, "getWindows failed", t);
        }

        // 兜底：活动窗口根节点
        if (sb.length() < MIN_TEXT_LEN) {
            AccessibilityNodeInfo r = getRootInActiveWindow();
            if (r != null) walk(r, sb, seen, 0);
        }
        // 再兜底：焦点节点向上找根
        if (sb.length() < MIN_TEXT_LEN) {
            AccessibilityNodeInfo f = findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
            if (f == null) f = findFocus(AccessibilityNodeInfo.FOCUS_ACCESSIBILITY);
            AccessibilityNodeInfo r = f;
            while (r != null && r.getParent() != null) r = r.getParent();
            if (r != null) walk(r, sb, seen, 0);
        }
        return sb.toString().trim();
    }

    /**
     * 图片题兜底：root 截屏 → base64 → POST /answer{question,image}。
     * 只截一次（防抖由 scheduleScan 保证），OCR 在 PC 端做。
     */
    /**
     * 从当前窗口的 a11y 树里找题干图片的 URL。
     *
     * 实测（Android 17 / WebView）：<img> 对应的节点是 className=Image，
     * extras 里有 "AccessibilityNodeInfo.targetUrl" = 图片地址，
     * 还有 unclippedWidth/Height 给出原始尺寸。
     * 这跟网页端脚本读 DOM 的 img.src 是同一份信息，只是通道不同。
     *
     * 选哪一个：只取主窗口（type=1）里宽度最大的那个 —— 题干图通常占满一行，
     * 状态栏/图标类的 width 都很小，会被 ImageNodes 内部过滤掉。
     */
    private String firstImageUrl() {
        try {
            java.util.List<android.view.accessibility.AccessibilityWindowInfo> wins = getWindows();
            if (wins == null) return "";
            String best = "";
            int bestW = 0;
            for (android.view.accessibility.AccessibilityWindowInfo w : wins) {
                // 只看应用窗口，跳过状态栏(3)/输入法(2)/系统窗口
                if (w.getType() != android.view.accessibility.AccessibilityWindowInfo.TYPE_APPLICATION) continue;
                android.view.accessibility.AccessibilityNodeInfo root = null;
                try {
                    root = w.getRoot();
                    if (root == null) continue;
                    for (ImageNodes.Shot s : ImageNodes.collect(root)) {
                        if (s.url == null || s.url.isEmpty()) continue;
                        if (!s.url.startsWith("data:") && !s.url.startsWith("http")) continue;
                        if (s.width > bestW) { bestW = s.width; best = s.url; }
                    }
                } finally {
                    // getRoot 返回的节点由调用方回收；轮询每 2.5s 一次，不回收会累积
                    if (root != null) {
                        try { root.recycle(); } catch (Throwable ignored) { }
                    }
                }
            }
            return best;
        } catch (Throwable t) {
            Log.w(TAG, "firstImageUrl: " + t);
            return "";
        }
    }

    /**
     * 用图片 URL 解题（比截屏 OCR 精确）。
     *
     * 和 handleWithOcr 的区别：
     *   · 不截屏、不 hide 叠层 → 没有闪烁，没有状态栏噪声，没有缩放失真
     *   · data: URI 直接把原图交给服务端解码；http(s) 交给服务端下载
     *   · 服务端走同一条 imageStem 分支，OCR/解码结果接管题干
     */
    private void handleWithImageUrl(final String a11yText, final String url, final boolean force,
                                    final boolean fast, final String vision) {
        // 视觉模式要整屏截图（含题干+选项+版式），不是单张题目配图。
        // 配图 URL 交给视觉模型反而丢掉了题干和选项位置，所以转截图路径。
        if (vision != null && !vision.isEmpty()) {
            Log.d(TAG, "handleWithImageUrl: vision mode=" + vision + "，改走整屏截图");
            handleWithOcr(a11yText, force, fast, vision);
            return;
        }
        if (inFlight.get()) { deferredScan = true; return; }
        // 发送前就去重：同一张图（URL 相同）已经答过就别再发请求。
        // 不这么做的话，轮询每 2.5s 一跳都会把同一张图重发一遍，
        // 只有等服务端返回后才发现 stableKey 重复——实测 10 秒发了 5 次。
        //
        // force（用户长按主动识别）必须跳过这道去重：
        //   长按第二次时 URL 没变、lastScreenHash 非空 → 直接 return，
        //   浮层会永久停在「正在识别当前页面…」，看起来像卡死。
        //   用户已经明确要求「再读一次这一屏」，重复请求是他要的。
        //
        // 判据只用自己的 lastImageUrlAt，不借用 lastScreenHash ——
        // lastScreenHash 会被 handleText / handleWithOcr 写，来源不同，
        // 借它判断会让「文本题答完 → 切图片题」误挡。
        // 加 IMAGE_URL_TTL_MS 上限：超过 10 秒允许重试，避免真的误锁。
        if (!force && url.equals(lastImageUrl)
                && System.currentTimeMillis() - lastImageUrlAt < IMAGE_URL_TTL_MS) {
            Log.d(TAG, "image url skip: same url, answered "
                    + (System.currentTimeMillis() - lastImageUrlAt) + "ms ago");
            if (overlay != null && ToggleStore.overlayOn() && ToggleStore.appOn()) overlay.show();
            return;
        }
        // 原子获取：前面的 if (inFlight.get()) 检查和这里的置位之间有窗口，
        // 另一个线程可能抢先置位（review 2026-11-30 C7）。
        final int tk = tryAcquireInFlight();
        if (tk == 0) {
            Log.d(TAG, "busy at acquire, defer");
            deferredScan = true;
            return;
        }
        new Thread(new Runnable() { public void run() {
            try {
                FORCE_TLS.set(force);
                FAST_TLS.set(fast);
                VISION_TLS.set(vision);
                String struct = readStructured();
                // 直接把 URL 当 image 字段上送；服务端能识别 data:/http 前缀
                Answer a = askPC(a11yText == null ? "" : a11yText, url,
                        struct == null ? "" : struct);
                if (a == null) return;
                if ("none".equals(a.source)) {
                    Log.d(TAG, "image url: server says not a question, drop");
                    // 用服务端给的文案：force 时会说明具体原因
                    //（「这一屏没有文字，图片题需要 OCR 服务」等），
                    // 固定写"未识别到题目"会把有用信息吞掉。
                    Bus.publishStatus(a.text == null || a.text.isEmpty()
                            ? "未识别到内容" : a.text, "off");
                    return;
                }
                String dedupKey = a.stableKey.isEmpty() ? a.screenHash : a.stableKey;
                // force 时同样跳过：用户主动要的这一次，答案再一样也要重新画上去
                if (!force && !dedupKey.isEmpty() && dedupKey.equals(lastScreenHash)) {
                    Log.d(TAG, "image url skip same question " + dedupKey);
                    // 同 OCR 路径：去重时浮层必须回到正确状态（见下方注释）
                    if (overlay != null && ToggleStore.overlayOn() && ToggleStore.appOn()) {
                        overlay.show();
                    }
                    return;
                }
                lastScreenHash = dedupKey;
                lastImageUrl = url;
                lastImageUrlAt = System.currentTimeMillis();
                Log.d(TAG, "image-url answer src=" + a.source + " type=" + a.type + " => " + a.text);
                Bus.publishV2(a.stem, a.text, a.source, a.type, a.ms);
            } finally {
                releaseInFlight(tk);
                flushDeferredScan();
            }
        } }, "imgurl").start();
    }

    /**
     * root 可用性探测（只跑一次，结果缓存）。
     *
     * 为什么需要：截图链路全靠 `su -c screencap`。无 root 版没有 su，
     * 每次都白等 5 秒超时才失败（captureScreenBase64 里的 waitFor(5s)），
     * 用户按一下识别要等 5 秒才看到「截屏失败」。
     *
     * 探测方式：跑 `su -c id`，2 秒超时。不依赖 su 二进制路径，
     * Magisk / KernelSU / APatch 的 su 都在 PATH 里。
     */
    private static volatile Boolean sHasRoot = null;

    static boolean hasRoot() {
        Boolean c = sHasRoot;
        if (c != null) return c;
        boolean ok = false;
        Process p = null;
        try {
            p = Runtime.getRuntime().exec(new String[]{ "su", "-c", "id" });
            ok = p.waitFor(2, java.util.concurrent.TimeUnit.SECONDS) && p.exitValue() == 0;
        } catch (Throwable t) {
            ok = false;
        } finally {
            if (p != null) { try { p.destroy(); } catch (Throwable ignored) { } }
        }
        sHasRoot = ok;
        Log.i(TAG, "root available=" + ok);
        return ok;
    }

    private void handleWithOcr(final String a11yText, final boolean force, final boolean fast,
                               final String vision) {
        // ── 截图来源：root 用 su screencap；无 root 用 MediaProjection ──
        //
        // 2026-12-09 air：「现在识别题目我都说了直接走截图发给模型，
        // 你还走什么分类」「靠什么判断的没有题目，我都主动识别了」
        //
        // 原来无 root 直接转 handleText 纯文本 —— a11y 读不到图片题题干，
        // 模型收到空内容就回「这一屏没有题目」。用户主动点了识别，
        // 却得到「没有题目」，完全违背预期。
        //
        // 现在：无 root 也截图。用户先授权一次 MediaProjection，之后
        // 主动识别就整屏截图发模型，跟 root 版行为一致。没有授权才退回
        // 纯文本（并明确提示用户去授权）。
        final boolean hasRoot = hasRoot();
        final boolean canCapture = hasRoot || ScreenCapture.isAuthorized();
        if (!canCapture) {
            Log.w(TAG, "no screenshot channel (no root, no MediaProjection grant)");
            if (force) {
                Bus.publishStatus("未授权截图：请打开配置页点「授权截图」，"
                        + "或直接听模型读屏文本", "err");
            }
            handleText(a11yText, force, fast, vision);
            return;
        }
        // 有请求在飞时不能静默丢弃。
        //
        // review 2026-11-30 发现（C4 严重）：
        // 原来的 `if (inFlight) return;` 直接 return，**不设 deferredScan**。
        // 而 force 标志在 attempt() 里已经被清零了（559-564 行），
        // doForceScan 的 1.5s 兜底检查的正是 forceNext —— 此时已是 false，
        // 不会补扫。结果：用户按了 Vol+，请求凭空消失，
        // 浮层永久停在「正在识别当前页面…」，之后不再有任何状态更新。
        //
        // 现在：设 deferredScan 让请求在上一轮结束后补跑，
        // 并且 force 时立刻给用户一个可见的状态，别让它停在「正在识别」。
        if (inFlight.get()) {
            Log.d(TAG, "OCR busy, defer (force=" + force + ")");
            deferredScan = true;
            if (force) {
                Bus.publishStatus("上一轮还没结束，稍后自动补扫", "wait");
            }
            return;
        }
        // 同一屏不重复截屏 OCR。
        // 轮询每 2.5s 一跳，若每次都 hide→screencap→show，叠层会不停闪，
        // 而且 hide/show 是 UI 线程异步的，交错执行会让叠层停在隐藏状态
        // （实测 OVERLAY[not-attached]）。图片题的选项本身在 a11y 里可读，
        // 所以「a11y 文本没变 + 已经答过」就足以判定是同一题，直接跳过。
        //
        // force（长按主动识别）跳过：用户明确要求再读一次这一屏。
        // 不跳过的话，长按第二次会静默 return，浮层永久停在「正在识别当前页面…」。
        if (!force && a11yText != null && a11yText.equals(lastOcrA11yText) && !lastScreenHash.isEmpty()) {
            Log.d(TAG, "OCR skip: same a11y text, already answered");
            // 跳过 OCR 不等于什么都不做：上一轮 hide 掉的叠层必须重新挂上，
            // 否则会一直停在隐藏状态（实测 OVERLAY[not-attached]）。
            if (overlay != null && ToggleStore.overlayOn() && ToggleStore.appOn()) overlay.show();
            return;
        }
        lastOcrA11yText = a11yText;
        // 原子获取：前面的 if (inFlight.get()) 检查和这里的置位之间有窗口，
        // 另一个线程可能抢先置位（review 2026-11-30 C7）。
        final int tk = tryAcquireInFlight();
        if (tk == 0) {
            Log.d(TAG, "busy at acquire, defer");
            deferredScan = true;
            return;
        }
        new Thread(new Runnable() { public void run() {
            try {
                FORCE_TLS.set(force);
                FAST_TLS.set(fast);
                VISION_TLS.set(vision);
                // 截屏前必须先把叠层藏起来。
                // screencap 是像素级抓取，会把 TYPE_ACCESSIBILITY_OVERLAY 窗口
                // 一起拍进去 —— 上一题的答案卡片正好盖在题干上，OCR 读到的
                // 就是自己刚给出的答案，等于自问自答（实测：图片题读到的是
                // 上一道 UDP 简答题的 A/B/C/D 论述，真题干只露出半行）。
                // SKIP_SCREENSHOT 只影响 MediaProjection/系统截屏，不影响 root
                // screencap，所以这里必须显式 hide。
                // 必须用 latch 等 hide 真正跑完：hide() 只是 post 到 UI 线程，
                // 立刻 screencap 会拍到叠层残影（实测 950KB 那张就是残影）。
                final boolean wasShown = overlay != null && ToggleStore.overlayOn();
                if (wasShown) {
                    final java.util.concurrent.CountDownLatch done =
                            new java.util.concurrent.CountDownLatch(1);
                    h.post(new Runnable() { public void run() {
                        try { overlay.hide(); } finally { done.countDown(); }
                    } });
                    try { done.await(2, java.util.concurrent.TimeUnit.SECONDS); }
                    catch (InterruptedException ie) { Thread.currentThread().interrupt(); }
                    // 窗口移除到 SurfaceFlinger 真正合成完还有一点延迟
                    try { Thread.sleep(250); } catch (InterruptedException ignored) { }
                }
                String img;
                try {
                    // 无 root 走 MediaProjection；root 走 su screencap
                    img = hasRoot ? captureScreenBase64() : ScreenCapture.captureBase64();
                } finally {
                    // 无论截图成功与否都要把叠层放回去
                    if (wasShown) {
                        final java.util.concurrent.CountDownLatch back =
                                new java.util.concurrent.CountDownLatch(1);
                        h.post(new Runnable() { public void run() {
                            try {
                                if (ToggleStore.overlayOn() && ToggleStore.appOn()) overlay.show();
                            } finally { back.countDown(); }
                        } });
                        try { back.await(2, java.util.concurrent.TimeUnit.SECONDS); }
                        catch (InterruptedException ie) { Thread.currentThread().interrupt(); }
                    }
                }
                if (img == null || img.isEmpty()) {
                    Log.w(TAG, "OCR fallback: screenshot failed");
                    Bus.publishStatus(hasRoot ? "截图失败，请重试"
                            : "截图失败：请打开配置页重新授权截图", "error");
                    return;
                }
                Log.d(TAG, "OCR fallback: sending " + (img.length() / 1024) + "KB image");
                String struct;
                String q0;
                if (force) {
                    // 用户主动按了 → 不带 structured（它可能是 "(2分)" 这种空壳）。
                    //
                    // 为什么：a11y 文本里混着「答案保存成功」这类提示语，
                    // structured 也可能是 "(2分)" 这种空壳。带着它们只会让
                    // 服务端和模型分心 —— 截图里本来就有全部信息。
                    //
                    // 之前用「有没有 ≥2 个选项」判断要不要带，等于又在猜
                    // 「这一屏有没有题」。air 说得对：按了就是按了，别猜。
                    //
                    // 但 **直连路径** 需要 a11y 文本：DirectSolver 靠它把模型回的
                    // {"index":N} 映射回选项原文（不带就是「B（选项未读全，请核对）」）。
                    // PC 路径自己会解析图片，不依赖这段文本，所以按是否直连分开。
                    struct = "";
                    q0 = ConfigStore.hasApiKey() ? (a11yText == null ? "" : a11yText) : "";
                    Log.d(TAG, "OCR fallback: force → 不带 structured，"
                            + (q0.isEmpty() ? "不带 a11y 文本" : "带 a11y 文本（直连需要选项映射）"));
                } else {
                    // 自动轮询：带 structured 让服务端判图片题（有选项无题干）
                    struct = readStructured();
                    q0 = a11yText == null ? "" : a11yText;
                }
                Answer a = askPC(q0, img, struct == null ? "" : struct);
                if (a == null) return;
                // 服务端二次判定为非题目（图片里其实也不是题）：不糊叠层
                if ("none".equals(a.source)) {
                    Log.d(TAG, "OCR fallback: server says not a question, drop");
                    Bus.publishStatus(a.text == null || a.text.isEmpty()
                            ? "未识别到内容" : a.text, "off");
                    return;
                }
                String dedupKey = a.stableKey.isEmpty() ? a.screenHash : a.stableKey;
                if (!force && !dedupKey.isEmpty() && dedupKey.equals(lastScreenHash)) {
                    Log.d(TAG, "OCR fallback skip same question " + dedupKey);
                    // ── 同一题也要把浮层重新挂上 ──
                    //
                    // 2026-12-09 air：「有台无root设备反应扫描完题目后需要切换
                    // 当前软件悬浮窗才会刷新，否则一直是之前的那一题」
                    //
                    // 根因：图片路径要先 hide() 浮层再截屏（否则截到自己给的
                    // 答案），答案回来后如果判定「同一题」就直接 return ——
                    // 浮层停在隐藏状态，或者停在上一次 render 的内容上。
                    //
                    // 切软件时 onAccessibilityEvent 触发 overlay.show()，
                    // show() 里会读 Bus.last() 重新渲染，所以看起来「切一下
                    // 就好了」。实际是去重路径漏了重画这一步。
                    //
                    // 这里补上：去重不等于什么都不做，浮层必须回到正确状态。
                    if (overlay != null && ToggleStore.overlayOn() && ToggleStore.appOn()) {
                        overlay.show();
                    }
                    return;
                }
                lastScreenHash = dedupKey;
                Log.d(TAG, "OCR answer src=" + a.source + " type=" + a.type
                        + " count=" + a.count + " => " + a.text);
                Bus.publishV2(a.stem, a.text, a.source, a.type, a.ms, a.count);
            } finally {
                releaseInFlight(tk);
                flushDeferredScan();   // 请求期间翻页了 → 补扫一次
            }
        } }).start();
    }

    /**
     * root screencap → PNG → base64（约 0.3~1s）
     *
     * review 2026-11-30 修掉的坑：
     *
     * 1. waitFor() 无超时（C2 严重）。
     *    Magisk 弹 root 授权框没人点、或 su daemon 卡住时，waitFor() 永久阻塞。
     *    这条线程死了之后 finally 不执行 → inFlight 永久 true →
     *    90s 自愈只看时间戳救不了 → 之后所有扫描静默，只能杀进程。
     *    改成 waitFor(5s)，超时 destroy() 并返回 null。
     *
     * 2. 临时文件固定路径（C16 中等）。
     *    所有截图都写同一个文件，两个请求重叠时 A 删文件、B 正在读 →
     *    用户看到「截屏失败（需 root）」，而 root 明明是好的。
     *    改成带 nanoTime 的唯一文件名，delete() 放 finally。
     *
     * 3. 图片太大（S13 相关）。
     *    1080×2400 的 PNG base64 后 4MB+，服务端 4MB 上限直接拒 →
     *    手机端收到 EOFException，显示「PC 连接失败」。
     *    改成缩到 1080 宽 + JPEG 85%，体积降到 300~500KB。
     *    视觉模型看 1080 宽的图完全够（原图也就 1080 宽）。
     */
    private static String captureScreenBase64() {
        // 唯一文件名：避免并发请求互相踩
        final String pngPath = "/data/local/tmp/ansreader-" + System.nanoTime() + ".png";
        java.io.File f = new java.io.File(pngPath);
        Process p = null;
        try {
            p = Runtime.getRuntime().exec(new String[]{
                    "su", "-c", "screencap -p " + pngPath + " && chmod 666 " + pngPath});

            // 必须带超时。su 卡住时 waitFor() 会永久阻塞这条线程。
            boolean finished = p.waitFor(5, java.util.concurrent.TimeUnit.SECONDS);
            if (!finished) {
                Log.w(TAG, "screencap timeout (su blocked?), destroy");
                p.destroy();
                return null;
            }
            if (p.exitValue() != 0) {
                Log.w(TAG, "screencap exit=" + p.exitValue());
                return null;
            }

            if (!f.exists() || f.length() <= 0) return null;
            long len = f.length();
            if (len > MAX_SCREENSHOT_BYTES) {
                // 一张 PNG 正常 200KB~2MB。超过 8MB 说明抓到了异常内容，
                // 硬读会 OOM，而 OOM 让 finally 不执行、inFlight 永久 true。
                Log.w(TAG, "screencap too large: " + len + " bytes, refuse");
                return null;
            }

            // 解码 → 缩放 → JPEG 压缩。
            // 不压缩的话 base64 有 4MB+，超过服务端上限。
            try {
                String jpegB64 = shrinkToJpegBase64(f);
                if (jpegB64 != null) return jpegB64;
                Log.w(TAG, "shrink failed, fall back to raw PNG");
            } catch (Throwable t) {
                Log.w(TAG, "shrink threw, fall back to raw PNG", t);
            }

            // 兜底：缩图失败就发原始 PNG（服务端上限已提到 24MB）
            byte[] b = new byte[(int) len];
            java.io.FileInputStream fis = new java.io.FileInputStream(f);
            try {
                int off = 0;
                while (off < b.length) {
                    int r = fis.read(b, off, b.length - off);
                    if (r < 0) break;
                    off += r;
                }
            } finally { fis.close(); }
            return android.util.Base64.encodeToString(b, android.util.Base64.NO_WRAP);
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
            Log.w(TAG, "screencap interrupted");
            return null;
        } catch (Throwable t) {
            Log.w(TAG, "captureScreenBase64 failed", t);
            return null;
        } finally {
            // 无论成功失败都清掉临时文件
            try { f.delete(); } catch (Throwable ignored) { }
        }
    }

    /**
     * PNG 文件 → 缩到 1080 宽 → JPEG 85% → base64。
     *
     * 为什么要缩：服务端要 base64 后 4MB+ 的图，HTTP 层容易卡在边界；
     * 视觉模型看 1080 宽也完全够（屏幕本身 1080×2400）。
     *
     * @return base64；失败返回 null（调用方退回原始 PNG）
     */
    private static String shrinkToJpegBase64(java.io.File png) {
        android.graphics.BitmapFactory.Options opts = new android.graphics.BitmapFactory.Options();
        opts.inJustDecodeBounds = true;
        android.graphics.BitmapFactory.decodeFile(png.getAbsolutePath(), opts);
        int w = opts.outWidth;
        int h = opts.outHeight;
        if (w <= 0 || h <= 0) return null;

        // 只缩小不放大
        //
        // 2026-12-09：宽度/质量改成从 ConfigStore 读，用户可在配置页选档位。
        // shotWidth() 返回 0 表示「原始分辨率」，此时 sample 也保持 1。
        final int targetW = ConfigStore.shotWidth(w);
        final int quality = ConfigStore.shotQuality();
        int sample = 1;
        if (targetW > 0) {
            while (w / sample > targetW * 2) sample *= 2;
        }

        opts.inJustDecodeBounds = false;
        opts.inSampleSize = sample;
        android.graphics.Bitmap bm = android.graphics.BitmapFactory.decodeFile(
                png.getAbsolutePath(), opts);
        if (bm == null) return null;

        android.graphics.Bitmap scaled = bm;
        try {
            if (targetW > 0 && bm.getWidth() > targetW) {
                int nh = (int) (bm.getHeight() * (targetW / (float) bm.getWidth()));
                scaled = android.graphics.Bitmap.createScaledBitmap(
                        bm, targetW, Math.max(1, nh), true);
            }
            java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
            try {
                scaled.compress(android.graphics.Bitmap.CompressFormat.JPEG, quality, bos);
            } finally {
                try { bos.close(); } catch (java.io.IOException ignored) { }
            }
            byte[] jpg = bos.toByteArray();
            Log.d(TAG, "screencap shrunk: " + bm.getWidth() + "x" + bm.getHeight()
                    + " -> " + scaled.getWidth() + "x" + scaled.getHeight()
                    + " " + (jpg.length / 1024) + "KB");
            return android.util.Base64.encodeToString(jpg, android.util.Base64.NO_WRAP);
        } finally {
            if (scaled != bm) { try { scaled.recycle(); } catch (Throwable ignored) {} }
            try { bm.recycle(); } catch (Throwable ignored) {}
        }
    }

    private void handleText(final String text, final boolean force, final boolean fast,
                            final String vision) {
        // 视觉模式必须带图 —— 整屏截图才是视觉模型的输入，纯文本没有意义。
        // 转走 handleWithOcr：它会 screencap 再把 base64 一起上送。
        // 这是 vision 模式的核心：不再依赖 a11y 文本，只看像素。
        //
        // 没 root 时 handleWithOcr 会把请求退回这里（截不了屏），
        // 所以这一支必须先过 hasRoot()，否则两个方法互相转 = 死循环。
        if (vision != null && !vision.isEmpty() && hasRoot()) {
            Log.d(TAG, "handleText: vision mode=" + vision + "，改走截图路径");
            handleWithOcr(text, force, fast, vision);
            return;
        }
        if (vision != null && !vision.isEmpty()) {
            Log.d(TAG, "handleText: vision mode=" + vision + " 无 root，退回纯文本");
        }
        final String q = text;
        final String structured = readStructured();
        Log.d(TAG, "READ " + text.length() + " chars:\n"
                + (text.length() > 1500 ? text.substring(0, 1500) + "…" : text));
        // 原子获取：前面的 if (inFlight.get()) 检查和这里的置位之间有窗口，
        // 另一个线程可能抢先置位（review 2026-11-30 C7）。
        final int tk = tryAcquireInFlight();
        if (tk == 0) {
            Log.d(TAG, "busy at acquire, defer");
            deferredScan = true;
            return;
        }
        new Thread(new Runnable() { public void run() {
            try {
                FORCE_TLS.set(force);
                FAST_TLS.set(fast);
                VISION_TLS.set(vision);
                Answer a = askPC(q, null, structured);
                if (a == null) return;
                // 服务端/模型判定为非题目：
                //
                // 2026-12-09 air：「我都主动识别了，你还在说什么没有题目」
                //
                // force（用户主动点识别）时**不再吞掉结果** —— 用户明确
                // 要看这一屏模型给出什么，哪怕模型说「这不是题目」，
                // 也比本地判断后显示「没有题目」更诚实。
                // 只有自动轮询（!force）才静默跳过，避免过渡页闪烁。
                if ("none".equals(a.source)) {
                    Log.d(TAG, "source=none force=" + force + " (kept last=" + lastScreenHash + ")");
                    if (!force) {
                        Bus.publishStatus("这一屏没有读到内容", "off");
                    } else {
                        // 主动识别：把模型原文照实显示，不再用本地文案覆盖
                        lastScreenHash = "";
                        Bus.publishV2("", a.text == null ? "模型未识别到题目内容" : a.text,
                                "error", "", 0);
                    }
                    return;
                }
                // 去重键优先用 stableKey（题干+选项哈希，滚动不变），
                // 没有时才退回整屏 screenHash（老版 PC 服务兼容）。
                String dedupKey = a.stableKey.isEmpty() ? a.screenHash : a.stableKey;
                // force 时跳过：长按第二次答案相同也要重新画上去，
                // 否则静默 return，浮层停在「正在识别当前页面…」看起来像卡死。
                if (!force && !dedupKey.isEmpty() && dedupKey.equals(lastScreenHash)) {
                    Log.d(TAG, "skip same question " + dedupKey);
                    return;
                }
                lastScreenHash = dedupKey;
                Log.d(TAG, "answer src=" + a.source + " type=" + a.type
                        + " ms=" + a.ms + " => " + a.text);
                Bus.publishV2(a.stem, a.text, a.source, a.type, a.ms);

                // 自检：把叠层上真正渲染出来的东西打到日志。
                // SKIP_SCREENSHOT 之后 screencap / uiautomator 都看不到这个窗口，
                // 日志是唯一能证明「文字确实画上去了」的通道。
                h.postDelayed(new Runnable() { public void run() {
                    if (overlay != null) {
                        Log.i(TAG, "OVERLAY[" + overlay.geometry() + "] " + overlay.snapshot());
                        Log.i(TAG, "OVERLAY-WINDOW " + dumpOwnOverlayWindow());
                    }
                } }, 400);
            } finally {
                releaseInFlight(tk);
                flushDeferredScan();   // 请求期间翻页了 → 补扫一次
            }
        } }).start();
    }

    // ─────────────────────── 网络 ───────────────────────

    private static final class Answer {
        String text = "";
        String stem = "";
        String source = "unknown";
        String type = "";
        String screenHash = "";
        String stableKey = "";  // 题干+选项的稳定哈希，滚动/可见性变化不影响
        long ms = 0;
        // 多题识别时这一屏共答了几道（单题/文本路径恒为 1）
        int count = 1;
    }

    private Answer askPC(String question) {
        return askPC(question, null, "");
    }

    /** 带图片题 OCR 的上送：image 为 base64 PNG，可为 null */
    private Answer askPC(String question, String image) {
        return askPC(question, image, "");
    }

    /** 完整上送：question=整屏文本兜底，image=OCR图，structured=区域抽取JSON */
    private Answer askPC(String question, String image, String structured) {
        // ── 直连优先：配了 API Key 就完全不走 PC ──
        //
        // 三条上送路径（handleText / handleWithImageUrl / handleWithOcr）都汇到
        // 这里，所以只要在这一处分流，「手机单独工作」就自动覆盖文本题、
        // 配图题、截屏题。配了 key 时连 PC 的连接超时都不花。
        if (ConfigStore.hasApiKey()) {
            boolean fast = Boolean.TRUE.equals(FAST_TLS.get());
            DirectSolver.Result dr = DirectSolver.solve(question, image, structured, fast);
            Answer a = new Answer();
            a.text = dr.text;
            a.stem = dr.stem;
            a.source = dr.source;
            a.type = dr.type;
            a.screenHash = dr.screenHash;
            a.stableKey = dr.stableKey;
            a.ms = dr.ms;
            a.count = dr.count;
            // 只打「有没有配」，不打 key 本身
            Log.d(TAG, "direct path: base=" + ConfigStore.apiBase()
                    + " model=" + ConfigStore.apiModel()
                    + " key=" + ConfigStore.maskApiKey()
                    + " -> src=" + a.source + " type=" + a.type + " " + a.ms + "ms");
            return a;
        }
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(ConfigStore.endpoint()).openConnection();
            conn.setRequestMethod("POST");
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            conn.setDoOutput(true);
            conn.setConnectTimeout(3000);
            // OCR 可能耗时几秒，给足读超时。
            // 视觉模式实测最长 15.4s（长题干），加上服务端排队和网络余量，
            // 45s 不够稳 —— 超时会白等一轮，用户以为卡死。视觉单独给 90s。
            String vmode0 = VISION_TLS.get();
            boolean isVision = vmode0 != null && !vmode0.isEmpty();
            // 读超时必须严格小于 IN_FLIGHT_TIMEOUT_MS（90s）。
        //
        // review 2026-11-30（C6）：原来视觉读超时就是 90000，和自愈阈值
        // 完全相等 —— 加上截图前 2s+ 等待，一次正常但偏慢的视觉请求
        // 必然先触发 reclaim，把锁清掉，然后老线程的 finally 又清一次，
        // 第三个请求并发进来。
        // 取 60s：服务端请求总预算现在是 75s，手机端提前放弃，
        // inFlight 由 finally 正常释放。
        conn.setReadTimeout(isVision ? 60000 : (image == null ? 30000 : 45000));

            JSONObject body = new JSONObject();
            body.put("question", question);
            body.put("pkg", "com.air.mpprobe");
            if (image != null && !image.isEmpty()) body.put("image", image);
            // 主动识别（Vol- 长按）：告诉服务端跳过「这屏是不是题目」的闸门。
            // 陌生 App 没有 交卷/下一题 这些文案，服务端用 EXAM_CHROME 判会直接
            // 返回 source=none，用户在非学习通场景永远拿不到答案。
            // 用 ThreadLocal 而不是成员变量：handleText/handleWithOcr 各在自己线程里
            // 调 askPC，成员变量会被并发的自动扫描串味。
            if (Boolean.TRUE.equals(FORCE_TLS.get())) body.put("force", true);
            // 快速档：服务端据此选浅思考/无思考模型，牺牲一点推理换响应速度
            if (Boolean.TRUE.equals(FAST_TLS.get())) body.put("fast", true);
            // 视觉模式：整屏截图交给视觉模型，由它自己找题目/选项/题型，
            // 跳过 OCR + 几何恢复。值 "first"=视觉优先、"only"=只走视觉。
            String vmode = VISION_TLS.get();
            if (vmode != null && !vmode.isEmpty()) body.put("vision", vmode);
            if (structured != null && !structured.isEmpty()) {
                // 区域抽取结果：JSON 对象字符串，PC 端优先用它（不再猜题干/选项）
                try { body.put("structured", new JSONObject(structured)); }
                catch (Throwable ignored) { body.put("structured", structured); }
            }
            try (OutputStream os = conn.getOutputStream()) {
                os.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }

            int code = conn.getResponseCode();
            java.io.InputStream is = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            if (is != null) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = is.read(buf)) != -1) baos.write(buf, 0, n);
                is.close();
            }
            String resp = new String(baos.toByteArray(), StandardCharsets.UTF_8);
            if (code >= 400) {
                Answer a = new Answer();
                a.text = "PC HTTP " + code;
                a.source = "error";
                Log.w(TAG, "http " + code + ": " + resp);
                return a;
            }
            return parse(resp);
        } catch (Throwable t) {
            Answer a = new Answer();
            a.text = "PC 连接失败: " + t.getClass().getSimpleName();
            a.source = "error";
            Log.w(TAG, "askPC failed", t);
            return a;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static Answer parse(String resp) {
        Answer a = new Answer();
        try {
            JSONObject j = new JSONObject(resp);
            a.text = j.optString("answer", "");
            a.source = j.optString("source", "unknown");
            a.type = j.optString("type", "");
            a.screenHash = j.optString("screenHash", "");
            a.stableKey = j.optString("stableKey", "");
            a.ms = j.optLong("ms", 0);
            // 多题模式：服务端会带 count 和 questions[]。answer 字段已经是
            // 拼好的多行文本（"1. C ...\n2. B ..."），浮层直接显示即可，
            // 这里只把题数记下来给标题用。
            a.count = Math.max(1, j.optInt("count", 1));
            JSONObject qj = j.optJSONObject("question");
            if (qj != null) {
                a.stem = qj.optString("stem", "");
                if (a.type.isEmpty()) a.type = qj.optString("type", "");
            }
            if (a.text.isEmpty()) {
                a.text = "（空答案）";
                if ("unknown".equals(a.source)) a.source = "error";
            }
        } catch (Throwable t) {
            a.text = "响应解析失败";
            a.source = "error";
            Log.w(TAG, "parse failed: " + resp, t);
        }
        return a;
    }

    // ─────────────────────── 节点树 ───────────────────────

    private void walk(AccessibilityNodeInfo n, StringBuilder sb,
                      java.util.Set<String> seen, int depth) {
        if (n == null || depth > 40) return;
        if (!n.isVisibleToUser()) return;

        CharSequence t = n.getText();
        CharSequence d = n.getContentDescription();
        String s = t != null ? t.toString() : (d != null ? d.toString() : "");
        s = s.trim();
        if (!s.isEmpty() && seen.add(s)) sb.append(s).append('\n');

        int cnt = Math.min(n.getChildCount(), 300);
        for (int i = 0; i < cnt; i++) walk(n.getChild(i), sb, seen, depth + 1);
    }

    // ─────────────────── 区域抽取（题干/选项/题型按 a11y 层级分离）───────────────────

    /** 一个可见文本节点及其屏幕位置 */
    private static final class TextNode {
        final String text;
        final int top, bottom, left;
        /** 是否是可编辑输入框（EditText）。输入框的 text 是 hint，不是题干 */
        final boolean editable;
        TextNode(String text, int top, int bottom, int left, boolean editable) {
            this.text = text; this.top = top; this.bottom = bottom;
            this.left = left; this.editable = editable;
        }
    }

    /**
     * 读取带位置的文本节点，按 y 排序后分区域。
     * 学习通/考试页的 WebView 会把每个 div 映射成独立 TextView 并带精确 bounds，
     * 据此区分「题干 / 选项 / 题型 / UI 噪声」，不再靠整屏文本猜。
     * @return JSON 字符串 {stem, options:[...], typeLabel}；失败返回 ""
     */
    private String readStructured() {
        java.util.List<TextNode> nodes = new java.util.ArrayList<>();
        java.util.Set<String> seen = new java.util.LinkedHashSet<>();
        try {
            for (android.view.accessibility.AccessibilityWindowInfo w : getWindows()) {
                if (w == null || w.getType() != android.view.accessibility.AccessibilityWindowInfo
                        .TYPE_APPLICATION) continue;
                AccessibilityNodeInfo r = w.getRoot();
                if (r != null) collectNodes(r, nodes, seen, 0);
            }
        } catch (Throwable t) {
            Log.w(TAG, "readStructured getWindows failed", t);
        }
        if (nodes.isEmpty()) return "";
        java.util.Collections.sort(nodes, new java.util.Comparator<TextNode>() {
            public int compare(TextNode a, TextNode b) { return a.top - b.top; }
        });
        return groupNodes(nodes);
    }

    private void collectNodes(AccessibilityNodeInfo n, java.util.List<TextNode> out,
                              java.util.Set<String> seen, int depth) {
        if (n == null || depth > 40 || !n.isVisibleToUser()) return;
        CharSequence t = n.getText();
        String s = t != null ? t.toString().trim() : "";
        if (!s.isEmpty() && seen.add(s)) {
            android.graphics.Rect r = new android.graphics.Rect();
            n.getBoundsInScreen(r);
            // 标出输入框：简答题的 EditText 把 hint「在此输入你的答案」当 text 报上来，
            // 长度 9 字能过 stem 的长度门槛，反而把真正的题干挤掉（实测踩过）。
            out.add(new TextNode(s, r.top, r.bottom, r.left, n.isEditable()));
        }
        int cnt = Math.min(n.getChildCount(), 300);
        for (int i = 0; i < cnt; i++) {
            AccessibilityNodeInfo c = n.getChild(i);
            collectNodes(c, out, seen, depth + 1);
            // review 2026-11-30（C19）：getChild() 每次返回一个新对象，
            // 不回收就压在无障碍框架的缓存池里。一屏 300 个节点 × 每 2.5s
            // 轮询一次，长期跑会涨。
            //
            // Android 14+ recycle() 已废弃（框架自己管），调用是 no-op 且有
            // lint 警告；这里只对 API < 34 调，用 Build.VERSION 判断，
            // 不靠 try/catch 掩盖 —— 老系统上 recycle 是真有用的。
            if (c != null && android.os.Build.VERSION.SDK_INT < 34) {
                try { c.recycle(); } catch (Throwable ignored) { }
            }
        }
    }

    /** 按 y 坐标 + 文本特征分成题干/选项/题型 */
    private String groupNodes(java.util.List<TextNode> nodes) {
        java.util.List<String> options = new java.util.ArrayList<>();
        String stem = "", typeLabel = "";
        int stemTop = -1, firstOptTop = -1;

        // 1. 题型标签：独立成行的「单选题/多选题/判断题/填空题/简答题」
        String[] TYPES = {"单选题", "多选题", "判断题", "填空题", "简答题", "名词解释", "论述题"};
        for (TextNode n : nodes) {
            for (String ty : TYPES) {
                if (n.text.equals(ty)) { typeLabel = ty; break; }
            }
            if (!typeLabel.isEmpty()) break;
        }

        // 2. 选项：匹配 A. / A、/ A) 开头的行，记录首选项 y
        //
        //    真机踩坑（m.topnews.cn 微信 WebView）：C 选项的「C.」前缀在 a11y 里
        //    是独立节点或被 CSS 隐藏，报上来的文本是「年满18 周岁、中国公民…」——
        //    没有前缀。原来的正则要求字母后必须跟分隔符，于是 C 被漏掉，
        //    4 个选项只读到 2 个（A、B），模型给 index=2 就被判越界。
        //
        //    两道正则：
        //      严格：A. / A、/ A)  —— 优先
        //      宽松：单个字母 + 空白 + 长文本，且该字母恰好是「下一个期望的字母」
        //            才能收，避免把「A 和 B 都正确」这类正文误判成选项。
        java.util.regex.Pattern optStrict = java.util.regex.Pattern.compile("^\\s*[A-J][.、)）、:：]\\s*\\S.*");
        java.util.regex.Pattern optLoose = java.util.regex.Pattern.compile("^\\s*([A-J])\\s+\\S.{3,}");
        String expectKey = "A";
        for (TextNode n : nodes) {
            if (optStrict.matcher(n.text).matches()) {
                options.add(n.text);
                if (firstOptTop < 0) firstOptTop = n.top;
                // 严格匹配后推进期望字母
                java.util.regex.Matcher m0 = java.util.regex.Pattern.compile("^\\s*([A-J])").matcher(n.text);
                if (m0.find()) {
                    expectKey = String.valueOf((char) (m0.group(1).charAt(0) + 1));
                }
                continue;
            }
            // 宽松匹配：只在「已经收到至少一个严格选项」且「字母正是期望的下一个」时收。
            // 这样 C 掉了前缀还能补回来，又不会把正文里的「A 和 B」误当选项。
            if (!options.isEmpty()) {
                java.util.regex.Matcher m1 = optLoose.matcher(n.text);
                if (m1.find() && m1.group(1).equals(expectKey)) {
                    options.add(m1.group(1) + ". " + n.text.trim());
                    expectKey = String.valueOf((char) (expectKey.charAt(0) + 1));
                    Log.d(TAG, "OPT loose-recovered key=" + m1.group(1) + " text=" + n.text);
                }
            }
        }

        // 3. 题干：在题型标签之后、第一个选项之前的较长文本
        //    剔除 UI 噪声（倒计时/工具栏/按钮/题号分值单独行）
        //
        //    选择规则分两档，不能只取"最靠下的长文本"：
        //    简答题的答题框占位文字「在此输入你的答案」比真题干更靠下、
        //    长度 9 也过了 8 字门槛，单靠 y 排序会把题干挤掉（实测踩过）。
        //    所以带题号/分值标记的行优先，标记行之间才比 y。
        String markedStem = ""; int markedTop = -1;
        for (TextNode n : nodes) {
            if (n.editable) continue;                                 // 输入框 hint 不是题干
            if (firstOptTop > 0 && n.top >= firstOptTop) continue;    // 选项区及以后
            if (isChromeText(n.text)) continue;
            if (isPlaceholder(n.text)) continue;                      // 「在此输入你的答案」类占位
            boolean marked = STEM_MARK.matcher(n.text).find();
            if (marked) {
                if (markedStem.isEmpty() || n.top > markedTop) {
                    markedStem = n.text; markedTop = n.top;
                }
                continue;
            }
            // 长度门槛：普通行要 ≥8 字（挡掉题号/分值/题型标签）
            if (n.text.length() < 8) continue;
            // 取最靠下的一条较长文本作为题干（题干通常在选项紧上方）
            if (stem.isEmpty() || n.top > stemTop) { stem = n.text; stemTop = n.top; }
        }
        if (!markedStem.isEmpty()) stem = markedStem;   // 带题号/分值的最可信

        if (stem.isEmpty() && options.isEmpty()) return "";
        try {
            JSONObject j = new JSONObject();
            j.put("stem", stem);
            org.json.JSONArray arr = new org.json.JSONArray();
            for (String o : options) arr.put(o);
            j.put("options", arr);
            j.put("typeLabel", typeLabel);
            Log.d(TAG, "STRUCT stem=" + stem + " opts=" + options.size() + " type=" + typeLabel);
            return j.toString();
        } catch (Throwable t) {
            return "";
        }
    }

    /**
     * 输入框占位提示（placeholder / hint），不是题干。
     *
     * mock 与学习通的答题框在 WebView 里渲染成普通 TextView（isEditable()=false），
     * 所以不能只靠 editable 标志识别，必须按文案兜。
     * 这些文字恰好都 ≥8 字，能骗过长度门槛，且位置在真题干下方，
     * 「取最靠下的长文本」的规则会优先选中它们 —— 实测把简答题题干换成了
     * 「在此输入你的答案」，模型只好回"请提供具体题目"。
     */
    private static boolean isPlaceholder(String s) {
        if (s == null) return true;
        String t = s.trim();
        if (t.contains("在此输入") || t.contains("请输入")) return true;
        if (t.contains("点击输入") || t.contains("输入你的答案")) return true;
        if (t.contains("请输入答案") || t.contains("填写答案")) return true;
        if (t.equals("答案") || t.equals("作答区")) return true;
        return false;
    }

    /** UI 装饰文字（题型/工具栏/倒计时/按钮）——不作为题干 */
    private static boolean isChromeText(String s) {
        if (s == null) return true;
        String t = s.trim();
        if (t.contains("剩余时间") || t.contains("倒计时")) return true;
        if (t.contains("答题卡") || t.contains("上一题") || t.contains("下一题")) return true;
        if (t.contains("保存") && t.contains("提交")) return true;
        if (t.equals("Exam Mock") || t.equals("下一题 / NEXT")) return true;
        return false;
    }

    @Override public void onInterrupt() {
        Log.d(TAG, "interrupted");
    }

    @Override public boolean onUnbind(android.content.Intent intent) {
        // 无障碍被系统解绑（用户在设置里关掉、或被别的服务挤掉）时，
        // 浮层随之消失。sRunning 必须跟着变，否则 Main 页会继续谎报「叠层：显示」。
        Log.d(TAG, "unbind");
        sRunning = false;
        return super.onUnbind(intent);
    }

    @Override public void onDestroy() {
        Log.d(TAG, "destroy");
        sRunning = false;
        Bus.removeListener(busListener);
        if (overlay != null) overlay.hide();
        // review 2026-11-30（C15）：原来只撤监听和浮层，没清延迟任务和轮询。
        //   · pending（防抖延迟扫描）还挂在 Handler 上 → 服务销毁后仍会触发
        //     一次 scan()，拿着已经失效的 overlay 和 context
        //   · pollTick 每 2.5s 一次，没人 removeCallbacks → 服务「死后」继续
        //     截图 + 上送，日志里能看到旧 pid 仍在打 STATUS
        //   · pollRunning 留着 → 下次 onServiceConnected 认为已在轮询，
        //     不再启动，轮询彻底停掉
        h.removeCallbacksAndMessages(null);
        pending = null;
        // pollTick 也挂在主线程 Handler 上（见 startPoll），
        // 上面的 removeCallbacksAndMessages(null) 已经一并清掉。
        pollRunning = false;
        pollTick = null;
        // 放掉请求锁：否则服务重启后 inFlight 残留为 true，
        // reclaimStuckInFlight 要等 90s 才恢复（这期间按键全无反应）
        inFlightToken.set(0);
        inFlight.set(false);
        inFlightSince = 0;
        super.onDestroy();
    }
}