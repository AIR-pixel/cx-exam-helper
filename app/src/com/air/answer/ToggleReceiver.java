package com.air.mpprobe;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/**
 * ToggleReceiver —— 接收 Xposed 模块（system_server）音量键手势发来的指令。
 *
 * 为什么用广播而不是直接写 flag 文件：
 *   hook 跑在 system_server（uid 1000 / SELinux system_server），直接写
 *   /data/data/com.air.mpprobe/files/ 可能被 SELinux 拒（app_data_file）。
 *   system_server 发广播无此限制，app 自己收到后由 ToggleStore 改内存+回写 flag。
 *
 * 广播是显式Intent + 自定义权限保护（签名级），防止第三方伪造。
 * 这里用简单做法：action 带私钥字符串，只有知道该串的模块能发。
 *
 * 注意：悬浮窗上的「识别」「快」两个按钮不走广播 —— 它们在进程内
 * 直接调 ReaderService.forceScanNow()，和这里的 scan / fast 分支落到
 * 同一个方法上（见 AnswerOverlay.showButtons）。
 *
 * which 取值：
 *   "overlay" → 切浮层显隐（Vol- ×2）
 *   "app"     → 切总开关（Vol- ×3）
 *   "scan"    → 主动识别当前屏一次（Vol- 长按 2s），不改变任何开关状态
 *   "fast"    → 快速识别（Vol+ ×2）：同 scan，但要求走浅思考档
 *   "vision"  → 视觉模式识别：整屏交给视觉模型，跳过 OCR + 几何恢复
 *   "vonly"   → 同上，但只走视觉（失败不退回 OCR），用于排查
 */
public class ToggleReceiver extends BroadcastReceiver {
    private static final String TAG = "AnsToggle";
    public static final String ACTION = "com.air.mpprobe.TOGGLE";
    public static final String EXTRA_WHICH = "which";   // "overlay" | "app" | "scan" | "fast"
    public static final String SECRET = "cx-helper-2026-toggle";

    @Override public void onReceive(Context c, Intent i) {
        if (i == null || !ACTION.equals(i.getAction())) return;
        if (!SECRET.equals(i.getStringExtra("secret"))) {
            Log.w(TAG, "toggle broadcast rejected: bad secret");
            return;
        }
        String which = i.getStringExtra(EXTRA_WHICH);
        ToggleStore.init(c);
        if ("overlay".equals(which)) {
            boolean on = ToggleStore.toggleOverlay();
            Log.d(TAG, "broadcast toggle overlay=" + on);
            // 通知 ReaderService 更新浮层显隐（通过 Bus 状态触发）
            Bus.publishStatus("弹窗已" + (on ? "打开" : "关闭") + "（Vol-×2）", "toggle");
        } else if ("app".equals(which)) {
            boolean on = ToggleStore.toggleApp();
            Log.d(TAG, "broadcast toggle app=" + on);
            Bus.publishStatus(on ? "应用已开启" : "应用已暂停（Vol-×3 恢复）", "toggle");
        } else if ("scan".equals(which)) {
            // 主动识别：一次性读当前屏，不启动轮询、不改任何开关。
            // 这是「非学习通场景」的唯一入口 —— 用户按一下才读，程序不自己猜。
            Log.d(TAG, "broadcast manual scan");
            ReaderService.forceScanNow(false);
        } else if ("fast".equals(which)) {
            // 快速识别：与 scan 同样只读一次，但标记 fast 让服务端用浅思考档。
            // 为什么单独一条：思考深度是"这一次请求"的属性，不是全局配置 ——
            // 用户可能这道题想快、下道题想稳，做成全局开关就得来回切配置页。
            Log.d(TAG, "broadcast fast scan");
            ReaderService.forceScanNow(true);
        } else if ("vision".equals(which) || "vonly".equals(which)) {
            // 视觉识别：整屏截图交给视觉模型，它自己找题目/选项/题型。
            //
            // 为什么要这条：OCR + 几何恢复那条路每遇到新排版就踩坑
            // （第 7/10/5 题各一个），而视觉模型直接看图没有这些问题。
            // 实测同一批题，视觉的题干比 OCR 干净得多 —— OCR 把
            // 「第十五个五年」读成「第十五人五年」、把「劳动收入」读成「劳动」。
            //
            // 代价是慢（3~15s vs 1.6~5.7s），所以做成一次性按钮而不是全局默认，
            // 让用户按需选择：赶时间用 fast，要准用 vision。
            String mode = "vision".equals(which) ? "first" : "only";
            Log.d(TAG, "broadcast vision scan mode=" + mode);
            ReaderService.forceScanNow(true, mode);
        }
    }
}
