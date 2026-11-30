package com.air.mpprobe;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

/**
 * ToggleStore —— 两个独立开关的持久化 + 状态广播。
 *
 *   overlayOn : 只控制浮层显隐；读题/作答照常进行（"先别挡着我，但继续答"）
 *   appOn     : 总开关；关掉后 onAccessibilityEvent 直接 return，浮层也隐藏
 *
 * 状态双写：
 *   - SharedPreferences（App 自己读，速度快）
 *   - /data/data/com.air.mpprobe/files/{overlay,app}.flag（root 脚本/音量键 daemon 可改）
 *   flag 文件用 "1"/"0"，和 SKIP 模块那套 flag 同目录同风格。
 *
 * 注意：flag 文件只是"外部可写的镜像"，App 内部以 SP 为准；
 * 外部改 flag 后需 force-stop 重绑服务才生效（和 SKIP 一致），
 * 音量键双击路径直接改内存状态并回写两边，即时生效。
 */
public final class ToggleStore {
    private static final String TAG = "AnsToggle";
    private static final String SP_NAME = "toggle";
    private static final String K_OVERLAY = "overlayOn";
    private static final String K_APP = "appOn";
    private static final String K_TREEDUMP = "treeDumpOn";
    private static final String FLAG_DIR = "/data/data/com.air.mpprobe/files";

    /**
     * 跨进程共享状态文件（app 写、system_server 读）。
     *
     * 放 /data/local/tmp 而不是 app 私有目录：app_data_file 的 SELinux 标签
     * 让 system_server 读不了，而 shell_data_file 可以。
     */
    private static final String SHARED_STATE = "/data/local/tmp/cx-ovstate";

    private static SharedPreferences sp;
    private static volatile boolean overlayOn = true;
    private static volatile boolean appOn = true;
    private static volatile boolean treeDumpOn = false;

    public static void init(Context c) {
        if (sp != null) return;
        sp = c.getApplicationContext().getSharedPreferences(SP_NAME, Context.MODE_PRIVATE);
        overlayOn = sp.getBoolean(K_OVERLAY, true);
        appOn = sp.getBoolean(K_APP, true);
        treeDumpOn = sp.getBoolean(K_TREEDUMP, false);
        // 若 flag 文件存在，以文件为准（方便 root 脚本预设开机状态）
        Boolean o = readFlag("overlay.flag");
        Boolean a = readFlag("app.flag");
        Boolean d = readFlag("treedump.flag");
        if (o != null) overlayOn = o;
        if (a != null) appOn = a;
        if (d != null) treeDumpOn = d;
        writeAll();
        Log.d(TAG, "init overlay=" + overlayOn + " app=" + appOn + " treeDump=" + treeDumpOn);
    }

    public static boolean overlayOn() { return overlayOn; }
    public static boolean appOn() { return appOn; }
    /** 诊断开关：图片题拿不到 targetUrl 时打开，把整棵 a11y 树打进日志 */
    public static boolean treeDumpOn() { return treeDumpOn; }

    public static boolean toggleTreeDump() {
        treeDumpOn = !treeDumpOn;
        persist();
        Log.d(TAG, "treeDump -> " + treeDumpOn);
        return treeDumpOn;
    }

    public static boolean toggleOverlay() {
        overlayOn = !overlayOn;
        persist();
        Log.d(TAG, "overlay -> " + overlayOn);
        return overlayOn;
    }

    public static boolean toggleApp() {
        appOn = !appOn;
        persist();
        Log.d(TAG, "app -> " + appOn);
        return appOn;
    }

    private static void persist() {
        if (sp != null) sp.edit()
                .putBoolean(K_OVERLAY, overlayOn)
                .putBoolean(K_APP, appOn)
                .putBoolean(K_TREEDUMP, treeDumpOn)
                .apply();
        writeAll();
    }

    private static void writeAll() {
        writeFlag("overlay.flag", overlayOn);
        writeFlag("app.flag", appOn);
        writeFlag("treedump.flag", treeDumpOn);
        writeSharedState();
    }

    /**
     * 把状态写到 /data/local/tmp，给 Xposed 模块（system_server）读。
     *
     * 为什么需要这个：Vol+ 单击要变成「浮层存在时才触发识别，否则正常调音量」。
     * 判断浮层在不在，只能靠 Xposed 模块读状态 —— 但它跑在 system_server
     * （uid 1000 / SELinux system_server），读不了 app 私有目录。
     * 实测：
     *   system 读 /data/data/com.air.mpprobe/files/overlay.flag → Permission denied
     *   system 写 /data/local/tmp/xxx                       → Permission denied
     *   app    写 /data/local/tmp/xxx                       → OK
     *   system 读 /data/local/tmp/xxx                       → OK
     *
     * 所以方向是「app 写、system_server 读」。/data/local/tmp 是 0777 且
     * SELinux 为 shell_data_file，system_server 域对它可读。
     *
     * 内容用简单 key=value，避免 JSON 解析（Xposed 侧不想引入依赖）：
     *   overlay=1
     *   app=1
     */
    /**
     * 写跨进程状态文件。
     *
     * review 2026-11-30（C3）：原来用 `new FileOutputStream(f, false)` 先
     * truncate 再 write，truncate 和 write 之间文件是空的或半截的，而
     * system_server 侧找不到 "overlay=" 就返回 false → Vol+ 被当普通音量键
     * 放行，功能静默失效。
     *
     * ⚠️ 这里不能用「临时文件 + renameTo」。
     * /data/local/tmp 是 drwxrwx--x，app（uid 10225）只有执行/进入权限，
     * **不能创建新文件**，只能写已存在且 chmod 666 的文件。
     * 实测：`cx-ovstate.tmp: open failed: EACCES (Permission denied)`。
     *
     * 所以改成「原地覆盖 + 内容自校验」：
     *   1. 先写一个完整、可解析的内容（不 truncate，用 setLength 之后整体写）
     *   2. 内容一次 write 落盘，正常情况下不会出现半截
     *   3. 读侧（VolKeyModule）有 10 秒 mtime 兜底，万一读到半截会沿用上次值
     *
     * 顺序也有讲究：先写 overlay 行再写 app 行 —— 读侧先找 "overlay="，
     * 保证它命中时后面的内容已经写完了。
     */
    private static void writeSharedState() {
        File f = new File(SHARED_STATE);
        try {
            String s = "overlay=" + (overlayOn ? "1" : "0")
                    + "\napp=" + (appOn ? "1" : "0") + "\n";
            byte[] b = s.getBytes(StandardCharsets.UTF_8);

            // 不用 FileOutputStream(f, false)：它先 truncate，中间窗口文件是空的。
            // 用 RandomAccessFile 一次写完再截断到实际长度，窗口更小。
            try (java.io.RandomAccessFile raf =
                         new java.io.RandomAccessFile(f, "rw")) {
                raf.seek(0);
                raf.write(b);
                raf.setLength(b.length);
                try { raf.getFD().sync(); } catch (Throwable ignored) {}
            }
            // 权限放开，确保 system_server 能读（不同 ROM 的 umask 不一样）
            try { f.setReadable(true, false); } catch (Throwable ignored) {}
        } catch (Throwable t) {
            Log.w(TAG, "writeSharedState failed: " + t.getMessage());
            // 兜底：RandomAccessFile 不可用时退回原来的直接写
            try (FileOutputStream fos = new FileOutputStream(f, false)) {
                fos.write(("overlay=" + (overlayOn ? "1" : "0")
                        + "\napp=" + (appOn ? "1" : "0") + "\n")
                        .getBytes(StandardCharsets.UTF_8));
            } catch (Throwable t2) {
                Log.w(TAG, "writeSharedState fallback also failed: " + t2.getMessage());
            }
        }
    }

    private static Boolean readFlag(String name) {
        try {
            byte[] b = readFile(new File(FLAG_DIR, name));
            String s = new String(b, StandardCharsets.UTF_8).trim();
            if ("0".equals(s)) return Boolean.FALSE;
            if ("1".equals(s)) return Boolean.TRUE;
        } catch (Throwable ignored) {}
        return null;
    }

    private static void writeFlag(String name, boolean on) {
        try {
            File dir = new File(FLAG_DIR);
            if (!dir.exists()) dir.mkdirs();
            try (FileOutputStream fos = new FileOutputStream(new File(dir, name), false)) {
                fos.write((on ? "1" : "0").getBytes(StandardCharsets.UTF_8));
            }
        } catch (Throwable t) {
            Log.w(TAG, "writeFlag " + name + " failed: " + t.getMessage());
        }
    }

    private static byte[] readFile(File f) throws IOException {
        if (!f.exists()) throw new IOException("missing");
        int n = (int) f.length();
        byte[] b = new byte[Math.max(n, 1)];
        java.io.FileInputStream fis = new java.io.FileInputStream(f);
        try {
            int off = 0;
            while (off < b.length) {
                int r = fis.read(b, off, b.length - off);
                if (r < 0) break;
                off += r;
            }
            return b;
        } finally { fis.close(); }
    }

    private ToggleStore() {}
}
