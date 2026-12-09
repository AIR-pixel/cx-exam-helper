package com.air.mpprobe;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * Main —— 只是一个配置页，不再承载叠层。
 *
 * 叠层已搬进 ReaderService（TYPE_ACCESSIBILITY_OVERLAY），
 * 因为普通 Activity 会被后启动的前台应用盖掉。
 *
 * 这个页面负责：
 *   · 打开无障碍设置，让人手动启用 ReaderService
 *   · 显示当前 Bus 上的状态（a11y 是否连上、最近一次解析来源）
 *   · 配置「直连模型」（API Base / Key / 模型名）—— 配了 Key 就完全不依赖 PC
 *   · 手动触发一次读题（调试用）
 */
public class Main extends Activity {

    private TextView stat;
    private Button masterBtn;
    private EditText apiKeyEt;
    private Button captureAuthBtn;

    /** 粗略判断有没有 root（只用于状态显示，不准也不影响功能） */
    private static boolean hasRootDevice() {
        String[] paths = {"/system/bin/su", "/system/xbin/su", "/sbin/su"};
        for (String p : paths) {
            if (new java.io.File(p).exists()) return true;
        }
        return false;
    }

    /** 授权截图按钮：无 root 设备必须点一次 */
    private void refreshCaptureBtn() {
        if (captureAuthBtn == null) return;
        captureAuthBtn.setText(ScreenCapture.isAuthorized()
                ? "截图授权：已授权 ✓（点此重新授权）"
                : "截图授权：未授权（无 root 设备必点）");
    }

    @Override protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        if (req == ScreenCapture.REQUEST_CODE) {
            ScreenCapture.onActivityResult(this, res, data);
            refreshCaptureBtn();
            Bus.publishStatus(ScreenCapture.isAuthorized()
                    ? "截图已授权，主动识别将整屏发给模型" : "截图授权被取消",
                    ScreenCapture.isAuthorized() ? "ok" : "err");
        }
    }

    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);

        // 配置项变多后（直连三项 + 服务地址 + 各种开关）会超出屏幕高度，
        // 外面包一层 ScrollView，否则底部的状态区永远滑不到。
        android.widget.ScrollView scroll = new android.widget.ScrollView(this);
        scroll.setBackgroundColor(0xFFFFFFFF);
        scroll.setFillViewport(true);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(48, 96, 48, 48);
        // 必须给不透明背景：默认窗口背景是透明的，底下的 MockExam / 学习通
        // 会透上来，看起来像自己页面被盖住了（实测截图里题干和选项都透出来）。
        root.setBackgroundColor(0xFFFFFFFF);
        // 状态文字是浅灰，深色底上才看得清；这里统一改深色

        TextView title = new TextView(this);
        title.setText("Text Reader Helper");
        title.setTextSize(26);
        title.setTextColor(0xFF111111);

        TextView hint = new TextView(this);
        hint.setText("1. 打开无障碍，启用「文本解析辅助」\n"
                   + "2. 启动目标应用\n"
                   + "3. 叠层由无障碍服务绘制，会压在所有界面之上\n"
                   + "4. 叠层右下角有「识别」「快」两个按钮，点了就解析当前屏\n\n"
                   + "叠层不可截图（LSPosed SKIP_SCREENSHOT）。");
        hint.setTextSize(15);
        hint.setTextColor(0xFF444444);
        hint.setPadding(0, 32, 0, 32);

        stat = new TextView(this);
        stat.setTextSize(14);
        stat.setTextColor(0xFF333333);
        stat.setPadding(0, 16, 0, 16);

        Button a11y = new Button(this);
        a11y.setText("打开无障碍设置");
        a11y.setOnClickListener(new View.OnClickListener() {
            public void onClick(View v) {
                startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
            }
        });

        // ── 服务地址（USB 用 127.0.0.1；无线填 PC 的 Tailscale IP 或局域网 IP）──
        // 只在「没配 API Key」时才会用到：配了 Key 就完全走直连，不碰这个地址。
        ConfigStore.init(this);
        final EditText ep = new EditText(this);
        ep.setHint("服务地址（可选，配了直连就不用填）");
        ep.setText(ConfigStore.endpoint());
        ep.setSingleLine(true);

        Button saveEp = new Button(this);
        saveEp.setText("保存服务地址");
        saveEp.setOnClickListener(new View.OnClickListener() {
            public void onClick(View v) {
                ConfigStore.setEndpoint(ep.getText().toString());
                dump();
            }
        });

        // ── 直连模型配置（OpenAI 兼容接口）──
        //
        // 配了 API Key 之后，手机自己就能完成「读题 → 请求模型 → 显示结果」，
        // 不再需要任何 PC 端服务。Key 只写进 MODE_PRIVATE 的 SharedPreferences，
        // 不落任何明文文件；界面上按密码框显示；状态栏只显示掩码。
        TextView apiTitle = new TextView(this);
        apiTitle.setText("直连模型（OpenAI 兼容）");
        apiTitle.setTextSize(18);
        apiTitle.setTextColor(0xFF111111);
        apiTitle.setPadding(0, 40, 0, 8);

        TextView apiNote = new TextView(this);
        apiNote.setText("填好 API Key 后手机可单独工作，不再需要电脑端服务。"
                + "Key 只存在本机应用私有存储里，不写任何明文文件。");
        apiNote.setTextSize(13);
        apiNote.setTextColor(0xFF666666);
        apiNote.setPadding(0, 0, 0, 16);

        final EditText apiBaseEt = new EditText(this);
        apiBaseEt.setHint("API Base URL，如 https://api.deepseek.com/v1");
        apiBaseEt.setText(ConfigStore.apiBase());
        apiBaseEt.setSingleLine(true);

        final EditText apiKeyEt = new EditText(this);
        apiKeyEt.setHint("API Key（留空 = 清除）");
        apiKeyEt.setText(ConfigStore.apiKeyRaw());
        apiKeyEt.setSingleLine(true);
        // 密码框：输入内容显示成圆点，不明文显示在屏幕上
        apiKeyEt.setInputType(android.text.InputType.TYPE_CLASS_TEXT
                | android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD);
        this.apiKeyEt = apiKeyEt;

        final EditText apiModelEt = new EditText(this);
        apiModelEt.setHint("模型名，如 deepseek-chat");
        apiModelEt.setText(ConfigStore.apiModel());
        apiModelEt.setSingleLine(true);

        Button saveApi = new Button(this);
        saveApi.setText("保存直连配置");
        saveApi.setOnClickListener(new View.OnClickListener() {
            public void onClick(View v) {
                String base = apiBaseEt.getText().toString();
                String model = apiModelEt.getText().toString();
                String k = apiKeyEt.getText().toString();

                // ── 防呆：key 框里填了 URL ──
                //
                // 2026-12-09 air 实测踩到：他把 https://openrouter.ai/api/v1
                // 粘进了 Key 框（三个框挨得近，粘贴时焦点在错的框），
                // 结果状态页显示「已启用（http****）」，请求发出去是
                // 401 Missing Authentication header。
                //
                // 这个错误极难自查：界面上 Key 框是圆点，看不出内容；
                // 错误信息说「Missing Authentication header」，听起来像
                // 程序没发头，实际上是头发了但值是 URL。
                //
                // 所以在保存时拦一道：key 不该以 http 开头、不该含 /。
                if (k.trim().toLowerCase().startsWith("http")
                        || k.trim().contains("/")) {
                    Bus.publishStatus("Key 框里填的是网址，不是 API Key。"
                            + "Key 形如 sk-xxx，不带 http、不带斜杠", "err");
                    dump();
                    return;
                }
                // base 反过来填了 key 的话也拦一下
                if (base.trim().startsWith("sk-")) {
                    Bus.publishStatus("Base 框里填的是 API Key，应该填网址", "err");
                    dump();
                    return;
                }

                ConfigStore.setApiBase(base);
                ConfigStore.setApiModel(model);
                // 留空视为「清除」，而不是「保持原值」——
                // 界面上本来就不显示旧 key（密码框），留空保存如果被当成
                // 「不改」用户就永远清不掉 key 了。
                ConfigStore.setApiKey(k);
                Bus.publishStatus(ConfigStore.hasApiKey()
                        ? "直连已配置（" + ConfigStore.maskApiKey() + "）" : "直连已清除", "ok");
                dump();
            }
        });

        Button clearApi = new Button(this);
        clearApi.setText("清除直连配置");
        clearApi.setTextColor(0xFF666666);
        clearApi.setOnClickListener(new View.OnClickListener() {
            public void onClick(View v) {
                ConfigStore.clearApi();
                apiBaseEt.setText(ConfigStore.apiBase());
                apiModelEt.setText(ConfigStore.apiModel());
                apiKeyEt.setText("");
                Bus.publishStatus("直连已清除", "off");
                dump();
            }
        });

        Button refresh = new Button(this);
        refresh.setText("刷新状态");
        refresh.setOnClickListener(new View.OnClickListener() {
            public void onClick(View v) { dump(); }
        });

        // ── 截图分辨率档位 ──
        //
        // 2026-12-09 air：「那台机器还反应回答正确率很低，会不会还是有ocr残留
        // 或者是截图问题，如果是分辨率问题是不是可以来个选项自行选择」
        //
        // 正确率低的可能原因之一是图太小看不清。720 宽对纯文字题够用，
        // 但带公式、化学式、电路图、表格的题会糊。给四档让用户自己试。
        final Button shotBtn = new Button(this);
        shotBtn.setText("截图分辨率：" + ConfigStore.shotScaleLabel(ConfigStore.shotScale()));
        shotBtn.setOnClickListener(new View.OnClickListener() {
            public void onClick(View v) {
                final int cur = ConfigStore.shotScale();
                final String[] labels = new String[]{
                        ConfigStore.shotScaleLabel(0),
                        ConfigStore.shotScaleLabel(1),
                        ConfigStore.shotScaleLabel(2),
                        ConfigStore.shotScaleLabel(3),
                };
                new android.app.AlertDialog.Builder(Main.this)
                        .setTitle("截图分辨率")
                        .setSingleChoiceItems(labels, cur, new android.content.DialogInterface.OnClickListener() {
                            public void onClick(android.content.DialogInterface d, int which) {
                                ConfigStore.setShotScale(which);
                                shotBtn.setText("截图分辨率："
                                        + ConfigStore.shotScaleLabel(ConfigStore.shotScale()));
                                Bus.publishStatus("分辨率已改为 "
                                        + ConfigStore.shotScaleLabel(which), "ok");
                                d.dismiss();
                                dump();
                            }
                        })
                        .setNegativeButton("取消", null)
                        .show();
            }
        });

        // ── 截图授权（无 root 设备的截屏通道）──
        //
        // 2026-12-09 air：「识别题目直接走截图发给模型，你还走什么分类」
        // 无 root 设备靠 MediaProjection 截图，需要先在系统弹窗授权一次。
        // 授权令牌只存内存，进程重启后要重新点 —— 符合「避嫌避险」。
        captureAuthBtn = new Button(this);
        captureAuthBtn.setOnClickListener(new View.OnClickListener() {
            public void onClick(View v) {
                Intent intent = ScreenCapture.createAuthorizeIntent(Main.this);
                if (intent == null) {
                    Bus.publishStatus("这台设备不支持截图授权", "err");
                    return;
                }
                try {
                    startActivityForResult(intent, ScreenCapture.REQUEST_CODE);
                } catch (Throwable t) {
                    Bus.publishStatus("授权弹窗失败：" + t.getMessage(), "err");
                }
            }
        });
        refreshCaptureBtn();

        // ── 总开关：不停服务，只让叠层/截屏不工作 ──
        // 对应音量键 Vol-×2，适合临时收手又不想重开无障碍。
        final Button master = new Button(this);
        masterBtn = master;
        master.setOnClickListener(new View.OnClickListener() {
            public void onClick(View v) {
                boolean now = ToggleStore.toggleApp();
                if (!now) Bus.publishStatus("总开关已关（不再读屏）", "off");
                else Bus.publishStatus("总开关已开", "ok");
                dump();
            }
        });

        // ── 彻底关闭：注销无障碍 + 退进程 ──
        // 关无障碍是唯一能让进程真正退出的办法：只要服务还注册着，
        // 系统会立刻把进程拉起来（force-stop 后几秒又回来）。
        // 注销后进程失去前台服务身份，stopSelf + Process.killProcess 才能退干净。
        final Button shutdown = new Button(this);
        shutdown.setText("彻底关闭（注销无障碍并退出）");
        shutdown.setTextColor(0xFFFF5252);
        shutdown.setOnClickListener(new View.OnClickListener() {
            public void onClick(View v) {
                new android.app.AlertDialog.Builder(Main.this)
                    .setTitle("彻底关闭文本解析辅助？")
                    .setMessage("将注销无障碍服务并退出进程。\n"
                              + "之后要重新启用，需回本页点「打开无障碍设置」。\n\n"
                              + "注意：LSPosed 音量键 hook 仍驻留 system_server，"
                              + "要完全停用需在 LSPosed 里关掉模块并重启。")
                    .setPositiveButton("彻底关闭", new android.content.DialogInterface.OnClickListener() {
                        public void onClick(android.content.DialogInterface d, int w) { shutdownAll(); }
                    })
                    .setNegativeButton("取消", null)
                    .show();
            }
        });

        // 诊断开关：图片题拿不到 targetUrl 时打开，把整棵 a11y 树打进 logcat。
        // 平时关着——每道图片题都 dump 一棵树会把日志淹掉。
        final Button treeDump = new Button(this);
        treeDump.setText(ToggleStore.treeDumpOn() ? "诊断：a11y 树 dump 开" : "诊断：a11y 树 dump 关");
        treeDump.setTextColor(0xFF666666);
        treeDump.setOnClickListener(new View.OnClickListener() {
            public void onClick(View v) {
                boolean on = ToggleStore.toggleTreeDump();
                treeDump.setText(on ? "诊断：a11y 树 dump 开" : "诊断：a11y 树 dump 关");
                Bus.publishStatus(on ? "下次图片题会打印节点树（logcat -s AnsReader）" : "诊断已关闭", "ok");
            }
        });

        root.addView(title);
        root.addView(hint);
        root.addView(new TextView(this)); // 间距
        root.addView(apiTitle);
        root.addView(apiNote);
        root.addView(apiBaseEt);
        root.addView(apiKeyEt);
        root.addView(apiModelEt);
        root.addView(saveApi);
        root.addView(clearApi);
        root.addView(new TextView(this)); // 间距
        root.addView(ep);
        root.addView(saveEp);
        root.addView(a11y);
        root.addView(refresh);
        root.addView(shotBtn);
        root.addView(captureAuthBtn);
        root.addView(master);
        root.addView(treeDump);
        root.addView(shutdown);
        root.addView(stat);
        scroll.addView(root);
        setContentView(scroll);
        dump();
    }

    private void dump() {
        Bus.Msg m = Bus.last();
        StringBuilder sb = new StringBuilder();
        // 密钥只显示掩码（前 4 位 + ****），任何地方都不出明文
        sb.append("直连模型：").append(ConfigStore.hasApiKey() ? "已启用" : "未配置")
          .append(ConfigStore.hasApiKey() ? "（" + ConfigStore.maskApiKey() + "）" : "")
          .append('\n');
        if (ConfigStore.hasApiKey()) {
            sb.append("  Base：").append(ConfigStore.apiBase()).append('\n')
              .append("  模型：").append(ConfigStore.apiModel()).append('\n')
              .append("  工作方式：手机直连，不经过电脑端\n");
        }
        sb.append("服务地址：").append(ConfigStore.endpoint()).append('\n');
        sb.append("总开关：").append(ToggleStore.appOn() ? "开" : "关").append('\n');
        sb.append("叠层：").append(ToggleStore.overlayOn() ? "显示" : "隐藏").append('\n');
        sb.append("截图分辨率：").append(ConfigStore.shotScaleLabel(ConfigStore.shotScale())).append('\n');
        sb.append("截图通道：").append(hasRootDevice()
                ? "root（su screencap）"
                : (ScreenCapture.isAuthorized() ? "无 root（MediaProjection 已授权）"
                                                : "无 root（未授权，需点上方按钮）")).append('\n');

        // ── 无障碍服务是否真的在跑 ──
        //
        // 为什么必须查：上面那两行只读 flag 文件，而 flag 和「服务有没有被系统
        // 绑定」是两件独立的事。2026-11-27 踩到：无障碍注册被别的 App 挤掉
        // （enabled_accessibility_services 里只剩一个健身 App），ReaderService
        // 根本没绑定 → 浮层压根没创建，但界面照样显示「叠层：显示 / 弹窗已打开」。
        // 用户看到的是一句彻底的谎话，还以为程序坏了。
        //
        // 判据用 isServiceRunning：ReaderService 在 onServiceConnected 时置位，
        // onUnbind/onDestroy 清位。比读 Settings.Secure 准 —— 后者只是"注册过"，
        // 不代表当前真的绑上了（绑定还要过一遍系统校验，可能失败）。
        boolean alive = ReaderService.isServiceRunning();
        if (!alive) {
            sb.append("⚠ 无障碍服务未运行 —— 浮层不会出现\n")
              .append("   去「设置 → 无障碍 → 文本解析辅助」打开\n");
        }
        // 状态行：服务没跑时不能照抄 Bus.status()。
        //
        // Bus 里存的是「上次服务运行时写下的最后一句话」，服务解绑后不会自动清。
        // 实测踩到：无障碍被关掉后，这里仍显示「a11y 已连接 · 音量加按一下识别」——
        // 和上面那行「服务未运行」直接打架，用户不知道该信哪个。
        // 以实时检测为准。
        sb.append("状态：")
          .append(alive ? Bus.status() : "服务未运行（上面的状态已过期）")
          .append('\n');
        if (m != null && !m.answer.isEmpty()) {
            sb.append("来源：").append(m.source)
              .append("  题型：").append(m.type.isEmpty() ? "-" : m.type)
              .append("  耗时：").append(m.ms).append("ms\n");
            sb.append("结果：").append(m.answer);
        } else {
            sb.append("尚无结果");
        }
        stat.setText(sb.toString());
        // 总开关按钮文案跟着状态走
        if (masterBtn != null) masterBtn.setText(ToggleStore.appOn() ? "总开关：开（点此关闭）" : "总开关：关（点此开启）");
    }

    /** 彻底关闭：注销无障碍 → 停叠层 → 杀进程 */
    private void shutdownAll() {
        try {
            // 1. 先让叠层消失，避免注销瞬间留个残影在屏幕上
            Bus.publishStatus("正在关闭…", "off");
            ReaderService.hideOverlayNow();
        } catch (Throwable t) {
            android.util.Log.w("Main", "shutdown hide: " + t);
        }

        // 2. 注销无障碍服务。
        //    只 force-stop 不够：服务注册在 Settings.Secure 里，系统会立刻把
        //    进程重新拉起来（实测 force-stop 后 5 秒进程又出现）。
        //    而 Settings.Secure.putString 需要 WRITE_SECURE_SETTINGS，普通应用
        //    写会静默失败（实测：进程退了、注册还在）。只有 disableSelf() 有效。
        ReaderService.disableSelfNow();
        android.util.Log.i("Main", "shutdown: disableSelf issued");

        // 3. 停服务 + 杀进程。
        //    给系统 400ms 处理注销：实测 disableSelf 走 Binder 异步回来，
        //    立刻 kill 会让 unbind 来不及完成，注册残留。
        //    400ms 后如果还在（极少数机型慢），靠 force-stop 兜底也够了。
        new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(
                new Runnable() {
                    public void run() {
                        android.util.Log.i("Main", "shutdown: stopping service and killing process");
                        try { stopService(new Intent(Main.this, ReaderService.class)); } catch (Throwable ignored) { }
                        finishAndRemoveTask();
                        android.os.Process.killProcess(android.os.Process.myPid());
                    }
                }, 400);
    }

    @Override protected void onResume() {
        super.onResume();
        // 叠层是 TYPE_ACCESSIBILITY_OVERLAY，会盖在自己的配置页上（实测截图里
        // 叠层正好压在题干和按钮中间）。进本页就先把叠层藏起来，离开再恢复。
        Bus.setSuppressOverlay(true);
        // 抑制标志只拦新的 show()，已挂载的要主动撤掉
        ReaderService.hideOverlayNow();
        dump();
    }

    @Override protected void onPause() {
        super.onPause();
        // review 2026-11-30（C13）：原来只清标志，**没有任何地方重新 show** ——
        // 打开配置页看一眼再返回，浮层就消失了，而配置页上仍写着「叠层：显示」。
        //
        // 恢复要在标志清掉之后主动 show：onResume 里 hideOverlayNow() 已经把
        // 窗口从 WindowManager 摘掉了，suppress 标志只拦「新的 show」，
        // 不会把已撤掉的窗口变回来。
        Bus.setSuppressOverlay(false);
        ReaderService.restoreOverlayNow();
    }
}