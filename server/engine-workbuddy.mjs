/**
 * engine-workbuddy.mjs —— 复用 dsh-connect-workbuddy 插件的上游客户端，把 WorkBuddy
 * 网关（国际版，hy3 免费）当答题模型用。
 *
 * 为什么走插件而不是重写协议：设备盐派生头（X-Machine-ID / X-Session-ID）、归属头
 * （X-IDE-Name/Type/Version + X-Product）、会话头三件套、以及渠道闸门（11128）的
 * 改写与救援阶梯全在插件里；插件已经用它跑通真实会话。这里只做三件事：
 *   1. 把题目变成 OpenAI 形状的 messages → prepareChatBody() → bodyJson
 *   2. 调 client.chatStream(credential, bodyJson, signal, sessionConversationId)
 *   3. 自己读上游 SSE，把 choices[0].delta.content 拼成字符串
 *
 * 和 engine-qoder.mjs 的关键差异（都是实测出来的，不是猜的）：
 *   - qoder 的 chatStream(pat, modelKey, messages, opts) 带 onDelta 回调，拼增量在回调里；
 *     workbuddy 的 chatStream 是 4 个位置参数、**没有回调**，返回
 *       { ok: true, response }            ← response 是原始 fetch Response（SSE 字节流）
 *       { ok: false, status, kind, message, detail?, provenance? }
 *     所以增量必须自己从 response.body 里读。
 *   - credential 不是 PAT 字符串，而是 WorkBuddyCredential 对象（accessToken / refreshToken /
 *     expiresAtMs / domain / uid / uin …），region 由 credential.domain 决定。
 *   - 模型目录 fetchModels(credential, signal, keepModelIds) 返回 { models, degraded? }。
 *
 * 需要：插件路径存在 + 一个 region 匹配的 credential（优先读插件 vault，纯只读）。
 *
 * 导出：
 *   workbuddyAvailable(region)      -> { ok, reason?, plugin?, credential? }
 *   workbuddyModels(region)         -> [{ id, name, free, supportsImages, ... }]
 *   workbuddyChat(messages, opts)   -> string（完整回答正文，已 trim）
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

const PLUGIN_DIR = join(
  homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-connect-workbuddy',
);

/**
 * 定位 host-heartbeat 模块。
 *
 * 为什么不能硬编码文件名：插件产物是带内容哈希的（host-heartbeat-<hash>.js），
 * DSH 每次升级都会变。engine-qoder.mjs 第 26-48 行记录了踩坑经过（写死
 * host-heartbeat-_xDi4sbQ.js，升级后 existsSync 失败 → 引擎静默降级到 heuristic，
 * 界面一切正常，只有 /health 里 engine 字段变了才看得出来）。
 *
 * 按前缀匹配，取字典序最后一个（万一同时存在多个，新的哈希通常排后面）。
 * 找不到时回退到当前已知文件名，让错误信息里仍能显示预期位置。
 */
function findHeartbeatModule() {
  const libDir = join(PLUGIN_DIR, 'lib');
  try {
    const hits = readdirSync(libDir)
      .filter((f) => /^host-heartbeat-.*\.js$/.test(f))
      .sort();
    if (hits.length) return join(libDir, hits[hits.length - 1]);
  } catch { /* 目录不存在，走下面的回退 */ }
  return join(libDir, 'host-heartbeat-BzLG5nC2.js');
}

const PLUGIN_LIB = findHeartbeatModule();

/** DSH home：插件自己的 resolveDshHome 优先级是 显式 > $DSH_HOME > ~/.dsh。 */
const DSH_HOME = (process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh');

/** 输入图上限（字节）。插件常量 MAX_INPUT_IMAGE_BYTES = 8388608（8 MB）。 */
const MAX_INPUT_IMAGE_BYTES_FALLBACK = 8 * 1024 * 1024;

/** 过期前多久就认为需要刷新（毫秒）。 */
const REFRESH_MARGIN_MS = 60_000;

let _mod = null;
let _client = null;
const _credCache = new Map();   // region -> credential
const _catalogCache = new Map(); // region -> { at, models }

// ───────── credential（纯只读，不写插件 vault） ─────────

/** regionOf 的等价实现（插件 host-heartbeat 第 4321 行）：域名归类，认不出的算 cn。 */
function regionOfDomain(domain) {
  const lowered = String(domain || '').trim().toLowerCase();
  if (lowered === 'workbuddy.ai' || lowered.endsWith('.workbuddy.ai')) return 'global';
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return 'global';
  return 'cn';
}

/** 过期时间可能是秒也可能是毫秒；阈值与插件 expiryToMs 一致。 */
function toMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return value > 0xe8d4a51000 ? value : value * 1000;
}

function str(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * 解析一份 auth 文档（插件 vault 形状 / 插件自有副本形状 / 桌面端形状）。
 *
 * 只认**明文** token：Windows 版桌面端把 accessToken/refreshToken 写成
 * `{$wbEncrypted:1,envelope}`，解开它要 spawn 桌面端取 at-rest key（本进程不该干），
 * 所以加密文档一律跳过（返回 null），交给 vault 里的明文副本。
 *
 * 返回 null 表示「这份文件里没有可用凭据」，不抛异常。
 */
function parseAuthDocument(text, filePath) {
  let doc;
  try { doc = JSON.parse(text); } catch { return null; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const hasAuth = doc.auth && typeof doc.auth === 'object' && !Array.isArray(doc.auth);
  const auth = hasAuth ? doc.auth : doc;
  const account = doc.account && typeof doc.account === 'object' && !Array.isArray(doc.account)
    ? doc.account
    : doc;
  const accessToken = str(auth.accessToken);
  if (accessToken === '') return null; // 没登录 / 字段是加密包装
  return {
    accessToken,
    refreshToken: str(auth.refreshToken),
    expiresAtMs: toMs(auth.expiresAt) || toMs(auth.expiresAtMs),
    refreshExpiresAtMs: toMs(auth.refreshExpiresAt) || toMs(auth.refreshExpiresAtMs),
    lastRefreshAtMs: toMs(auth.lastRefreshTime) || toMs(auth.lastRefreshAtMs),
    domain: str(auth.domain),
    uid: str(account.uid),
    uin: str(account.uin),
    nickname: str(account.nickname) || str(account.displayName),
    enterpriseId: str(account.enterpriseId),
    source: filePath.includes(`${'workbuddy-vault'}`) ? 'vault' : 'file',
    filePath,
  };
}

/** 一份凭据是否属于目标 region。domain 为空时按插件规则算 cn。 */
function credentialMatchesRegion(cred, region) {
  return regionOfDomain(cred.domain) === region;
}

/** 候选 auth 文件（按优先级），只读、只用同步 IO，available() 因此可以保持同步。 */
function credentialCandidates(region) {
  const out = [];
  const fromEnv = (process.env.WORKBUDDY_AUTH_FILE || '').trim();
  if (fromEnv) out.push(fromEnv);
  // 桌面端明文副本（本机 Windows 版是加密的，会被 parseAuthDocument 跳过，但 Mac/Linux 是明文）
  const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const roaming = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  for (const dir of [local, roaming]) {
    for (const name of ['workbuddy-desktop.info', 'workbuddy-desktop-ai.info']) {
      out.push(join(dir, 'CodeBuddyExtension', 'Data', 'Public', 'auth', name));
    }
  }
  // 插件自有副本：分 region 的新文件 + 迁移用的单文件
  out.push(join(DSH_HOME, `.workbuddy-auth.${region}.json`));
  out.push(join(DSH_HOME, '.workbuddy-auth.json'));
  // 插件统一凭据库：<DSH home>/workbuddy-vault/<region>/<accountId>.json
  const vaultDir = join(DSH_HOME, 'workbuddy-vault', region);
  try {
    for (const name of readdirSync(vaultDir).sort()) {
      if (name.endsWith('.json') && !name.startsWith('.')) out.push(join(vaultDir, name));
    }
  } catch { /* vault 不存在 */ }
  return out;
}

/** 新鲜度：先比上游签发时间，再比过期时间。 */
function isFresher(a, b) {
  if (a.lastRefreshAtMs !== b.lastRefreshAtMs) return a.lastRefreshAtMs > b.lastRefreshAtMs;
  return a.expiresAtMs > b.expiresAtMs;
}

/** 同步读一份 region 匹配的凭据；没有就 null。永不抛异常。 */
function loadCredentialSync(region) {
  let best = null;
  for (const file of credentialCandidates(region)) {
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    const cred = parseAuthDocument(text, file);
    if (!cred || !credentialMatchesRegion(cred, region)) continue;
    if (best === null || isFresher(cred, best)) best = cred;
  }
  return best;
}

/**
 * 探活：插件在不在、credential 有没有。
 * 同步、不抛异常 —— 没有就是 { ok:false, reason }。
 */
export function workbuddyAvailable(region = process.env.WORKBUDDY_REGION || 'global') {
  if (!existsSync(PLUGIN_LIB)) {
    return { ok: false, reason: `插件模块不存在: ${PLUGIN_LIB}` };
  }
  const cred = loadCredentialSync(region);
  if (!cred) {
    return {
      ok: false,
      reason: `未找到 ${region} region 的 WorkBuddy 凭据（查过 ${DSH_HOME}\\workbuddy-vault\\${region}\\ 与桌面端 auth 目录）`,
      plugin: PLUGIN_LIB,
    };
  }
  return {
    ok: true,
    plugin: PLUGIN_LIB,
    region,
    credential: {
      file: cred.filePath,
      domain: cred.domain,
      nickname: cred.nickname || cred.uin || cred.uid,
      expiresAtMs: cred.expiresAtMs,
      expired: cred.expiresAtMs > 0 && cred.expiresAtMs <= Date.now(),
    },
  };
}

async function getMod() {
  if (!_mod) _mod = await import(pathToFileURL(PLUGIN_LIB).href);
  return _mod;
}

async function getClient() {
  if (_client) return _client;
  const mod = await getMod();
  const Cls = mod.rt; // WorkBuddyUpstreamClient
  if (typeof Cls !== 'function') throw new Error('插件未导出 WorkBuddyUpstreamClient（rt）');
  // 构造函数：(onFallback, identity = {}, options = {})
  // identity 留空 = 插件默认 balanced 档（会读 ~/.dsh/.workbuddy-device.json 的设备盐派生
  // X-Machine-ID / X-Session-ID）；options 留空 = 不挂设备 token 文件、不覆盖 CN 网关。
  _client = new Cls(
    (message) => console.log('[workbuddy] ' + message),
    {},
    {},
  );
  return _client;
}

/** 取凭据：内存缓存 → 只读扫盘 → 过期就用 client.refreshToken() 现场刷（不写盘）。 */
async function getCredential(region) {
  const cached = _credCache.get(region);
  if (cached && (cached.expiresAtMs === 0 || cached.expiresAtMs > Date.now() + REFRESH_MARGIN_MS)) {
    return cached;
  }
  let cred = cached || loadCredentialSync(region);
  if (!cred) throw new Error(`未找到 ${region} region 的 WorkBuddy 凭据`);
  if (cred.expiresAtMs !== 0 && cred.expiresAtMs <= Date.now() + REFRESH_MARGIN_MS) {
    if (cred.refreshToken === '') {
      throw new Error('WorkBuddy access token 已过期且没有 refreshToken，请在 WorkBuddy 桌面端重新登录');
    }
    const client = await getClient();
    const outcome = await client.refreshToken(cred);
    cred = {
      ...cred,
      accessToken: outcome.accessToken,
      ...outcome.refreshToken === undefined ? {} : { refreshToken: outcome.refreshToken },
      ...outcome.expiresInSec === undefined
        ? {}
        : { expiresAtMs: Date.now() + outcome.expiresInSec * 1000 },
      ...outcome.domain === undefined || outcome.domain === '' ? {} : { domain: outcome.domain },
      source: 'refreshed',
    };
  }
  _credCache.set(region, cred);
  return cred;
}

// ───────── 模型目录 ─────────

/** 目录缓存 10 分钟：一次 GET /v3/config（不计费），够一个进程用。 */
const CATALOG_TTL_MS = 10 * 60_000;

/**
 * 模型目录。
 * 上游返回 { models, degraded? }；degraded 表示两个渠道文档有一个被拒（结果不完整）。
 * @returns {Promise<Array<{id:string,name:string,free:boolean,supportsImages:boolean}>>}
 */
export async function workbuddyModels(region = process.env.WORKBUDDY_REGION || 'global') {
  const hit = _catalogCache.get(region);
  if (hit && Date.now() - hit.at < CATALOG_TTL_MS) return hit.models;
  const mod = await getMod();
  const client = await getClient();
  const cred = await getCredential(region);
  const read = await client.fetchModels(cred, undefined, []);
  const list = Array.isArray(read?.models) ? read.models : [];
  const models = list.map((m) => {
    const nativeModality = typeof mod.gn === 'function' ? mod.gn(m.id) : 'unknown';
    // supportsImages：平台声明优先；上游没声明就退到插件人工复核表（nativeModalityOf）。
    const supportsImages = m.supportsImages === true
      || (m.supportsImages === undefined && nativeModality === 'multimodal');
    return {
      id: m.id,
      name: m.name || m.id,
      free: m.creditMultiplier === 0,
      supportsImages,
      nativeModality,
      ...m.creditMultiplier === undefined ? {} : { creditMultiplier: m.creditMultiplier },
      ...m.contextWindow === undefined ? {} : { contextWindow: m.contextWindow },
      ...m.maxTokens === undefined ? {} : { maxTokens: m.maxTokens },
      ...m.reasoning === undefined ? {} : { reasoning: m.reasoning },
    };
  });
  if (read?.degraded) {
    console.log('[workbuddy] 模型目录降级：' + JSON.stringify(read.degraded));
  }
  _catalogCache.set(region, { at: Date.now(), models });
  return models;
}

/** 某个模型的目录条目（没有就 undefined）。 */
async function modelEntry(modelId, region) {
  try {
    const models = await workbuddyModels(region);
    return models.find((m) => m.id === modelId);
  } catch { return undefined; }
}

// ───────── 模型不可用时的兜底 ─────────

/**
 * 实测：目录里列着的模型，上游不一定真给用。
 * 2026-12-09 实跑：global 账号上 `hy3` 每次都回
 *   400 / code 11102「当前模型不可用，请切换模型」；
 * CN 账号上 `hy3` 回 11158「当前账号类型暂不支持该模型」。
 * 目录（/v3/config 的 cli 渠道文档）照样把 hy3 列成 free，所以不能只看目录。
 *
 * 所以：默认模型不可用时自动换下一个免费模型，并把死掉的 id 记在本进程里，
 * 免得每次请求都白花一次 400。
 */
const DEAD_MODELS = new Map(); // region -> Set<id>

/** 兜底优先级：实测可用、免费、且都能吃图。 */
const FALLBACK_PREFERENCE = [
  'hy4flash-free',
  'deepseek-v4.1-flash',
  'hy4std',
  'glm-5.3-flash',
  'hy4flash',
];

/** 本进程已实测不可用的 id（上游回 11102 / 11158）。 */
function deadModelsOf(region) {
  let set = DEAD_MODELS.get(region);
  if (!set) { set = new Set(); DEAD_MODELS.set(region, set); }
  return set;
}

/** 上游说「这个模型不给用」而不是「这次请求有问题」。 */
function isModelUnavailable(result) {
  if (!result || result.ok) return false;
  const code = result.detail?.upstreamCode;
  if (code === 11102 || code === 11158) return true;
  const text = String(result.detail?.displayMsg ?? result.message ?? '');
  return /模型不可用|暂不支持该模型/u.test(text);
}

/** 兜底候选：目录里免费、能吃图（带图时）、且本进程没实测死掉的。 */
async function fallbackModelIds(region, hasImages) {
  let catalog = [];
  try { catalog = await workbuddyModels(region); } catch { /* 目录读不到就只靠静态偏好 */ }
  const dead = deadModelsOf(region);
  const usable = new Map(
    catalog
      .filter((m) => m.free && (!hasImages || m.supportsImages) && !dead.has(m.id))
      .map((m) => [m.id, m]),
  );
  const ordered = FALLBACK_PREFERENCE.filter((id) => usable.has(id) || catalog.length === 0);
  for (const id of usable.keys()) if (!ordered.includes(id) && ordered.length < 4) ordered.push(id);
  return ordered.filter((id) => !dead.has(id));
}

// ───────── 请求体 ─────────

/**
 * 把图片数组塞进最后一条 user 消息的 content（OpenAI 形状）。
 *
 * WorkBuddy 的 /v2/chat/completions 就是 OpenAI 兼容口，插件自己只统计
 * `type === 'image_url'` 的 part（index.js describeMessage），不改写 content 数组，
 * 所以标准形状原样可用。
 *
 * 注意：不能把图片单独发成一条消息 —— 上游要求同一条 user 消息里既有文字又有图。
 *
 * @param {Array} messages
 * @param {string[]} images data:image/...;base64,... 或 http(s) URL
 * @param {number} maxBytes 单图上限（解码后字节）
 * @returns {Array} 新数组（不改原 messages）
 */
function attachImages(messages, images, maxBytes) {
  if (!Array.isArray(images) || images.length === 0) return messages;
  const out = messages.map((m) => ({ ...m }));
  const last = out[out.length - 1];
  if (!last || last.role !== 'user') out.push({ role: 'user', content: '' });
  const target = out[out.length - 1];
  const text = typeof target.content === 'string'
    ? target.content
    : (Array.isArray(target.content)
      ? target.content.filter((p) => p && typeof p.text === 'string').map((p) => p.text).join('\n')
      : '');
  const parts = [{ type: 'text', text }];
  for (const url of images) {
    if (typeof url !== 'string' || url === '') continue;
    const m = /^data:[^;,]+;base64,(.+)$/s.exec(url.trim());
    if (m) {
      // base64 比原始字节长约 4/3，必须按解码后字节数判上限（插件 assertInputImageBytes 同理）
      const bytes = Buffer.from(m[1], 'base64').byteLength;
      if (bytes > maxBytes) {
        throw new Error(`workbuddy image: 输入图 ${(bytes / 1024 / 1024).toFixed(1)} MB，超过 ${(maxBytes / 1024 / 1024).toFixed(0)} MB 上限`);
      }
    }
    parts.push({ type: 'image_url', image_url: { url } });
  }
  target.content = parts;
  return out;
}

/** 选 reasoning_effort：显式值优先；否则按目录声明挑一个最省的档。 */
async function pickReasoningEffort(modelId, region, opts) {
  if (typeof opts.reasoningEffort === 'string' && opts.reasoningEffort !== '') {
    return opts.reasoningEffort;
  }
  const entry = await modelEntry(modelId, region);
  const reasoning = entry?.reasoning;
  if (!reasoning || reasoning.supports === false) return undefined; // 不声明就别替上游做主
  const efforts = Array.isArray(reasoning.supportedEfforts) ? reasoning.supportedEfforts : [];
  const wanted = opts.isReasoning === true ? 'high' : 'low';
  if (efforts.length === 0) return wanted;              // 单数形态：整条阶梯都吃
  if (efforts.includes(wanted)) return wanted;
  if (opts.isReasoning !== true && efforts.includes('medium')) return 'medium';
  return efforts[efforts.length - 1];
}

/** 从一个 SSE data 载荷里取正文增量。 */
function takeDelta(chunk, sink) {
  const choices = Array.isArray(chunk?.choices) ? chunk.choices : [];
  const choice = choices[0];
  if (!choice || typeof choice !== 'object') return;
  const delta = choice.delta;
  if (delta && typeof delta === 'object') {
    if (typeof delta.content === 'string') sink.text += delta.content;
    else if (Array.isArray(delta.content)) {
      for (const part of delta.content) {
        if (part && typeof part.text === 'string') sink.text += part.text;
      }
    }
    // 思考链走 reasoning_content，**不进**答案正文
    if (typeof delta.reasoning_content === 'string') sink.reasoning += delta.reasoning_content;
    return;
  }
  // 非流式兜底：choices[0].message.content
  const message = choice.message;
  if (message && typeof message === 'object' && typeof message.content === 'string') {
    sink.text += message.content;
  }
}

/**
 * 读上游 SSE，拼出正文。
 * signal 必须真的能打断：reader.read() 会被 abort 事件 race 掉。
 */
async function readAnswer(response, signal) {
  const sink = { text: '', reasoning: '' };
  const body = response.body;
  if (!body) {
    const text = await response.text();
    feed(text, sink);
    return finalize(sink, text);
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let carry = '';
  let raw = '';
  let abortReject = null;
  const abortPromise = new Promise((_, reject) => { abortReject = reject; });
  abortPromise.catch(() => {}); // 正常结束后才 abort 也不该报 unhandled
  const onAbort = () => abortReject(signal?.reason ?? new Error('aborted'));
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), abortPromise]);
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      raw += text;
      carry += text;
      let start = 0;
      for (;;) {
        const nl = carry.indexOf('\n', start);
        if (nl === -1) break;
        if (carry.slice(start, nl).trim() === '') {
          const frame = carry.slice(0, nl + 1);
          carry = carry.slice(nl + 1);
          start = 0;
          handleFrame(frame, sink);
          continue;
        }
        start = nl + 1;
      }
    }
    const tail = decoder.decode();
    if (tail) { raw += tail; carry += tail; }
    if (carry.trim() !== '') handleFrame(carry.endsWith('\n') ? `${carry}\n` : `${carry}\n\n`, sink);
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    try { await reader.cancel(); } catch { /* 已结束 */ }
  }
  return finalize(sink, raw);
}

/** 处理一个完整 SSE 帧（多个 data: 行拼成一个事件）。 */
function handleFrame(frame, sink) {
  const parts = [];
  for (const line of frame.split('\n')) {
    const l = line.replace(/\r$/, '');
    if (l.startsWith('data:')) parts.push(l.slice(5).replace(/^ /, ''));
  }
  if (parts.length === 0) return;
  const payload = parts.join('\n');
  if (payload.trim() === '[DONE]') return;
  let chunk;
  try { chunk = JSON.parse(payload); } catch { return; }
  if (chunk && chunk.error) {
    const e = chunk.error;
    throw new Error(`workbuddy 流内错误：${typeof e === 'string' ? e : JSON.stringify(e).slice(0, 300)}`);
  }
  takeDelta(chunk, sink);
}

/** 兜底：上游偶尔不走 SSE，直接回一个 JSON 全文。 */
function feed(text, sink) {
  const trimmed = text.trim();
  if (trimmed === '') return;
  if (trimmed.startsWith('{')) {
    try { takeDelta(JSON.parse(trimmed), sink); return; } catch { /* 当 SSE 处理 */ }
  }
  for (const frame of trimmed.split(/\n\s*\n/)) handleFrame(frame, sink);
}

function finalize(sink, raw) {
  if (sink.text === '' && raw.trim() !== '' && raw.trim().startsWith('{')) {
    try { takeDelta(JSON.parse(raw.trim()), sink); } catch { /* ignore */ }
  }
  return sink;
}

// ───────── 对话 ─────────

/**
 * 一次性对话（自己读 SSE 拼增量）。
 *
 * @param {Array<{role:string, content:string|Array}>} messages
 * @param {{model?:string, region?:string, timeoutMs?:number, signal?:AbortSignal,
 *          images?:string[], isReasoning?:boolean, reasoningEffort?:string}} opts
 * @returns {Promise<string>} 完整回答正文（已 trim）
 */
export async function workbuddyChat(messages, opts = {}) {
  const region = opts.region || process.env.WORKBUDDY_REGION || 'global';
  const timeoutMs = opts.timeoutMs ?? 90_000;
  // 默认 hy3（免费）。实测 global 上 hy3 被上游 11102 拒，所以真正的顺序是：
  // 显式/环境指定的模型 → 兜底候选（free + 能吃图），死掉的 id 记在本进程里不再重试。
  const requested = opts.model || process.env.WORKBUDDY_MODEL || 'hy3';
  const hasImages = Array.isArray(opts.images) && opts.images.length > 0;
  const allowFallback = opts.strictModel !== true;
  const dead = deadModelsOf(region);
  const candidates = [requested];
  if (allowFallback) {
    for (const id of await fallbackModelIds(region, hasImages)) {
      if (id !== requested && !candidates.includes(id)) candidates.push(id);
    }
  }

  const mod = await getMod();
  const client = await getClient();
  const cred = await getCredential(region);
  const maxBytes = typeof mod.$t === 'number' ? mod.$t : MAX_INPUT_IMAGE_BYTES_FALLBACK;
  const payload = attachImages(messages, opts.images, maxBytes);

  let err = null;

  // 超时必须真的中断请求，不能只设一个变量（engine-qoder.mjs 第 161-179 行的教训：
  // 只写 err 的话 await 完全不受影响，请求卡住就永久挂起，外层 HTTP 也没超时）。
  const ac = new AbortController();
  const timer = setTimeout(() => {
    err = err || new Error(`workbuddy 超时 ${timeoutMs}ms`);
    try { ac.abort(err); } catch { /* ignore */ }
  }, timeoutMs);

  // 调用方传进来的 signal 也要接上（HTTP 断开时能及时止损）
  const onOuterAbort = () => {
    err = err || new Error('请求被取消');
    try { ac.abort(err); } catch { /* ignore */ }
  };
  if (opts.signal) {
    if (opts.signal.aborted) onOuterAbort();
    else opts.signal.addEventListener('abort', onOuterAbort, { once: true });
  }

  try {
    let result = null;
    let lastFailure = null;
    let usedModel = candidates[0];

    for (const modelId of candidates) {
      if (ac.signal.aborted) break;
      usedModel = modelId;
      const body = { model: modelId, messages: payload };
      const effort = await pickReasoningEffort(modelId, region, opts);
      if (effort !== undefined) body.reasoning_effort = effort;
      // prepareChatBody(source, options)：置 stream:true、developer→system、保证 system 头、
      // 去掉上游会拒的 tool_choice / schema 拼写。返回的是**字符串** bodyJson。
      const prepared = mod.kt(JSON.stringify(body), {});

      // 4 个位置参数：credential, bodyJson, signal, sessionConversationId（不给 = 每请求新会话）
      result = await client.chatStream(cred, prepared, ac.signal, undefined);

      // 渠道闸门（11128）救援阶梯：照插件 index.js rescueChannelReject 的顺序，
      // 每个变换返回 undefined 表示「改不动」，那就别浪费一次请求。
      if (!result.ok && result.kind === 'channel_reject' && !ac.signal.aborted) {
        const rungs = [
          ['system 头前置', (b) => mod.pt(b)],
          ['稀疏扰动', (b) => mod.Ot(b)],
          ['密集扰动', (b) => mod.Ot(b, true)],
          ['全角色中性头', (b) => mod.ft(b)],
        ];
        for (const [name, transform] of rungs) {
          if (typeof transform !== 'function' || ac.signal.aborted) break;
          const next = transform(prepared);
          if (next === undefined || next === prepared) continue;
          console.log(`[workbuddy] 渠道闸门拒绝，按「${name}」重试一次`);
          result = await client.chatStream(cred, next, ac.signal, undefined);
          if (result.ok || result.kind !== 'channel_reject') break;
        }
      }

      if (result.ok) break;

      lastFailure = result;
      if (isModelUnavailable(result)) {
        dead.add(modelId);
        const why = result.detail?.displayMsg ?? result.message ?? '';
        if (modelId === requested && allowFallback && candidates.length > 1) {
          console.log(`[workbuddy] 模型 ${modelId} 不可用（${String(why).slice(0, 60)}），换 ${candidates[candidates.indexOf(modelId) + 1]}`);
        }
        continue; // 换下一个候选
      }
      break; // 其它失败（限流、额度、账号、策略）换模型没用，直接报错
    }

    if (!result || !result.ok) {
      if (err) throw err; // 超时/取消优先于上游的 transport error
      const detail = lastFailure?.detail?.displayMsg || lastFailure?.detail?.rawMsg || '';
      const code = lastFailure?.detail?.upstreamCode === undefined ? '' : ` code=${lastFailure.detail.upstreamCode}`;
      throw new Error(
        `workbuddy 上游失败（模型 ${usedModel}）：${lastFailure?.kind} http=${lastFailure?.status}${code} `
        + `${detail || String(lastFailure?.message || '').slice(0, 300)}`,
      );
    }

    const sink = await readAnswer(result.response, ac.signal);
    if (err) throw err;
    return sink.text.trim();
  } catch (e) {
    if (err) throw err;
    throw e;
  } finally {
    clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener('abort', onOuterAbort);
  }
}

// ───────── CLI 自检 ─────────
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const region = process.env.WORKBUDDY_REGION || 'global';
  const avail = workbuddyAvailable(region);
  console.log('available:', JSON.stringify(avail));
  if (!avail.ok) process.exit(1);

  const mode = process.argv[2] || 'models';

  if (mode === 'models') {
    const t0 = Date.now();
    const list = await workbuddyModels(region);
    console.log(`models(${list.length}) in ${Date.now() - t0}ms:`);
    for (const m of list) {
      const flags = [
        m.free ? 'free' : `x${m.creditMultiplier ?? '?'}`,
        m.supportsImages ? 'img' : 'text',
        m.nativeModality && m.nativeModality !== 'unknown' ? m.nativeModality : '',
      ].filter(Boolean).join(' ');
      console.log(`  ${m.id.padEnd(24)} ${String(m.name).padEnd(22)} ${flags}`);
    }
  } else if (mode === 'chat') {
    const q = process.argv[3] || '只回复两个字：收到';
    const t0 = Date.now();
    const out = await workbuddyChat([{ role: 'user', content: q }]);
    console.log(`${Date.now() - t0}ms -> ${out}`);
  } else if (mode === 'vl') {
    // 视觉通道自检：node --import ./dsh-resolve-register.mjs engine-workbuddy.mjs vl <图片路径>
    // 不给路径就用内置 1x1 红点，验证图片通道能通。
    const imgPath = process.argv[3];
    const url = imgPath
      ? 'data:image/png;base64,' + readFileSync(imgPath).toString('base64')
      : 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ'
        + 'AAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const t0 = Date.now();
    const out = await workbuddyChat(
      [{ role: 'user', content: '这张图里有什么？只回一句话。' }],
      { model: process.env.WORKBUDDY_VL_MODEL || process.env.WORKBUDDY_MODEL || 'hy3', images: [url], timeoutMs: 60_000 },
    );
    console.log(`${Date.now() - t0}ms -> ${out}`);
  } else if (mode === 'hy3') {
    // 专测默认模型 hy3 是否真能用（strictModel：不许换模型，让 11102 原形毕露）
    const t0 = Date.now();
    try {
      const out = await workbuddyChat([{ role: 'user', content: '只回复两个字：收到' }], { strictModel: true, timeoutMs: 60_000 });
      console.log(`${Date.now() - t0}ms -> ${out}`);
    } catch (e) {
      console.log(`${Date.now() - t0}ms -> FAIL ${e.message}`);
    }
  } else if (mode === 'timeout') {
    // 验证超时真的能中断（1ms 上限必然触发）
    const t0 = Date.now();
    try {
      await workbuddyChat([{ role: 'user', content: '写一篇 5000 字散文' }], { timeoutMs: 1 });
      console.log(`${Date.now() - t0}ms -> 没超时（意外）`);
    } catch (e) {
      console.log(`${Date.now() - t0}ms -> ${e.message}`);
    }
  } else if (mode === 'cred') {
    // 只读诊断：凭据从哪来、哪个 region、还剩多久
    const cred = loadCredentialSync(region);
    console.log(JSON.stringify({
      region,
      file: cred?.filePath,
      domain: cred?.domain,
      nickname: cred?.nickname,
      uin: cred?.uin,
      uid: cred?.uid,
      expiresAtMs: cred?.expiresAtMs,
      daysLeft: cred?.expiresAtMs ? ((cred.expiresAtMs - Date.now()) / 86400000).toFixed(1) : null,
      tokenLen: cred?.accessToken.length,
      hasRefresh: !!cred?.refreshToken,
      maxInputImageBytes: (await getMod()).$t,
    }, null, 2));
  }
}
