package com.air.mpprobe;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.Display;
import android.view.WindowManager;

import java.nio.ByteBuffer;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * ScreenCapture —— 无 root 设备的截屏通道（MediaProjection）。
 *
 * 2026-12-09 air：
 *   「现在识别题目我都说了直接走截图发给模型，你还走什么分类」
 *   「无root设备扫描完需要切软件才刷新，正确率很低」
 *
 * 之前无 root 设备的路径是：hasRoot()=false → 转 handleText 纯文本 →
 * a11y 读不到图片题的题干 → 模型收到空/垃圾内容 → 返回「这一屏没有题目」。
 * air 明确要求：主动识别就是截图发模型，别本地判断有没有题目。
 *
 * MediaProjection 是 Android 5.0+ 官方的无 root 截屏 API：
 *   · 需要用户一次性授权（系统弹窗「允许截取屏幕内容」）
 *   · 授权 resultCode/data 存在内存里（不落盘，避免令牌泄漏）
 *   · 每次截图：createVirtualDisplay → ImageReader.acquireLatestImage
 *     → YUV/RGBA → Bitmap → JPEG 压缩 → base64
 *
 * 为什么令牌只存内存：
 *   MediaProjection 的 Intent data 是一次性授权凭证，落盘会被其他 app
 *   读到（即使 MODE_PRIVATE，root 后也能读），等于把截屏能力交出去。
 *   仅存静态字段，进程死了就要重新授权 —— 符合「避嫌避险」。
 */
public final class ScreenCapture {
    private static final String TAG = "AnsCapture";

    /** 用户授权的回调码，随便定一个不冲突的 */
    public static final int REQUEST_CODE = 10086;

    private static volatile Context appCtx;
    private static volatile Intent authorizeData;
    private static volatile int authorizeResultCode;
    private static volatile MediaProjection projection;

    /** 授权后由 Main 调用，把结果交给本类 */
    public static void onActivityResult(Context ctx, int resultCode, Intent data) {
        appCtx = ctx.getApplicationContext();
        if (resultCode == Activity.RESULT_OK && data != null) {
            authorizeResultCode = resultCode;
            authorizeData = data;
            // 立刻建立一次 projection 并注册 stop 回调：
            // 用户从系统设置撤销授权时，projection 会被停止，清空令牌。
            try {
                MediaProjectionManager mpm = (MediaProjectionManager)
                        appCtx.getSystemService(Context.MEDIA_PROJECTION_SERVICE);
                MediaProjection mp = mpm.getMediaProjection(resultCode, data);
                if (mp != null) {
                    mp.registerCallback(new MediaProjection.Callback() {
                        @Override public void onStop() {
                            Log.w(TAG, "MediaProjection stopped (user revoked?)");
                            synchronized (ScreenCapture.class) {
                                projection = null;
                                authorizeData = null;
                            }
                        }
                    }, null);
                    synchronized (ScreenCapture.class) { projection = mp; }
                }
            } catch (Throwable t) {
                Log.w(TAG, "create MediaProjection failed", t);
            }
            Log.i(TAG, "authorized");
        } else {
            Log.w(TAG, "authorization denied resultCode=" + resultCode);
            authorizeData = null;
            authorizeResultCode = 0;
        }
    }

    /** 发起授权：Main 里调用 startActivityForResult(intent, REQUEST_CODE) */
    public static Intent createAuthorizeIntent(Context ctx) {
        MediaProjectionManager mpm = (MediaProjectionManager)
                ctx.getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        return mpm == null ? null : mpm.createScreenCaptureIntent();
    }

    public static boolean isAuthorized() {
        return authorizeData != null || projection != null;
    }

    /**
     * 抓一帧屏幕，返回 JPEG base64（裸串，不含 data: 前缀）。
     *
     * 在调用线程执行（调用方已是后台线程），本身带超时。
     * 返回 null 表示没授权/抓失败 —— 调用方据此决定是否退回纯文本。
     */
    public static String captureBase64() {
        Context ctx = appCtx;
        if (ctx == null) {
            Log.w(TAG, "capture: no context (authorize first)");
            return null;
        }
        MediaProjection mp = projection;
        if (mp == null) {
            // 有令牌但 projection 还没建（进程重启场景）：现建一次
            if (authorizeData == null) {
                Log.w(TAG, "capture: not authorized");
                return null;
            }
            try {
                MediaProjectionManager mpm = (MediaProjectionManager)
                        ctx.getSystemService(Context.MEDIA_PROJECTION_SERVICE);
                mp = mpm.getMediaProjection(authorizeResultCode, authorizeData);
                synchronized (ScreenCapture.class) { projection = mp; }
            } catch (Throwable t) {
                Log.w(TAG, "capture: recreate projection failed", t);
                return null;
            }
        }

        DisplayMetrics dm = new DisplayMetrics();
        WindowManager wm = (WindowManager) ctx.getSystemService(Context.WINDOW_SERVICE);
        Display display = wm.getDefaultDisplay();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            ctx.getDisplay().getRealMetrics(dm);
        } else {
            wm.getDefaultDisplay().getMetrics(dm);
        }
        final int w = dm.widthPixels, h = dm.heightPixels;
        final int dpi = dm.densityDpi;

        // ImageReader 必须跑在有 Looper 的线程；用独立的 HandlerThread。
        HandlerThread ht = new HandlerThread("capture-" + System.nanoTime());
        ht.start();
        final Handler hnd = new Handler(ht.getLooper());
        ImageReader reader = null;
        VirtualDisplay vd = null;
        try {
            reader = ImageReader.newInstance(w, h,
                    android.graphics.PixelFormat.RGBA_8888, 2);
            final ImageReader r = reader;
            final CountDownLatch ready = new CountDownLatch(1);
            r.setOnImageAvailableListener(new ImageReader.OnImageAvailableListener() {
                @Override public void onImageAvailable(ImageReader ir) {
                    ready.countDown();
                }
            }, hnd);

            vd = mp.createVirtualDisplay("ans-capture", w, h, dpi,
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                    r.getSurface(), null, hnd);

            // 等第一帧，最多 3 秒
            boolean got = ready.await(3, TimeUnit.SECONDS);
            if (!got) {
                Log.w(TAG, "capture: no frame in 3s");
                return null;
            }
            Image img = r.acquireLatestImage();
            if (img == null) {
                Log.w(TAG, "capture: image null");
                return null;
            }
            try {
                Image.Plane[] planes = img.getPlanes();
                ByteBuffer buf = planes[0].getBuffer();
                int stride = planes[0].getRowStride();
                int pixelStride = planes[0].getPixelStride();
                android.graphics.Bitmap bm = android.graphics.Bitmap.createBitmap(
                        w, h, android.graphics.Bitmap.Config.ARGB_8888);
                // RGBA_8888: pixelStride 通常是 4，但 rowStride 可能 > w*4（对齐）
                if (pixelStride == 4 && stride == w * 4) {
                    bm.copyPixelsFromBuffer(buf);
                } else {
                    int[] row = new int[w];
                    int[] pixels = new int[w * h];
                    for (int y = 0; y < h; y++) {
                        buf.position(y * stride);
                        for (int x = 0; x < w; x++) {
                            int off = x * pixelStride;
                            int a = buf.get(off) & 0xff;
                            int rr = buf.get(off + 1) & 0xff;
                            int gg = buf.get(off + 2) & 0xff;
                            int bb = buf.get(off + 3) & 0xff;
                            row[x] = (a << 24) | (rr << 16) | (gg << 8) | bb;
                        }
                        System.arraycopy(row, 0, pixels, y * w, w);
                    }
                    bm.setPixels(pixels, 0, w, 0, 0, w, h);
                }
                // 复用 ReaderService 的缩放/压缩逻辑
                java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
                try {
                    int targetW = ConfigStore.shotWidth(w);
                    int quality = ConfigStore.shotQuality();
                    android.graphics.Bitmap out = bm;
                    if (targetW > 0 && bm.getWidth() > targetW) {
                        int nh = (int) (bm.getHeight()
                                * (targetW / (float) bm.getWidth()));
                        out = android.graphics.Bitmap.createScaledBitmap(
                                bm, targetW, Math.max(1, nh), true);
                    }
                    out.compress(android.graphics.Bitmap.CompressFormat.JPEG,
                            quality, bos);
                    String b64 = android.util.Base64.encodeToString(
                            bos.toByteArray(), android.util.Base64.NO_WRAP);
                    Log.i(TAG, "captured " + w + "x" + h + " -> "
                            + (bos.size() / 1024) + "KB (" + b64.length() + " b64)");
                    return b64;
                } finally {
                    try { bos.close(); } catch (Throwable ignored) {}
                }
            } finally {
                img.close();
            }
        } catch (Throwable t) {
            Log.w(TAG, "capture failed", t);
            return null;
        } finally {
            if (vd != null) {
                try { vd.release(); } catch (Throwable ignored) {}
            }
            if (reader != null) {
                try { reader.close(); } catch (Throwable ignored) {}
            }
            ht.quitSafely();
        }
    }
}
