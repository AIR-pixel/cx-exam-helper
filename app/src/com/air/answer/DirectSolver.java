package com.air.mpprobe;

import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

/**
 * DirectSolver —— 手机端直连 OpenAI 兼容接口，不经过任何 PC 服务。
 *
 * 触发条件：ConfigStore 里配了 API Key（ConfigStore.hasApiKey()）。
 * ReaderService.askPC 会在最前面把请求切到这里，所以文本 / 配图 URL / 截屏
 * 三条上送路径都自动走直连。
 *
 * 移植自 server/answer-core.mjs + answer-server.mjs 的这几块：
 *   · extractJson        剥 ```json 围栏 + 括号配对抓第一个完整对象
 *   · detectType         题型判定（typeLabel > 判断题选项对/错 > 题干线索）
 *   · parseStructured    手机端区域抽取结果 → {stem, options[{key,text}], type}
 *   · renderAnswer       归一化作答参数 → 人可读的短字符串（字母 + 选项原文）
 *
 * 请求体（OpenAI /chat/completions 兼容）：
 *   {
 *     "model": "deepseek-chat",
 *     "messages": [
 *       {"role":"system","content":"…题型约束…"},
 *       {"role":"user","content":"题干\n\nA. …\nB. …"}          // 纯文本
 *       // 或 content 为数组：[{"type":"text",…},{"type":"image_url",…}]
 *     ],
 *     "max_tokens": 512,
 *     "temperature": 0,
 *     "stream": false
 *   }
 * 认证：Authorization: Bearer <key>（key 只在内存和请求头里出现，不进日志）
 */
final class DirectSolver {

    private static final String TAG = "AnsDirect";
    private static final int CONNECT_TIMEOUT_MS = 15000;
    /** 读超时 60s：长题干 + 慢模型实测 10~20s，留足余量 */
    private static final int READ_TIMEOUT_MS = 60000;

    /** 一次直连求解的结果，字段语义与 ReaderService.Answer 对齐 */
    static final class Result {
        String text = "";
        String stem = "";
        String source = "direct";
        String type = "";
        String screenHash = "";
        String stableKey = "";
        long ms = 0;
        int count = 1;
    }

    /** 归一化后的题目 */
    private static final class Q {
        String stem = "";
        java.util.List<String[]> options = new java.util.ArrayList<>(); // {key, text}
        String typeLabel = "";
        String type = "single";
        int blankCount = 1;
    }

    private DirectSolver() { }

    // ─────────────────────── 入口 ───────────────────────

    /**
     * @param question   整屏 a11y 文本（兜底，可为空）
     * @param image      base64 图（截屏）或 data:/http(s) 配图 URL，可为 null
     * @param structured 手机端区域抽取 JSON 字符串，可为空
     * @param fast       快档：压小 max_tokens，并要求模型不要输出推理过程
     */
    static Result solve(String question, String image, String structured, boolean fast) {
        long t0 = System.currentTimeMillis();
        Result r = new Result();
        try {
            Q q = buildQuestion(question, structured);
            r.stem = q.stem;
            r.type = q.type;
            r.screenHash = shortHash(q.stem + "|" + joinOptions(q), 16);
            r.stableKey = stableKey(q);

            // 什么都没读到就别白烧一次调用
            String userText = buildUserText(q, question);
            if (userText.trim().isEmpty() && (image == null || image.isEmpty())) {
                r.source = "none";
                r.text = "这一屏没有可解析的文本";
                r.ms = System.currentTimeMillis() - t0;
                return r;
            }

            String content = null;
            String err = null;
            boolean withImage = image != null && !image.isEmpty();
            try {
                content = chat(buildMessages(q, userText, image, fast), fast);
            } catch (HttpError he) {
                err = he.getMessage();
                // 带图被拒（模型不支持视觉 / 图太大）：退回纯文本再试一次
                if (withImage) {
                    Log.w(TAG, "multimodal rejected (" + he.code + "), retry text-only");
                    try {
                        content = chat(buildMessages(q, userText, null, fast), fast);
                        err = null;
                    } catch (HttpError he2) {
                        err = he2.getMessage();
                    } catch (Throwable t2) {
                        err = t2.getClass().getSimpleName() + ": " + t2.getMessage();
                    }
                }
            } catch (Throwable t) {
                err = t.getClass().getSimpleName() + ": " + t.getMessage();
            }

            r.ms = System.currentTimeMillis() - t0;
            if (content == null) {
                r.source = "error";
                r.text = "直连失败：" + (err == null ? "未知错误" : err);
                Log.w(TAG, "direct failed: " + err);
                return r;
            }
            Log.d(TAG, "direct raw (" + r.ms + "ms): " + clip(content, 300));
            render(content, q, r);
            return r;
        } catch (Throwable t) {
            r.source = "error";
            r.text = "直连失败：" + t.getClass().getSimpleName();
            r.ms = System.currentTimeMillis() - t0;
            Log.w(TAG, "solve failed", t);
            return r;
        }
    }

    // ─────────────────────── HTTP ───────────────────────

    private static final class HttpError extends Exception {
        final int code;
        HttpError(int code, String msg) { super(msg); this.code = code; }
    }

    /**
     * POST {apiBase}/chat/completions。
     *
     * 注意：URL 由 ConfigStore.apiBase() 拼出来，Authorization 头里的 key
     * 只在内存中流转 —— 这里的任何日志都不打印请求头。
     *
     * ── 容错：用户可能填完整 endpoint ──
     *
     * 2026-12-09 air：「我输入 https://openrouter.ai/api/v1/chat/completions
     * 显示404，链接只输入到 v1 显示401」
     *
     * 原来无条件拼 `/chat/completions`，用户填完整路径就变成
     * `.../v1/chat/completions/chat/completions` → 404。
     * 而填到 `/v1` 报 401 说明**拼接是对的，只是 key 没被接受** ——
     * 401 是鉴权失败，不是路径错。两个错误码含义完全不同，
     * 但用户看到的都是一句「直连失败」，容易以为是 URL 问题。
     *
     * 现在：已经以 `/chat/completions` 结尾就不再拼。
     * 401 的错误提示单独区分，明确告诉用户是 key 的问题。
     */
    private static String chat(JSONArray messages, boolean fast) throws Exception {
        String base = ConfigStore.apiBase().trim();
        while (base.endsWith("/")) base = base.substring(0, base.length() - 1);
        // 已经填了完整 endpoint 就直接用，别再拼一遍
        String url = base.endsWith("/chat/completions")
                ? base
                : base + "/chat/completions";

        // ── key 必须清掉所有不可见字符 ──
        //
        // 2026-12-09 air：「我这边的401后面还有 missing authentication header，
        // 我的api key是正确的，模型也是免费的模型」
        //
        // 「missing authentication header」= 请求里**根本没有 Authorization 头**，
        // 不是 key 值不对。而代码里明明设了。
        //
        // 根因：HttpURLConnection 在写请求头时，只要值里有一个非 ASCII 字符
        // 或者换行/回车，整个头会被静默丢弃（不抛异常、不告警）。
        // 用户在手机上粘贴 key 时很容易带上：
        //   · 末尾换行（复制多行文本）
        //   · 前后空格
        //   · 从网页复制的零宽字符（U+200B / U+FEFF BOM）
        // 这些都会让 `Authorization: Bearer sk-or-...` 这整个头消失，
        // 服务端看到的就是「没有认证头」。
        //
        // 所以这里做一次彻底清洗：只保留可见 ASCII（0x21-0x7E）。
        // sk- 开头的 key 本来就是 ASCII，清洗不会伤到正常值。
        String key = sanitizeHeader(ConfigStore.apiKeyRaw());
        if (key.isEmpty()) throw new HttpError(0, "未配置 API Key");

        JSONObject body = new JSONObject();
        body.put("model", ConfigStore.apiModel());
        body.put("messages", messages);
        body.put("max_tokens", fast ? 300 : 512);
        body.put("temperature", 0);
        body.put("stream", false);

        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setRequestMethod("POST");
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            conn.setRequestProperty("Authorization", "Bearer " + key);
            conn.setDoOutput(true);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }

            int code = conn.getResponseCode();
            InputStream is = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String resp = readAll(is);
            if (code >= 400) {
                // 错误体里通常有 {"error":{"message":"…"}}，比裸状态码有用
                String msg = "HTTP " + code;
                try {
                    JSONObject j = new JSONObject(resp);
                    JSONObject e = j.optJSONObject("error");
                    if (e != null) msg += " " + e.optString("message", "");
                    else msg += " " + clip(resp, 160);
                } catch (Throwable ignored) {
                    msg += " " + clip(resp, 160);
                }
                // 把最常见的三个状态码翻译成人话。
                //
                // 2026-12-09 air 踩到：填完整路径报 404、填到 /v1 报 401，
                // 两个错误码含义完全不同但他只看到一句「直连失败」，
                // 以为是 URL 写错了。实际上 401 说明 URL 是对的、key 不对。
                if (code == 401 || code == 403) {
                    msg += "（URL 没问题，是 API Key 无效、过期或额度用完）";
                } else if (code == 404) {
                    msg += "（URL 路径不对：Base 填到 /v1 就够，"
                         + "程序会自动接 /chat/completions）";
                } else if (code == 429) {
                    msg += "（请求太频繁或额度用完，等一会儿再试）";
                }
                throw new HttpError(code, msg.trim());
            }

            JSONObject j = new JSONObject(resp);
            JSONArray choices = j.optJSONArray("choices");
            if (choices == null || choices.length() == 0) {
                throw new HttpError(code, "返回里没有 choices");
            }
            JSONObject msg0 = choices.optJSONObject(0);
            JSONObject m = msg0 == null ? null : msg0.optJSONObject("message");
            String content = m == null ? "" : optContent(m);
            if (content.isEmpty()) content = m == null ? "" : m.optString("reasoning_content", "");
            if (content.trim().isEmpty()) {
                throw new HttpError(code, "模型返回为空");
            }
            return content.trim();
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /** content 可能是字符串，也可能是 [{type:text,text:…}] 数组 */
    private static String optContent(JSONObject m) {
        Object c = m.opt("content");
        if (c instanceof String) return (String) c;
        if (c instanceof JSONArray) {
            JSONArray arr = (JSONArray) c;
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < arr.length(); i++) {
                JSONObject p = arr.optJSONObject(i);
                if (p != null) sb.append(p.optString("text", ""));
            }
            return sb.toString();
        }
        return "";
    }

    private static String readAll(InputStream is) {
        if (is == null) return "";
        try {
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = is.read(buf)) != -1) baos.write(buf, 0, n);
            return new String(baos.toByteArray(), StandardCharsets.UTF_8);
        } catch (Throwable t) {
            return "";
        } finally {
            try { is.close(); } catch (Throwable ignored) { }
        }
    }

    // ─────────────────────── messages ───────────────────────

    private static JSONArray buildMessages(Q q, String userText, String image, boolean fast)
            throws Exception {
        StringBuilder sys = new StringBuilder();
        sys.append("你是学习辅助工具，只做客观题解析。\n");
        String hint;
        if ("multi".equals(q.type)) {
            hint = "这是多选题。只输出 JSON：{\"indices\":[<0基选项序号>,...]}";
        } else if ("judge".equals(q.type)) {
            hint = "这是判断题。只输出 JSON：{\"index\":0} 表示「对/正确」，{\"index\":1} 表示「错/错误」";
        } else if ("blank".equals(q.type)) {
            hint = "这是填空题，共 " + Math.max(1, q.blankCount)
                    + " 空。只输出 JSON：{\"answers\":[\"第1空内容\",\"第2空内容\"]}";
        } else if ("short".equals(q.type)) {
            hint = "这是简答题。只输出 JSON：{\"text\":\"答案正文\"}";
        } else {
            hint = "这是单选题。只输出 JSON：{\"index\":<0基选项序号>}";
        }
        sys.append(hint).append('\n');
        // ── 让模型回传选项原文 ──
        //
        // 2026-12-09 air：「如果不输出选项内容，不好判断是否是这一题啊」
        //
        // 无 root 时 a11y 经常只读到题干、读不到选项文本。原来这种时候
        // 浮层只显示一个光秃秃的字母（"B"），用户没法确认模型答的是不是
        // 眼前这道题 —— 屏幕上可能是另一道题，也可能已经翻页了。
        //
        // 现在要求模型把选中项的原文一起回传：
        //   {"index":1,"option":"第二次握手由服务端发送 SYN 报文"}
        // 浮层显示 "B 第二次握手由服务端发送 SYN 报文"，用户一眼能对上。
        //
        // 这个字段是可选的：模型不回就退回只显示字母，不会因此报错。
        if ("single".equals(q.type) || "multi".equals(q.type) || "judge".equals(q.type)) {
            sys.append("**必须在 JSON 里带上选中项的原文**：\n")
               .append("  单选/判断：{\"index\":N,\"option\":\"该项原文\"}\n")
               .append("  多选：{\"indices\":[N,M],\"options\":[\"第N项原文\",\"第M项原文\"]}\n")
               .append("原文照抄你看到的选项文字，不要改写、不要带 \"A.\" 前缀。\n")
               .append("如果选项文字你看不到（只看到图标或图片），option 给空字符串。\n");
        }
        if ("single".equals(q.type) || "multi".equals(q.type)) {
            sys.append("注意：如果按题干语义正确答案明显不止一个（如「包括哪些」「正确的有」），")
               .append("请改输出 {\"indices\":[序号,...]}；只有一个答案时输出 {\"index\":序号}。\n");
        }
        sys.append("如果给的内容不是题目（只是页面提示语、导航、空白），只输出 {\"none\":true}。\n");
        sys.append("只输出 JSON，不要解释、不要复述题目、不要 markdown 代码块。");
        if (fast) sys.append("\n直接给结论，不要输出推理过程。");

        JSONArray messages = new JSONArray();
        JSONObject sm = new JSONObject();
        sm.put("role", "system");
        sm.put("content", sys.toString());
        messages.put(sm);

        JSONObject um = new JSONObject();
        um.put("role", "user");
        if (image != null && !image.isEmpty()) {
            JSONArray parts = new JSONArray();
            JSONObject pt = new JSONObject();
            pt.put("type", "text");
            pt.put("text", userText.isEmpty() ? "请解析图中的题目并作答。" : userText);
            parts.put(pt);
            JSONObject pi = new JSONObject();
            pi.put("type", "image_url");
            JSONObject iu = new JSONObject();
            iu.put("url", toImageUrl(image));
            pi.put("image_url", iu);
            parts.put(pi);
            um.put("content", parts);
        } else {
            um.put("content", userText);
        }
        messages.put(um);
        return messages;
    }

    /**
     * 把 HTTP 头里用的字符串清洗成纯可见 ASCII。
     *
     * 为什么必须做：HttpURLConnection 写请求头时，只要值里有非 ASCII 字符
     * 或换行/回车，**整个头会被静默丢弃** —— 不抛异常、不打日志。
     * 用户从网页/聊天软件复制 API Key 时经常带上零宽字符（U+200B）、
     * BOM（U+FEFF）、全角空格、末尾换行，结果 `Authorization` 头凭空消失，
     * 服务端报「missing authentication header」，用户以为 key 错了。
     *
     * 保留 0x21-0x7E（可见 ASCII），其余全部丢弃。
     * sk- 开头的 key 本来就是可见 ASCII，清洗不会伤到正常值。
     */
    private static String sanitizeHeader(String s) {
        if (s == null) return "";
        StringBuilder sb = new StringBuilder(s.length());
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c >= 0x21 && c <= 0x7E) sb.append(c);
        }
        return sb.toString();
    }

    /** base64 裸串 → data URI；data:/http(s) 原样返回 */
    private static String toImageUrl(String image) {        String s = image.trim();
        if (s.startsWith("data:") || s.startsWith("http://") || s.startsWith("https://")) return s;
        // JPEG 的 base64 以 /9j 开头，PNG 以 iVBOR 开头
        String mime = s.startsWith("/9j") ? "image/jpeg"
                : (s.startsWith("iVBOR") ? "image/png" : "image/jpeg");
        return "data:" + mime + ";base64," + s;
    }

    // ─────────────────────── 题目归一化 ───────────────────────

    private static Q buildQuestion(String question, String structured) {
        Q q = new Q();
        JSONObject s = null;
        if (structured != null && !structured.isEmpty()) {
            try { s = new JSONObject(structured); } catch (Throwable ignored) { }
        }
        if (s != null) {
            q.stem = stripPrefix(s.optString("stem", "").trim());
            q.typeLabel = s.optString("typeLabel", "").trim();
            JSONArray arr = s.optJSONArray("options");
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    String raw = arr.optString(i, "").trim();
                    if (raw.isEmpty()) continue;
                    java.util.regex.Matcher m = java.util.regex.Pattern
                            .compile("^([A-J])[.、．)）:：]\\s*(.*)$").matcher(raw);
                    if (m.matches() && !m.group(2).trim().isEmpty()) {
                        q.options.add(new String[]{ m.group(1), m.group(2).trim() });
                    } else {
                        q.options.add(new String[]{ String.valueOf((char) (65 + i)), raw });
                    }
                }
            }
        }
        // structured 给不出题干和选项（force 路径只发截图）→ 从整屏文本恢复。
        //
        // 不能只取 stem：那样 options 是空的，模型回的 {"index":1} 就渲染成
        // 「B（选项未读全，请核对）」—— 明明屏幕上有 4 个选项。
        // 整屏文本里选项行带「A. 」前缀，用同一套正则扫一遍就能捡回来。
        if (q.stem.isEmpty() && q.options.isEmpty() && question != null) {
            String raw = question.trim();
            java.util.regex.Pattern optP = java.util.regex.Pattern
                    .compile("^\\s*([A-J])[.、．)）:：]\\s*(\\S.*)$");
            StringBuilder stem = new StringBuilder();
            for (String line : raw.split("\\r?\\n")) {
                String t = line.trim();
                if (t.isEmpty()) continue;
                java.util.regex.Matcher m = optP.matcher(t);
                if (m.matches()) {
                    q.options.add(new String[]{ m.group(1), m.group(2).trim() });
                } else if (q.options.isEmpty()) {
                    if (stem.length() > 0) stem.append('\n');
                    stem.append(t);
                }
            }
            q.stem = stripPrefix(stem.toString());
            if (q.typeLabel.isEmpty()) q.typeLabel = guessTypeLabel(raw);
        }
        q.type = detectType(q);
        if ("blank".equals(q.type)) q.blankCount = countBlanks(q.stem);
        return q;
    }

    /** 从整屏文本里找题型标签行（单选题/多选题/…） */
    private static String guessTypeLabel(String text) {
        if (text == null) return "";
        java.util.regex.Matcher m = java.util.regex.Pattern
                .compile("(单选题|多选题|判断题|填空题|简答题|不定项|名词解释|论述题)")
                .matcher(text);
        return m.find() ? m.group(1) : "";
    }

    private static String buildUserText(Q q, String question) {
        StringBuilder sb = new StringBuilder();
        if (!q.stem.isEmpty()) sb.append(q.stem);
        for (String[] o : q.options) {
            if (sb.length() > 0) sb.append('\n');
            sb.append(o[0]).append(". ").append(o[1]);
        }
        // structured 已经给出题干和选项时不重复整屏文本（里面混着界面噪声）
        if (sb.length() == 0 && question != null) sb.append(question.trim());
        return sb.toString();
    }

    private static String joinOptions(Q q) {
        StringBuilder sb = new StringBuilder();
        for (String[] o : q.options) {
            if (sb.length() > 0) sb.append('\n');
            sb.append(o[1]);
        }
        return sb.toString();
    }

    /** 剥行首题号 / 分值 / 题型前缀（对齐 answer-core.stripPrefix 的主要部分） */
    private static String stripPrefix(String s) {
        if (s == null) return "";
        String t = s;
        t = t.replaceFirst("^\\s*(?:第\\s*\\d{1,3}\\s*题)\\s*[.、．)）:：]?\\s*", "");
        t = t.replaceFirst("^\\s*\\d{1,3}\\s*[.、．)）]\\s*", "");
        t = t.replaceFirst("^\\s*[(（]\\s*\\d+(?:\\.\\d+)?\\s*分\\s*[)）]\\s*", "");
        t = t.replaceFirst("^\\s*(单选题|多选题|判断题|填空题|简答题|不定项)\\s*[(（]?\\s*\\d*(?:\\.\\d+)?\\s*分?\\s*[)）]?\\s*", "");
        return t.trim();
    }

    private static final java.util.regex.Pattern JUDGE_TRUE =
            java.util.regex.Pattern.compile("^(对|正确|是|true|T|√|✓)$", java.util.regex.Pattern.CASE_INSENSITIVE);
    private static final java.util.regex.Pattern JUDGE_FALSE =
            java.util.regex.Pattern.compile("^(错|错误|否|false|F|×|✗)$", java.util.regex.Pattern.CASE_INSENSITIVE);

    /** 题型判定（移植 answer-core.detectType） */
    private static String detectType(Q q) {
        if (!q.typeLabel.isEmpty()) {
            String L = q.typeLabel;
            if (L.contains("多选") || L.contains("不定项")) return "multi";
            if (L.contains("判断")) return "judge";
            if (L.contains("填空")) return "blank";
            if (L.contains("简答") || L.contains("名词解释") || L.contains("论述")
                    || L.contains("计算") || L.contains("分析") || L.contains("综合")
                    || L.contains("材料") || L.contains("阅读理解")) return "short";
            if (L.contains("单选")) return "single";
        }
        if (q.options.size() == 2) {
            boolean allJudge = true;
            for (String[] o : q.options) {
                if (!JUDGE_TRUE.matcher(o[1]).matches() && !JUDGE_FALSE.matcher(o[1]).matches()) {
                    allJudge = false; break;
                }
            }
            if (allJudge) return "judge";
        }
        String stem = q.stem == null ? "" : q.stem;
        if (stem.contains("多选题") || stem.contains("不定项")) return "multi";
        if (stem.contains("判断题")) return "judge";
        if (stem.contains("填空题")) return "blank";
        if (q.options.size() >= 2) {
            String flat = stem.replaceAll("\\s+", "");
            if (java.util.regex.Pattern
                    .compile("[（(【\\[]\\s*(多选|多选题|不定项|多项选择)\\s*[)）】\\]]")
                    .matcher(flat).find()) return "multi";
            if (java.util.regex.Pattern
                    .compile("(包括|有|是)(哪些|哪几|几个|多少)|哪些(是|属于|正确|符合)|全部(正确|符合|属于)的?")
                    .matcher(flat).find()) return "multi";
            if (java.util.regex.Pattern
                    .compile("下列.{0,12}(正确|符合|属于|成立)的(有|是)")
                    .matcher(flat).find()) return "multi";
            return "single";
        }
        if (java.util.regex.Pattern.compile("_{2,}|（\\s*）|\\(\\s*\\)|\\[填空\\]|【填空】")
                .matcher(stem).find()) return "blank";
        return "short";
    }

    private static int countBlanks(String stem) {
        if (stem == null || stem.isEmpty()) return 1;
        java.util.regex.Matcher m = java.util.regex.Pattern
                .compile("_{2,}|（\\s*）|\\(\\s*\\)").matcher(stem);
        int n = 0;
        while (m.find()) n++;
        return n > 0 ? n : 1;
    }

    // ─────────────────────── 回复解析 ───────────────────────

    /** 模型原文 → 可直接显示的短字符串 */
    private static void render(String content, Q q, Result r) {
        JSONObject j = extractJson(content);
        if (j != null) {
            if (j.optBoolean("none", false)) {
                r.source = "none";
                r.text = "这一屏没有题目";
                return;
            }
            // 题型自我纠正：单选位置收到多个下标 → 多选
            if (j.optJSONArray("indices") != null || j.has("index")) {
                java.util.List<Integer> nums = new java.util.ArrayList<>();
                JSONArray ia = j.optJSONArray("indices");
                if (ia != null) {
                    for (int i = 0; i < ia.length(); i++) {
                        int v = ia.optInt(i, -1);
                        if (v >= 0) nums.add(v);
                    }
                } else {
                    int v = j.optInt("index", -1);
                    if (v >= 0) nums.add(v);
                }
                if (!nums.isEmpty()) {
                    boolean multi = "multi".equals(q.type) || nums.size() > 1;
                    if (multi && nums.size() > 1) {
                        r.type = "multi";
                        // 模型回传的选项原文优先于 a11y 读到的（后者常常是空的）
                        java.util.List<String> mo = new java.util.ArrayList<>();
                        JSONArray oa = j.optJSONArray("options");
                        if (oa != null) {
                            for (int i = 0; i < oa.length(); i++) {
                                mo.add(oa.optString(i, "").trim());
                            }
                        }
                        r.text = renderIndices(nums, q, mo);
                    } else {
                        String one = j.optString("option", "").trim();
                        r.text = renderIndex(nums.get(0), q, one);
                    }
                    return;
                }
            }
            if (j.optJSONArray("answers") != null) {
                JSONArray a = j.optJSONArray("answers");
                java.util.List<String> parts = new java.util.ArrayList<>();
                for (int i = 0; i < a.length(); i++) {
                    String s = a.optString(i, "").trim();
                    if (!s.isEmpty()) parts.add(s);
                }
                if ("multi".equals(q.type) || "single".equals(q.type) || "judge".equals(q.type)) {
                    // 模型把字母塞进 answers：["A","C"]
                    java.util.List<Integer> idx = new java.util.ArrayList<>();
                    for (String p : parts) {
                        int[] ii = lettersToIndices(p);
                        if (ii.length > 0) idx.add(ii[0]);
                    }
                    if (!idx.isEmpty()) {
                        r.text = idx.size() > 1 ? renderIndices(idx, q) : renderIndex(idx.get(0), q);
                        return;
                    }
                }
                r.text = "short".equals(q.type) ? join(parts, "\n") : join(parts, " | ");
                if (!r.text.isEmpty()) return;
            }
            if (j.has("text")) {
                String t = j.optString("text", "").trim();
                // 模型偶尔把 JSON 再套一层字符串，解一层
                for (int guard = 0; guard < 2; guard++) {
                    JSONObject inner = extractJson(t);
                    if (inner != null && inner.has("text")
                            && !inner.optString("text", "").trim().equals(t)) {
                        t = inner.optString("text", "").trim();
                        continue;
                    }
                    break;
                }
                if (!t.isEmpty()) { r.text = t; return; }
            }
            if (j.has("answer")) {
                render(j.optString("answer", ""), q, r);
                return;
            }
        }
        // 纯文本兜底
        String raw = content.trim();
        if ("single".equals(q.type) || "multi".equals(q.type) || "judge".equals(q.type)) {
            int[] idx = lettersToIndices(raw);
            if (idx.length == 1) { r.text = renderIndex(idx[0], q); return; }
            if (idx.length > 1) {
                java.util.List<Integer> l = new java.util.ArrayList<>();
                for (int i : idx) l.add(i);
                r.type = "multi";
                r.text = renderIndices(l, q);
                return;
            }
        }
        if (!raw.isEmpty()) { r.text = raw; return; }
        r.source = "error";
        r.text = "模型回答格式异常，请再按一次";
    }

    /**
     * 把下标渲染成「B 选项原文」。
     *
     * ── 选项文本缺失时不要加括号提示 ──
     *
     * 2026-12-09 air：「我用一台无root的设备测试，返回的结果显示选项后面
     * 带括号（未核对该选项）」
     *
     * 无 root 时 a11y 经常只读到题干、读不到选项文本（选项在 WebView 的
     * 虚拟节点里，或者被渲染成图片）。原来这种情况下会拼一句
     * 「（选项未读全，请核对）」—— 那是给开发调试看的提示，
     * 用户看到只会困惑：屏幕上明明有 4 个选项，为什么说没读全？
     *
     * ── 现在：优先用模型回传的选项原文 ──
     *
     * 2026-12-09 air：「如果不输出选项内容，不好判断是否是这一题啊」
     *
     * 只给字母确实没法核对。所以 prompt 里要求模型把选中项的原文一起
     * 回传（`{"index":1,"option":"..."}`），这里按优先级取值：
     *
     *   1. a11y 读到的选项文本（最可信，是屏幕上的原始文字）
     *   2. 模型回传的 option（a11y 读不到时的替补）
     *   3. 只有字母（两者都没有 —— 至少告诉用户选第几个）
     */
    private static String renderIndex(int i, Q q, String modelOption) {
        if (i < 0 || i >= 26) return "选项没读全，请滚动让选项都露出来后重按";
        String L = (i < q.options.size() && !q.options.get(i)[0].isEmpty())
                ? q.options.get(i)[0] : String.valueOf((char) (65 + i));
        // 1. a11y 读到的
        if (i < q.options.size()) {
            String txt = q.options.get(i)[1];
            if (txt != null && !txt.trim().isEmpty()) return L + " " + txt.trim();
        }
        // 2. 模型回传的
        if (modelOption != null && !modelOption.trim().isEmpty()) {
            return L + " " + modelOption.trim();
        }
        // 3. 只有字母
        return L;
    }

    private static String renderIndices(java.util.List<Integer> idx, Q q,
                                        java.util.List<String> modelOptions) {
        StringBuilder sb = new StringBuilder();
        int k = 0;
        for (int i : idx) {
            if (i < 0 || i >= 26) { k++; continue; }
            String L = (i < q.options.size() && !q.options.get(i)[0].isEmpty())
                    ? q.options.get(i)[0] : String.valueOf((char) (65 + i));
            String txt = "";
            // 1. a11y 读到的
            if (i < q.options.size()) {
                String t = q.options.get(i)[1];
                if (t != null && !t.trim().isEmpty()) txt = " " + t.trim();
            }
            // 2. 模型回传的（按下标对齐 —— 模型给的 options 数组和 indices 同序）
            if (txt.isEmpty() && modelOptions != null && k < modelOptions.size()) {
                String t = modelOptions.get(k);
                if (t != null && !t.trim().isEmpty()) txt = " " + t.trim();
            }
            if (sb.length() > 0) sb.append(" ; ");
            sb.append(L).append(txt);
            k++;
        }
        return sb.toString();
    }

    /** 兼容旧调用：没有模型原文时传 null */
    private static String renderIndex(int i, Q q) { return renderIndex(i, q, null); }

    private static String renderIndices(java.util.List<Integer> idx, Q q) {
        return renderIndices(idx, q, null);
    }

    /**
     * 剥 ```json 围栏 / 前缀说明，抓出第一个完整的 JSON 对象
     * （移植 answer-core.extractJson，括号配对 + 字符串内转义处理）
     */
    static JSONObject extractJson(String text) {
        if (text == null) return null;
        String s = text.trim();
        s = s.replaceFirst("^[A-Z]+=\\d+\\s*", "");
        java.util.regex.Matcher f = java.util.regex.Pattern
                .compile("```(?:json)?\\s*([\\s\\S]*?)```", java.util.regex.Pattern.CASE_INSENSITIVE)
                .matcher(s);
        if (f.find()) s = f.group(1).trim();
        int start = s.indexOf('{');
        if (start < 0) return null;
        int depth = 0;
        boolean inStr = false, esc = false;
        for (int i = start; i < s.length(); i++) {
            char c = s.charAt(i);
            if (inStr) {
                if (esc) esc = false;
                else if (c == '\\') esc = true;
                else if (c == '"') inStr = false;
                continue;
            }
            if (c == '"') { inStr = true; continue; }
            if (c == '{') depth++;
            else if (c == '}') {
                depth--;
                if (depth == 0) {
                    try { return new JSONObject(s.substring(start, i + 1)); }
                    catch (Throwable t) { return null; }
                }
            }
        }
        return null;
    }

    /** "B" / "AC" / "A、C" → 0 基下标 */
    static int[] lettersToIndices(String s) {
        if (s == null) return new int[0];
        String up = s.toUpperCase();
        java.util.List<Integer> out = new java.util.ArrayList<>();
        for (int i = 0; i < up.length(); i++) {
            char c = up.charAt(i);
            if (c >= 'A' && c <= 'H') {
                int idx = c - 'A';
                if (!out.contains(idx)) out.add(idx);
            }
        }
        java.util.Collections.sort(out);
        int[] r = new int[out.size()];
        for (int i = 0; i < out.size(); i++) r[i] = out.get(i);
        return r;
    }

    // ─────────────────────── 工具 ───────────────────────

    private static String join(java.util.List<String> parts, String sep) {
        StringBuilder sb = new StringBuilder();
        for (String p : parts) {
            if (sb.length() > 0) sb.append(sep);
            sb.append(p);
        }
        return sb.toString();
    }

    private static String clip(String s, int n) {
        if (s == null) return "";
        return s.length() > n ? s.substring(0, n) + "…" : s;
    }

    /** 去重键：题干去标点空白 + 选项；空题干（图片题）不可去重，返回 "" */
    private static String stableKey(Q q) {
        String stem = q.stem == null ? "" : q.stem;
        stem = stem.replaceAll("[\\s\\u3000]+", "")
                .replaceAll("[，。、；：？！,.;:?!'\"（）()【】\\[\\]]", "")
                .toLowerCase();
        if (stem.isEmpty()) return "";
        StringBuilder opts = new StringBuilder();
        for (String[] o : q.options) {
            if (opts.length() > 0) opts.append('|');
            opts.append(o[1].replaceAll("[\\s\\u3000]+", "").toLowerCase());
        }
        return shortHash(stem + "#" + opts, 32);
    }

    private static String shortHash(String s, int hexLen) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] d = md.digest(s.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < d.length && sb.length() < hexLen; i++) {
                String x = Integer.toHexString(d[i] & 0xFF);
                if (x.length() == 1) sb.append('0');
                sb.append(x);
            }
            return sb.substring(0, Math.min(hexLen, sb.length()));
        } catch (Throwable t) {
            return Integer.toHexString(s.hashCode());
        }
    }
}
