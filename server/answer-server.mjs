/**
 * answer-server.mjs (v2.1) —— 手机 → PC 答题管线
 *
 * 监听 127.0.0.1:18888。手机经 `adb reverse tcp:18888 tcp:18888` 访问。
 *
 * 变化：
 *   1. 收进来的不是裸文本，而是 a11y 线性文本 → answer-core 结构化解析
 *      （清洗 + 题型判定 + 选项切分，对位上游 Zygisk 项目的 DOM 解析）
 *   2. 先查 SQLite 题库缓存（归一化哈希去重），命中直接返回，不打模型
 *   3. 引擎可插拔：auto / qoder / openai / heuristic / echo
 *      auto = qoder 可用就用真模型，否则退回 heuristic
 *   4. 返回结构里带题目结构化信息，手机端可按题型走不同作答路径
 *
 * 端点：
 *   POST /answer  { question }    → { answer, source, type, question, screenHash, ms }
 *   POST /parse   { question }    → 结构化结果（调试，不调模型）
 *   GET  /health                  → { ok, engine, cache, uptime }
 *   GET  /stats                   → 缓存统计
 *   GET  /recent?limit=N          → 最近 N 条题库
 *   GET  /models                  → qoder 可用模型目录
 *   POST /cache/clear             → 清空题库
 *
 * 环境变量：
 *   ANSWER_ENGINE   auto | qoder | openai | heuristic | echo   （默认 auto）
 *   ANSWER_CACHE    缓存文件路径，'' 或 ':memory:' 不落盘（默认 ./answer-cache.db）
 *   ANSWER_PORT     监听端口（默认 18888）
 *   ANSWER_TIMEOUT_MS  单次模型超时（默认 90000）
 *   QODER_MODEL     qoder 模型 key（默认 dfmodel = DeepSeek-Flash）
 *   OPENAI_BASE / OPENAI_KEY / OPENAI_MODEL   openai 引擎用
 *
 * 启动（qoder 引擎必须带 resolve hook）：
 *   node --import ./dsh-resolve-register.mjs answer-server.mjs
 */

import http from 'node:http';
import { readFileSync } from 'node:fs';
import crypto from 'node:crypto';
import { parseScreen, parseStructured, parseAnswerText, countBlanks, detectType,
         isUiFeedback as isUiFeedbackText, stripMarkers as stripMarkersText } from './answer-core.mjs';
import { AnswerCache } from './answer-cache.mjs';
import { qoderAvailable, qoderChat, qoderModels } from './engine-qoder.mjs';
import { workbuddyAvailable, workbuddyChat, workbuddyModels } from './engine-workbuddy.mjs';
import { traeAvailable, traeChat, traeModels } from './engine-trae.mjs';

const PORT = Number(process.env.ANSWER_PORT || 18888);

/**
 * 读取 config.json。
 *
 * 为什么必须读：manager.mjs 写 config.json 让用户选监听地址/引擎/模型，
 * 但 answer-server 之前只认环境变量 —— config.json 里的 "bind": "0.0.0.0"
 * 从来没生效过。真机实测（2026-11-25）：手机连 10.75.124.158:18888 直接
 * SocketTimeoutException，因为服务只 bind 在 127.0.0.1，局域网进不来。
 * 用户看到的现象就是「连接失败」，但配置页明明写着 0.0.0.0。
 *
 * 优先级：环境变量 > config.json > 默认值。环境变量优先是为了让
 * 单测和临时调试能覆盖配置文件，不被用户设置干扰。
 */
function loadConfig() {
  const path = process.env.ANSWER_CONFIG || './config.json';
  try {
    // 必须剥 BOM：manager.mjs 用 PowerShell 的 Set-Content 写配置，会带上
    // UTF-8 BOM（EF BB BF），JSON.parse 遇到 BOM 直接抛 "Unexpected token"。
    // 之前整个 try/catch 吞掉异常返回 {}，于是 config.json 里的 bind/engine
    // 从来没生效过 —— 用户在配置页设 0.0.0.0，服务实际还是 127.0.0.1，
    // 手机端表现为「连接失败」（2026-11-25 真机踩到）。
    const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
const FILE_CONFIG = loadConfig();

// 监听地址：默认 127.0.0.1（USB reverse）。无线场景设 0.0.0.0 接受局域网连接。
const BIND = process.env.ANSWER_BIND || String(FILE_CONFIG.bind || '').trim() || '127.0.0.1';
const CACHE_PATH = process.env.ANSWER_CACHE === '' ? ':memory:'
  : (process.env.ANSWER_CACHE || FILE_CONFIG.cachePath || './answer-cache.db');

// ─────────────────────────── 缓存 ───────────────────────────
let cache = null;
try {
  cache = new AnswerCache(CACHE_PATH);
  console.log(`[cache] ready: ${cache.path}`);
} catch (e) {
  console.error(`[cache] init failed, running without cache: ${e.message}`);
  cache = null;
}

// ─────────────────────────── 引擎 ───────────────────────────

/** 占位引擎：返回可辨识摘要，用于验证链路 */
function engineEcho(q) {
  const stem = String(q.stem || '').replace(/\s+/g, ' ').trim();
  const opts = (q.options || []).map((o) => `${o.key}. ${o.text}`).join(' / ');
  return `ECHO[${q.type}] ${stem.slice(0, 40)}${opts ? ' | ' + opts.slice(0, 60) : ''}`;
}

/** 启发式引擎：不联网，用于管线自测 */
function engineHeuristic(q) {
  // 滚动验证开关：LONG_TEST=1 时 short 题型返回超长段落，验证叠层自动滚动
  if (process.env.LONG_TEST === '1' && q.type === 'short') {
    const long = '这是一段用于验证答案叠层自动滚动能力的超长文本。'
      + '浮层是 NOT_FOCUSABLE|NOT_TOUCHABLE，用户摸不到滚动条，长答案必须由程序自动滚动。'
      + '本段落被故意拉得很长，用来制造 overflow。'
      + ('第 N 段：滚动验证需要超过可视区高度的内容，所以这一段要写得足够长，'
        + '长到 TextView 高度超过 480dp 的上限，长到必须触发滚动，长到第一屏放不下。'
        + '这些句子本身没有语义，只是用来占空间，让布局超出容器高度，从而激活滚动逻辑。'
        + '这里再补一些无意义但必须存在的填充文字，把总长度推过一千个字符。'
        + '实践证明：字数不够，「溢出判断」会认为内容放得下，自动滚动根本不会启动。'
        + '所以这段必须长、长、长，长到 textview 的可视高度装不下为止。').repeat(30);
    return JSON.stringify({ text: long });
  }
  const type = q.type || 'single';
  if (type === 'single' || type === 'judge') return '{"index":0}';
  if (type === 'multi') return '{"indices":[0]}';
  if (type === 'blank') {
    const n = q.blankCount || countBlanks(q.stem) || 1;
    return JSON.stringify({ answers: Array.from({ length: n }, (_, i) => `填空${i + 1}`) });
  }
  return JSON.stringify({ text: '启发式引擎占位答案' });
}

/** 题目 → chat messages（system 给题型约束，user 给题干+选项） */
function buildMessages(q) {
  const typeHint = {
    single: '这是单选题。只输出 JSON：{"index":<0基选项序号>}',
    multi: '这是多选题。只输出 JSON：{"indices":[<0基选项序号>,...]}',
    judge: '这是判断题。只输出 JSON：{"index":0} 表示「对/正确」，{"index":1} 表示「错/错误」',
    blank: `这是填空题，共 ${q.blankCount || 1} 空。只输出 JSON：{"answers":["第1空内容","第2空内容"]}`,
    short: '这是简答题。只输出 JSON：{"text":"答案正文"}',
  }[q.type] || '只输出 JSON。';

  const optText = (q.options || [])
    .map((o, i) => `${o.key || String.fromCharCode(65 + i)}. ${o.text}`)
    .join('\n');

  // 题型兜底：让模型在「按题目本身看更像多选」时能自己纠正。
  //
  // 为什么需要：题型是靠 detectType 从 a11y 文本猜的（找"多选题"标签、
  // "包括哪些"这类线索）。文本漏字、版式特殊、题干被裁都会让它猜错，
  // 而 typeHint 是硬约束 —— 猜成单选，模型就只能输出 {"index":N}，
  // 多选题直接被答成单选（air 反馈「经常检测不出来是多选」）。
  //
  // 所以给模型一个逃生口：如果按题干语义答案明显不止一个，可以返回
  // {"indices":[...]}，服务端会据此把题型纠正为 multi。
  // 只在单选/多选之间放行 —— 判断/填空/简答的格式完全不同，不能混。
  const canSwitch = q.type === 'single' || q.type === 'multi';
  const switchNote = canSwitch
    ? '\n注意：如果按题干语义正确答案明显不止一个（如「包括哪些」「正确的有」），'
      + '请改输出 {"indices":[序号,...]}；只有一个答案时输出 {"index":序号}。'
    : '';

  return [
    {
      role: 'system',
      content: `你是答题助手，回答中国高校在线课程的客观题。\n${typeHint}${switchNote}\n只输出 JSON，不要解释、不要复述题目、不要 markdown 代码块。`,
    },
    { role: 'user', content: optText ? `${q.stem}\n\n${optText}` : String(q.stem || '') },
  ];
}

/**
 * 引擎路由：trae(deepseek-v4.1-flash) → workbuddy → qoder。
 *
 * ── 演进 ──
 *
 * 2026-12-09（上午）air：「我的qoder没额度了，以后优先走dsh接入的workbuddy
 * 国际版的hy3，这个是免费的，不通的话再走qoder」
 *   → 两级：workbuddy(hy3) → qoder
 *
 * 2026-12-09（下午）air：「hy3下架了，你是不是用的别的ai，如果是的话，
 * 换成trae的DeepSeek v4.1 flash」
 *   → 三级：trae(deepseek-v4.1-flash) → workbuddy → qoder
 *
 * hy3 确实下架了（上游 400 / code 11102），目录里那条是插件 merge app 渠道
 * 和 CLI 渠道文档产生的陈旧数据。现在第一优先是 trae。
 *
 * ── 为什么要每次调用都按顺序试，而不是启动时选一个 ──
 *
 * 启动时选一个（像原来 `engineReq === 'qoder'` 那样）有个致命问题：
 * 额度耗尽是**运行时**才发生的。qoder 上午还好好的，下午额度用完，
 * 如果启动时就锁死引擎，服务会一直撞 403 直到用户手动重启。
 *
 * 所以做成「每次调用都按顺序试」：trae 挂了当场降级 workbuddy，再挂降级
 * qoder。代价是失败时多一次往返（几十到几百毫秒），换来的是用户永远
 * 不用管引擎这件事。
 *
 * ── 失败判定 ──
 *
 * 只有「上游拒绝」类错误才降级：401/403（鉴权/额度）、11102（模型不可用）、
 * 11158（账号不支持）、1005（套餐门）、超时、网络错误。
 * 主动 abort（外层 signal）不降级 —— 那是我们自己超时了，换引擎重试
 * 只会让用户多等一倍时间。
 *
 * @param {Array} messages
 * @param {object} opts  { images?, fast?, vision?, timeoutMs? }
 * @returns {Promise<string>}
 */
async function routeChat(messages, opts = {}) {
  const errors = [];

  // ── 1. trae（deepseek-v4.1-flash，air 指定）──
  //
  // 2026-12-09 air：「换成trae的DeepSeek v4.1 flash」
  //
  // region 默认 cn：`.trae-auth.cn.json` 里的账号能用 deepseek-v4.1-flash。
  // `.trae-auth.ai.json`（SG）的账号被套餐门挡住（event:error code=1005
  // plan=5），用 ai 区域要换模型或升级套餐。
  //
  // reasoning_effort 走 low（wire 上是 light）：该模型默认 high，会先吐
  // 一大段 reasoning_content，答题场景纯浪费 token 和时间。
  //
  // ── 快档（fast）在这里是换模型，不是加参数 ──
  //
  // 原来 fast 只对 qoder 有意义（换 mmodel + reasoningEffort:minimal）。
  // 走 trae / workbuddy 时 fast 什么都不做 —— 这两个通道的模型默认就
  // 不思考，实测 fast=True 6715ms vs fast=False 6589ms，完全无差异。
  // 也就是说手机上那个「快」按钮在默认配置下是空操作。
  //
  // 改成 fast 时换 trae 目录里更快的模型。实测（同一张试卷图，720/q60）：
  //   deepseek-v4.1-flash  5321ms   ← 默认档
  //   glm-5.3-flash        4945ms   ← 快档，省 0.4s
  // 差距不大但真实存在；`TRAE_FAST_MODEL` 可覆盖。
  const tr = traeAvailable(process.env.TRAE_REGION || 'cn');
  if (tr.ok) {
    try {
      const out = await traeChat(messages, {
        model: opts.fast
          ? (process.env.TRAE_FAST_MODEL || 'glm-5.3-flash')
          : (process.env.TRAE_MODEL || 'deepseek-v4.1-flash'),
        region: process.env.TRAE_REGION || 'cn',
        images: opts.images,
        isReasoning: false,
        timeoutMs: opts.timeoutMs,
      });
      if (out) {
        if (errors.length) {
          console.log(`[route] trae 接手（前序失败：${errors.join('；')}）`);
        }
        return out;
      }
      errors.push('trae: 空回答');
    } catch (e) {
      if (/请求被取消|aborted/i.test(e.message)) throw e;
      errors.push(`trae: ${e.message}`);
      console.warn(`[route] trae 失败，降级 workbuddy：${e.message}`);
    }
  } else {
    errors.push(`trae 不可用: ${tr.reason}`);
  }

  // ── 2. workbuddy（默认 deepseek-v4.1-flash）──
  //
  // workbuddy 上也有 deepseek-v4.1-flash，实测视觉 5321ms，比之前靠
  // hy4flash-free 兜底的 9189ms 快 3.9s。
  //
  // ── workbuddy 视觉模型速度实测（同一张试卷图，720 宽 / JPEG 60%）──
  //
  //   glm-5.3-flash            4945ms   ← 最快
  //   deepseek-v4.1-flash      5321ms   ← 这里的默认
  //   hy4flash                 6560ms
  //   gpt-6-luna               7233ms
  //   gemini-3.8-flash         8992ms
  //   hy4flash-free            9189ms   ← 之前 hy3 下架后的兜底
  //   kimi-k3.1-pro-highspeed 10440ms
  //   hy4std                  19481ms
  //
  // 想要更快可以设 WORKBUDDY_MODEL=glm-5.3-flash（再省 0.4s）。
  const wb = workbuddyAvailable(process.env.WORKBUDDY_REGION || 'global');
  if (wb.ok) {
    try {
      const out = await workbuddyChat(messages, {
        model: opts.fast
          ? (process.env.WORKBUDDY_FAST_MODEL || 'glm-5.3-flash')
          : (process.env.WORKBUDDY_MODEL || 'deepseek-v4.1-flash'),
        region: process.env.WORKBUDDY_REGION || 'global',
        images: opts.images,
        isReasoning: false,
        timeoutMs: opts.timeoutMs,
      });
      if (out) {
        if (errors.length) {
          console.log(`[route] workbuddy 接手（前序失败：${errors.join('；')}）`);
        }
        return out;
      }
      errors.push('workbuddy: 空回答');
    } catch (e) {
      // 主动取消不降级 —— 换引擎重试只会让用户多等
      if (/请求被取消|aborted/i.test(e.message)) throw e;
      errors.push(`workbuddy: ${e.message}`);
      console.warn(`[route] workbuddy 失败，降级 qoder：${e.message}`);
    }
  } else {
    errors.push(`workbuddy 不可用: ${wb.reason}`);
  }

  // ── 2. qoder 兜底 ──
  const qd = qoderAvailable('cn');
  if (!qd.ok) {
    throw new Error(`${errors.join('；')}；qoder 也不可用: ${qd.reason}`);
  }
  try {
    const model = opts.vision
      ? (opts.fast
        ? (process.env.QODER_FAST_MODEL || 'mmodel')
        : (process.env.QODER_VL_MODEL || process.env.QODER_MODEL || 'dfmodel'))
      : (opts.fast
        ? (process.env.QODER_FAST_MODEL || 'mmodel')
        : (process.env.QODER_MODEL || 'dfmodel'));
    return await qoderChat(messages, {
      model,
      images: opts.images,
      ...(opts.fast ? { reasoningEffort: process.env.QODER_FAST_EFFORT || 'minimal' } : {}),
      timeoutMs: opts.timeoutMs,
    });
  } catch (e) {
    throw new Error(`${errors.join('；')}；qoder: ${e.message}`);
  }
}

/** 文本引擎（走 routeChat：workbuddy 优先，qoder 兜底） */
async function engineQoder(q) {
  return routeChat(buildMessages(q), {
    // 30s 而不是 90s：正常题 0.6-7s 就回，超过 30s 基本是网络卡死，
    // 再等下去用户早走了。真机实测出现过 58s 才返回的情况（手机已断开）。
    timeoutMs: Number(process.env.ANSWER_TIMEOUT_MS || 30000),
  });
}

/**
 * 快档引擎：牺牲思考深度换响应速度（Vol+ ×2 触发）。
 *
 * 真机实测（同一道第 7 题，2026-11-25）：
 *   dfmodel        默认 2255ms  / minimal 2554ms / off → HTTP 400
 *   gmodel_latest  默认 3072ms  / minimal → HTTP 400
 *   mmodel         默认 1461ms  / minimal 1434ms / off → HTTP 400
 *   kmodel_latest  默认 9484ms  / minimal 4448ms / off 6175ms
 *
 * 所以「无思考」在 Qoder 网关上是伪命题：真正快的三个模型本来就不思考，
 * 给它们 reasoning_effort 只会换来 HTTP 400（只有 kmodel_latest 认 off，
 * 而它默认就要 9.5s，关掉思考仍比 mmodel 慢 4 倍）。
 *
 * 结论：快档 = 换 mmodel + minimal，不是加 off。
 * mmodel 1.4s vs dfmodel 2.3s，实测这道题两者都答对（B）。
 * 仍然显式传 reasoningEffort:'minimal' 而不是省略 —— 省略是「上游默认」，
 * 上游默认随时可能变成思考模式，写死 minimal 才是可复现的快。
 *
 * 如果哪天网关开始支持 off，改 QODER_FAST_EFFORT=off 即可，不用动代码。
 */
async function engineQoderFast(q) {
  return routeChat(buildMessages(q), {
    fast: true,
    timeoutMs: Number(process.env.ANSWER_FAST_TIMEOUT_MS || 20000),
  });
}

/**
 * qoder 视觉引擎：把原图直接交给模型看。
 *
 * 图片题的题干在像素里，a11y 抽不到。这里把原图连同手机端抽到的选项一起交给
 * 模型，让它自己读图补全题干语义。几何图（坐标系/电路图/几何证明）、化学结构式、
 * 带下划线的完形填空这类题目，文本抄写拿不到图里的关系，只有看图才能答。
 *
 * 实测同一张 1080x2400 截图，dfmodel/gmodel_latest/mmodel 都能准确读出内容，
 * 3-7s 出结果。代价是一张 PNG 转 base64 约 330KB，比纯文本贵得多。
 */
async function engineQoderVision(q, image) {
  const b64 = await imageToBase64(image);
  if (!b64) throw new Error('图片解码失败');
  if (b64.startsWith('__SVG__')) throw new Error('SVG 应走文本抽取，不需要视觉');

  const mime = detectImageMime(b64);
  const url = `data:${mime};base64,${b64}`;

  const typeHint = {
    single: '这是单选题。只输出 JSON：{"index":<0基选项序号>}',
    multi: '这是多选题。只输出 JSON：{"indices":[<0基选项序号>,...]}',
    judge: '这是判断题。只输出 JSON：{"index":0} 表示「对/正确」，{"index":1} 表示「错/错误」',
    blank: `这是填空题，共 ${q.blankCount || 1} 空。只输出 JSON：{"answers":["第1空内容","第2空内容"]}`,
    short: '这是简答题。只输出 JSON：{"text":"答案正文"}',
  }[q.type] || '只输出 JSON。';

  const optText = (q.options || [])
    .map((o, i) => `${o.key || String.fromCharCode(65 + i)}. ${o.text}`)
    .join('\n');

  const ask = [
    '看这张手机截图，回答其中的题目。',
    q.stem ? `题干（a11y 读到的，可能不全）：${q.stem}` : '题干在图里，请自己读。',
    optText
      ? `选项：\n${optText}`
      // 图片题常见：a11y 抽不到选项（选项也画在图里）。必须让模型自己数，
      // 否则它会给出一个我们无法映射回字母的下标。
      : '选项也画在图里，请自己读出选项个数，index 从 0 开始按图中 A/B/C/D 顺序计。',
    '如果图里有几何图形、坐标轴、电路图、化学结构式等，请结合图形作答。',
  ].filter(Boolean).join('\n');

  return routeChat(
    [
      {
        role: 'system',
        content: `你是答题助手，回答中国高校在线课程的客观题。\n${typeHint}\n`
          + '只输出 JSON，不要解释、不要复述题目、不要 markdown 代码块。',
      },
      { role: 'user', content: ask },
    ],
    {
      vision: true,
      images: [url],
      timeoutMs: Number(process.env.ANSWER_VL_TIMEOUT_MS || 90000),
    },
  );
}

/**
 * 纯视觉引擎：整屏截图交给模型，由模型自己找出题目、选项、题型。
 *
 * ── 为什么需要它 ──
 *
 * 早年的主路径是「抄文字 → 几何恢复猜版式 → 文本模型作答」。这条路一直在跟
 * 版式搏斗，每遇到一种新排版就踩一个坑：
 *   第 7 题：标签是裸块（只有 "A."）+ 正文首行在标签上方 → 只读到 2 选项
 *   第 10 题：标签在正文右下 → baseX 用错坐标系 → 只读到 2 选项
 *   第 5 题：题干 4 行 → 固定行数裁剪把「多选题」标签切掉 → 多选判成单选
 * 每次修 A 又踩坏 B（第 5 题就是修第 10 题引入的回归）。
 *
 * 而视觉模型根本不需要这些中间层 —— 它直接看图，题目在哪、有几个选项、
 * 是单选还是多选，一眼就知道。实测三题（都是之前踩过坑的）：
 *
 *   第 5 题（多选）  5204ms  type=multi  stem 完整  options 4  indices[0,1] ✓
 *   第 10 题（单选） 8637ms  type=single stem 完整  options 4  indices[1]   ✓
 *   第 7 题（单选） 10580ms  type=single stem 完整  options 4  indices[1]   ✓
 *
 * 而且第 10 题的题干视觉版更准：旧文本路径读成「通过了哪 () 一文件?」，
 * 视觉读成「通过了哪一文件？（ ）」—— 一行被拆成两段导致语序断裂。
 *
 * ── 代价 ──
 *
 * 一张 1080x2400 PNG 转 base64 约 330KB，比纯文本贵得多，也更慢（5~11s）。
 * 现在视觉是唯一读图路径，这个代价是固定的，没有别的选择了。
 *
 * ── 输出契约 ──
 *
 * 要求模型返回结构化的题干/选项/下标，而不是只给一个字母。这样：
 *   · 选项数以模型读到的为准，不受文本抽取漏字影响
 *   · 浮层能显示选项原文（用户能核对是不是这一题）
 *   · indices 直接映射字母，不需要几何恢复
 */
async function engineQoderVisionFull(image, fast = false) {
  const b64 = await imageToBase64(image);
  if (!b64) throw new Error('图片解码失败');
  if (b64.startsWith('__SVG__')) throw new Error('SVG 走文本抽取，不需要视觉');

  const mime = detectImageMime(b64);
  const url = `data:${mime};base64,${b64}`;

  const sys = [
    '你是答题助手，回答中国高校在线课程的客观题。',
    '看这张手机截图，自己找出题目和选项。',
    '截图里除了题目还有：状态栏（时间/电量/信号）、网页标题栏、答题进度、',
    '上一题/下一题按钮、以及上一题答案的浮层 —— 这些都不是题目，忽略它们。',
    '',
    '先判断题型，再作答。严格只输出这个 JSON，不要解释、不要 markdown：',
    '{"type":"single|multi|judge|blank|short",',
    ' "stem":"题干原文",',
    ' "options":["A项原文","B项原文",...],',
    ' "indices":[选中项下标，0 基]}',
    '',
    '单选题和判断题只给一个下标；多选题给多个。',
    '选项原文照抄图里的文字，不要改写、不要编号（不要带 "A." 前缀）。',
  ].join('\n');

  return routeChat(
    [
      { role: 'system', content: sys },
      { role: 'user', content: '看这张截图，作答。' },
    ],
    {
      vision: true,
      // fast 档用快模型 + 浅思考。视觉路径慢主要是模型端推理，不是传图 ——
      // 实测同一张图 mmodel 比 dfmodel 快 1~2s，效果在这个任务上没差别。
      fast,
      images: [url],
      timeoutMs: Number(process.env.ANSWER_VL_TIMEOUT_MS || 90000),
    },
  );
}

/**
 * 整屏一次识别**所有**题目（滚动式考试页专用）。
 *
 * ── 为什么要有这个 ──
 *
 * 滚动式考试页一屏能看到 3~5 道题，逐题按 Vol+ 一遍：
 *   · 每题一次截图 + 一次模型调用，5 道题就是 5 次
 *   · 用户得手动滚动、对位、再按，很麻烦
 *   · 同一屏的内容重复上传，纯浪费
 *
 * 而一张截图本来就包含了这几道题的全部信息。让模型一次读完、一次答完，
 * 是同样的钱办 5 件事。
 *
 * ── 输出契约 ──
 *
 *   {"questions":[
 *      {"type":"single","stem":"...","options":["...","..."],"indices":[0]},
 *      {"type":"multi", ...}
 *   ]}
 *
 * 按图上从上到下的顺序返回。不要求带题号（图里可能没有，或有重复编号）。
 */
async function engineQoderVisionMulti(image, fast = false) {
  const b64 = await imageToBase64(image);
  if (!b64) throw new Error('图片解码失败');
  if (b64.startsWith('__SVG__')) throw new Error('SVG 走文本抽取，不需要视觉');

  const mime = detectImageMime(b64);
  const url = `data:${mime};base64,${b64}`;

  const sys = [
    '你是答题助手，回答中国高校在线课程/普法竞赛的客观题。',
    '这张手机截图里可能有**多道题**（滚动式页面一屏能显示好几道）。',
    '把能看到的每一道题都找出来并作答 —— 能答几道就答几道，不要因为有一道不完整就少答。',
    '',
    '截图里除了题目还有：状态栏（时间/电量/信号）、网页标题栏、倒计时、',
    '答题进度（如 8/50）、上一题/下一题按钮、底部广告 —— 这些都不是题目，忽略。',
    '',
    '屏幕底部可能有个半透明悬浮窗（显示上一题的答案），它会盖住部分内容。',
    '被它盖住的那道题如果题干还能读出来，照样作答；',
    '只有题干或选项**真的残缺到无法判断**时才跳过。',
    '被屏幕边缘切掉一半的题同样处理：能读多少答多少。',
    '',
    '严格只输出这个 JSON，不要解释、不要 markdown 围栏：',
    '{"questions":[',
    '  {"type":"single|multi|judge|blank|short",',
    '   "stem":"题干原文",',
    '   "options":["A项原文","B项原文",...],',
    '   "indices":[选中项下标，0 基]}',
    ']}',
    '',
    '**判断题特别说明**：判断题的选项在页面上常常只是两个图标（✓ 和 ✗），',
    '没有文字。这时 options 固定写 ["正确","错误"]，indices 里 0=正确、1=错误。',
    '不要因为「看不到文字选项」就把判断题丢掉 —— 那是最常见的一类题。',
    '',
    '按图上从上到下的顺序排列。',
    '单选题和判断题只给一个下标；多选题给多个。填空题/简答题 options 给空数组、indices 给空数组。',
    '选项原文照抄图里的文字，不要改写、不要编号（不要带 "A." 前缀）。',
    '如果这一屏一道题都没有，输出 {"questions":[]}。',
  ].join('\n');

  return routeChat(
    [
      { role: 'system', content: sys },
      { role: 'user', content: '看这张截图，把能看到的题目全部找出来并作答。' },
    ],
    {
      vision: true,
      fast,
      images: [url],
      timeoutMs: Number(process.env.ANSWER_VL_TIMEOUT_MS || 90000),
    },
  );
}

/**
 * 解析 engineQoderVisionMulti 的返回。
 *
 * 逐题复用单题的校验规则（剥前缀、题目页判据），保证两边的接受标准一致 ——
 * 否则会出现「单题模式能答、多题模式跳过」这种前后不一致。
 *
 * @returns {{ok:boolean, questions?:Array, reason?:string, notQuestion?:boolean}}
 */
function parseVisionMulti(raw) {
  const j = extractJsonLoose(raw);
  if (!j) return { ok: false, reason: '视觉返回不是 JSON' };

  // 容忍模型返回单个对象而不是数组（它有时会「贴心地」只给一道）
  let list = j.questions;
  if (!Array.isArray(list)) {
    if (j.stem) list = [j];
    else return { ok: false, reason: '视觉返回没有 questions 数组' };
  }

  const questions = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const one = parseVisionFull(JSON.stringify(item));
    if (!one.ok) continue;   // 单题校验没过（不像题目 / 选项不足）就跳过这一道
    questions.push({
      type: one.type,
      stem: one.stem,
      options: one.options.map((t, i) => ({ key: String.fromCharCode(65 + i), text: t })),
      indices: one.indices,
    });
  }

  if (!questions.length) {
    return { ok: false, notQuestion: true, reason: '这一屏没有可识别的题目' };
  }
  return { ok: true, questions };
}

/**
 * 整屏图片缓存（内存 LRU，按图片内容 md5）。
 *
 * 为什么需要：题库缓存按「题干+选项」做键，而视觉路径的题干是模型读出来的 ——
 * 调模型之前根本不知道键是什么。所以同一张图反复识别时题库缓存帮不上忙。
 *
 * 容量 40 条足够：一屏一张图，40 张覆盖一次考试的滚动范围还绰绰有余。
 * TTL 10 分钟：超过就当失效（用户可能重开考试、换了账号）。
 */
const SCREEN_CACHE_MAX = 40;
const SCREEN_CACHE_TTL_MS = 10 * 60 * 1000;
const screenCache = new Map();   // key → { body, count, at }

function screenCacheGet(key) {
  const v = screenCache.get(key);
  if (!v) return null;
  if (Date.now() - v.at > SCREEN_CACHE_TTL_MS) {
    screenCache.delete(key);
    return null;
  }
  // LRU：命中就挪到末尾
  screenCache.delete(key);
  screenCache.set(key, v);
  return v;
}

function screenCachePut(key, body) {
  if (!key || !body) return;
  screenCache.set(key, { body, count: body.count || 1, at: Date.now() });
  while (screenCache.size > SCREEN_CACHE_MAX) {
    const oldest = screenCache.keys().next().value;
    screenCache.delete(oldest);
  }
}

/**
 * 给一次模型调用包一层「请求级剩余预算」硬超时。
 *
 * review 2026-11-30（S3）：原来每层都用 ANSWER_VL_TIMEOUT_MS（90s），
 * 而一次按键最多串行 6 次视觉调用：
 *   vision-multi → 重试 → vision-first → 重试 → solve 里 engineQoderVision
 *   → callEngine 的二次重试
 * 最坏 90 × 6 = 540s，而手机端 90s 就超时断开了 —— 服务端还在跑、
 * 还在烧图 token，用户那边早就显示「连接失败」。
 *
 * Promise.race 而不是改引擎签名：engineQoder* 内部的 qoderChat 自己有
 * 90s 超时，改签名要一路传 signal 下去（且 exchangeJobToken 那个 fetch
 * 根本不接受 signal，见 S15）。外层 race 是最小且可靠的兜底：
 * 预算用完就放弃等待，直接抛错让上层继续走兜底。
 *
 * @param {Promise} p        要等的 Promise
 * @param {number}  budgetMs 剩余预算；<=0 表示预算已耗尽
 * @param {string}  label    日志用的调用名
 */
function withBudget(p, budgetMs, label) {
  if (budgetMs <= 0) {
    // 预算已耗尽：不发起等待，避免「已经放弃的请求继续烧 token」
    return Promise.reject(new Error(`${label} 超出请求总预算，已跳过`));
  }
  return Promise.race([
    p,
    new Promise((_, rej) => {
      const t = setTimeout(() => rej(new Error(`${label} 超出请求总预算（${budgetMs}ms）`)),
        budgetMs);
      // 不让这个定时器把进程吊住
      if (typeof t.unref === 'function') t.unref();
    }),
  ]);
}

/**
 * 判断渲染结果是不是「占位垃圾」。
 *
 * 2026-11-30 真机踩到：桌面截图 force 识别，模型（被 force 强制继续后）
 * 把它当简答题回 `{}`，renderAnswer 把空 params 渲染成字面量 `"{}"`，
 * 浮层上就显示了一个 `{}`。
 *
 * 这类结果的特征是「看着非空，实际没有任何信息」：
 *   · "{}" / "[]" / "null" / "undefined"
 *   · 只有标点（"()" "（ ）"）
 *   · 单字符占位（"?" "-" "。"）
 */
function isPlaceholderAnswer(s) {
  const t = String(s == null ? '' : s).trim();
  if (!t) return true;
  if (/^[{[]\s*[}\]]$/.test(t)) return true;
  if (/^(null|undefined|None|nil)$/i.test(t)) return true;
  // 模型对「没有题目」的图会回一段错误 JSON：
  //   {"error":"未提供可作答的题目"}
  // 这不是答案，是「答不了」的说明。整段以 { 开头、以 } 结尾且能解析成
  // 带 error 字段的对象 → 占位。
  if (/^\{[\s\S]*\}$/.test(t)) {
    try {
      const o = JSON.parse(t);
      if (o && typeof o === 'object') {
        if (o.error || o.reason || o.message) return true;
        // 空对象或只有空值字段
        const vals = Object.values(o).filter((v) => v != null && String(v).trim());
        if (!vals.length) return true;
      }
    } catch { /* 解析不了就继续往下判 */ }
  }
  // 去掉空白和标点后什么都不剩
  const bare = t.replace(/[\s\-—–_.,，。、;；:：!！?？'"“”‘’()（）\[\]{}【】<>《》]/g, '');
  if (!bare) return true;
  // 只剩一个字符且是常见占位符
  if (bare.length === 1 && /[?？xX*＊]/.test(bare)) return true;
  return false;
}

/**
 * 把 engineQoderVisionFull 的返回解析成标准的 solve() 结果。
 *
 * 和文本路径的区别：这里 q 是模型自己读出来的，不是 a11y 文本拼的。
 * 所以 type / options 都以模型为准，不需要 detectType 再猜一遍。
 *
 * @returns {{ok:boolean, type?:string, stem?:string, options?:Array, indices?:Array, reason?:string}}
 */
function parseVisionFull(raw) {
  const j = extractJsonLoose(raw);
  if (!j) return { ok: false, reason: '视觉返回不是 JSON' };

  const stem = String(j.stem || '').trim();
  const optsRaw = Array.isArray(j.options) ? j.options : [];
  // 选项可能带 "A. " 前缀（模型偶尔不听话），剥掉统一由下游编号
  const options = optsRaw.map((s) => {
    const t = String(s == null ? '' : s).trim();
    const m = t.match(/^[（(]?[A-H][)）]?\s*[.、．)）:：]\s*(.*)$/);
    return m ? m[1].trim() : t;
  }).filter((s) => s.length > 0);

  let indices = Array.isArray(j.indices) ? j.indices : [];
  if (!indices.length && Number.isInteger(j.index)) indices = [j.index];
  indices = indices.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < 26);

  if (!stem) return { ok: false, reason: '视觉没读出题干' };

  // ── 题目页校验（必须在选项/下标校验之前）──
  //
  // 视觉主路径绕过了文本路径的 structured.ok 闸门，意味着「这一屏是不是
  // 题目页」没人管了。实测踩到：zygote 重启后回到桌面，Vol+ 单击触发的
  // 识别把桌面天气组件当成题目，浮层贴出一大段天气 JSON
  // （{"天气":{"地区":"鹿邑县",...}}），还标着 "AI · unknown"。
  //
  // 视觉模型被要求「返回 stem/options/indices」，它遇到非题目页也会硬凑：
  // 把桌面图标当选项、把组件文字当题干。
  //
  // 顺序很重要：先判题目页，再判选项数。反过来的话，非题目页通常只凑出
  // 0~1 个选项，会先命中「选项不足」然后被当成能答的题 —— 而文本引擎拿
  // 同样的垃圾照样能凑出答案，最后还是答一段没意义的内容。
  //
  // 判据放宽到三档（2026-11-27 踩到误判）：
  //   1. 带问号
  //   2. 含疑问/题型/法律动作动词
  //   3. 题干里有空位（____ / （ ））
  //
  // 第 2 档是关键：实测「校园内发生火灾事故，情节轻微且消防救援机构或
  // 其他相关部门认为____」这种题干既没问号也没「下列/哪些」，靠「认为」
  // 才认出来。所以动词表要覆盖法规类题干的常见谓词（应当/可以/必须/
  // 不得/有权/负责/违反/构成/适用/原则/规定）。
  //
  // 曾经试过第 4 档「选项都短 + 题干够长」—— 实测会放过聊天列表
  // （「微信 公众号 服务通知 微信团队」+ 通讯录/发现，题干 15 字、选项都短）。
  // 选项形状不足以区分「真题」和「列表」，去掉。
  const QUESTION_MARK = /[?？]/;
  const QUESTION_VERB = /(下列|以下|如下|哪一?个|哪些|哪项|什么|怎样|如何|是否|属于|正确|错误|符合|不属于|包括|指的是|正确的是|错误的是|请选择|单选|多选|判断|填空|选择|认为|应当|可以|必须|不得|有权|负责|违反|构成|适用|原则|规定)/;
  const HAS_BLANK = /_{2,}|（\s*）|\(\s*\)|＿+/;

  // 题型先解析 —— 「像不像题目」的判据要按题型区别对待。
  const t = String(j.type || '').toLowerCase();
  const type = ['single', 'multi', 'judge', 'blank', 'short'].includes(t) ? t : null;

  // 判断题是陈述句，天生不含疑问词。
  //
  // 「现代国防已成为综合国力的对抗。」—— 没有问号、没有「下列/是否」、
  // 没有空位，三道判据全不命中。但它是标准判断题。
  //
  // 2026-11-30 踩到：多题识别时模型正确返回了这道判断题，
  // 却被这里的判据当「不像题目」丢掉，用户看到一屏 2 题只答出 1 题。
  //
  // 判据：模型明确说 type=judge，且给了「正确/错误」两个选项
  // → 它就是判断题，陈述句是正常的。
  const jType = String(j.type || '').toLowerCase();
  const isJudgeShape = (jType === 'judge' || jType === '判断题' || jType === '判断')
    && options.length === 2
    && indices.length === 1;

  // 填空/简答同样是陈述句（「简述人民战争思想的基本内容。」）。
  // 模型明确标了 type 就直接认，不用疑问词判据卡它。
  const isWrittenShape = type === 'blank' || type === 'short';

  const looksLikeQuestion = QUESTION_MARK.test(stem)
    || QUESTION_VERB.test(stem)
    || HAS_BLANK.test(stem)
    || isJudgeShape
    || isWrittenShape;
  if (!looksLikeQuestion) {
    return { ok: false, notQuestion: true, reason: `不像题目页（题干：${stem.slice(0, 30)}）` };
  }

  // 填空/简答没有选项，也没有「下标」这个概念。
  //
  // 2026-11-30 review 发现：原来的校验是「必须 ≥2 个选项 + 必须给下标」，
  // 而 prompt 又明确让模型对填空/简答输出空 options、空 indices ——
  // 自己的 prompt 和自己的校验器互相矛盾，结果是：
  //   · 一屏 3 题里有 1 道填空 → 只答出 2 道，浮层写「共 2 题」，用户以为答全了
  //   · 整屏都是填空 → 直接返回「这一屏没有题目」
  //
  // 填空/简答的判据只有一条：题干非空。答案在 answers/text 里，
  // 由下游 renderAnswer 处理，不走选项渲染。
  if (isWrittenShape) {
    if (!stem) return { ok: false, reason: '视觉没读出题干' };
    return { ok: true, type, stem, options: [], indices: [] };
  }

  if (options.length < 2) return { ok: false, reason: `视觉只读到 ${options.length} 个选项` };
  if (!indices.length) return { ok: false, reason: '视觉没给出答案下标' };

  // 模型判单选却给了多个下标 → 以 indices 为准改判多选（同 parseAnswerText 的规则）
  const finalType = type === 'multi' || indices.length > 1
    ? 'multi'
    : (type || 'single');

  return { ok: true, type: finalType, stem, options, indices };
}

/** 宽松 JSON 抽取：容忍 ```json 围栏、前后废话 */
function extractJsonLoose(raw) {
  const s = String(raw || '').trim();
  const tryParse = (t) => { try { return JSON.parse(t); } catch { return null; } };
  let v = tryParse(s);
  if (v) return v;
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) { v = tryParse(fence[1].trim()); if (v) return v; }
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) {
    v = tryParse(s.slice(first, last + 1));
    if (v) return v;
  }
  return null;
}

/** 从 base64 头部嗅探图片类型；视觉通道要求 data URI 的 mime 正确 */
function detectImageMime(b64) {
  const head = b64.slice(0, 16);
  if (head.startsWith('/9j/')) return 'image/jpeg';
  if (head.startsWith('iVBORw0KGgo')) return 'image/png';
  if (head.startsWith('R0lGOD')) return 'image/gif';
  if (head.startsWith('UklGR')) return 'image/webp';
  return 'image/png';
}

/**
 * 【历史判据，已随 OCR 一起移除 —— 保留备查】
 *
 * 原来这里有一个 shouldUseVision(q, ocrText)：在「文本引擎」和「视觉引擎」之间分流。
 * OCR 删掉之后视觉是唯一路径，分流函数不再需要。留判据是因为它记录了
 * 「什么样的题干必须看图」这条经验，将来若再引入文本快路径可以直接复用：
 *
 *   1. ANSWER_VISION=0 → 不走视觉（整条链路关掉）
 *   2. q 为 null / q.stem 为空 → 走视觉（压根没读到题干）
 *   3. 有效汉字数 < ANSWER_VISION_MIN_HAN（默认 8）→ 走视觉。
 *      判据是「有效中文字数」而不是总长度 —— 状态栏噪声（时间、电量、KB/s、
 *      上一题残留）都是短碎片，加起来也不短，但有效信息为零。
 *      汉字数要在 stem 和 ocrText 里取较大者：只看 ocrText 会误判 ——
 *      典型场景是 a11y 已经读到了完整题干（文字题），但 OCR 服务没起/超时，
 *      ocrText 为空，于是被判成「读不出题干」白烧一次图片 token。
 *   4. 题干含图形提示词（如图|下图|上图|图中|图示|坐标|曲线|电路|结构式|
 *      几何|阴影|面积|周长|求值）→ 走视觉（图形题抄不出图）
 */

/** OpenAI 兼容引擎 */
async function engineOpenAI(q) {
  const base = process.env.OPENAI_BASE;
  const key = process.env.OPENAI_KEY || 'EMPTY';
  const model = process.env.OPENAI_MODEL;
  if (!base || !model) throw new Error('OPENAI_BASE / OPENAI_MODEL 未配置');

  const res = await fetch(base.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    body: JSON.stringify({
      model,
      messages: buildMessages(q),
      max_tokens: 512,
      temperature: 0,
    }),
  });
  const j = await res.json();
  const content = j?.choices?.[0]?.message?.content;
  if (!content) throw new Error('AI 返回为空: ' + JSON.stringify(j).slice(0, 200));
  return content.trim();
}

// 引擎选择
const engineReq = (process.env.ANSWER_ENGINE || 'auto').toLowerCase();
let engineMode = engineReq;
let engine;
/**
 * 降级原因：非空表示「用户要的引擎没起来，退回占位引擎」。
 *
 * 为什么要单独留一份并暴露到 /health：降级只在服务端控制台打一行日志，
 * 而用户看的是手机浮层 —— 浮层上 heuristic 的答案（永远 A）和真答案长得
 * 一模一样，根本分辨不出来。2026-11-27 踩到：DSH 升级后 qoder 插件产物
 * 改名（host-heartbeat-<hash>.js），existsSync 失败 → 静默降级 heuristic，
 * 界面上一切正常，只是答案全是错的。
 */
let engineFallbackReason = '';

if (engineReq === 'auto' || engineReq === 'qoder' || engineReq === 'workbuddy'
    || engineReq === 'trae') {
  // 2026-12-09 air（上午）：「优先走 workbuddy 国际版的 hy3，不通的话再走 qoder」
  // 2026-12-09 air（下午）：「hy3下架了，换成trae的DeepSeek v4.1 flash」
  //
  // 原来这里只看 qoder：qoder 额度用完（403）时直接降级 heuristic，
  // 浮层上全是假答案。现在只要三个通道有一个能连就走 routeChat，
  // 它内部按 trae → workbuddy → qoder 顺序自己试。
  const tr = traeAvailable(process.env.TRAE_REGION || 'cn');
  const wb = workbuddyAvailable(process.env.WORKBUDDY_REGION || 'global');
  const qd = qoderAvailable('cn');
  if (tr.ok || wb.ok || qd.ok) {
    engine = engineQoder;         // 内部走 routeChat
    engineMode = tr.ok ? 'trae' : (wb.ok ? 'workbuddy' : 'qoder');
  } else {
    engine = engineHeuristic;
    engineMode = 'heuristic';
    engineFallbackReason = `trae: ${tr.reason}；workbuddy: ${wb.reason}；qoder: ${qd.reason}`;
    console.log(`[engine] ${engineReq} -> heuristic (${engineFallbackReason})`);
  }
} else if (engineReq === 'openai') {
  engine = engineOpenAI;
} else if (engineReq === 'echo') {
  engine = engineEcho;
} else {
  engine = engineHeuristic;
  engineMode = 'heuristic';
}

/**
 * 这个引擎的回答能不能当真？
 *
 * heuristic 是纯占位（永远返回 index:0），echo 是回显 —— 两者都只用于验证管线。
 * 真机上它们跑出来的答案看起来和真答案一模一样（"A GET"），用户分辨不出来，
 * 但它跟题目毫无关系。更糟的是它会被写进缓存，从此每次命中都吐同一个错答案。
 *
 * 所以：占位引擎的回答不写缓存、并在浮层上标明「占位」。
 */
const isPlaceholderEngine = engineMode === 'heuristic' || engineMode === 'echo';

/**
 * 有没有可用的真 AI 引擎（trae / workbuddy / qoder 任一）。
 *
 * 2026-12-09 air：「优先走 workbuddy，不通的话再走 qoder」，后改「换成 trae」
 * 所以「能不能走视觉」不再看 engineMode === 'qoder'，而是看这三个通道
 * 有没有至少一个能连。routeChat 内部会按 trae → workbuddy → qoder 顺序自己试。
 */
const hasAiEngine = (() => {
  const tr = traeAvailable(process.env.TRAE_REGION || 'cn');
  const wb = workbuddyAvailable(process.env.WORKBUDDY_REGION || 'global');
  const qd = qoderAvailable('cn');
  const ok = tr.ok || wb.ok || qd.ok;
  console.log(`[engine] trae=${tr.ok ? 'OK' : tr.reason}  `
    + `workbuddy=${wb.ok ? 'OK' : wb.reason}  qoder=${qd.ok ? 'OK' : qd.reason}`);
  return ok;
})();

// ─────────────────────────── 核心流程 ───────────────────────────

/** 归一化作答参数 → 人可读 / 手机可解析的短字符串 */
function renderAnswer(ans, q) {
  if (!ans) return '';
  if (ans.text) return String(ans.text);

  const p = ans.params || ans;
  const opts = q.options || [];

  // 简答/论述：直接给正文
  if (p.text != null) return String(p.text);

  if (p.indicesJson) {
    let idx = [];
    try { idx = JSON.parse(p.indicesJson); } catch { /* ignore */ }
    if (!Array.isArray(idx)) idx = [];
    const optsLen = opts.length;
    // 只挡真正无意义的下标（负数/非整数/超过 Z）。
    // 不能因为 optsLen 小就丢 —— 选项解析不全是常态（WebView 把选项拆散、
    // 只滚动到一半、图片选项读不出），此时模型给的 3 很可能就是对的 D。
    const valid = idx.filter((i) => Number.isInteger(i) && i >= 0 && i < 26);
    if (valid.length !== idx.length) {
      console.error(`[render] indices 含非法下标 ${JSON.stringify(idx)}，已过滤`);
    }
    if (optsLen && valid.some((i) => i >= optsLen)) {
      console.error(`[render] indices ${JSON.stringify(valid)} 超出已解析选项 ${optsLen} 个，仍按字母输出`);
    }
    return valid.map((i) => {
      // 用选项自带的 key，不用下标推字母 —— 和 prompt 构建保持一致。
      // prompt 里选项标的是 key（见 buildMessages），模型回的下标指向那个
      // 呈现顺序，所以这里必须按同一顺序取 key，否则「模型说 B」会渲染成
      // 「A 某选项」这种错位。
      const L = (opts[i] && opts[i].key) || String.fromCharCode(65 + i);
      const t = opts[i] ? ` ${opts[i].text}` : '';
      return L + t;
    }).join(' ; ') || '';
  }
  if (p.selectedIndex != null) {
    const i = Number(p.selectedIndex);
    // 负数 = 模型主动表示「这些选项里没有正确答案」。这通常意味着选项没读全
    // （WebView 把选项拆散、只滚动到一半），而不是模型胡说 —— 要告诉用户
    // 「选项没读全，请滚动后重按」，比丢一句「格式异常」有用得多。
    if (Number.isInteger(i) && i < 0) {
      console.error(`[render] selectedIndex=${i} 模型认为选项不含正确答案（选项 ${opts.length} 个）`);
      return '选项没读全，请滚动让四个选项都露出来后重按';
    }
    // 超过 Z 或非整数 = 真正的垃圾输出
    if (!Number.isInteger(i) || i >= 26) {
      console.error(`[render] selectedIndex=${p.selectedIndex} 非法，丢弃`);
      return '';
    }
    const L = (opts[i] && opts[i].key) || String.fromCharCode(65 + i);
    const t = opts[i] ? ` ${opts[i].text}` : '';
    if (opts.length && i >= opts.length) {
      console.error(`[render] selectedIndex=${i} 超出已解析选项 ${opts.length} 个，只输出字母 ${L}`);
      return `${L}（选项未读全，请核对）`;
    }
    return `${L}${t}`;
  }
  if (Array.isArray(p.answers)) return p.answers.join(' | ');
  if (p.answersJson) {
    try { return JSON.parse(p.answersJson).join(' | '); } catch { return String(p.answersJson); }
  }
  return JSON.stringify(p);
}

/**
 * 把手机传来的 image 字段归一成 base64。
 *
 * 手机端有两条路送图：
 *   1. 截屏：直接给 base64（PNG）
 *   2. a11y 的 targetUrl：给 data:... 或 http(s)://...
 *      —— 实测 <img> 节点的 extras 里有 AccessibilityNodeInfo.targetUrl，
 *         跟网页端脚本读 DOM 的 img.src 是同一份信息，比截屏干净得多。
 *
 * @returns {Promise<string>} base64；拿不到返回空串
 */
async function imageToBase64(image) {
  if (!image) return '';
  const s = String(image).trim();

  // data:image/svg+xml;charset=utf-8,%3Csvg... 或 data:image/png;base64,xxx
  if (s.startsWith('data:')) {
    const comma = s.indexOf(',');
    if (comma < 0) return '';
    const meta = s.slice(5, comma);          // image/svg+xml;charset=utf-8 或 image/png;base64
    const payload = s.slice(comma + 1);
    if (/;base64/i.test(meta)) return payload;
    // 非 base64 的 data URI：内容是 URL 编码的文本（SVG 常见）。
    // decodeURIComponent 遇到畸形 % 序列会抛 URIError，必须兜住——
    // 学习通若给出半截编码的 SVG，这里一抛整个 /answer 就 500。
    let decoded;
    try {
      decoded = decodeURIComponent(payload);
    } catch {
      console.warn('[image] bad percent-encoding in data URI, use raw payload');
      decoded = payload;
    }
    const mime = meta.split(';')[0] || 'image/svg+xml';
    console.log(`[image] data URI ${mime}, ${decoded.length} chars decoded`);
    // SVG 走文本提取，不需要看图
    if (mime.includes('svg')) return `__SVG__${decoded}`;
    return Buffer.from(decoded, 'binary').toString('base64');
  }

  if (/^https?:\/\//i.test(s)) {
    try {
      const r = await fetch(s, {
        signal: AbortSignal.timeout(Number(process.env.IMAGE_FETCH_TIMEOUT_MS || 15000)),
        // 学习通 CDN 对没有 Referer 的请求偶尔 403，带上站点 Referer 更像正常浏览器
        headers: {
          'user-agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
          referer: 'https://mooc1.chaoxing.com/',
        },
      });
      if (!r.ok) { console.warn(`[image] http ${r.status} ${s.slice(0, 80)}`); return ''; }
      // 体积上限：题干图正常几百 KB，超过 8MB 基本是拿错了地址（比如下载了整个 PDF）
      const MAX_BYTES = Number(process.env.IMAGE_MAX_BYTES || 8 * 1024 * 1024);
      const clen = Number(r.headers.get('content-length') || 0);
      if (clen > MAX_BYTES) {
        console.warn(`[image] too large: ${clen} bytes > ${MAX_BYTES}`);
        return '';
      }
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > MAX_BYTES) {
        console.warn(`[image] too large after download: ${buf.length} bytes`);
        return '';
      }
      console.log(`[image] downloaded ${buf.length} bytes from ${s.slice(0, 80)}`);
      return buf.toString('base64');
    } catch (e) {
      console.warn(`[image] download failed: ${e.message}`);
      return '';
    }
  }

  // 已经是 base64
  return s;
}

/**
 * 从 SVG 源码里抽文字。
 *
 * 实测 mock 的图片题用 <text> 画题干，a11y 的 targetUrl 是 data:image/svg+xml
 * 形式的完整源码。这种情况根本不用看图 —— 直接读 <text> 内容，
 * 零误差、零耗时，比截屏 + 视觉模型强一个量级。
 * 真实学习通的题干图多为 PNG/JPEG，走不到这条分支。
 */
function textFromSvg(svg) {
  const out = [];
  // 非贪婪匹配 <text>...</text>；不用 .* 避免大 SVG 上的回溯爆炸。
  // [\s\S] 是因为 SVG 里 text 内容可能跨行。
  const re = /<text[^>]*>([\s\S]*?)<\/text>/gi;
  let m;
  while ((m = re.exec(svg)) !== null) {
    let t = m[1]
      // CDATA 里的 < > 是字面量（不是标签），必须先换成占位符，
      // 否则后面的剥标签正则会把它们连内容一起吃掉。
      // \u0001 = '<'  \u0002 = '>'  \u0000 = CDATA 边界标记
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, inner) =>
        '\u0000' + inner.replace(/</g, '\u0001').replace(/>/g, '\u0002') + '\u0000')
      .replace(/<[^>]+>/g, '')                        // 去掉嵌套标签（tspan 等）
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeFromCode(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (_, d) => safeFromCode(parseInt(d, 10)))
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')      // &amp; 必须最后，否则 &amp;lt; 会变成 <
      .replace(/\u0001/g, '<').replace(/\u0002/g, '>')   // 还原 CDATA 里的字面尖括号
      .replace(/\u0000/g, '')                            // 去掉 CDATA 边界标记
      .trim();
    if (t) out.push(t);
  }
  if (out.length) console.log(`[image] svg text: ${out.length} lines, ${out.join(' ').length} chars`);
  return out.join('\n');
}

/** 数字实体转字符；越界码点（>0x10FFFF）直接丢掉，避免 String.fromCodePoint 抛 */
function safeFromCode(n) {
  if (!Number.isFinite(n) || n < 0 || n > 0x10ffff) return '';
  try { return String.fromCodePoint(n); } catch { return ''; }
}

/**
 * 一条 a11y 文本 → 答案
 * @param {string} text 整屏 a11y 文本
 * @param {object|null} preStructured 手机端区域抽取结果
 * @param {boolean} force 主动识别（Vol- 长按），跳过「是不是答题页」闸门
 * @param {string} imageForVision 原图（base64/data URI/http URL），图片题直接交给视觉模型
 * @param {boolean} fast 快档（Vol+ ×2）：换快模型 + 浅思考，牺牲推理换速度
 */
async function solve(text, preStructured, force = false, imageForVision = '', fast = false) {
  // 手机端 a11y 区域抽取优先；没有或解析失败才退回整屏文本解析
  let structured;
  const structStem = String(preStructured?.stem || '').trim();
  const structOpts = (preStructured?.options || []).length;

  // 图片题：手机端抽到了选项和题型，但题干为空 —— 题干是张图。
  // 这时 structured 是个「有选项没题干」的空壳。OCR 删掉之后不再有文本兜底，
  // 题干只能由视觉模型自己从原图里读（见下面 useVision 那段）。
  const imageStem = !!preStructured && !structStem && structOpts >= 2 && !!preStructured.typeLabel;

  if (imageStem) {
    // 图片题直接走视觉：选项沿用手机端抽到的（它们是 a11y 读出来的，可信），
    // 题干留空，交给视觉模型看图补全。
    //
    // 手机端传的是字符串数组 ["A. 传输层", ...]，而 renderAnswer 要的是
    // [{key:'A', text:'传输层'}, ...]。直接赋值会让 opts[i].text 取到
    // undefined，叠层上只剩一个孤零零的 "C undefined"（实测）。
    const opts = preStructured.options.map((s, i) => {
      const raw = String(s || '').trim();
      const m = raw.match(/^([A-J])\s*[.、．)）:：]\s*(.*)$/);
      return m
        ? { key: m[1], text: m[2].trim() }
        : { key: String.fromCharCode(65 + i), text: raw };
    });
    const q = {
      stem: '',
      options: opts,
      typeLabel: preStructured.typeLabel,
    };
    q.type = detectType(q);
    structured = {
      ok: true,
      mode: 'image-question',
      questions: [q],
      primary: q,
      screenHash: '',
      stableKey: '',
      lineCount: 1 + opts.length,
      rejected: null,
      examPage: true,
    };
    console.log(`[image-question] 图片题：题干在图里，直接交给视觉模型`
      + ` opts=${opts.length} type=${q.type}`);
  } else if (preStructured && (structStem || structOpts)) {
    structured = parseStructured(preStructured);
    console.log(`[structured] stem="${String(structured.primary?.stem || '').slice(0, 40)}" `
      + `opts=${structured.primary?.options?.length || 0} type=${structured.primary?.type || '-'}`);
  } else {
    // 整屏 a11y 文本解析（没有坐标框，行为与带 boxes 时一致）
    structured = parseScreen(text);
  }

  if (!structured.ok) {
    // 主动识别（force）：用户按了 Vol- 长按，明确说「读这一屏」。
    // 这时不能因为「没有 交卷/下一题 文案」「不像标准题型」就拒答 ——
    // 陌生 App（雨课堂/问卷星/任意题库）的判据必然不过，拒答等于功能不存在。
    // 处理：把整屏文本当作一道题硬送模型，让模型自己判断这是什么。
    // 走的是同一条 缓存→模型→归一化 流水线，只是把闸门拆掉。
    const raw = String(text || '').trim();
    // 判据用 a11y 文本长度：纯图片页 / Canvas 自绘页的 a11y 文本是空的，
    // 这种页面 force 也放行不了 —— 但图片题已经在上面 imageStem 分支
    // 拿到了结构化结果，本来就不走这里。
    const forceBody = raw.length >= 4 ? raw : '';
    if (force && forceBody) {
      console.log(`[force] gate bypassed, raw=${raw.length} chars`);
      const opts = (preStructured?.options || []).map((s, i) => {
        const str = String(s || '').trim();
        const m = str.match(/^([A-J])\s*[.、．)）:：]\s*(.*)$/);
        return m ? { key: m[1], text: m[2].trim() }
                 : { key: String.fromCharCode(65 + i), text: str };
      });
      const forceStem = structStem || raw;

      // force 不做任何「这屏是不是题目」的判定。
      //
      // air 2026-11-30：「我都主动点击读题了，还需要机器来确认是否有题吗」
      //
      // 对。这里曾经有三道判据（有选项吗 / 像提示语吗 / 有疑问词吗），
      // 每一道都踩过坑，修一个踩坏另一个。而且这些判据本来就不该存在 ——
      // 用户按了按钮就是权威信号，机器没有任何信息能反驳它。
      //
      // 真正该判断「有没有题」的是视觉模型：它看整屏图，比任何正则都准。
      // 它说没有就是没有（questions 为空 → source=none），那是它的结论，
      // 不是我们猜的。
      structured = {
        ...structured,
        ok: true,
        examPage: true,
        forced: true,
        primary: {
          stem: forceStem,
          options: opts,
          type: 'unknown',
          typeLabel: preStructured?.typeLabel || '',
          blanks: countBlanks(forceBody),
        },
        screenHash: structured.screenHash || '',
        stableKey: '',
      };
    }
  }

  if (!structured.ok) {
    // 非题目页（登录页/首页/课程列表/消息页）：不调模型、不入缓存、不糊叠层。
    // 手机端收到 source=none 会显示"未识别到题目"并保持上一题答案不变。
    const r = structured.rejected;
    // force 却什么都没拿到 —— 用户明确长按了，得说清原因，不能让浮层停在
    // 「正在识别当前页面…」。典型场景：纯图片页但 a11y 什么都没抽到。
    if (force) {
      console.log(`[none] force requested but nothing usable`
        + ` raw=${String(text || '').trim().length}`);
      return {
        answer: '这一屏没读到题干，换一题试试',
        source: 'none',
        question: null,
        structured,
      };
    }
    console.log(`[none] not a question page examPage=${structured.examPage}`
      + (r ? ` candidate="${String(r.stem || '').slice(0, 40)}"` : ' (empty after clean)'));
    return {
      answer: '未识别到题目（当前页面不是答题页）',
      source: 'none',
      question: null,
      structured,
    };
  }

  const q = structured.primary;

  // ── 最终闸门：只对**自动轮询**生效，force 路径完全跳过 ──
  //
  // air 2026-11-30：「我都主动点击读题了，还需要机器来确认是否有题吗」
  //
  // 自动轮询（每 2.5s 扫一次）必须判 —— 它会在任何页面触发，不判就会把
  // 桌面、聊天列表、登录页送去模型，白烧额度。
  //
  // 但 force 是用户按了按钮，那就是权威信号。这里的三道判据
  // （有选项吗 / 是提示语吗 / 有疑问词吗）每一道都踩过坑：
  //   · 「(2分) 答案保存成功」汉字 7 个，看着挺厚，其实是提示语
  //   · 「单选题(2分)」剥完是空，但它含「选择」能命中疑问词
  //   · 滚动页 a11y 只有标记，怎么判都错
  // 修一个踩坏另一个，因为它们本来就不该存在。
  //
  // 真正该判断「有没有题」的是视觉模型：它看整屏图，比任何正则都准。
  // 它说没有就是没有，那是它的结论，不是我们猜的。
  if (!force) {
    const stem = String(q.stem || '');
    const hasOpts = (q.options || []).length >= 2;
    if (!hasOpts) {
      if (isUiFeedbackText(stem)) {
        console.log(`[none] 只有操作提示，没有题目："${stem.slice(0, 40)}"`);
        return {
          answer: '这一屏只有操作提示，没有题目',
          source: 'none',
          question: null,
          structured,
        };
      }
      // 剥掉分值/题型/题号标记后什么都不剩 → 这屏只有标记，没有题目。
      if (!stripMarkersText(stem)) {
        console.log(`[none] 只有题型/分值标记，没有题目："${stem.slice(0, 40)}"`);
        return {
          answer: '这一屏没有题目',
          source: 'none',
          question: null,
          structured,
        };
      }
      const looksQ = /[?？]/.test(stem)
        || /(下列|以下|如下|哪一?个|哪些|哪项|什么|怎样|如何|是否|属于|正确|错误|符合|不属于|包括|指的是|请选择|单选|多选|判断|填空|选择|认为|应当|可以|必须|不得|有权|负责|违反|构成|适用|原则|规定)/.test(stem)
        || /_{2,}|（\s*）|\(\s*\)/.test(stem);
      if (!looksQ) {
        console.log(`[none] 没选项也不像题目："${stem.slice(0, 40)}"`);
        return {
          answer: '这一屏没有题目',
          source: 'none',
          question: null,
          structured,
        };
      }
    }
  }

  // ── 题干太短：结构化抽取没抽到题，别问模型 ──
  //
  // 2026-11-30 踩到（滚动式考试页）：a11y 只暴露了「单选题(2分)」这种
  // 分值标记，题干和选项一个都没读到。stripPrefix 之后 stem 只剩 "(2分)"，
  // 但 force 分支的闸门照样放行（"(2分)" 里没有疑问词，本来该被上面拦住 ——
  // 问题在于「分」不在动词表里，"单选"又被 stripPrefix 剥掉了）。
  //
  // 结果：连续 6 次请求都拿 "(2分)" 去问模型，模型每次回
  // 「题目内容缺失，无法作答」。用户看到的就是「格式错误」。
  // 白烧 6 次额度，一次有效信息都没有。
  //
  // 现在这条已经被上面统一的闸门覆盖（没选项 + 不像题目 → none），
  // 不再单独设「题干长度」判据 —— 长度是错的标准，选项才是对的。

  // 选项不全时不要问模型。
  //
  // 真机实测（m.topnews.cn 微信 WebView）：C 选项的「C.」前缀被 WebView 拆成
  // 独立节点或被 CSS 隐藏，4 个选项只读到 2 个。这时模型的表现是：
  //   - 有时回 index:-1（认得出选项里没有正确答案）→ 白等 30s
  //   - 有时硬凑一个 index:0（"A. 是在校生，不享有选举权"）→ 答错
  //   - 耗时从正常的 1s 涨到 50s+，因为它在那反复权衡两个都不对的选项
  // 三种结果都是浪费用户时间。唯一有用的输出是让用户把选项露全。
  //
  // 阈值取 3：客观题最少 2 个选项（判断题），但判断题走 judge 分支不走这里；
  // 走 single/multi 的题至少 3 个选项才算读全。
  const optCount = (q.options || []).length;
  if ((q.type === 'single' || q.type === 'multi') && optCount < 3) {
    console.error(`[guard] ${q.type} 题只有 ${optCount} 个选项，拒绝作答`);
    // source 用 'none' 是为了让手机端不糊浮层（这条不是答案）。
    // 但文案必须明确说「选项没读全」，不能和「这一屏没有题目」混为一谈 ——
    // 用户看到「没有题目」会去检查页面，实际只需要往下滚一点。
    // review 2026-11-30（S7 相关）。
    return {
      answer: optCount === 0
        ? '没读到选项，请滚动让选项露出来后重按'
        : `只读到 ${optCount} 个选项（应有 4 个），请滚动让选项露全后重按`,
      source: 'none',
      question: q,
      structured,
      // 标记原因，让上层能区分「选项不全」和「真的没题」
      reason: 'options-incomplete',
    };
  }

  // 1. 缓存
  if (cache) {
    const hit = cache.get(q);
    if (hit) {
      console.log(`[cache HIT] ${hit.qkey} hits=${hit.hits} type=${q.type}`);
      return {
        answer: renderAnswer(hit.answer, q),
        source: 'cache',
        question: q,
        structured,
        cached: hit,
      };
    }
  }

  // 2. 模型
  let raw;
  // 图片题分流：只要有原图就交给视觉模型 —— OCR 已删，视觉是唯一能读图的路径。
  // 必须放在缓存之后 —— 同一题第二次长按时命中缓存，不必再烧一次图片 token。
  const useVision = !!imageForVision;

  /**
   * 调一次引擎，网络类错误重试一次。
   *
   * 超时**不重试** —— 30s 超时 + 重试 = 60s，用户早就走了。
   * 只有「连接立刻失败」（ECONNREFUSED / fetch failed，毫秒级）才值得重试，
   * 那种情况重试一次是几十毫秒的事。超时说明网络慢，重试只会更慢。
   */
  const callEngine = async (fn, label) => {
    try {
      return await fn();
    } catch (e) {
      const msg = String(e && e.message || e);
      if (/超时|timeout/i.test(msg)) throw e;
      const retriable = /ECONNREFUSED|ECONNRESET|socket hang up|fetch failed|ENOTFOUND/i.test(msg);
      if (!retriable) throw e;
      console.error(`[engine] ${label} 第1次失败（${msg}），立刻重试`);
      return await fn();
    }
  };

  try {
    if (useVision) {
      console.log(`[vision] 走视觉模型 model=${process.env.QODER_VL_MODEL || process.env.QODER_MODEL || 'dfmodel'}`);
      raw = await callEngine(() => engineQoderVision(q, imageForVision), 'vision');
    } else if (fast && hasAiEngine) {
      console.log(`[fast] 快档 model=${process.env.QODER_FAST_MODEL || 'mmodel'}`
        + ` effort=${process.env.QODER_FAST_EFFORT || 'minimal'}`);
      raw = await callEngine(() => engineQoderFast(q), 'fast');
    } else {
      raw = await callEngine(() => engine(q), engineMode);
    }
  } catch (e) {
    console.error(`[engine] ${useVision ? 'vision' : engineMode} failed: ${e.message}`);
    // 视觉失败时退回文本引擎，别让整题直接报错
    if (useVision) {
      try {
        console.log('[vision] 失败，退回文本引擎');
        raw = await callEngine(() => engine(q), engineMode);
      } catch (e2) {
        console.error(`[engine] ${engineMode} 也失败: ${e2.message}`);
        return { answer: '引擎错误: ' + e.message, source: 'error', question: q, structured };
      }
    } else if (fast) {
      // 快档失败不能直接报错 —— 快档是"想更快"，不该比正常档更容易失败。
      // 退回默认档：慢一点但能出答案，比让用户看到「引擎错误」好。
      try {
        console.log('[fast] 快档失败，退回默认引擎');
        raw = await callEngine(() => engine(q), engineMode);
      } catch (e2) {
        console.error(`[engine] ${engineMode} 也失败: ${e2.message}`);
        return { answer: '引擎错误: ' + e.message, source: 'error', question: q, structured };
      }
    } else {
      return { answer: '引擎错误: ' + e.message, source: 'error', question: q, structured };
    }
  }

  // 3. 归一化
  const normalized = parseAnswerText(raw, q);
  // 模型自我纠正了题型（单选位置上返回了多个下标 → 判为多选）：
  // 把 q.type 一起改掉，否则下游 renderAnswer / 缓存 / 浮层标签
  // 还按单选显示，用户看到「单选」却有两个答案，会以为程序坏了。
  if (normalized.typeCorrected) {
    console.log(`[type] 模型纠正题型 ${normalized.typeCorrected}（raw=${String(raw).slice(0, 40)}）`);
    q.type = normalized.type;
  }
  const rendered = renderAnswer(normalized, q);

  // 渲染出空串 = 模型给了越界下标之类无法映射的结果。别把空答案交给手机端
  // （浮层会显示空白，用户以为卡住了），明确报出来。
  //
  // 占位检查（2026-11-30）：模型对「不是题目」的图会回
  //   {"error":"未提供可作答的题目"}
  // renderAnswer 把整个对象序列化成字符串返回，于是浮层上出现
  // 一段 JSON。实测：桌面截图 force 识别 → 浮层显示
  //   {"error":"未提供可作答的题目"}
  // 这类结果必须当「没有有效答案」处理，不是当答案展示。
  if (!rendered || isPlaceholderAnswer(rendered)) {
    console.error(`[render] 空/占位答案 raw="${String(raw).slice(0, 120)}" `
      + `rendered="${String(rendered).slice(0, 60)}" type=${q.type} opts=${(q.options || []).length}`);
    return {
      answer: '模型回答格式异常，请再按一次',
      source: 'error',
      question: q,
      structured,
      normalized,
    };
  }

  // 4. 回写缓存
  // 注意：图片题（stem 为空）不写缓存 —— normalizeForHash 返回 null，
  // cache.put 直接跳过。否则所有选项相同的图片题会共用一个键、互相污染。
  // source 用实际出答案的通道，不能照抄 engineMode：视觉答案记成 heuristic
  // 会让 /stats 的来源分布失真。
  //
  // 占位引擎（heuristic/echo）的答案一律不写缓存。它们永远返回 index:0，
  // 一旦进缓存就变成「这题的标准答案」，之后每次命中都吐同一个错答案，
  // 而且命中数越高越像「验证过的」，越不可疑。实测踩到过：一条
  // multi 题被 heuristic 写成 [0]，hits=43。
  if (cache && normalized.type !== 'short' && !isPlaceholderEngine) {
    const src = useVision ? 'vision' : ((engineMode === 'openai' || hasAiEngine) ? 'ai' : engineMode);
    const wrote = cache.put(q, normalized, src);
    if (!wrote) console.log('[cache] 空题干，跳过缓存写入');
  } else if (isPlaceholderEngine) {
    console.log('[cache] 占位引擎，跳过缓存写入');
  }

  const srcTag = useVision ? 'vision' : engineMode;
  // 占位引擎要在浮层上明确标出来 —— 否则用户以为那是真答案。
  //
  // 分两种说清：
  //   · 主动选的（ANSWER_ENGINE=heuristic）→ 「占位，非真实作答」
  //   · 降级来的（qoder 没起来）→ 带上具体原因，否则用户根本不知道
  //     自己该去修插件路径/PAT。这是 2026-11-27 那次「答案全是 A」的教训。
  let shown = rendered;
  if (isPlaceholderEngine) {
    shown = engineFallbackReason
      ? `${rendered}（引擎降级：${engineFallbackReason}）`
      : `${rendered}（占位，非真实作答）`;
  }
  console.log(`[${srcTag}] ${q.type} q="${String(q.stem).slice(0, 40)}" raw="${raw.slice(0, 60)}" => ${shown}`);
  return { answer: shown, source: srcTag, question: q, structured, normalized };
}

// ─────────────────────────── HTTP ───────────────────────────

/**
 * 读请求体。
 *
 * review 2026-11-30 修掉三个坑（S13）：
 *
 * 1. 上限 4e6 太小。
 *    1080×2400 的整屏 PNG 原始约 2~3MB，base64 后 ×1.33 = 3~4MB，
 *    正好卡在边界上。实测手机发 4245KB 被拒 → 连接被 destroy →
 *    手机端收到 EOFException / SocketTimeoutException，
 *    用户看到「PC 连接失败」，而 PC 其实好好的。
 *    改成 24MB，足够 4K 屏截图。
 *
 * 2. 逐 chunk `body += c` 会切坏 UTF-8。
 *    Buffer 按 64KB 切片，中文字符跨边界时 toString('utf8') 会产生 �，
 *    题干被污染 → 归一化哈希变 → 缓存全部 miss。
 *    改成收集 Buffer 数组，最后一次性拼接。
 *
 * 3. 超限时 `req.destroy()` 不给 JSON 错误。
 *    手机端只能拿到 socket 异常，看不出是「图太大」。
 *    改成带 statusCode 的错误，让上层回 413 JSON。
 */
const MAX_BODY_BYTES = 24 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (c) => {
      if (aborted) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        aborted = true;
        const err = new Error(`body too large (> ${Math.round(MAX_BODY_BYTES / 1048576)}MB)`);
        err.statusCode = 413;
        reject(err);
        // 不立刻 destroy：让上层先把 413 JSON 写出去，再断开
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (aborted) return;
      // 一次性拼接再解码 —— 逐 chunk toString 会切坏跨边界的多字节字符
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
    req.on('aborted', () => {
      if (!aborted) reject(new Error('request aborted'));
    });
  });
}

function json(res, obj, code = 200) {
  const s = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(s),
    'Access-Control-Allow-Origin': '*',
  });
  res.end(s);
}

// ─────────────────────────── 推送通道（电脑 → 手机）───────────────────────────
//
// 手机端不监听任何端口（App 里没有 ServerSocket），所以电脑无法主动连手机。
// 要「电脑推消息给手机」只能反过来：手机来取。这里做一个队列 + 长轮询：
//
//   POST /push          电脑把消息放进队列（body: {text, kind})
//   GET  /pull?since=N  手机来取（since=上次拿到的序号，长轮询最多挂 25s）
//   GET  /push          手机浏览器直接打开的接收页（SSE 都不用，定时轮询即可）
//
// 为什么用队列而不是直接长轮询单条：长按/多题连发时消息会叠，队列保证不丢。

const PUSH_MAX = 200;
const PUSH_WAIT_MS = 25000;
let pushSeq = 0;
const pushQueue = [];        // {seq, text, kind, at}
const pushWaiters = [];      // {res, since, timer}

function pushAdd(text, kind = 'info') {
  pushSeq += 1;
  const item = { seq: pushSeq, text: String(text ?? ''), kind: String(kind || 'info'), at: Date.now() };
  pushQueue.push(item);
  if (pushQueue.length > PUSH_MAX) pushQueue.splice(0, pushQueue.length - PUSH_MAX);
  // 叫醒所有挂着等消息的长轮询
  for (const w of pushWaiters.slice()) {
    const got = pushQueue.filter((m) => m.seq > w.since);
    if (got.length) pushFlush(w, got);
  }
  return item;
}

function pushFlush(waiter, items) {
  const i = pushWaiters.indexOf(waiter);
  if (i < 0) return;                    // 已经被超时清掉了
  pushWaiters.splice(i, 1);
  if (waiter.timer) clearTimeout(waiter.timer);
  try {
    json(waiter.res, { ok: true, seq: pushSeq, items });
  } catch { /* 手机已经断开，忽略 */ }
}

/** 取出 since 之后的消息；没有就挂最多 PUSH_WAIT_MS */
function pushWait(res, since) {
  const items = pushQueue.filter((m) => m.seq > since);
  if (items.length) {
    json(res, { ok: true, seq: pushSeq, items });
    return;
  }
  const waiter = { res, since, timer: null };
  pushWaiters.push(waiter);
  waiter.timer = setTimeout(() => {
    // 超时返回空数组 —— 手机端拿到空数组就立刻再发一次，形成长轮询
    const i = pushWaiters.indexOf(waiter);
    if (i >= 0) pushWaiters.splice(i, 1);
    try { json(res, { ok: true, seq: pushSeq, items: [] }); } catch { /* ignore */ }
  }, PUSH_WAIT_MS);
  // 手机中途断开时别让 waiter 一直挂着
  res.on('close', () => {
    const i = pushWaiters.indexOf(waiter);
    if (i >= 0) {
      pushWaiters.splice(i, 1);
      if (waiter.timer) clearTimeout(waiter.timer);
    }
  });
}

/** 手机浏览器直接打开的接收页 */
const PUSH_PAGE = `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>电脑推送</title><style>
:root{color-scheme:dark}
body{margin:0;padding:16px;background:#0d1117;color:#e6edf3;
  font:16px/1.6 -apple-system,"Noto Sans SC",sans-serif}
h1{font-size:16px;font-weight:600;margin:0 0 4px;color:#8b949e}
#dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#f85149;margin-right:6px}
#dot.on{background:#3fb950}
#list{margin-top:14px;display:flex;flex-direction:column;gap:10px}
.item{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:12px 14px;
  word-break:break-word;white-space:pre-wrap}
.item .meta{font-size:12px;color:#8b949e;margin-bottom:6px}
.item.ok{border-color:#238636}
.item.err{border-color:#da3633}
.item.answer{font-size:20px;font-weight:600;color:#58a6ff}
</style></head><body>
<h1><span id="dot"></span>电脑推送 · <span id="stat">连接中…</span></h1>
<div id="list"></div>
<script>
let since = 0;
const list = document.getElementById('list');
const dot = document.getElementById('dot');
const stat = document.getElementById('stat');
function add(m){
  const d = document.createElement('div');
  d.className = 'item ' + (m.kind === 'answer' ? 'answer' : m.kind === 'error' ? 'err' : m.kind === 'ok' ? 'ok' : '');
  const t = new Date(m.at).toLocaleTimeString('zh-CN');
  d.innerHTML = '<div class="meta">' + t + ' · #' + m.seq + '</div>';
  const body = document.createElement('div');
  body.textContent = m.text;
  d.appendChild(body);
  list.insertBefore(d, list.firstChild);
  while (list.children.length > 50) list.removeChild(list.lastChild);
  if (navigator.vibrate) navigator.vibrate(60);
}
async function tick(){
  try{
    const r = await fetch('/pull?since=' + since, {cache:'no-store'});
    const j = await r.json();
    dot.className = 'dot on';
    stat.textContent = '已连接';
    if (j.items && j.items.length){
      for (const m of j.items) add(m);
      since = j.seq;
    } else if (j.seq != null && j.seq > since) {
      since = j.seq;
    }
  }catch(e){
    dot.className = 'dot';
    stat.textContent = '断开，重试中';
    await new Promise(r => setTimeout(r, 1500));
  }
  tick();
}
tick();
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      return json(res, {
        ok: true,
        engine: engineMode,
        requested: engineReq,
        // 非空 = 降级了。手机端 / 管理页据此报警，别让人对着占位引擎的
        // 假答案发呆（heuristic 永远返回 A，和真答案长得一样）。
        engineFallback: engineFallbackReason || null,
        vision: {
          enabled: process.env.ANSWER_VISION !== '0',
          model: process.env.QODER_VL_MODEL || process.env.QODER_MODEL || 'dfmodel',
          minHan: Number(process.env.ANSWER_VISION_MIN_HAN || 8),
        },
        cache: cache ? cache.stats() : null,
        uptime: Math.round(process.uptime()),
      });
    }

    if (req.method === 'GET' && url.pathname === '/stats') {
      return json(res, cache ? cache.stats() : { error: 'cache disabled' });
    }

    if (req.method === 'GET' && url.pathname === '/recent') {
      if (!cache) return json(res, { error: 'cache disabled' }, 503);
      const limit = Number(url.searchParams.get('limit') || 20);
      return json(res, { items: cache.recent(limit) });
    }

    if (req.method === 'GET' && url.pathname === '/models') {
      try {
        const list = await qoderModels('cn');
        return json(res, { engine: 'qoder', count: list.length, models: list });
      } catch (e) {
        return json(res, { error: e.message }, 503);
      }
    }

    if (req.method === 'POST' && url.pathname === '/cache/clear') {
      if (!cache) return json(res, { error: 'cache disabled' }, 503);
      cache.clear();
      return json(res, { ok: true, cleared: true });
    }

    // ── 推送通道：电脑 → 手机 ──
    if (url.pathname === '/push' && req.method === 'POST') {
      const body = await readBody(req);
      let text = '';
      let kind = 'info';
      try {
        const j = JSON.parse(body);
        text = j.text != null ? String(j.text) : String(body);
        kind = j.kind || 'info';
      } catch { text = body; }
      const item = pushAdd(text, kind);
      console.log(`[push] #${item.seq} kind=${item.kind} ${String(text).slice(0, 60)}`);
      return json(res, { ok: true, ...item });
    }
    if (url.pathname === '/push' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      return res.end(PUSH_PAGE);
    }
    if (url.pathname === '/pull' && req.method === 'GET') {
      const since = Number(url.searchParams.get('since') || 0) || 0;
      return pushWait(res, since);
    }

    if (req.method === 'POST' && url.pathname === '/parse') {
      const body = await readBody(req);
      let text = '';
      try { text = JSON.parse(body).question || ''; } catch { text = body; }
      return json(res, parseScreen(text));
    }

    if (req.method === 'POST' && (url.pathname === '/answer' || url.pathname === '/')) {
      const body = await readBody(req);
      let text = '';
      let image = '';
      let structured = null;
      let force = false;
      let fast = false;
      let reqVision = '';
      let reqMulti = null;
      try {
        const j = JSON.parse(body);
        text = j.question || '';
        image = j.image || '';
        structured = j.structured || null;
        // 主动识别（手机端 Vol- 长按 2s）：用户已明确说「读这一屏」，
        // 跳过「这屏是不是答题页」的闸门。非学习通场景没有 交卷/下一题 文案，
        // 不跳过就永远返回 source=none。
        force = j.force === true;
        // 快档（手机端 Vol+ ×2）：换快模型 + 浅思考。
        // 只在 qoder 通道生效；heuristic/openai/echo 没有思考这个概念，忽略。
        fast = j.fast === true;
        // 视觉模式（手机端可按请求覆盖环境变量）：'' | 'first' | 'only'
        reqVision = typeof j.vision === 'string' ? j.vision : '';
        // 多题模式覆盖：null = 用默认（开），true/false = 强制
        reqMulti = typeof j.multi === 'boolean' ? j.multi : null;
      } catch { text = body; }
      const t0 = Date.now();

      // 请求级总预算。
      //
      // review 2026-11-30（S3）：手机端 readTimeout 是 90s（视觉）/45s（普通），
      // 服务端必须在这个时间内给出答复。超过就是白烧 token —— 用户那边
      // 早就显示「连接失败」了。
      //
      // 预算按请求类型分：视觉要 5~11s/次，留 75s 够跑「多题 + 单题 + 重试」；
      // 纯文本路径更快，给 40s。
      const totalBudgetMs = Number(process.env.ANSWER_REQUEST_BUDGET_MS
        || (image ? 75000 : 40000));
      /** 剩余预算（ms）。每次调模型前重新读。 */
      const remain = () => totalBudgetMs - (Date.now() - t0);

      // 收集各条路径的失败原因。
      //
      // review 2026-11-30（S4）：两层兜底（vision-multi → vision-first）各自只
      // console.warn，最后落到 source=none 时文案统一是
      // 「未识别到题目（当前页面不是答题页）」。
      // 但「引擎全挂」和「这屏真的没题」是两回事：
      //   · PAT 过期 → 两次视觉 401 → 用户看到「没有题目」
      //   · 实际是配置问题，用户会一直以为是 App 或页面的问题
      // 现在把原因累进来，source=none 时区分呈现。
      const visionErrors = [];

      // 整屏图片缓存（按图片内容哈希）。
      //
      // review 2026-11-30（S10）：题库缓存按「题干+选项」做键，而视觉路径
      // 的题干是模型读出来的 —— 必须先调模型才知道键是什么。所以同一张图
      // 反复识别时，题库缓存根本帮不上忙，每次都要重新烧一遍图 token。
      //
      // 这里按图片字节哈希缓存整屏结果：同一张图（用户没翻页、没滚动）
      // 第二次识别直接返回上次的结果，0 次模型调用。
      //
      // 只缓存成功的多题/单题视觉结果，不缓存 notQuestion（用户可能刚翻页，
      // 同一张图在不同时刻含义不同 —— 虽然哈希一样，但保守起见不缓存否定结论）。
      const imgKey = image ? crypto.createHash('md5').update(image).digest('hex') : '';
      // force 时跳过整屏缓存 —— 用户明确按了键要重新识别这一屏，
      // 直接返回上次的结果等于让按键失效。他可能刚改了答案想复核，
      // 也可能上次的结果是错的想重试。
      if (imgKey && !force) {
        const hit = screenCacheGet(imgKey);
        if (hit) {
          console.log(`[cache SCREEN HIT] ${imgKey.slice(0, 8)} count=${hit.count} age=${Math.round((Date.now() - hit.at) / 1000)}s`);
          // source 不能一律改成 'cache' —— 手机端靠 source==='none' 判断
          // 「这屏没题，不要糊浮层」。缓存里的 none 结果必须保留 none 语义，
          // 否则会把「这一屏没有题目」当成答案显示出来。
          const src = hit.body.source === 'none' ? 'none' : 'cache';
          return json(res, { ...hit.body, source: src, ms: Date.now() - t0, cached: true });
        }
      }

      // ── 视觉主路径（VISION_MODE=first）──
      //
      // 整屏截图直接交给模型，由它自己找题目、选项、题型 —— 不做文本抽取，
      // 不做几何恢复。这是「AI 自己知道题目在哪」的方案，也是现在唯一的读图路径。
      //
      // 为什么值得做成主路径：早年的「抄文字 + 几何恢复」这条路一直在跟版式搏斗，
      // 每遇到一种新排版就踩一个坑（第 7/10/5 题各一个），而且修 A 会踩坏 B。
      // 实测三道踩过坑的题，纯视觉全部一次答对，题干还更完整。
      //
      // 视觉一张 330KB 图要 5~11s。用 AIR 的按钮决定走哪一档：
      //   · off    不走整屏视觉，直接进 solve()（纯文本 a11y 路径）
      //   · first  （默认）视觉优先，失败才退回 solve() 的文本路径
      //   · only   只走视觉，不退回文本
      //
      // 手机端可以按请求传 vision:"first"/"only" 覆盖，方便对比实测。
      const visionMode = (reqVision || process.env.VISION_MODE || 'first').toLowerCase();

      // ── 多题模式（默认开）──
      //
      // 滚动式考试页一屏能显示 3~5 道题。逐题按 Vol+ 要 5 次截图 + 5 次模型
      // 调用，用户还得手动滚动对位。而一张截图本来就包含这几道题的全部信息 ——
      // 让模型一次读完、一次答完，同样的钱办 5 件事。
      //
      // 关掉的办法：请求里传 multi:false，或环境变量 ANSWER_VISION_MULTI=0。
      // 单题模式仍保留（老版式一屏一题时它更快，因为 prompt 短）。
      const multiMode = reqMulti !== null
        ? reqMulti
        : process.env.ANSWER_VISION_MULTI !== '0';

      if (image && visionMode !== 'off' && multiMode
          && hasAiEngine) {
        try {
          console.log(`[vision-multi] 整屏找全部题目 model=${fast
            ? (process.env.QODER_FAST_MODEL || 'mmodel')
            : (process.env.QODER_VL_MODEL || process.env.QODER_MODEL || 'dfmodel')} fast=${fast}`);
          let mraw = await withBudget(
            engineQoderVisionMulti(image, fast), remain(), 'vision-multi');
          let m = parseVisionMulti(mraw);
          // 解析失败重试一次，理由同单题模式
          if (!m.ok && !m.notQuestion && remain() > 0) {
            console.warn(`[vision-multi] 第一次解析失败（${m.reason}），重试一次`);
            mraw = await withBudget(
              engineQoderVisionMulti(image, fast), remain(), 'vision-multi 重试');
            m = parseVisionMulti(mraw);
          }

          if (m.ok) {
            const answered = m.questions.map((q) => {
              const norm = {
                mode: 'json',
                type: q.type,
                params: q.indices.length > 1
                  ? { indicesJson: JSON.stringify(q.indices) }
                  : { selectedIndex: q.indices[0] },
              };
              // 先查缓存：这道题答过就直接用，不再烧 token。
              //
              // review 2026-11-30（S10）：视觉路径在 solve() 之前就 return，
              // 而缓存查询在 solve() 里 —— 所以视觉答案从来没被命中过。
              // 实测同一张试卷图连续识别两次：8012ms → 4210ms，第二次仍在
              // 调模型，只是模型自己快了。缓存完全没起作用。
              let cachedAnswer = null;
              if (cache && q.stem) {
                try {
                  const hit = cache.get({ stem: q.stem, options: q.options, type: q.type });
                  if (hit) {
                    const a = renderAnswer(hit.answer, {
                      stem: q.stem, options: q.options, type: q.type,
                    });
                    if (a && !isPlaceholderAnswer(a)) {
                      cachedAnswer = a;
                      console.log(`[cache HIT] 多题 #${q.stem.slice(0, 12)} hits=${hit.hits}`);
                    }
                  }
                } catch (e) {
                  console.warn(`[cache] 查询失败：${e.message}`);
                }
              }
              return {
                ...q,
                answer: cachedAnswer || renderAnswer(norm, q),
                fromCache: !!cachedAnswer,
                stableKey: `${q.stem}|${q.options.map((o) => o.text).join('|')}`,
                // 留住 norm 供缓存写入用（S10）
                _norm: norm,
              };
            }).filter((q) => q.answer && !isPlaceholderAnswer(q.answer));

            if (answered.length) {
              // 每道题单独入缓存。
              //
              // review 2026-11-30（S10）：视觉主路径在 solve() 之前就 return，
              // cache.put 永远走不到 —— 同一屏反复长按要重复烧图 token。
              // 多题模式一屏 3 题，重复识别一次就是 3 份 token。
              if (cache) {
                let wrote = 0;
                for (const q of answered) {
                  if (!q.stem || !q._norm) continue;
                  const k = cache.put(
                    { stem: q.stem, options: q.options, type: q.type },
                    q._norm,
                    'vision',
                  );
                  if (k) wrote++;
                }
                if (wrote) console.log(`[cache] 视觉答案已入缓存 ${wrote} 条`);
              }
              // 浮层显示的正文：多题按题号分块，用户能一屏看全
              const shown = answered
                .map((q, i) => `${i + 1}. ${q.answer}`)
                .join('\n');
              const ms = Date.now() - t0;
              console.log(`[vision-multi] ${ms}ms 共 ${answered.length} 题 => `
                + answered.map((q) => q.answer.slice(0, 30)).join(' / '));
              pushAdd(`${shown}\n\n[vision-multi · ${answered.length}题 · ${ms}ms]`, 'answer');
              const respBody = {
                answer: shown,
                source: 'vision',
                type: answered.length === 1 ? answered[0].type : 'multi-block',
                question: (({ _norm, ...q }) => q)(answered[0]),
                questions: answered.map(({ _norm, ...q }) => q),
                count: answered.length,
                screenHash: crypto.createHash('md5')
                  .update(answered.map((q) => q.stableKey).join('||')).digest('hex'),
                stableKey: answered.map((q) => q.stableKey).join('||'),
                ms,
              };
              // 整屏入缓存：同一张图再识别一次 0 次模型调用
              screenCachePut(imgKey, respBody);
              return json(res, respBody);
            }
            console.warn('[vision-multi] 全部渲染空答案，退回单题视觉路径');
          } else if (m.notQuestion) {
            // force 时不能一票否决。
            //
            // review 2026-11-30（S7）：用户主动按了 Vol+，模型说「这屏没题」
            // 就直接返回「这一屏没有题目」，用户按了等于没按。
            // 模型判错的情况确实存在（题目被浮层遮住、版式特殊），
            // 而用户的眼睛比模型可靠 —— 他说有题就是有题。
            // 所以 force 时继续往下走：单题视觉 → solve()，多给几次机会。
            if (force) {
              console.log(`[vision-multi] 判定非题目页（${m.reason}），但 force=true → 继续尝试`);
              visionErrors.push(`vision-multi: 模型判定无题（${m.reason}）`);
            } else {
              console.log(`[vision-multi] 判定非题目页：${m.reason}`);
              const body = {
                answer: '这一屏没有题目',
                source: 'none',
                type: null,
                question: null,
                questions: [],
                count: 0,
                screenHash: '',
                stableKey: '',
                ms: Date.now() - t0,
              };
              // 「没有题目」也要缓存。
              //
              // review 2026-11-30（S10 补充）：自动轮询每 2.5s 一跳，
              // 用户停在非答题页（桌面、聊天）时每次都要调一次模型才能得出
              // 「没有题目」，纯烧额度。同一张图 + 同一结论，没有理由不算缓存。
              //
              // force 时不进这里（上面 force 分支已绕过），所以用户主动按
              // Vol+ 永远会真的重新识别。
              screenCachePut(imgKey, body);
              return json(res, body);
            }
          } else {
            console.warn(`[vision-multi] 不可用：${m.reason}，退回单题路径`);
            visionErrors.push(`vision-multi: ${m.reason}`);
          }
        } catch (e) {
          // 不再静默吞掉。
          //
          // review 2026-11-30（S4）：原来两层兜底（vision-multi → vision-first）
          // 各自只 console.warn，最后落到 source=none 时文案是
          // 「未识别到题目（当前页面不是答题页）」。
          // 用户以为页面不对，实际可能是 PAT 过期 / 引擎 401。
          // /health 也看不出来（那里只看启动时的可用性）。
          console.warn(`[vision-multi] 失败：${e.message}，退回单题路径`);
          visionErrors.push(`vision-multi: ${e.message}`);
        }
      }

      if (image && visionMode !== 'off' && hasAiEngine) {
        try {
          console.log(`[vision-first] 整屏交给模型 model=${fast
            ? (process.env.QODER_FAST_MODEL || 'mmodel')
            : (process.env.QODER_VL_MODEL || process.env.QODER_MODEL || 'dfmodel')} fast=${fast}`);
          let vraw = await withBudget(
            engineQoderVisionFull(image, fast), remain(), 'vision-first');
          let v = parseVisionFull(vraw);

          // 解析失败重试一次。
          //
          // 为什么值得重试：模型偶尔会返回带解释的文本而不是纯 JSON，
          // 解析不过就直接放弃太可惜 —— 视觉重试一次通常就对了。
          // 多花 5s 换一个能用的答案，比立刻退回文本路径划算。
          //
          // 但「不像题目页」不重试 —— 那是明确的否定结论，同一张图重看一次
          // 还是同样的结论，白花 5s。
          if (!v.ok && !v.notQuestion && remain() > 0) {
            console.warn(`[vision-first] 第一次解析失败（${v.reason}），重试一次`);
            vraw = await withBudget(
              engineQoderVisionFull(image, fast), remain(), 'vision-first 重试');
            v = parseVisionFull(vraw);
          }
          if (v.ok) {
            const vq = {
              stem: v.stem,
              options: v.options.map((t, i) => ({ key: String.fromCharCode(65 + i), text: t })),
              type: v.type,
              typeLabel: '',
            };
            const vnorm = {
              mode: 'json',
              type: v.type,
              params: v.indices.length > 1
                ? { indicesJson: JSON.stringify(v.indices) }
                : { selectedIndex: v.indices[0] },
            };
            const vanswer = renderAnswer(vnorm, vq);
            // `if (vanswer)` 不够 —— 模型对「不是题目」的图会回 {}，
            // renderAnswer 把空 params 渲染成字面量 "{}"，是非空字符串，
            // 于是被当成有效答案贴到浮层上。
            //
            // 实测（2026-11-30）：桌面截图 force 识别 → 浮层显示「{}」。
            // 这是 S8 的变种：简答/填空回空对象时没有任何内容校验。
            if (vanswer && !isPlaceholderAnswer(vanswer)) {
              console.log(`[vision-first] ${Date.now() - t0}ms type=${v.type} `
                + `opts=${vq.options.length} => ${vanswer.slice(0, 60)}`);
              const vstable = `${v.stem}|${vq.options.map((o) => o.text).join('|')}`;
              const vhash = crypto.createHash('md5').update(vstable).digest('hex');

              // 视觉答案也要进缓存。
              //
              // review 2026-11-30（S10）：cache.put 只在 solve() 里调，
              // 而视觉主路径在 solve 之前就 return 了 —— 同一道题每次长按
              // 都要重新烧一次图片 token（实测 3~6s、一张 330KB 图）。
              // 缓存里明明存得下（normalizeForHash 只看题干+选项），
              // 没理由不用。
              //
              // 判据同 solve：空题干不写（图片题会互相污染）、
              // 占位引擎不写。视觉答案是模型真答的，可以写。
              if (cache && v.stem) {
                const vnorm = {
                  mode: 'json',
                  type: v.type,
                  params: v.indices.length > 1
                    ? { indicesJson: JSON.stringify(v.indices) }
                    : { selectedIndex: v.indices[0] },
                };
                const wrote = cache.put(vq, vnorm, 'vision');
                if (wrote) console.log(`[cache] 视觉答案已入缓存 ${wrote.slice(0, 8)}`);
              }

              pushAdd(
                `${vanswer}\n\n[vision · ${v.type} · ${Date.now() - t0}ms]`,
                'answer',
              );
              return json(res, (() => {
                const body = {
                  answer: vanswer,
                  source: 'vision',
                  type: v.type,
                  question: vq,
                  screenHash: vhash,
                  stableKey: vstable,
                  ms: Date.now() - t0,
                };
                screenCachePut(imgKey, body);
                return body;
              })());
            }
            console.warn(`[vision-first] 渲染出占位/空答案（${JSON.stringify(vanswer)}），退回文本路径`);
            visionErrors.push(`vision-first: 模型未给出有效答案`);
          } else if (v.notQuestion) {
            // 视觉明确判定「这不是题目页」→ 直接回 none，不要再退回文本路径。
            //
            // 为什么不能退回：文本引擎拿的是同一张屏的 a11y 文字，桌面/聊天列表
            // 照样能凑出「题干+选项」，最后还是会答一段垃圾。实测踩到
            // 桌面天气组件被当成题目、浮层贴出整段天气 JSON。
            // 视觉模型看图比文本更可靠地判断「这里有没有题」，它的
            // 否定结论应当直接采信。
            //
            // 但 force 例外（review 2026-11-30 S7）：用户主动按了，
            // 他说有题就是有题 —— 模型可能被浮层遮挡、版式特殊骗到。
            // 这时继续走 solve()，多给一次机会，而不是让用户按了没反应。
            if (force) {
              console.log(`[vision-first] 判定非题目页（${v.reason}），但 force=true → 继续走 solve()`);
              visionErrors.push(`vision-first: 模型判定无题（${v.reason}）`);
            } else {
              console.log(`[vision-first] 判定非题目页：${v.reason}`);
              const body = {
                answer: '这一屏没有题目',
                source: 'none',
                type: null,
                question: null,
                screenHash: '',
                stableKey: '',
                ms: Date.now() - t0,
              };
              screenCachePut(imgKey, body);
              return json(res, body);
            }
          } else {
            console.warn(`[vision-first] 不可用：${v.reason}，退回文本路径`);
            visionErrors.push(`vision-first: ${v.reason}`);
          }
        } catch (e) {
          console.warn(`[vision-first] 失败：${e.message}，退回文本路径`);
          visionErrors.push(`vision-first: ${e.message}`);
        }
        // only 模式不退回文本 —— 用户明确要求只走视觉，退回会让人分不清
        // 到底是哪条路径出的结果。直接报错，信息更明确。
        //
        // 但「非题目页」不是失败，是正常结论 —— 这条必须在 only 分支之前
        // 处理掉（上面 v.notQuestion 那个分支），否则 only 模式会把
        // 「这一屏没题目」误报成「视觉识别失败」。
        if (visionMode === 'only') {
          return json(res, {
            answer: '视觉识别失败（VISION_MODE=only，未退回其他路径）',
            source: 'error',
            type: null,
            question: null,
            ms: Date.now() - t0,
          });
        }
      }

      // 原图留给视觉模型：图片题直接让模型看图（OCR 已删，视觉是唯一读图路径）。
      // solve 内部还可能调 engineQoderVision + callEngine 重试，同样要受预算约束。
      const r = await withBudget(
        solve(text, structured, force, image || '', fast),
        Math.max(remain(), 3000),   // 至少给 3s，让它有机会走完缓存/纯文本快路径
        'solve');
      const from = req.socket.remoteAddress || '-';
      console.log(`[answer] ${Date.now() - t0}ms source=${r.source} type=${r.question?.type || '-'}`
        + ` force=${force} fast=${fast} from=${from}`
        + (visionErrors.length ? ` errors=${visionErrors.length}` : ''));

      // source=none 有两种完全不同的含义，必须区分：
      //   · 引擎有失败记录 → 是「引擎挂了」，不是「没有题目」
      //   · 全程无错 → 模型确实判定这屏没题
      //
      // review 2026-11-30（S4）：以前两者都回「未识别到题目（当前页面不是
      // 答题页）」，用户会一直去检查页面和 App，而真正的问题在 PAT 过期，
      // /health 也看不出来。
      //
      // 但 reason='options-incomplete' 是第三种情况：题在、选项没读全，
      // 文案已经说了「请滚动」，不要再覆盖成「引擎错误」误导用户。
      let answer = r.answer;
      let source = r.source;
      let errors = undefined;
      if (source === 'none' && visionErrors.length && r.reason !== 'options-incomplete') {
        source = 'error';
        answer = `引擎错误（不是「没有题目」）：${visionErrors.join('；')}`;
        errors = visionErrors;
        console.warn(`[answer] 降级为 error：${visionErrors.join('；')}`);
      }

      // 顺手推一条到推送队列：手机端如果用浏览器看着推送页，能看到同一份答案。
      // 不推 source=none 的空结果（那是「这屏不是答题页」，没信息量）。
      if (source !== 'none') {
        pushAdd(
          `${answer}\n\n[${source} · ${r.question?.type || '-'} · ${Date.now() - t0}ms]`,
          source === 'error' ? 'error' : 'answer',
        );
      }
      return json(res, {
        answer,
        source,
        type: r.question?.type || null,
        question: r.question,
        screenHash: r.structured.screenHash,
        // 稳定题目标识：题干+选项哈希，滚动/可见节点变化不影响它。
        // 手机端优先用它去重，避免拖动长题干时被误判成换题。
        stableKey: r.structured.stableKey || '',
        ms: Date.now() - t0,
        ...(errors ? { errors } : {}),
      });
    }

    json(res, { error: 'not found' }, 404);
  } catch (e) {
    // 用错误自带的 statusCode（readBody 的 413 走这条），
    // 并且响应头已经发出时不要再写 —— 否则 writeHead 会抛
    // ERR_HTTP_HEADERS_SENT，把整个进程带下去（review S17 同类）。
    const code = e && e.statusCode ? e.statusCode : 500;
    console.error(`[http] ${code} ${e && e.message ? e.message : e}`);
    if (!res.headersSent) {
      try { json(res, { error: (e && e.message) || 'internal error' }, code); } catch { /* ignore */ }
    } else {
      try { res.end(); } catch { /* ignore */ }
    }
  }
});

// 测试钩子：单测 import 这个模块时不要真起服务（会占端口、进程也不退出）。
// 用 ANSWER_NO_LISTEN=1 跳过 listen，只导出纯函数。
export const __test_imageToBase64 = imageToBase64;
export const __test_textFromSvg = textFromSvg;
export const __test_detectImageMime = detectImageMime;
export const __test_renderAnswer = renderAnswer;
export const __test_parseVisionFull = parseVisionFull;
export const __test_parseVisionMulti = parseVisionMulti;
export const __test_extractJsonLoose = extractJsonLoose;
export const __test_isPlaceholderAnswer = isPlaceholderAnswer;

if (process.env.ANSWER_NO_LISTEN !== '1') {
  server.listen(PORT, BIND, () => {
    console.log(`Answer server v2.1 on ${BIND}:${PORT}`);
    // 监听地址来源要打出来：手机连不上时第一眼就能判断是 bind 配错还是防火墙。
    const bindSrc = process.env.ANSWER_BIND ? 'env ANSWER_BIND'
      : (FILE_CONFIG.bind ? 'config.json' : 'default');
    if (BIND === '127.0.0.1' || BIND === 'localhost') {
      console.log(`  bind   = ${BIND} (${bindSrc}) —— 只接受本机连接，手机连不上属正常`);
    } else {
      console.log(`  bind   = ${BIND} (${bindSrc})`);
    }
    console.log(`  engine = ${engineMode}${engineReq !== engineMode ? ` (requested ${engineReq})` : ''}`);
    console.log(`  cache  = ${cache ? cache.path : 'disabled'}`);
  });
}

// 优雅退出，保证 sqlite 句柄释放
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`\n[${sig}] shutting down`);
    try { server.close(); } catch { /* ignore */ }
    try { cache?.close(); } catch { /* ignore */ }
    process.exit(0);
  });
}