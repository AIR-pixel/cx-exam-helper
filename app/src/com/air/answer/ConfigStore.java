package com.air.mpprobe;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;

import java.io.File;
import java.io.FileInputStream;

/**
 * ConfigStore —— 服务地址 + 直连模型配置。
 *
 * 两套互不干扰的通道：
 *   1. endpoint   PC 端服务地址（默认 http://127.0.0.1:18888/answer）
 *                 双写 SharedPreferences + flag 文件（root/脚本可改）
 *   2. api*       手机端直连模型（OpenAI 兼容接口）
 *                 **只写 SharedPreferences（MODE_PRIVATE），不落任何明文文件**
 *
 * 关于密钥：
 *   · 只存在 app 私有 SharedPreferences 里（/data/data/<pkg>/shared_prefs/config.xml，
 *     权限 0600，其它 app 读不到）
 *   · 不写 /data/data/<pkg>/files/ 下的任何文件（endpoint 那套双写机制对 key 禁用）
 *   · 日志只打「已配置 / 未配置」或掩码（maskApiKey），任何路径都不打印明文
 */
public final class ConfigStore {
    private static final String TAG = "AnsCfg";
    private static final String SP_NAME = "config";
    private static final String K_ENDPOINT = "endpoint";
    private static final String K_API_BASE = "apiBase";
    private static final String K_API_KEY = "apiKey";
    private static final String K_API_MODEL = "apiModel";
    /** 截图宽度档位：0=低(540) 1=中(720，默认) 2=高(1080) 3=原始 */
    private static final String K_SHOT_SCALE = "shotScale";
    public static final String DEFAULT_ENDPOINT = "http://127.0.0.1:18888/answer";
    public static final String DEFAULT_API_BASE = "https://api.deepseek.com/v1";
    public static final String DEFAULT_API_MODEL = "deepseek-chat";
    private static final String FLAG = "/data/data/com.air.mpprobe/files/endpoint.txt";

    private static SharedPreferences sp;
    private static volatile String endpoint = DEFAULT_ENDPOINT;
    private static volatile String apiBase = DEFAULT_API_BASE;
    private static volatile String apiKey = "";
    private static volatile String apiModel = DEFAULT_API_MODEL;
    private static volatile int shotScale = 1;

    public static void init(Context c) {
        if (sp != null) return;
        sp = c.getApplicationContext().getSharedPreferences(SP_NAME, Context.MODE_PRIVATE);
        String fromSp = sp.getString(K_ENDPOINT, DEFAULT_ENDPOINT);
        String fromFile = readEndpointFile();
        endpoint = (fromFile != null && !fromFile.isEmpty()) ? fromFile : fromSp;
        // 密钥三项只从 SharedPreferences 读，不读任何文件
        apiBase = sp.getString(K_API_BASE, DEFAULT_API_BASE);
        apiKey = sp.getString(K_API_KEY, "");
        apiModel = sp.getString(K_API_MODEL, DEFAULT_API_MODEL);
        shotScale = sp.getInt(K_SHOT_SCALE, 1);
        Log.d(TAG, "endpoint=" + endpoint + " (file=" + fromFile + " sp=" + fromSp + ")");
        // 只打「有没有配」，绝不打 key 本身
        Log.d(TAG, "direct api: base=" + apiBase + " model=" + apiModel
                + " key=" + (apiKey == null || apiKey.isEmpty() ? "未配置" : "已配置"));
    }

    public static String endpoint() { return endpoint; }

    /** 配置页/外部设置新地址，同时写 SP 和 flag 文件 */
    public static void setEndpoint(String url) {
        if (url == null || url.trim().isEmpty()) url = DEFAULT_ENDPOINT;
        endpoint = url.trim();
        if (sp != null) sp.edit().putString(K_ENDPOINT, endpoint).apply();
        try {
            File dir = new File("/data/data/com.air.mpprobe/files");
            if (!dir.exists()) dir.mkdirs();
            java.io.FileOutputStream fos = new java.io.FileOutputStream(new File(dir, "endpoint.txt"), false);
            try { fos.write(endpoint.getBytes("utf-8")); } finally { fos.close(); }
        } catch (Throwable t) {
            Log.w(TAG, "write endpoint flag failed: " + t.getMessage());
        }
        Log.d(TAG, "endpoint set to " + endpoint);
    }

    // ─────────────────── 直连模型配置（只写 SharedPreferences） ───────────────────

    public static String apiBase() {
        return (apiBase == null || apiBase.trim().isEmpty()) ? DEFAULT_API_BASE : apiBase;
    }
    public static String apiModel() {
        return (apiModel == null || apiModel.trim().isEmpty()) ? DEFAULT_API_MODEL : apiModel;
    }

    /**
     * 截图宽度档位。
     *
     * 2026-12-09 air：「那台机器还反应回答正确率很低，会不会还是有ocr残留
     * 或者是截图问题，如果是分辨率问题是不是可以来个选项自行选择」
     *
     * 正确率低的可能原因之一是小图看不清 —— 720 宽对纯文字题够用，
     * 但带公式、化学式、电路图、表格的题会糊。档位让用户自己权衡：
     *
     *   0 = 540 宽  ~53KB  最快，纯文字题够用
     *   1 = 720 宽  ~89KB  默认，实测性价比最高
     *   2 = 1080 宽 ~242KB 公式/图表题，慢约 3s
     *   3 = 原始   视机型   最清晰，最慢
     *
     * 实测（同一张试卷图）：1080/q85 242KB 8835ms → 720/q60 89KB 5637ms
     * → 540/q50 53KB 6545ms。瓶颈是模型推理不是传输，所以 540 反而更慢
     * （模型要"猜"更多）。默认 720。
     */
    public static int shotScale() { return shotScale; }

    /** 实际用的目标宽度；0 表示不缩放（用原始宽度） */
    public static int shotWidth(int originalWidth) {
        switch (shotScale) {
            case 0: return 540;
            case 2: return 1080;
            case 3: return 0;          // 0 = 不缩放
            default: return 720;
        }
    }

    /** JPEG 质量跟着档位走：图越大质量可以越低，图小则要保清晰度 */
    public static int shotQuality() {
        switch (shotScale) {
            case 0: return 55;
            case 2: return 70;
            case 3: return 80;
            default: return 60;
        }
    }

    public static void setShotScale(int v) {
        shotScale = (v < 0 || v > 3) ? 1 : v;
        if (sp != null) sp.edit().putInt(K_SHOT_SCALE, shotScale).apply();
        Log.d(TAG, "shot scale set to " + shotScale);
    }

    /** 档位的中文说明，给 UI 用 */
    public static String shotScaleLabel(int v) {
        switch (v) {
            case 0: return "低 · 540 宽（最快，纯文字题）";
            case 2: return "高 · 1080 宽（公式/图表题，慢约 3s）";
            case 3: return "原始分辨率（最清晰，最慢）";
            default: return "中 · 720 宽（默认，推荐）";
        }
    }

    /** 仅供网络请求读取；不要打印、不要写文件、不要塞进任何 dump */
    static String apiKeyRaw() { return apiKey == null ? "" : apiKey; }

    /** 是否已配置密钥 —— 决定走直连还是走 PC */
    public static boolean hasApiKey() {
        String k = apiKey;
        return k != null && !k.trim().isEmpty();
    }

    /**
     * 掩码后的密钥，状态页/日志里只能出现这个形式。
     * 最多露出前 4 位（sk-x），不足 8 位一律全掩。
     */
    public static String maskApiKey() {
        String k = apiKey == null ? "" : apiKey.trim();
        if (k.isEmpty()) return "未配置";
        if (k.length() < 8) return "****";
        return k.substring(0, 4) + "****";
    }

    public static void setApiBase(String v) {
        apiBase = (v == null || v.trim().isEmpty()) ? DEFAULT_API_BASE : v.trim();
        if (sp != null) sp.edit().putString(K_API_BASE, apiBase).apply();
        Log.d(TAG, "api base set to " + apiBase);
    }

    public static void setApiKey(String v) {
        apiKey = v == null ? "" : v.trim();
        if (sp != null) sp.edit().putString(K_API_KEY, apiKey).apply();
        // 只记「配了没有」，不记内容
        Log.d(TAG, "api key " + (apiKey.isEmpty() ? "已清除" : "已配置"));
    }

    public static void setApiModel(String v) {
        apiModel = (v == null || v.trim().isEmpty()) ? DEFAULT_API_MODEL : v.trim();
        if (sp != null) sp.edit().putString(K_API_MODEL, apiModel).apply();
        Log.d(TAG, "api model set to " + apiModel);
    }

    /** 一键清掉直连配置（base/model 回默认，key 清空） */
    public static void clearApi() {
        apiBase = DEFAULT_API_BASE;
        apiModel = DEFAULT_API_MODEL;
        apiKey = "";
        if (sp != null) {
            sp.edit()
              .putString(K_API_BASE, apiBase)
              .putString(K_API_MODEL, apiModel)
              .remove(K_API_KEY)
              .apply();
        }
        Log.d(TAG, "direct api cleared");
    }

    private static String readEndpointFile() {
        try {
            File f = new File(FLAG);
            if (!f.exists() || f.length() > 512) return null;
            byte[] b = new byte[(int) f.length()];
            FileInputStream fis = new FileInputStream(f);
            try {
                int off = 0;
                while (off < b.length) {
                    int r = fis.read(b, off, b.length - off);
                    if (r < 0) break;
                    off += r;
                }
            } finally { fis.close(); }
            return new String(b, "utf-8").trim();
        } catch (Throwable t) {
            return null;
        }
    }

    private ConfigStore() {}
}
