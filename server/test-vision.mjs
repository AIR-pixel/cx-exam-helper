/**
 * 视觉分流测试
 *
 * 覆盖 shouldUseVision / detectImageMime —— 决定「OCR 够了」还是「让模型看图」。
 *
 * 为什么这两个函数必须单测：分流判错的两个方向都很难在真机上察觉。
 *   漏判（该看图却走了 OCR）：模型拿着残缺题干硬猜，答案看着像模像样但是错的，
 *                            比报错更危险 —— 用户不会怀疑。
 *   误判（文字题也去调视觉）：每题多烧 330KB 图片 token，慢 3-7 秒，
 *                            而且对纯文字题没有任何收益。
 *
 * 判据核心是「有效汉字数」而不是总长度：OCR 噪声（时间/电量/KB/s/上一题残留）
 * 都是短碎片，拼起来也不短，但有效信息为零。用长度判断会漏判。
 */
import assert from 'node:assert/strict';

process.env.ANSWER_NO_LISTEN = '1';

const mod = await import('./answer-server.mjs');
const shouldUseVision = mod.__test_shouldUseVision;
const detectImageMime = mod.__test_detectImageMime;

let pass = 0, fail = 0;
const t = (name, fn) => {
  try { fn(); console.log(`  ok   ${name}`); pass++; }
  catch (e) { console.log(`  FAIL ${name}\n       ${e.message}`); fail++; }
};

// 测试期间清掉可能干扰的环境变量
delete process.env.ANSWER_VISION;
delete process.env.ANSWER_VISION_MIN_HAN;

console.log('\n=== 1. 该走视觉：题干根本没读到 ===');
t('q.stem 为空 → 视觉', () => {
  assert.equal(shouldUseVision({ stem: '' }, '随便什么'), true);
});
t('q 为 null → 视觉', () => {
  assert.equal(shouldUseVision(null, 'x'), true);
});
t('stem 只有空白 → 视觉', () => {
  assert.equal(shouldUseVision({ stem: '   ' }, 'x'), true);
});

console.log('\n=== 2. 该走视觉：OCR 有效汉字不足 ===');
t('纯噪声（时间/电量/速率）→ 视觉', () => {
  // 这正是设置页/状态栏的典型 OCR 输出：一堆碎片，零有效信息
  assert.equal(shouldUseVision({ stem: '0.43\n5G\n2:59\nKB/s' }, '0.43\n5G\n2:59\nKB/s'), true);
});
t('图形题只有标注字母和数字 → 视觉', () => {
  // 实测那张无中文的几何题截图，OCR 出来就是这个
  const ocr = 'ABC BC = 90 AC = 3 GBC = 40 AB A5';
  assert.equal(shouldUseVision({ stem: ocr }, ocr), true);
});
t('汉字刚好 7 个（低于默认阈值 8）→ 视觉', () => {
  const ocr = '一二三四五六七 A B C 12 34';
  assert.equal(shouldUseVision({ stem: ocr }, ocr), true);
});
t('汉字 8 个（达到阈值）且无图形词 → 不走视觉', () => {
  const ocr = '一二三四五六七八 A B C';
  assert.equal(shouldUseVision({ stem: ocr }, ocr), false);
});

console.log('\n=== 3. 该走视觉：题干含图形提示词 ===');
for (const kw of ['如图', '下图', '上图', '图中', '图示', '坐标', '曲线', '电路', '结构式', '几何', '阴影', '面积', '周长']) {
  t(`含「${kw}」→ 视觉`, () => {
    const stem = `已知条件充足的一段完整中文题干，${kw}所示求结果`;
    assert.equal(shouldUseVision({ stem }, stem), true);
  });
}
t('「如图所示」完整句子 → 视觉', () => {
  const stem = '如图所示，直角三角形 ABC 中，∠C=90°，求斜边长度';
  assert.equal(shouldUseVision({ stem }, stem), true);
});

console.log('\n=== 4. 不走视觉：纯文字题 ===');
t('正常单选题 → 文本引擎', () => {
  const stem = 'IP 协议工作在哪一层？这是网络分层的基础知识';
  assert.equal(shouldUseVision({ stem }, stem), false);
});
t('长题干简答题 → 文本引擎', () => {
  const stem = '请简述传输控制协议的三次握手过程，并说明每一步的作用与目的';
  assert.equal(shouldUseVision({ stem }, stem), false);
});
t('题干够长且 OCR 也一致 → 文本引擎', () => {
  const ocr = '下列哪一项属于应用层协议，请从选项中选择一个正确答案';
  assert.equal(shouldUseVision({ stem: ocr }, ocr), false);
});

console.log('\n=== 5. 开关与阈值可配 ===');
t('ANSWER_VISION=0 全关', () => {
  process.env.ANSWER_VISION = '0';
  try {
    assert.equal(shouldUseVision(null, 'x'), false);
    assert.equal(shouldUseVision({ stem: '如图' }, '如图'), false);
  } finally { delete process.env.ANSWER_VISION; }
});
t('ANSWER_VISION_MIN_HAN=0 时纯数字也算够', () => {
  process.env.ANSWER_VISION_MIN_HAN = '0';
  try {
    // 汉字 0 个，但阈值 0 → 不算「不足」，也不含图形词 → 不走视觉
    assert.equal(shouldUseVision({ stem: 'ABC 123' }, 'ABC 123'), false);
  } finally { delete process.env.ANSWER_VISION_MIN_HAN; }
});
t('阈值调高到 20 时 10 个汉字也算不足', () => {
  process.env.ANSWER_VISION_MIN_HAN = '20';
  try {
    const ocr = '一二三四五六七八九十';
    assert.equal(shouldUseVision({ stem: ocr }, ocr), true);
  } finally { delete process.env.ANSWER_VISION_MIN_HAN; }
});

console.log('\n=== 6. 图片 MIME 嗅探 ===');
t('PNG', () => {
  assert.equal(detectImageMime('iVBORw0KGgoAAAANSUhEUg'), 'image/png');
});
t('JPEG', () => {
  assert.equal(detectImageMime('/9j/4AAQSkZJRgABAQ'), 'image/jpeg');
});
t('GIF', () => {
  assert.equal(detectImageMime('R0lGODlhAQABAIAAAA'), 'image/gif');
});
t('WebP', () => {
  assert.equal(detectImageMime('UklGRiQAAABXRUJQVlA4'), 'image/webp');
});
t('未知 → 默认 png', () => {
  assert.equal(detectImageMime('AAAAAAAAAAAAAAAA'), 'image/png');
});
t('空串 → 默认 png（不抛）', () => {
  assert.equal(detectImageMime(''), 'image/png');
});

console.log('\n=== 7. 回归：OCR 为空但 stem 完整时不该误判（review 修复）===');
// 场景：a11y 读到了完整题干（文字题），但 OCR 服务没起/超时 → ocrText 为空。
// 修复前只看 ocrText 的汉字数 → 判成「读不出题干」→ 白烧一次图片 token。
t('stem 27 个汉字 + ocrText 空 → 不走视觉', () => {
  const stem = '下列哪一项属于应用层协议，请从四个选项中选择一个正确答案';
  assert.equal(shouldUseVision({ stem }, ''), false);
});
t('stem 27 个汉字 + ocrText 为空串以外的假值 → 不走视觉', () => {
  const stem = '下列哪一项属于应用层协议，请从四个选项中选择一个正确答案';
  assert.equal(shouldUseVision({ stem }, null), false);
});
t('stem 和 ocrText 都短 → 仍走视觉', () => {
  assert.equal(shouldUseVision({ stem: 'AB' }, 'CD'), true);
});
t('stem 短但 ocrText 长 → 取较大者，不走视觉', () => {
  const ocr = '这是一段足够长的识别文本包含很多汉字内容';
  assert.equal(shouldUseVision({ stem: 'AB' }, ocr), false);
});

console.log('\n=== 8. 选项索引渲染（真机实测后修正语义）===');
const renderAnswer = mod.__test_renderAnswer;
const q4 = {
  type: 'single',
  stem: '题干',
  options: [{ text: '传输层' }, { text: '网络层' }, { text: '数据链路层' }, { text: '物理层' }],
};
const q2 = {
  type: 'single',
  stem: '题干',
  options: [{ text: '是在校生，不享有选举权' }, { text: '未满22周岁，不享有选举权' }],
};
t('index=0 → A 传输层', () => {
  assert.equal(renderAnswer({ mode: 'json', params: { selectedIndex: 0 } }, q4), 'A 传输层');
});
t('index=3 → D 物理层', () => {
  assert.equal(renderAnswer({ mode: 'json', params: { selectedIndex: 3 } }, q4), 'D 物理层');
});
t('index=5 超出 4 个选项 → 保留字母并提示核对（不能丢弃）', () => {
  // 真机教训：选项解析不全是常态（WebView 拆散选项、只滚动到一半）。
  // 此时模型给的 D 很可能就是对的，丢掉比给错更糟 —— 给字母 + 提示用户核对。
  assert.equal(renderAnswer({ mode: 'json', params: { selectedIndex: 5 } }, q4), 'F（选项未读全，请核对）');
});
t('index=-1 模型认为选项里没有正确答案 → 提示滚动', () => {
  assert.equal(
    renderAnswer({ mode: 'json', params: { selectedIndex: -1 } }, q4),
    '选项没读全，请滚动让四个选项都露出来后重按',
  );
});
t('index=1.5 非整数 → 空串', () => {
  assert.equal(renderAnswer({ mode: 'json', params: { selectedIndex: 1.5 } }, q4), '');
});
t('index=30 超过 Z → 空串', () => {
  assert.equal(renderAnswer({ mode: 'json', params: { selectedIndex: 30 } }, q4), '');
});
t('2 个选项但模型给 index=2 → 输出 C 并提示（真机高频场景）', () => {
  assert.equal(renderAnswer({ mode: 'json', params: { selectedIndex: 2 } }, q2), 'C（选项未读全，请核对）');
});
t('多选 indices 保留字母，超出部分不丢', () => {
  const out = renderAnswer(
    { mode: 'json', params: { indicesJson: '[0,2,7]' } },
    { ...q4, type: 'multi' },
  );
  assert.equal(out, 'A 传输层 ; C 数据链路层 ; H');
});
t('多选含负数 → 过滤掉负数，保留合法项', () => {
  const out = renderAnswer(
    { mode: 'json', params: { indicesJson: '[-1,1,2]' } },
    { ...q4, type: 'multi' },
  );
  assert.equal(out, 'B 网络层 ; C 数据链路层');
});
t('多选全越界 → 保留字母', () => {
  assert.equal(renderAnswer({ mode: 'json', params: { indicesJson: '[9,10]' } }, q4), 'J ; K');
});
t('多选全非法（负数）→ 空串', () => {
  assert.equal(renderAnswer({ mode: 'json', params: { indicesJson: '[-1,-2]' } }, q4), '');
});

console.log('\n=== 9. 回归：空 stem 图片题不进缓存（review 修复）===');
const core = await import('./answer-core.mjs');
t('空 stem → normalizeForHash 返回 null', () => {
  assert.equal(core.normalizeForHash({ stem: '', options: [] }), null);
});
t('纯标点 stem → 也是 null', () => {
  assert.equal(core.normalizeForHash({ stem: '。，、', options: [] }), null);
});
t('空白 stem → 也是 null', () => {
  assert.equal(core.normalizeForHash({ stem: '   ', options: [] }), null);
});
t('有题干 → 正常返回哈希', () => {
  const k = core.normalizeForHash({ stem: '题目', options: [{ text: 'A' }] });
  assert.equal(typeof k, 'string');
  assert.equal(k.length, 32);
});
t('两张不同图片题（空 stem + 相同选项）不再撞键', () => {
  const a = core.normalizeForHash({ stem: '', options: [{ text: '传输层' }] });
  const b = core.normalizeForHash({ stem: '', options: [{ text: '传输层' }] });
  // 都为 null，且 AnswerCache 会把 null 当「不缓存」而不是「同一个键」
  assert.equal(a, null);
  assert.equal(b, null);
});

console.log('\n=== 10. 回归：占位引擎不污染缓存（真机实测）===');
// 真机踩到：heuristic 把多选题写成 indices:[0]，hits=43。
// 用户看到 "A GET" 以为是真答案，其实是 index:0 的占位。
const cache = new (await import('./answer-cache.mjs')).AnswerCache(':memory:');
t('heuristic 占位答案不该进缓存（由调用方拦截，此处验缓存本身会存）', () => {
  // 缓存层不判断来源，拦截在 solve() 里。这里验证 cache.put 的返回值语义：
  const q = { stem: '占位引擎测试题', options: [{ key: 'A', text: 'x' }] };
  const wrote = cache.put(q, { mode: 'json', type: 'single', params: { selectedIndex: 0 } }, 'heuristic');
  assert.ok(wrote, '缓存层本身允许写入（拦截逻辑在 solve）');
  // 关键：能删掉
  assert.ok(cache.delete(q), 'heuristic 条目必须可删除，否则脏数据永久留着');
  assert.equal(cache.get(q), null, '删掉后不应再命中');
});

console.log('\n=== 11. 回归：选项不足时拒绝作答（真机实测 54s 答错）===');
// 真机踩到：微信 WebView 吃掉 C 选项前缀，4 个选项只读到 2 个。
// 模型对「两个选项都不对」的题会思考 54s，然后硬凑 index:0 答错。
// 服务端 guard 必须在调模型之前就拦住。
const src = await import('node:fs').then((fs) =>
  fs.readFileSync(new URL('./answer-server.mjs', import.meta.url), 'utf8'));
t('answer-server 里有选项数 guard（optCount < 3）', () => {
  assert.ok(src.includes('optCount < 3'), '必须存在 optCount < 3 的拦截');
});
t('guard 命中时 source=none，不写缓存也不调模型', () => {
  // 静态检查：guard 的 return 里带 source:'none'
  const i = src.indexOf('optCount < 3');
  const seg = src.slice(i, i + 600);
  assert.ok(seg.includes("source: 'none'"), 'guard 返回必须是 source:none');
  assert.ok(seg.includes('请滚动让选项露全'), '必须给用户可操作的提示');
});
t('guard 在缓存查询之前（避免脏缓存绕过）', () => {
  const guardAt = src.indexOf('optCount < 3');
  const cacheAt = src.indexOf('// 1. 缓存');
  assert.ok(guardAt > 0 && cacheAt > 0);
  assert.ok(guardAt < cacheAt, 'guard 必须早于缓存查询');
});

console.log('\n=== 12. 视觉主路径：整屏交给模型（真机实测三题）===');
// 背景：OCR + 几何恢复那条路一直在跟版式搏斗，第 7/10/5 题各踩一个坑，
// 而且修 A 会踩坏 B。改成「整屏截图直接交给视觉模型，它自己找题目」。
//
// 真机三题实测（都是之前踩过坑的）：
//   第5题(多选) 11258ms type=multi  stem完整 opts=4 indices[0,1] ✓
//   第10题(单选) 3080ms type=single stem完整 opts=4 indices[1]   ✓
//   第7题(单选) 15449ms type=single stem完整 opts=4 indices[1]   ✓
// 而且 OCR 的错字在视觉版里全都没有：
//   「第十五个五年」OCR 读成「第十五人五年」
//   「劳动收入」OCR 读成「劳动」，还漏掉「额」「而当」
const { __test_parseVisionFull: parseVisionFull } = await import('./answer-server.mjs');

t('视觉：正常 JSON 解析', () => {
  const r = parseVisionFull(JSON.stringify({
    type: 'multi',
    stem: '该酒店可能违反的义务包括？',
    options: ['询问监护人联系方式', '遵守禁入规定', '临时监护', '学校管理'],
    indices: [0, 1],
  }));
  assert.equal(r.ok, true);
  assert.equal(r.type, 'multi');
  assert.equal(r.options.length, 4);
  assert.deepEqual(r.indices, [0, 1]);
});

t('视觉：选项带 "A." 前缀要剥掉', () => {
  // 模型偶尔不听话，把编号写进选项原文
  const r = parseVisionFull(JSON.stringify({
    type: 'single', stem: '下列说法正确的是', options: ['A. 甲', 'B、乙', '(C) 丙', 'D．丁'], indices: [2],
  }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.options, ['甲', '乙', '丙', '丁']);
});

t('视觉：```json 围栏能剥', () => {
  const r = parseVisionFull('```json\n{"type":"single","stem":"下列说法正确的是","options":["a","b"],"indices":[1]}\n```');
  assert.equal(r.ok, true);
  assert.deepEqual(r.indices, [1]);
});

t('视觉：前后有废话也能抠出 JSON', () => {
  const r = parseVisionFull('好的，答案是：{"type":"single","stem":"下列说法正确的是","options":["a","b"],"indices":[0]} 以上。');
  assert.equal(r.ok, true);
  assert.equal(r.type, 'single');
});

t('视觉：判单选却给多个下标 → 改判多选', () => {
  // 同 parseAnswerText 的规则：以 indices 为准
  const r = parseVisionFull(JSON.stringify({
    type: 'single', stem: '下列说法正确的是', options: ['a', 'b', 'c'], indices: [0, 2],
  }));
  assert.equal(r.ok, true);
  assert.equal(r.type, 'multi', '多下标必须改判多选，不能砍成一个');
  assert.deepEqual(r.indices, [0, 2]);
});

t('视觉：没读出题干要拒绝', () => {
  const r = parseVisionFull(JSON.stringify({ type: 'single', options: ['a', 'b'], indices: [0] }));
  assert.equal(r.ok, false);
  assert.match(r.reason, /题干/);
});

t('视觉：选项不足 2 个要拒绝', () => {
  const r = parseVisionFull(JSON.stringify({ type: 'single', stem: '下列说法正确的是', options: ['只有一个'], indices: [0] }));
  assert.equal(r.ok, false);
  assert.match(r.reason, /选项/);
});

t('视觉：没给下标要拒绝（不能瞎猜）', () => {
  const r = parseVisionFull(JSON.stringify({ type: 'single', stem: '下列说法正确的是', options: ['a', 'b'] }));
  assert.equal(r.ok, false);
  assert.match(r.reason, /下标/);
});

t('视觉：非法下标被过滤', () => {
  const r = parseVisionFull(JSON.stringify({
    type: 'multi', stem: '下列说法正确的是', options: ['a', 'b', 'c'], indices: [0, -1, 99, 'x', 2],
  }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.indices, [0, 2], '负数/越界/非数字都要丢掉');
});

t('视觉：非 JSON 返回要拒绝', () => {
  const r = parseVisionFull('我看不清这张图');
  assert.equal(r.ok, false);
});

t('answer-server 里视觉主路径在 OCR 之前', () => {
  const vAt = src.indexOf('VISION_MODE');
  const ocrAt = src.indexOf('const o = await ocrImageEx(image)');
  assert.ok(vAt > 0 && ocrAt > 0, '两处都必须存在');
  assert.ok(vAt < ocrAt, '视觉主路径必须早于 OCR —— 否则先花 5s OCR 再走视觉，白等');
});

t('vision=only 失败时不退回 OCR', () => {
  const i = src.indexOf("visionMode === 'only'");
  assert.ok(i > 0, '必须有 only 的专门分支');
  const seg = src.slice(i, i + 400);
  assert.ok(seg.includes("source: 'error'"), 'only 失败要明确报错，不能静默退回');
});

console.log('\n=== 13. 视觉默认开启（air 反馈第 1 题又只读到 2 选项）===');
// 上一版把 VISION_MODE 默认设成 off，结果用户按 Vol+×2（fast）走的还是 OCR，
// 以为已经换成视觉了，实际照样踩「只读到 2 个选项」。实测第 1 题：
//   OCR 路径  5142ms  opts=2（C/D 丢失）  source=none 只有警告
//   视觉路径  5245ms  opts=4 齐全          source=vision 答出 A+B+C
// 延迟几乎一样，没有理由不选准的那个。所以默认改成 first。

t('服务端默认 VISION_MODE 必须是 first', () => {
  const i = src.indexOf("process.env.VISION_MODE || 'first'");
  assert.ok(i > 0, "必须默认 'first'，否则不带 vision 参数的请求（Vol+×2）走不到视觉");
});

t('manager 默认 visionMode 必须是 first', async () => {
  const mgr = await import('node:fs').then((fs) =>
    fs.readFileSync(new URL('./manager.mjs', import.meta.url), 'utf8'));
  const m = mgr.match(/visionMode:\s*'(\w+)'/);
  assert.ok(m, 'manager 里必须有 visionMode 默认值');
  assert.equal(m[1], 'first', `manager 默认是 ${m[1]}，应为 first`);
});

t('manager 把 visionMode 传给子进程', async () => {
  const mgr = await import('node:fs').then((fs) =>
    fs.readFileSync(new URL('./manager.mjs', import.meta.url), 'utf8'));
  assert.ok(mgr.includes('env.VISION_MODE = config.visionMode'),
    '不传的话子进程只能吃默认值，改配置不生效');
});

t('视觉解析失败要重试一次', () => {
  // 退回 OCR 的代价很大（第 1 题 OCR 只读到 2 选项，直接答不了），
  // 而视觉重试一次通常就对了。多花 5s 换一个能用的答案划算。
  //
  // 现在有两条视觉路径（多题/单题），两条都必须有重试。
  const hits = [...src.matchAll(/第一次解析失败/g)].map((m) => m.index);
  assert.ok(hits.length >= 2, `多题和单题两条路径都要重试，实际 ${hits.length} 处`);
  assert.ok(src.includes('engineQoderVisionMulti'), '多题路径必须存在');
  assert.ok(src.includes('engineQoderVisionFull'), '单题路径必须存在');
  // 每条重试都必须紧接着再调一次视觉，不能只是打了日志
  for (const i of hits) {
    const seg = src.slice(i, i + 300);
    assert.ok(
      seg.includes('engineQoderVisionMulti') || seg.includes('engineQoderVisionFull'),
      '重试必须再调一次视觉',
    );
  }
});

t('fast 档走视觉时用快模型', () => {
  // 视觉慢主要是模型端推理，mmodel 比 dfmodel 快 1~2s，这个任务上效果没差别
  const i = src.indexOf('async function engineQoderVisionFull');
  const seg = src.slice(i, i + 2200);
  assert.ok(seg.includes('QODER_FAST_MODEL'), 'fast 档必须能换快模型');
  assert.ok(seg.includes('reasoningEffort'), 'fast 档必须能降思考深度');
});

console.log('\n=== 14. 非题目页必须拒绝（真机踩到）===');
// 真机踩到：zygote 重启后回到桌面，Vol+ 单击触发的识别把桌面天气组件
// 当成题目，浮层贴出一大段天气 JSON（{"天气":{"地区":"鹿邑县",...}}），
// 还标着 "AI · unknown"。视觉主路径绕过了 OCR 路径的 structured.ok 闸门，
// 「这一屏是不是题目页」就没人管了。

t('视觉：桌面内容判为非题目页', () => {
  const r = parseVisionFull(JSON.stringify({
    type: 'single',
    stem: '{"天气":{"地区":"鹿邑县","当前状况":"晴","当前温度":"18℃"}}',
    options: ['天气', '日历'],
    indices: [0],
  }));
  assert.equal(r.ok, false);
  assert.equal(r.notQuestion, true, '必须带 notQuestion 标记，下游据此直接回 none');
});

t('视觉：微信聊天列表判为非题目页', () => {
  const r = parseVisionFull(JSON.stringify({
    type: 'single',
    stem: '微信 公众号 服务通知 微信团队',
    options: ['通讯录', '发现'],
    indices: [0],
  }));
  assert.equal(r.ok, false);
  assert.equal(r.notQuestion, true);
});

t('视觉：题目页不能被误判', () => {
  // 各种题型都要能过闸门
  const cases = [
    '党的二十届五中全会审议通过了哪一文件？（ ）',
    '该酒店可能违反的义务包括？',
    '（多选）关于校园欺凌的防范与处置，下列说法正确的有（ ）。',
    '下列说法正确的是',
    '请选择正确答案',
    '下列哪个选项符合题意',
    // 2026-11-27 真机误判：这道题既没问号也没题型动词，
    // 但它是 cnki 竞赛里的真题（「认为____」是空位题）
    '校园内发生火灾事故，情节轻微且消防救援机构或其他相关部门认为',
    '学校各单位（ ）为本单位消防安全责任人，对本单位的消防安全工作全面负责。',
  ];
  for (const stem of cases) {
    const r = parseVisionFull(JSON.stringify({
      type: 'single', stem, options: ['甲', '乙'], indices: [0],
    }));
    assert.equal(r.ok, true, `误判了：${stem}`);
  }
});

t('视觉：非题目页仍要拦住（放宽后不能漏）', () => {
  // 放宽判据后最容易漏掉的两类：选项都短但题干也短（聊天列表）、
  // 题干长但选项是长句（消息摘要）
  const bad = [
    { stem: '微信', options: ['通讯录', '发现', '我', '公众号'], indices: [0] },
    { stem: '服务通知 位置签到', options: ['微信团队', '公众号'], indices: [0] },
    {
      stem: '{"天气":{"地区":"鹿邑县","当前状况":"晴","当前温度":"18℃"}}',
      options: ['天气', '日历'],
      indices: [0],
    },
  ];
  for (const c of bad) {
    const r = parseVisionFull(JSON.stringify({ type: 'single', ...c }));
    assert.equal(r.ok, false, `该拦住却放过：${c.stem}`);
    assert.equal(r.notQuestion, true, `缺 notQuestion 标记：${c.stem}`);
  }
});

t('题目页判据：空位 + 法规类动词', () => {
  const i = src.indexOf('HAS_BLANK');
  assert.ok(i > 0, '必须有空位判据');
  // 法规类动词必须覆盖，否则「…相关部门认为____」这种真题会被误判
  for (const w of ['认为', '应当', '可以', '必须', '不得', '有权', '负责', '违反', '构成', '适用', '原则', '规定']) {
    assert.ok(src.includes(`|${w}|`) || src.includes(`|${w})`), `动词表缺「${w}」`);
  }
});

t('题目页判据：不能靠选项形状（会放过聊天列表）', () => {
  // 曾经加过「选项都短 + 题干够长」这一档，实测放过了
  // 「微信 公众号 服务通知 微信团队」+ 通讯录/发现。选项形状不足以
  // 区分真题和列表，不该参与判据。
  assert.ok(!src.includes('optsLookReal'), '不该再有 optsLookReal 判据');
});

t('非题目页判定在选项校验之前', () => {
  // 顺序很关键：非题目页通常只凑出 0~1 个选项，如果先判选项数，
  // 会命中「选项不足」然后退回 OCR —— 而 OCR 读同一张图照样凑垃圾。
  const i = src.indexOf('notQuestion: true');
  const j = src.indexOf('视觉只读到');
  assert.ok(i > 0 && j > 0);
  assert.ok(i < j, 'notQuestion 判定必须早于「选项不足」判定');
});

t('非题目页不重试', () => {
  // 同一张图重看一次还是同样的结论，白花 5s
  assert.ok(src.includes('!v.notQuestion'), '重试条件必须排除 notQuestion');
});

t('非题目页：force=false 直接回 none，force=true 继续尝试', () => {
  const i = src.indexOf('} else if (v.notQuestion)');
  assert.ok(i > 0, '必须有 notQuestion 的专门分支');
  const seg = src.slice(i, i + 1400);
  assert.ok(seg.includes("source: 'none'"), '非 force 时要直接回 none');
  // review 2026-11-30（S7）：用户主动按了 Vol+，模型说没题就一票否决
  // 会让用户按了等于没按。force 时必须继续往下走。
  assert.ok(seg.includes('if (force)'), 'force 时要分支处理');
  assert.ok(/force[^;]{0,80}继续走 OCR/s.test(seg) || seg.includes('继续走 OCR'),
    'force 时要继续走 OCR');
});

console.log('\n=== 15. 多题识别（滚动式考试页）===');
// 滚动式页面一屏能显示 3~5 道题。逐题按 Vol+ 要 5 次截图 + 5 次模型调用，
// 用户还得手动滚动对位。一张截图本来就包含这几道题的全部信息。

const parseVisionMulti = mod.__test_parseVisionMulti;

t('多题：一屏 3 道题全部解析', () => {
  const r = parseVisionMulti(JSON.stringify({
    questions: [
      { type: 'single', stem: '校园内发生火灾事故直接责任人为学生的由谁处理执行？',
        options: ['保卫处', '学生管理部门', '纪委', '工会'], indices: [1] },
      { type: 'single', stem: '学校各单位为本单位消防安全责任人，下列说法正确的是？',
        options: ['教师', '领导班子', '党政负责人', '主任'], indices: [2] },
      { type: 'multi', stem: '下列关于消防设施维护的说法，正确的有（ ）。',
        options: ['每月检查', '可以挪用', '保持畅通', '损坏报修'], indices: [0, 2, 3] },
    ],
  }));
  assert.equal(r.ok, true);
  assert.equal(r.questions.length, 3);
  assert.equal(r.questions[0].indices[0], 1);
  assert.equal(r.questions[2].type, 'multi');
  assert.deepEqual(r.questions[2].indices, [0, 2, 3]);
  // 选项要带 key（下游 renderAnswer 依赖）
  assert.equal(r.questions[0].options[0].key, 'A');
});

t('多题：模型只返回单个对象也能兼容', () => {
  // 模型有时会「贴心地」只给一道题，不带 questions 数组
  const r = parseVisionMulti(JSON.stringify({
    stem: '下列说法正确的是什么？', options: ['甲', '乙'], indices: [0],
  }));
  assert.equal(r.ok, true);
  assert.equal(r.questions.length, 1);
});

t('多题：空屏判非题目页', () => {
  const r = parseVisionMulti(JSON.stringify({ questions: [] }));
  assert.equal(r.ok, false);
  assert.equal(r.notQuestion, true);
});

t('多题：混入非题目时只剔除那一道', () => {
  // 单题校验（题目页判据）要逐题生效，不能因为一道不合格就整屏丢弃
  const r = parseVisionMulti(JSON.stringify({
    questions: [
      { stem: '微信', options: ['通讯录', '发现'], indices: [0] },      // 非题目
      { stem: '下列说法正确的是什么？', options: ['甲', '乙'], indices: [1] },
    ],
  }));
  assert.equal(r.ok, true);
  assert.equal(r.questions.length, 1);
  assert.ok(r.questions[0].stem.includes('下列说法'));
});

t('多题：选项不足的题被剔除', () => {
  const r = parseVisionMulti(JSON.stringify({
    questions: [
      { stem: '下列说法正确的是什么？', options: ['只有一个'], indices: [0] },
      { stem: '下列说法正确的是什么？', options: ['甲', '乙'], indices: [0] },
    ],
  }));
  assert.equal(r.questions.length, 1);
});

t('多题：默认开启，可被请求/环境变量关掉', () => {
  assert.ok(src.includes('ANSWER_VISION_MULTI'), '要有环境变量开关');
  assert.ok(src.includes('reqMulti'), '要支持按请求覆盖');
  assert.ok(src.includes("ANSWER_VISION_MULTI !== '0'"), '默认应为开');
});

t('多题：非题目页 force 时不否决', () => {
  const i = src.indexOf('vision-multi] 判定非题目页');
  assert.ok(i > 0, '多题路径要有非题目页分支');
  const seg = src.slice(i - 200, i + 900);
  assert.ok(seg.includes("source: 'none'"), '非 force 时要直接回 none');
  assert.ok(seg.includes('if (force)'), 'force 时要分支处理');
});

t('判断题不能被「不像题目」判据误杀', () => {
  // 判断题是陈述句，天生不含疑问词：
  // 「现代国防已成为综合国力的对抗。」没有问号/疑问词/空位，
  // 三道判据全不命中，但它是标准判断题。
  // 2026-11-30 真机踩到：一屏 2 题只答出 1 题，判断题被丢掉。
  const judge = {
    type: 'judge',
    stem: '现代国防已成为综合国力的对抗。',
    options: ['正确', '错误'],
    indices: [0],
  };
  const r = parseVisionFull(JSON.stringify(judge));
  assert.equal(r.ok, true, '判断题必须通过');
  assert.equal(r.type, 'judge');
  assert.deepEqual(r.indices, [0]);

  // 中文 type 也要认
  const cn = parseVisionFull(JSON.stringify({ ...judge, type: '判断题' }));
  assert.equal(cn.ok, true, '中文 type 判断题也必须通过');
});

t('判断题判据不能被滥用（陈述句+2选项≠一定是题）', () => {
  // 只有模型明确说 judge、正好 2 个选项、1 个下标才放行。
  // 否则「微信 / [通讯录,发现] / [0]」这种也会被当成判断题。
  const fake = {
    type: 'judge',
    stem: '微信',
    options: ['通讯录', '发现'],
    indices: [0],
  };
  const r = parseVisionFull(JSON.stringify(fake));
  assert.equal(r.ok, true, '模型说是判断题就认（这条是模型的责任）');

  // 但没标 judge 的短陈述句仍要拦
  const noJudge = { type: 'single', stem: '微信', options: ['通讯录', '发现'], indices: [0] };
  const r2 = parseVisionFull(JSON.stringify(noJudge));
  assert.equal(r2.ok, false, '没标 judge 的短句要拦');
});

t('多题：单题/判断题混排全部保留', () => {
  const r = parseVisionMulti(JSON.stringify({
    questions: [
      { type: 'single', stem: '这里的先胜的意思是指（ ）',
        options: ['重视战争', '慎重开战', '战前备战', '首战必胜'], indices: [2] },
      { type: 'judge', stem: '现代国防已成为综合国力的对抗。',
        options: ['正确', '错误'], indices: [0] },
    ],
  }));
  assert.equal(r.ok, true);
  assert.equal(r.questions.length, 2, '两道题都要保留');
  assert.equal(r.questions[1].type, 'judge');
});

t('填空/简答不能被「选项不足」误杀', () => {
  // review 2026-11-30：prompt 让模型对填空/简答输出空 options + 空 indices，
  // 但校验器要求 ≥2 选项 + 必须给下标 —— 自己和自己矛盾。
  // 结果：一屏 3 题里 1 道填空只答出 2 道，浮层写「共 2 题」，用户以为答全了。
  const blank = { type: 'blank', stem: '毛泽东指出，____ 是战争的决定因素。',
                  options: [], indices: [] };
  const r1 = parseVisionFull(JSON.stringify(blank));
  assert.equal(r1.ok, true, '填空题必须通过');
  assert.equal(r1.type, 'blank');
  assert.equal(r1.options.length, 0);

  const short = { type: 'short', stem: '简述人民战争思想的基本内容。',
                  options: [], indices: [] };
  const r2 = parseVisionFull(JSON.stringify(short));
  assert.equal(r2.ok, true, '简答题必须通过');
  assert.equal(r2.type, 'short');

  // 没题干仍然要拦
  const noStem = { type: 'blank', stem: '', options: [], indices: [] };
  assert.equal(parseVisionFull(JSON.stringify(noStem)).ok, false, '空题干要拦');
});

t('多题：单选+判断+填空混排全部保留', () => {
  const r = parseVisionMulti(JSON.stringify({
    questions: [
      { type: 'single', stem: '这里的先胜的意思是指（ ）',
        options: ['重视战争', '慎重开战', '战前备战', '首战必胜'], indices: [2] },
      { type: 'judge', stem: '现代国防已成为综合国力的对抗。',
        options: ['正确', '错误'], indices: [0] },
      { type: 'blank', stem: '毛泽东指出，____ 是战争的决定因素。',
        options: [], indices: [] },
    ],
  }));
  assert.equal(r.ok, true);
  assert.equal(r.questions.length, 3, '三道题都要保留（含填空）');
  assert.deepEqual(r.questions.map((q) => q.type), ['single', 'judge', 'blank']);
});

t('占位答案不能贴到浮层上', () => {
  // 2026-11-30 真机：桌面截图 force 识别，模型回 {}，
  // renderAnswer 把空 params 渲染成字面量 "{}" —— 非空字符串，
  // 骗过了 `if (vanswer)`，浮层上显示了一个 {}。
  const isPlaceholder = mod.__test_isPlaceholderAnswer;
  assert.equal(isPlaceholder('{}'), true, '{} 是占位');
  assert.equal(isPlaceholder('[]'), true);
  assert.equal(isPlaceholder('null'), true);
  assert.equal(isPlaceholder(''), true);
  assert.equal(isPlaceholder('  '), true);
  assert.equal(isPlaceholder('（）'), true);
  assert.equal(isPlaceholder('?'), true);
  // 真答案不能被误杀
  assert.equal(isPlaceholder('C 战前备战'), false);
  assert.equal(isPlaceholder('A 正确'), false);
  assert.equal(isPlaceholder('正确'), false);
  assert.equal(isPlaceholder('人民战争思想的核心是依靠群众'), false);
  // 模型对「没有题目」的图会回错误 JSON，那不是答案
  assert.equal(isPlaceholder('{"error":"未提供可作答的题目"}'), true);
  assert.equal(isPlaceholder('{"reason":"这一屏没有题目"}'), true);
  // 但正常的字母答案不能被误杀
  assert.equal(isPlaceholder('A ; C ; D'), false);
  assert.equal(isPlaceholder('B 学生管理部门'), false);
});

console.log('\n' + '='.repeat(56));
if (fail === 0) console.log(`PASS  ${pass} 项通过，全部`);
else console.log(`FAIL  ${pass} 通过 / ${fail} 失败`);
console.log('='.repeat(56) + '\n');
process.exit(fail === 0 ? 0 : 1);
