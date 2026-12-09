package com.air.skipmodule;

import android.view.KeyEvent;

import de.robv.android.xposed.IXposedHookLoadPackage;
import de.robv.android.xposed.XC_MethodHook;
import de.robv.android.xposed.XposedBridge;
import de.robv.android.xposed.callbacks.XC_LoadPackage;

/**
 * Xposed 模块：hook system_server 的按键分发，双击音量键切换答案助手开关。
 *
 * 为什么放 system_server：
 *   实测 HyperOS 上音量键事件不派发给 AccessibilityService.onKeyEvent，
 *   getevent/sendevent 也抓不到 —— 事件被 PhoneWindowManager 在 system_server
 *   里消费。只有 hook 这里才能可靠拿到按键。
 *
 * 手势：
 *   Vol+ 单击    → 浮层存在时：立即识别当前屏（which=fast，视觉+快模型 4~5s）
 *                  浮层不存在：完全放行，正常调音量
 *   Vol- 双击    → 广播 ... {which=overlay}  浮层显隐（读题/作答继续）
 *   Vol- 三击    → 广播 ... {which=app}      总开关（读题/浮层全停）
 *   Vol- 按住 2s → 广播 ... {which=scan}     主动识别当前屏一次（旧入口，保留）
 *   触发后静默 600ms。
 *
 * Vol+ 单击为什么要看浮层状态：
 *   Vol+ 单击是最常用的调音量动作，无条件拦截会让音量没法加。
 *   而「浮层开着」= 用户明确在用这个工具，此时 Vol+ 才属于工具；
 *   浮层关掉 = 工具不在场，Vol+ 就该是普通音量键。
 *   这个判据自解释，用户不需要记「什么时候按一下有效」。
 *
 * 跨进程：system_server 发显式广播到 com.air.mpprobe，app 端 ToggleReceiver
 *   收到后改内存状态 + 回写 flag 文件（避免 system_server 直接写 app 私有目录
 *   被 SELinux 拒）。
 *   反方向（app → system_server）走 /data/local/tmp/cx-ovstate 文件：
 *   app 写、system_server 读。实测 system_server 读 app_data_file 被拒，
 *   而 shell_data_file 可以。
 *
 * scope 必须包含 "android"（system_server 的包名）。
 */
public class VolKeyModule implements IXposedHookLoadPackage {

    private static final String TAG = "[VolKey]";
    private static final String TARGET_APP = "com.air.mpprobe";
    private static final String ACTION = "com.air.mpprobe.TOGGLE";
    private static final String SECRET = "cx-helper-2026-toggle";

    /**
     * app 写来的跨进程状态文件（app 写、system_server 读）。
     *
     * 不能用 app 私有目录：system_server 读 app_data_file 会被 SELinux 拒。
     * /data/local/tmp 是 shell_data_file，system_server 可读、app 可写。
     */
    private static final String SHARED_STATE = "/data/local/tmp/cx-ovstate";

    /** 触发后静默，防连发 */
    private static final long COOLDOWN_MS = 600;
    /** 短按派发窗口：最后一次松手后等这么久才判定单击/双击/三击 */
    private static final long TAP_WINDOW_MS = 500;
    /** 长按阈值：按住超过这个时长（且未松手）即触发主动识别 */
    private static final long LONG_PRESS_MS = 2000;

    /** Vol- 触发冷却 */
    private static long lastFireDown = 0;
    /**
     * 同一次物理按键的标识：KeyEvent.getDownTime()。
     *
     * 为什么不用时间窗口：实测同一次按下会先后经过 interceptKeyBeforeQueueing
     * 和 interceptKeyBeforeDispatching 两个 hook，两者相隔约 140ms、跑在不同线程。
     * 30ms 的窗口挡不住，放宽到 200ms 又会把真实连按（人手最快约 100ms）吞掉。
     * downTime 是事件自带的，同一次按下必然相同，是唯一可靠标识。
     */
    /**
     * 最近见过的 (action, downTime) 环形集合，用于跨 hook 去重。
     *
     * review 2026-11-30（C10）：原来用单槽 lastDownTime / lastUpDownTime，
     * 两个 hook（interceptKeyBeforeQueueing 与 interceptKeyBeforeDispatching）
     * 相隔约 140ms、跑在不同线程，共用单槽会互相覆盖：
     *   Vol- 按下 → Q-DOWN(t1) 记下 t1
     *   期间 Vol+ 的 Q-DOWN(t2) 覆盖成 t2
     *   Vol- 的 D-DOWN(t1) 迟到 → t1 != t2 → 算两次 → 单击变双击
     *
     * 环形集合 + synchronized：DOWN/UP 各一个槽组，容量 8 足够
     * （一次按压只产生 2 个 hook × 2 个 action，8 个槽覆盖连续 2 次按压）。
     */
    private static final int SEEN_SIZE = 8;
    private static final long[] seenDown = new long[SEEN_SIZE];
    private static final long[] seenUp = new long[SEEN_SIZE];
    private static int seenDownIdx = 0;
    private static int seenUpIdx = 0;
    private static final Object seenLock = new Object();

    /**
     * 记录并判断是否已见过。
     *
     * @return true = 第一次见到，要继续处理；false = 重复，调用方应丢弃
     */
    private static boolean markSeen(int action, long downTime) {
        if (action == KeyEvent.ACTION_DOWN) {
            synchronized (seenLock) {
                for (long t : seenDown) if (t == downTime) return false;
                seenDown[seenDownIdx] = downTime;
                seenDownIdx = (seenDownIdx + 1) % SEEN_SIZE;
            }
            return true;
        }
        if (action == KeyEvent.ACTION_UP) {
            synchronized (seenLock) {
                for (long t : seenUp) if (t == downTime) return false;
                seenUp[seenUpIdx] = downTime;
                seenUpIdx = (seenUpIdx + 1) % SEEN_SIZE;
            }
            return true;
        }
        return true;   // 其它 action 不去重
    }

    // ───────────────────── 长按状态（Vol- 专用） ─────────────────────

    /** 当前 Vol- 是否处于「按住中」 */
    private static boolean volDownHeld = false;
    /** 本次按住是否已经触发过长按（触发后松手不再算单击） */
    private static boolean volDownLongFired = false;
    /** 长按定时器代号：每次按下 ++，旧定时器醒来发现代号变了就退出 */
    private static int volDownHoldGen = 0;
    /** 按下瞬间的音量，用于长按触发后回滚 */
    private static int volDownSavedVolume = -1;

    /**
     * 长按/三击的定时器 Handler，懒初始化。
     *
     * 为什么不能写成 static final 直接 new：
     *   实测 LSPosed 在 <clinit> 阶段抛异常 → "Failed to load class
     *   com.air.skipmodule.VolKeyModule at VolKeyModule.<clinit>(VolKeyModule.java:72)"
     *   → 整个模块加载失败，音量键完全不工作。
     *   <clinit> 里做系统服务调用风险太高（Looper 可能未就绪、classloader 差异）。
     *   改成首次用时才创建，异常也被 try 吞掉，不会连累类加载。
     */
    private static android.os.Handler H;

    private static android.os.Handler handler() {
        android.os.Handler h = H;
        if (h != null) return h;
        synchronized (VolKeyModule.class) {
            if (H == null) {
                try {
                    H = new android.os.Handler(android.os.Looper.getMainLooper());
                } catch (Throwable t) {
                    XposedBridge.log(TAG + " handler init err: " + t);
                    return null;
                }
            }
            return H;
        }
    }

    private static void postDelayed(Runnable r, long ms) {
        android.os.Handler h = handler();
        if (h == null) return;
        try { h.postDelayed(r, ms); } catch (Throwable t) {
            XposedBridge.log(TAG + " postDelayed err: " + t);
        }
    }

    private static void removeCallbacks(Runnable r) {
        android.os.Handler h = handler();
        if (h == null) return;
        try { h.removeCallbacks(r); } catch (Throwable ignored) {}
    }

    @Override
    public void handleLoadPackage(final XC_LoadPackage.LoadPackageParam lpparam) {
        // system_server 的 packageName：LSPosed 里通常报 "android"，
        // 部分版本/ROM 报 "system"，两者都接受
        if (!"android".equals(lpparam.packageName)
                && !"system".equals(lpparam.packageName)) return;
        XposedBridge.log(TAG + " loaded in " + lpparam.packageName + " (system_server)");

        try {
            Class<?> pwm = null;
            // PhoneWindowManager 在 boot classpath，可能在 lpparam.classLoader 也可能在 bootstrap
            try {
                pwm = Class.forName("com.android.server.policy.PhoneWindowManager",
                        true, lpparam.classLoader);
            } catch (Throwable ignored) {
                pwm = Class.forName("com.android.server.policy.PhoneWindowManager", true, null);
            }

            // 两个入口都 hook：不同 Android 版本事件经过的方法不同，
            // 从参数里找 KeyEvent，找不到就跳过，互不干扰。
            hookKeyMethod(pwm, "interceptKeyBeforeQueueing");
            hookKeyMethod(pwm, "interceptKeyBeforeDispatching");
            XposedBridge.log(TAG + " hooks installed");
        } catch (Throwable t) {
            XposedBridge.log(TAG + " setup err: " + t);
        }
    }

    private static void hookKeyMethod(Class<?> pwm, final String name) {
        try {
            XposedBridge.hookAllMethods(pwm, name, new XC_MethodHook() {
                @Override protected void beforeHookedMethod(MethodHookParam p) {
                    try {
                        KeyEvent e = findKeyEvent(p.args);
                        if (e != null) onKey(e, name);
                    } catch (Throwable ignored) {}
                }
            });
            XposedBridge.log(TAG + " hooked " + name);
        } catch (Throwable t) {
            XposedBridge.log(TAG + " hook " + name + " err: " + t);
        }
    }

    private static KeyEvent findKeyEvent(Object[] args) {
        if (args == null) return null;
        for (Object a : args) {
            if (a instanceof KeyEvent) return (KeyEvent) a;
        }
        return null;
    }

    private static void onKey(KeyEvent e, String hookName) {
        int code = e.getKeyCode();
        if (code != KeyEvent.KEYCODE_VOLUME_UP && code != KeyEvent.KEYCODE_VOLUME_DOWN) return;

        int action = e.getAction();
        long downTime = e.getDownTime();

        // ① 用 downTime 去重 —— 同一次物理按键的可靠标识。
        //    实测：同一次按下会先后经过 interceptKeyBeforeQueueing 和
        //    interceptKeyBeforeDispatching，两者相隔约 140ms 且在不同线程，
        //    靠时间窗口去重完全挡不住，只能靠事件自带的 downTime。
        //    注意：DOWN 和 UP 的 downTime 相同（同一次按压），所以去重只在
        //    同 action 内生效，否则 UP 会被当成重复的 DOWN 丢掉。
        //
        // review 2026-11-30（C10）：原来是单槽（lastDownTime），
        // 两个 hook 跑在不同线程且不 volatile：
        //   Vol- 按下 → Q-DOWN(t1) 记下 t1
        //   期间来一个 Vol+ 的 Q-DOWN(t2) → 槽位被覆盖成 t2
        //   Vol- 的 D-DOWN(t1) 迟到 → t1 != t2 → 同一次物理按下被算两次
        //   → 单击变双击，浮层自己开关一次
        // 改成最近 8 个 downTime 的环形集合，两个 hook 用 synchronized 入口。
        if (!markSeen(action, downTime)) return;

        // Vol+ 双击 → 快速识别（无思考档）；其余情况放行。
        if (code == KeyEvent.KEYCODE_VOLUME_DOWN) {
            onVolDown(e, action, downTime);
        } else {
            onVolUp(e, action, downTime);
        }
    }

    // ───────────────────────── Vol+ ─────────────────────────

    /**
     * Vol+ 手势（2026-11-26 改版）：
     *
     *   浮层存在时 单击 → 立即识别当前屏（which=fast，视觉+快模型 4~5s）
     *   浮层不存在 单击 → 完全放行，正常调音量
     *
     * 为什么从「双击」改成「单击」：
     *   air 反馈「主动识题长按太累了」。原来要 Vol- 长按 2 秒，考试时每道题
     *   都这么按很累。而 Vol+ 单击是最自然的"再来一次"动作。
     *
     * 为什么用「浮层是否存在」当开关，而不是无条件拦截：
     *   无条件拦截会让音量没法加 —— 这是用户最常用的动作，不能占。
     *   而浮层开着 = 用户明确在用这个工具，此时 Vol+ 才属于工具。
     *   浮层关掉 = 工具不在场，Vol+ 就该是普通音量键。这个判据是自解释的，
     *   不需要额外记"什么时候按一下有效"。
     *
     * 为什么不做双击/三击了：
     *   单击已经能触发，多击反而要等 500ms 窗口才能判定，慢。
     *   视觉现在是默认路径，也不需要单独一个手势切过去。
     *   保留 n>=1 的判断（而不是 ==1），这样快速连按两下也只触发一次，
     *   不会因为手抖变成两次请求。
     *
     * 音量怎么处理：
     *   本模块一直是「旁路监听 + 事后回滚」，不拦截事件（拦截要改
     *   interceptKeyBeforeQueueing 的返回值，各 ROM 行为不一致，风险高）。
     *   所以按一下音量会 +1，触发后立刻回滚到按下前的值。
     *   浮层不在时不做回滚 —— 那是用户真的要调音量。
     */
    private static void onVolUp(KeyEvent e, int action, long downTime) {
        long now = System.currentTimeMillis();

        if (action == KeyEvent.ACTION_DOWN) {
            int repeat = 0;
            try { repeat = e.getRepeatCount(); } catch (Throwable ignored) {}
            if (repeat == 0) {
                // 记下当前音量：若最终判定为「触发识别」，要回滚掉这次 +1。
                // 浮层状态在 DOWN 时读一次就够（一次按压内不会变），
                // 缓存到字段避免 UP 时再读一次文件。
                volUpSavedVolume = readMusicVolume();
                volUpOverlayAtDown = isOverlayOn();
                // 总开关也要看。
                //
                // review 2026-11-30（C11）：原来只看 overlay。Vol-×3 关掉总开关后
                // （app=0 但 overlay=1）Vol+ 仍被拦截、音量被回滚、广播照发、
                // doForceScan 照跑 → 截图和上传继续发生，
                // 而 UI 上写着「应用已暂停」。用户以为收手了，其实一直在传图。
                volUpAppAtDown = isAppOn();
            }
            return;
        }

        // 同一个物理按键的 UP 可能被两个 hook 各回调一次（见 onVolDown 里
        // 2026-12-09 的详细日志：tap #1 和 tap #2 只隔 7ms）。
        // Vol+ 目前实测只记一次（它在 interceptKeyBeforeQueueing 就 return，
        // 不等窗口，两个 hook 只有一个会走到），但按同样的理由加上去重 ——
        // 哪天 hook 顺序变了也不会静默出错。
        if (downTime == lastVolUpUpTime) return;
        lastVolUpUpTime = downTime;

        if (now - lastFireUp < COOLDOWN_MS) return;

        volUpTapCount++;
        XposedBridge.log(TAG + " Vol+ tap #" + volUpTapCount
                + " overlay=" + volUpOverlayAtDown + " app=" + volUpAppAtDown);

        cancelUpTapDispatch();

        // 浮层存在 **且总开关打开** → 立即触发，不等点击窗口。
        // 不等的原因：单击就是最终意图，没有"可能要按第二下"的歧义了。
        // 等 500ms 会让用户觉得按了没反应。
        //
        // 总开关必须一起判（review 2026-11-30 C11）：
        // Vol-×3 关掉总开关后 overlay 仍是 1，如果只看 overlay，
        // Vol+ 会继续触发截图上传，而 UI 上写着「应用已暂停」。
        if (volUpOverlayAtDown && volUpAppAtDown) {
            volUpTapCount = 0;
            lastFireUp = now;
            restoreVolUpVolume();
            vibrate();
            XposedBridge.log(TAG + " Vol+ single (overlay+app on) -> fast scan");
            sendBroadcast("fast");
            return;
        }

        // 总开关关着 → 也要回滚音量。
        // 否则「应用已暂停」状态下按 Vol+ 音量会真的 +1，和普通音量键行为不一致，
        // 用户会以为功能还活着。
        if (volUpOverlayAtDown && !volUpAppAtDown) {
            volUpTapCount = 0;
            lastFireUp = now;
            restoreVolUpVolume();
            XposedBridge.log(TAG + " Vol+ single (app off) -> swallow, keep volume");
            return;
        }

        // 浮层不存在 → 放行，让音量正常变化。
        // 仍走一次延迟派发，把计数器清干净，避免残留计数影响下一次判定。
        final int expected = volUpTapCount;
        upTapDispatch = new Runnable() { public void run() {
            upTapDispatch = null;
            if (volUpTapCount != expected) return;
            volUpTapCount = 0;
            // 不拦截、不回滚 —— 用户就是要调音量
        } };
        postDelayed(upTapDispatch, TAP_WINDOW_MS);
    }

    /** DOWN 时缓存的浮层状态（同一次按压内不变） */
    private static volatile boolean volUpOverlayAtDown = false;
    /** 总开关状态，DOWN 时读一次缓存（同 overlay 的理由） */
    private static volatile boolean volUpAppAtDown = false;

    /**
     * 读 app 写来的浮层状态。
     *
     * 为什么要绕这一圈：本模块跑在 system_server（uid 1000 / SELinux
     * system_server），读不了 app 私有目录。实测：
     *   system 读 /data/data/com.air.mpprobe/files/overlay.flag → Permission denied
     * 而 /data/local/tmp 是 shell_data_file 标签，system_server 可读，
     * app 也可写（目录 0777）。所以 app 把状态写在那儿（见 ToggleStore
     * .writeSharedState），这里读。
     *
     * 读不到时返回 false（保守：宁可让 Vol+ 当普通音量键，也不要误拦）。
     */
    /**
     * 总开关（app=）。
     *
     * review 2026-11-30（C11）：原来只有 isOverlayOn()，Vol+ 完全不看总开关，
     * 导致「应用已暂停」状态下仍在截图上传。这个函数补上那一半。
     *
     * 语义和 overlay 不同：文件里没有 app= 这一行时按「开」处理
     * （兼容老版本写的、只有 overlay= 的文件），否则升级后会突然全失效。
     */
    private static boolean isAppOn() {
        try {
            java.io.File f = new java.io.File(SHARED_STATE);
            if (!f.exists()) return true;   // 没状态文件 = 没关过，按开
            byte[] buf = new byte[256];
            int n;
            java.io.FileInputStream fis = new java.io.FileInputStream(f);
            try { n = fis.read(buf); } finally { fis.close(); }
            if (n <= 0) return true;
            String s = new String(buf, 0, n, "UTF-8");
            int i = s.indexOf("app=");
            if (i < 0) return true;          // 老格式没有 app= → 按开
            int p = i + "app=".length();
            if (p >= s.length()) return true;
            return s.charAt(p) == '1';
        } catch (Throwable t) {
            XposedBridge.log(TAG + " read app state err: " + t);
            return true;
        }
    }

    /**
     * 解析跨进程状态文件。
     *
     * review 2026-11-30（C3）：原来找不到 "overlay=" 就直接返回 false，
     * 而写侧是「truncate 后 write」，两者之间的窗口里文件是空的。
     * 那一刻按 Vol+ 就会读成「浮层关着」→ 放行成普通音量键 → 功能静默失效。
     *
     * 写侧已改成 temp + renameTo 原子替换，正常不会再读到半截。
     * 这里再加一层兜底：解析不出结果时，如果文件在最近 10 秒内被改过，
     * 就沿用上次成功解析的值 —— 宁可短暂用旧值，也不要静默失效。
     */
    private static Boolean lastOverlayState = null;

    private static boolean isOverlayOn() {
        try {
            java.io.File f = new java.io.File(SHARED_STATE);
            if (!f.exists()) return false;
            byte[] buf = new byte[256];
            int n;
            java.io.FileInputStream fis = new java.io.FileInputStream(f);
            try { n = fis.read(buf); } finally { fis.close(); }
            if (n <= 0) return staleFallback(f, "empty file");
            String s = new String(buf, 0, n, "UTF-8");
            // 解析 "overlay=1\napp=1"
            int i = s.indexOf("overlay=");
            if (i < 0) return staleFallback(f, "no overlay= key");
            int p = i + "overlay=".length();
            if (p >= s.length()) return staleFallback(f, "truncated after overlay=");
            boolean on = s.charAt(p) == '1';
            lastOverlayState = on;   // 记住成功解析的值
            return on;
        } catch (Throwable t) {
            XposedBridge.log(TAG + " read state err: " + t);
            return lastOverlayState != null ? lastOverlayState : false;
        }
    }

    /**
     * 读到不完整内容时的兜底：文件刚被改过（说明正在写）就用上次的值。
     * 超过 10 秒还是坏的，说明真的坏了，返回 false 让功能退化成普通音量键
     * 总比一直劫持用户的音量键好。
     */
    private static boolean staleFallback(java.io.File f, String why) {
        long age = System.currentTimeMillis() - f.lastModified();
        if (lastOverlayState != null && age < 10000) {
            XposedBridge.log(TAG + " state unreadable (" + why + "), use last=" + lastOverlayState);
            return lastOverlayState;
        }
        XposedBridge.log(TAG + " state unreadable (" + why + "), age=" + age + "ms, treat as off");
        return false;
    }

    /** Vol+ 短按计数器 */
    private static int volUpTapCount = 0;
    private static Runnable upTapDispatch = null;
    private static long lastFireUp = 0;
    private static int volUpSavedVolume = -1;

    /**
     * 上一次处理过的 Vol+ UP 的 downTime。
     * 去重用，理由同 lastVolDownUpTime。
     */
    private static long lastVolUpUpTime = -1;

    private static void cancelUpTapDispatch() {
        if (upTapDispatch != null) {
            removeCallbacks(upTapDispatch);
            upTapDispatch = null;
        }
    }

    private static void restoreVolUpVolume() {
        if (volUpSavedVolume < 0) return;
        try {
            android.content.Context ctx = getSystemContext();
            if (ctx == null) return;
            android.media.AudioManager am =
                    (android.media.AudioManager) ctx.getSystemService(
                            android.content.Context.AUDIO_SERVICE);
            if (am == null) return;
            am.setStreamVolume(android.media.AudioManager.STREAM_MUSIC,
                    volUpSavedVolume, 0);
            XposedBridge.log(TAG + " Vol+ volume restored to " + volUpSavedVolume);
        } catch (Throwable t) {
            XposedBridge.log(TAG + " Vol+ volume restore err: " + t);
        } finally {
            volUpSavedVolume = -1;
        }
    }

    // ───────────────────────── Vol- ─────────────────────────

    /**
     * Vol- 手势：
     *   按住 ≥2s        → 主动识别当前页（which=scan）
     *   单击            → 不拦截，正常调音量
     *   双击            → 浮层显隐（which=overlay）
     *   三击            → 总开关（which=app）
     *
     * 为什么要等一个窗口才派发：
     *   按完第二下时无法知道用户还会不会按第三下。要么双击立即触发（那三击
     *   永远不可能实现），要么等 TAP_WINDOW_MS。选后者 —— 双击晚 500ms 生效，
     *   用户几乎感觉不到，但三击得以成立。
     *
     * 为什么用计数器而不是「上次时刻」：
     *   原来靠 now-lastDown / now-lastTripleBase 两层时间差判断，状态互相污染，
     *   实测单击会被判成双击。计数器只有一个变量，每按一下 +1，定时器醒来按
     *   最终值派发，逻辑无歧义。
     */
    private static void onVolDown(KeyEvent e, int action, long downTime) {
        long now = System.currentTimeMillis();

        if (action == KeyEvent.ACTION_DOWN) {
            int repeat = 0;
            try { repeat = e.getRepeatCount(); } catch (Throwable ignored) {}

            if (repeat == 0) {
                // 新的按下：起长按定时器
                volDownHeld = true;
                volDownLongFired = false;
                final int gen = ++volDownHoldGen;
                // 记下当前音量，长按触发后回滚（否则按 2 秒音量会掉到静音）
                if (volDownTapCount == 0) volDownSavedVolume = readMusicVolume();

                postDelayed(new Runnable() { public void run() {
                    if (gen != volDownHoldGen) return;      // 已被后续按下取代
                    if (!volDownHeld) return;               // 已松手
                    if (volDownLongFired) return;
                    volDownLongFired = true;
                    onLongPress();
                } }, LONG_PRESS_MS);
            }
            // repeat 事件说明还按着，定时器在跑，什么都不做
            return;
        }

        if (action != KeyEvent.ACTION_UP) return;

        // ── 同一个物理按键的 UP 被两个 hook 各处理一遍 ──
        //
        // 2026-12-09 air：「我双击音量下键悬浮窗关闭了，但是再次双击咋也没出现啊，
        // 我进软件直接说总开关关了」
        //
        // 实测日志（真机）：
        //   20:28:50.198  Vol- tap #1
        //   20:28:50.205  Vol- tap #2   ← 只隔 7ms
        //   20:28:50.434  Vol- tap #3
        //   20:28:50.435  Vol- x3 -> toggle app   ← 判成三击，总开关被关
        //
        // 物理按键不可能 7ms 按两次。根因：`interceptKeyBeforeQueueing` 和
        // `interceptKeyBeforeDispatching` 两个 hook 都在，同一个 KeyEvent 的
        // ACTION_UP 被两边各调一次 `onVolDown`，计数 +2。
        //
        // 所以用户想双击（2 次物理按键 = 4 次 UP 回调）实际计到 4，
        // 第三下就到 3 了 → 三击 → 总开关被关。之后再怎么双击，
        // 总开关关着，浮层当然不会出现。
        //
        // 修法：KeyEvent.getDownTime() 是这次按压开始的时刻，同一次物理
        // 按键的两个 UP 回调 downTime 相同。用它去重。
        if (downTime == lastVolDownUpTime) return;
        lastVolDownUpTime = downTime;

        boolean longFired = volDownLongFired;
        volDownHeld = false;
        volDownHoldGen++;          // 作废还没跑的长按定时器

        if (longFired) {
            // 长按已触发，这次松手不再计入单击/双击/三击
            volDownLongFired = false;
            volDownTapCount = 0;
            cancelTapDispatch();
            return;
        }

        if (now - lastFireDown < COOLDOWN_MS) return;

        // 计一次短按
        volDownTapCount++;
        XposedBridge.log(TAG + " Vol- tap #" + volDownTapCount);

        if (volDownTapCount >= 3) {
            // 三击：立即派发，不用再等
            cancelTapDispatch();
            volDownTapCount = 0;
            lastFireDown = now;
            XposedBridge.log(TAG + " Vol- x3 -> toggle app");
            sendBroadcast("app");
            return;
        }

        // 单击/双击：重排派发定时器（每多按一下就把窗口往后推）
        cancelTapDispatch();
        final int expected = volDownTapCount;
        tapDispatch = new Runnable() { public void run() {
            tapDispatch = null;
            int n = volDownTapCount;
            volDownTapCount = 0;
            if (n != expected) return;          // 期间又变了，交给新的定时器
            if (n == 1) {
                // 单击：不拦截，系统已经调过音量了
                return;
            }
            lastFireDown = System.currentTimeMillis();
            XposedBridge.log(TAG + " Vol- x2 -> toggle overlay");
            sendBroadcast("overlay");
        } };
        postDelayed(tapDispatch, TAP_WINDOW_MS);
    }

    /** Vol- 短按计数器：1=单击 2=双击 3=三击 */
    private static int volDownTapCount = 0;
    private static Runnable tapDispatch = null;

    /**
     * 上一次处理过的 Vol- UP 的 downTime。
     *
     * 用来去重：两个 hook（interceptKeyBeforeQueueing / BeforeDispatching）
     * 会把同一个物理按键的 UP 回调两次，不去重会让 tapCount +2，
     * 双击变三击。见 onVolDown 里 2026-12-09 的注释。
     */
    private static long lastVolDownUpTime = -1;

    private static void cancelTapDispatch() {
        if (tapDispatch != null) {
            removeCallbacks(tapDispatch);
            tapDispatch = null;
        }
    }

    private static void onLongPress() {
        XposedBridge.log(TAG + " Vol- long press -> scan current screen");
        // 先把音量恢复，否则用户按住 2 秒音量已经掉到底
        restoreMusicVolume();
        vibrate();
        sendBroadcast("scan");
    }

    // ─────────────────── 音量回滚 ───────────────────

    private static int readMusicVolume() {
        try {
            android.content.Context ctx = getSystemContext();
            if (ctx == null) return -1;
            android.media.AudioManager am =
                    (android.media.AudioManager) ctx.getSystemService(
                            android.content.Context.AUDIO_SERVICE);
            if (am == null) return -1;
            return am.getStreamVolume(android.media.AudioManager.STREAM_MUSIC);
        } catch (Throwable t) {
            return -1;
        }
    }

    private static void restoreMusicVolume() {
        if (volDownSavedVolume < 0) return;
        try {
            android.content.Context ctx = getSystemContext();
            if (ctx == null) return;
            android.media.AudioManager am =
                    (android.media.AudioManager) ctx.getSystemService(
                            android.content.Context.AUDIO_SERVICE);
            if (am == null) return;
            am.setStreamVolume(android.media.AudioManager.STREAM_MUSIC,
                    volDownSavedVolume, 0);
            XposedBridge.log(TAG + " volume restored to " + volDownSavedVolume);
        } catch (Throwable t) {
            XposedBridge.log(TAG + " volume restore err: " + t);
        }
    }

    // ─────────────────── 震动反馈 ───────────────────

    private static void vibrate() {
        try {
            android.content.Context ctx = getSystemContext();
            if (ctx == null) return;
            android.os.Vibrator v =
                    (android.os.Vibrator) ctx.getSystemService(
                            android.content.Context.VIBRATOR_SERVICE);
            if (v == null) return;
            if (android.os.Build.VERSION.SDK_INT >= 26) {
                v.vibrate(android.os.VibrationEffect.createOneShot(
                        40, android.os.VibrationEffect.DEFAULT_AMPLITUDE));
            } else {
                v.vibrate(40);
            }
        } catch (Throwable t) {
            XposedBridge.log(TAG + " vibrate err: " + t);
        }
    }

    /** system_server 发广播到答案 app */
    private static void sendBroadcast(String which) {
        try {
            android.content.Context ctx = getSystemContext();
            if (ctx == null) { XposedBridge.log(TAG + " no system context"); return; }
            android.content.Intent i = new android.content.Intent(ACTION);
            i.setPackage(TARGET_APP);
            i.putExtra("secret", SECRET);
            i.putExtra("which", which);
            i.addFlags(android.content.Intent.FLAG_RECEIVER_FOREGROUND);
            // ToggleReceiver 上挂了签名级权限 com.air.mpprobe.TOGGLE_PERM
            // （review 2026-11-30 C20）。这里不需要声明持有该权限：
            // AOSP 的 ActivityManagerService.checkComponentPermission 对
            // uid 0 / Process.SYSTEM_UID(1000) 直接返回 GRANTED，
            // system_server 永远能发出去 —— 被拦住的是第三方 app。
            ctx.sendBroadcast(i);
            XposedBridge.log(TAG + " broadcast sent: " + which);
        } catch (Throwable t) {
            XposedBridge.log(TAG + " broadcast err: " + t);
        }
    }

    /** 拿 system_server 的 Context（多种反射路径，任一成功即可） */
    private static android.content.Context getSystemContext() {
        try {
            // ActivityManager.getService() 是 @hide API，android.jar 里没有，反射调用
            java.lang.reflect.Method gs = android.app.ActivityManager.class
                    .getDeclaredMethod("getService");
            gs.setAccessible(true);
            Object am = gs.invoke(null);
            if (am != null) {
                java.lang.reflect.Field f = findField(am.getClass(), "mContext");
                if (f != null) {
                    f.setAccessible(true);
                    Object c = f.get(am);
                    if (c instanceof android.content.Context) return (android.content.Context) c;
                }
            }
        } catch (Throwable ignored) {}
        try {
            java.lang.reflect.Method m = Class.forName("android.app.ActivityThread")
                    .getDeclaredMethod("currentApplication");
            m.setAccessible(true);
            Object app = m.invoke(null);
            if (app instanceof android.content.Context) return (android.content.Context) app;
        } catch (Throwable ignored) {}
        try {
            java.lang.reflect.Field f = Class.forName("android.app.ActivityThread")
                    .getDeclaredField("sCurrentActivityThread");
            f.setAccessible(true);
            Object at = f.get(null);
            java.lang.reflect.Field fc = at.getClass().getDeclaredField("mSystemContext");
            fc.setAccessible(true);
            Object c = fc.get(at);
            if (c instanceof android.content.Context) return (android.content.Context) c;
        } catch (Throwable ignored) {}
        return null;
    }

    private static java.lang.reflect.Field findField(Class<?> c, String name) {
        Class<?> cur = c;
        while (cur != null) {
            try { return cur.getDeclaredField(name); } catch (Throwable ignored) {}
            cur = cur.getSuperclass();
        }
        return null;
    }
}
