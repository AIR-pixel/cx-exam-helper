package com.air.mpprobe;

import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * Bus —— ReaderService ↔ 叠层 Activity 的进程内静态总线。
 *
 * v2 起带上了 source / type / ms：
 *   source 决定叠层配色（qoder=绿、cache=灰、none/error=红）
 *   type   决定叠层宽度（简答题要更宽）
 * 另加 setListener 时的「立即回放当前值」语义，避免叠层后启动错过已到达的答案。
 */
public final class Bus {

    /** 一次完整答案 */
    public static final class Msg {
        public final String question;
        public final String answer;
        public final String source;   // qoder | cache | heuristic | none | error
        public final String type;      // single | multi | judge | blank | short | ""
        public final long ms;
        public final long at;
        /** 多题识别时这一屏答了几道；单题/文本路径恒为 1 */
        public final int count;

        Msg(String q, String a, String s, String t, long ms) {
            this(q, a, s, t, ms, 1);
        }

        Msg(String q, String a, String s, String t, long ms, int count) {
            this.question = q == null ? "" : q;
            this.answer = a == null ? "" : a;
            this.source = s == null ? "" : s;
            this.type = t == null ? "" : t;
            this.ms = ms;
            this.count = Math.max(1, count);
            this.at = System.currentTimeMillis();
        }
    }

    public interface Listener {
        void onUpdate(Msg m);
        void onStatus(String text, String kind);
    }

    private static volatile Msg last = new Msg("", "", "", "", 0);
    private static volatile String status = "初始化中…";
    private static volatile String statusKind = "off";

    private static final List<Listener> listeners = new CopyOnWriteArrayList<>();

    public static synchronized void setListener(Listener l) {
        if (l != null && !listeners.contains(l)) listeners.add(l);
    }

    public static synchronized void removeListener(Listener l) {
        if (l != null) listeners.remove(l);
    }

    public static Msg last() { return last; }
    public static String status() { return status; }
    public static String statusKind() { return statusKind; }

    /**
     * 抑制叠层显示（配置页在前台时用）。
     *
     * 叠层是 TYPE_ACCESSIBILITY_OVERLAY，层级高于普通 Activity，
     * 打开自己的配置页时会被它盖住。这里给一个全局开关，
     * ReaderService 在展示/刷新叠层前检查。
     */
    private static volatile boolean suppressOverlay = false;
    public static boolean suppressOverlay() { return suppressOverlay; }
    public static void setSuppressOverlay(boolean v) { suppressOverlay = v; }

    /** 一条答案到达（带题目原文 + 来源 + 题型） */
    public static void publishV2(String question, String answer, String source, String type, long ms) {
        publishV2(question, answer, source, type, ms, 1);
    }

    public static void publishV2(String question, String answer, String source, String type,
                                 long ms, int count) {
        Msg m = new Msg(question, answer, source, type, ms, count);
        last = m;
        for (Listener l : listeners) {
            try { l.onUpdate(m); } catch (Throwable ignored) {}
        }
    }

    /** 状态行（a11y 连接/断开/错误） */
    public static void publishStatus(String text, String kind) {
        status = text == null ? "" : text;
        statusKind = kind == null ? "" : kind;
        for (Listener l : listeners) {
            try { l.onStatus(status, statusKind); } catch (Throwable ignored) {}
        }
    }

    // ── v1 兼容：旧叠层代码还在用这两个 ──
    public static String question() { return last.question; }
    public static String answer() { return last.answer; }
    public static long updatedAt() { return last.at; }

    private Bus() {}
}