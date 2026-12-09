/**
 * engine-trae.mjs —— 复用 dsh-connect-trae 插件的上游客户端，把 Trae 的
 * DeepSeek-V4.1-Flash 当答题模型用。
 *
 * 为什么走插件而不是重写协议：设备身份头（x-machine-id / x-device-id /
 * x-app-version-code）、Cloud-IDE-JWT 鉴权、`config_name` + `function` 的 wire 解析、
 * 以及把 Trae 私有 SSE 事件翻译成 OpenAI chunk 的桥，全在插件里。这里只做三件事：
 *   1. 把题目变成 OpenAI 形状的 messages → prepareSoloBody() → bodyJson
 *   2. 调 bridge.chatStream(bodyJson, signal)
 *   3. 自己读桥输出的 OpenAI 形状 SSE，把 choices[0].delta.content 拼成字符串
 *
 * ── 和 engine-workbuddy.mjs 的关键差异（全部实测，不是猜的） ──
 *   - 导出名**没有混淆**：workbuddy 是 `rt` = WorkBuddyUpstreamClient，trae 直接叫
 *     `TraeSoloUpstreamClient` / `TraeSoloBridge` / `TraeSoloRemoteCatalogClient`。
 *   - chatStream **没有 credential 位置参数**。workbuddy 是
 *       chatStream(credential, bodyJson, signal, sessionConversationId)
 *     trae 是
 *       TraeSoloUpstreamClient.chatStream(bodyJson, signal, functionName)
 *     credential / identity 由**构造函数**的 async option 提供。
 *   - 返回形状同样是判别联合 {ok:true, response} / {ok:false, status, kind, message}，
 *     也没有 onDelta 回调。但上游原始 SSE 是 Trae 私有事件（event:metadata /
 *     timing_cost / output / done / error），**不是** OpenAI 形状；直接读上游要自己
 *     认 event 名。所以这里走 `TraeSoloBridge`，它把流翻译成 OpenAI
 *     chat.completion.chunk（choices[0].delta.content / reasoning_content），
 *     并且把「HTTP 200 里第一帧就是 event:error」这种拒绝**提前**变成真正的
 *     {ok:false} 结果（openTraeSource 的 peek），不会伪装成空回答。
 *   - 桥在**回答已经开始之后**才到的拒绝会 `controller.error(TraeStreamFailure)`，
 *     表现为 reader.read() 抛异常，而不是返回 {ok:false}。readAnswer 里要单独接。
 *   - 凭据文件形状是 `{version:2, credentials:[{accessToken, refreshToken, userId,
 *     accountName, host, userRegion, expiresAtMs, refreshExpiresAtMs, edition}]}`，
 *     没有 vault 目录，也没有加密包装。
 *   - 没有 MAX_INPUT_IMAGE_BYTES 这种导出常量；插件内部是 DSH 侧的图片预算
 *     （REQUEST_IMAGE_BUDGETS，单图 1 MiB），网关侧 CN/ai 两个 chat 网关实测没有
 *     body 硬顶（48 MiB / 20 MiB 仍是 401 不是 413）。
 *   - 图片字段**就是** OpenAI 形状 `image_url`（实测 1x1 红点能识别颜色）。
 *
 * 需要：插件路径存在 + 一个未过期的 region 匹配凭据（纯只读，不写盘）。
 *
 * 导出：
 *   traeAvailable(region)      -> { ok, reason?, plugin?, region?, credential? }
 *   traeModels(region)         -> [{ id, name, free, supportsImages, ... }]
 *   traeChat(messages, opts)   -> string（完整回答正文，已 trim）
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { register } from 'node:module';

const PLUGIN_DIR = join(
  homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-connect-trae',
);

/**
 * 定位插件主模块。
 *
 * 当前版本（4.19.10）的产物是固定名 `lib/index.js`，没有内容哈希。但 workbuddy 的
 * 踩坑记录（engine-qoder.mjs 第 26-48 行：写死 host-heartbeat-<hash>.js，DSH 升级后
 * existsSync 失败 → 引擎静默降级）说明产物名会变，所以这里优先固定名，
 * 找不到再按 `index-*.js` 前缀取字典序最后一个，两头都不存在才报错。
 */
function findPluginLib() {
  const libDir = join(PLUGIN_DIR, 'lib');
  const fixed = join(libDir, 'index.js');
  if (existsSync(fixed)) return fixed;
  try {
    const hits = readdirSync(libDir).filter((f) => /^index-.*\.js$/.test(f)).sort();
    if (hits.length) return join(libDir, hits[hits.length - 1]);
  } catch { /* 目录不存在 */ }
  return fixed;
}

const PLUGIN_LIB = findPluginLib();

/** DSH home：插件自己的 resolveDshHome 优先级是 显式 > $DSH_HOME > ~/.dsh。 */
const DSH_HOME = (process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh');

/**
 * DSH 安装目录下的 node_modules。trae 插件除了 @deepseek-ai/* 还**裸导入**
 * `@earendil-works/pi-ai`，而仓库里的 dsh-resolve.mjs 只兜 @deepseek-ai/* 和 openai
 * （不能改它），所以这里自己再注册一个运行时 resolve hook 补上这个 scope。
 */
const DSH_NODE_MODULES =
  process.env.DSH_NODE_MODULES
  || 'C:\\Users\\air\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app\\dsh\\node_modules';

/**
 * 单图上限（解码后字节）。插件没有导出 MAX_INPUT_IMAGE_BYTES；它给 DSH 侧的
 * 图片预算是 REQUEST_IMAGE_BUDGETS.requestImageMaxBytes / maxImageBytes = 1 MiB，
 * 所以本地按 1 MiB 判超限，和插件走同一条线。
 */
const MAX_INPUT_IMAGE_BYTES = 1024 * 1024;

/** 过期前多久就认为需要刷新（毫秒）。 */
const REFRESH_MARGIN_MS = 60_000;

/** 目录缓存 10 分钟：一次 get_detail_param + 一次 remote /models，都不计费。 */
const CATALOG_TTL_MS = 10 * 60_000;

/** 默认模型：air 要的 Trae DeepSeek v4.1 flash（实测可用的真实 id）。 */
const DEFAULT_MODEL = 'deepseek-v4.1-flash';

/** 默认 region：CN 账号才有 deepseek-v4.1-flash 的调用权（ai 账号实测 1005 套餐门）。 */
const DEFAULT_REGION = 'cn';

let _mod = null;
let _hookRegistered = false;
const _credCache = new Map();     // region -> credential
const _identityCache = new Map(); // region -> identity
const _catalogCache = new Map();  // region -> { at, rows }
const _bridgeCache = new Map();   // region -> bridge
const _deadModels = new Map();    // region -> Set<id>

// ───────── 运行时 loader hook ─────────

/**
 * 补一个 resolve hook：把 @deepseek-ai/* 与 @earendil-works/* 重定向到 DSH 安装目录。
 *
 * 为什么必须做：仓库里的 `--import ./dsh-resolve-register.mjs` 只处理
 * `@deepseek-ai/` 和 `openai`；trae 插件第 6-7 行裸导入
 * `@earendil-works/pi-ai` 与 `@earendil-works/pi-ai/api/openai-completions.lazy`，
 * 不补就直接 ERR_MODULE_NOT_FOUND（实测）。本文件不允许改已有文件，所以自带 hook。
 * 幂等：只注册一次，重复 import 不会叠两层。
 */
function ensureResolveHook() {
  if (_hookRegistered) return;
  _hookRegistered = true;
  const hook = `
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const DSH_NM = ${JSON.stringify(DSH_NODE_MODULES)};
const SCOPED = ['@deepseek-ai/', '@earendil-works/'];
export async function resolve(specifier, context, nextResolve) {
  try { return await nextResolve(specifier, context); }
  catch (e) {
    const hit = SCOPED.some((p) => specifier.startsWith(p))
      || specifier === 'openai' || specifier.startsWith('openai/');
    if (!hit) throw e;
    const pkg = specifier.startsWith('@')
      ? specifier.split('/').slice(0, 2).join('/')
      : specifier.split('/')[0];
    const dir = join(DSH_NM, pkg.replace('/', '\\\\'));
    if (!existsSync(dir)) throw e;
    return nextResolve(specifier, { ...context, parentURL: pathToFileURL(join(DSH_NM, '_resolver_.js')).href });
  }
}
`;
  try {
    register('data:text/javascript,' + encodeURIComponent(hook), import.meta.url);
  } catch (e) {
    console.log('[trae] resolve hook 注册失败（可能已由外部 --import 提供）: ' + String(e?.message ?? e).slice(0, 120));
  }
}

async function getMod() {
  if (!_mod) {
    ensureResolveHook();
    _mod = await import(pathToFileURL(PLUGIN_LIB).href);
  }
  return _mod;
}

// ───────── credential（纯只读，不写插件文件） ─────────

function str(value) {
  return typeof value === 'string' ? value : '';
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** regionOfCredential 的等价实现（插件 region.ts）：userRegion 声明优先，其次 host 后缀，最后 edition。 */
function regionOfCred(cred) {
  const raw = typeof cred.userRegion === 'object' && cred.userRegion !== null
    ? cred.userRegion.region
    : cred.userRegion;
  const claim = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (claim === 'cn') return 'cn';
  if (claim === 'sg' || claim === 'ai') return 'ai';
  if (claim === 'us') return 'us';
  const host = str(cred.host).trim();
  if (host !== '') {
    let hostname = '';
    try { hostname = new URL(host.startsWith('http') ? host : `https://${host}`).hostname; } catch { hostname = ''; }
    if (hostname === 'traeapi.us' || hostname.endsWith('.traeapi.us')) return 'us';
    if (hostname === 'trae.ai' || hostname.endsWith('.trae.ai')) return 'ai';
    if (hostname === 'trae.cn' || hostname.endsWith('.trae.cn') || hostname.endsWith('.trae.com.cn')) return 'cn';
  }
  return cred.edition === 'sg' || cred.edition === 'solo-sg' ? 'ai' : 'cn';
}

/**
 * 解析一份 `.trae-auth.<region>.json`。
 * 形状（实测）：{ version: 2, credentials: [ { accessToken, refreshToken, userId,
 *   accountName, host, userRegion, expiresAtMs, refreshExpiresAtMs, edition, source } ] }
 * 只认明文 accessToken；解析不了返回 []，永不抛异常。
 */
function parseAuthFile(filePath) {
  let doc;
  try { doc = JSON.parse(readFileSync(filePath, 'utf8')); } catch { return []; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return [];
  const list = Array.isArray(doc.credentials)
    ? doc.credentials
    : (doc.credential && typeof doc.credential === 'object' ? [doc.credential] : []);
  const out = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const accessToken = str(raw.accessToken) || str(raw.token);
    if (accessToken === '') continue;
    const cred = {
      accessToken,
      refreshToken: str(raw.refreshToken),
      userId: str(raw.userId),
      accountName: str(raw.accountName),
      host: str(raw.host),
      userRegion: raw.userRegion,
      expiresAtMs: num(raw.expiresAtMs) || num(raw.expiresAt),
      refreshExpiresAtMs: num(raw.refreshExpiresAtMs) || num(raw.refreshExpiresAt),
      edition: ['cn', 'sg', 'solo', 'solo-sg'].includes(raw.edition) ? raw.edition : 'cn',
      filePath,
    };
    cred.region = regionOfCred(cred);
    out.push(cred);
  }
  return out;
}

/** 候选 auth 文件（按优先级），只读、只用同步 IO，available() 因此可以保持同步。 */
function credentialFiles() {
  const out = [];
  const fromEnv = (process.env.TRAE_AUTH_FILE || '').trim();
  if (fromEnv) out.push(fromEnv);
  // 无 region 提示时两个都扫，按 credential 自己的声明归类（插件 regionOfCredential）。
  out.push(join(DSH_HOME, '.trae-auth.cn.json'));
  out.push(join(DSH_HOME, '.trae-auth.ai.json'));
  out.push(join(DSH_HOME, '.trae-auth.json'));
  return out;
}

/**
 * 同步读一份 region 匹配的凭据；没有就 null。永不抛异常。
 * 多个账号时优先「未过期且最晚过期」的 —— .trae-auth.cn.json 里实测有 3 个账号，
 * 其中 2 个已过期、只有 1 个还活着。
 */
function loadCredentialSync(region) {
  const all = [];
  for (const file of credentialFiles()) {
    for (const cred of parseAuthFile(file)) {
      if (cred.region === region) all.push(cred);
    }
  }
  if (all.length === 0) return null;
  const now = Date.now();
  const live = all.filter((c) => c.expiresAtMs === 0 || c.expiresAtMs > now + REFRESH_MARGIN_MS);
  const pool = live.length > 0 ? live : all;
  pool.sort((a, b) => b.expiresAtMs - a.expiresAtMs);
  return pool[0];
}

/**
 * 探活：插件在不在、credential 有没有。
 * 同步、不抛异常 —— 没有就是 { ok:false, reason }。
 */
export function traeAvailable(region = process.env.TRAE_REGION || DEFAULT_REGION) {
  if (!existsSync(PLUGIN_LIB)) {
    return { ok: false, reason: `插件模块不存在: ${PLUGIN_LIB}` };
  }
  const cred = loadCredentialSync(region);
  if (!cred) {
    return {
      ok: false,
      reason: `未找到 ${region} region 的 Trae 凭据（查过 ${DSH_HOME}\\.trae-auth.${region}.json / .trae-auth.cn.json / .trae-auth.ai.json）`,
      plugin: PLUGIN_LIB,
    };
  }
  return {
    ok: true,
    plugin: PLUGIN_LIB,
    region,
    credential: {
      file: cred.filePath,
      accountName: cred.accountName || cred.userId,
      userId: cred.userId,
      edition: cred.edition,
      host: cred.host,
      expiresAtMs: cred.expiresAtMs,
      expired: cred.expiresAtMs > 0 && cred.expiresAtMs <= Date.now(),
      hasRefresh: cred.refreshToken !== '',
    },
  };
}

// ───────── identity / credential（异步） ─────────

/** 该 region 的桌面端 identity（machineId / deviceId / appVersion / deviceKeyPair）。 */
async function getIdentity(region) {
  const cached = _identityCache.get(region);
  if (cached) return cached;
  const mod = await getMod();
  const wanted = region === 'ai' ? ['sg', 'solo-sg'] : ['cn', 'solo'];
  const candidates = mod.traeStorageCandidates()
    .filter((c) => c.source === 'desktop' && wanted.includes(c.edition));
  // resolveTraeIdentity：先桌面 storage.json，全都不存在则退 CLI 身份（~/.trae-cn 等）。
  const identity = await mod.resolveTraeIdentity(candidates, region === 'ai' ? 'sg' : 'cn');
  _identityCache.set(region, identity);
  return identity;
}

/** 取凭据：内存缓存 → 只读扫盘 → 过期就用 refreshTraeCredential() 现场刷（不写盘）。 */
async function getCredential(region) {
  const cached = _credCache.get(region);
  if (cached && (cached.expiresAtMs === 0 || cached.expiresAtMs > Date.now() + REFRESH_MARGIN_MS)) {
    return cached;
  }
  let cred = cached || loadCredentialSync(region);
  if (!cred) throw new Error(`未找到 ${region} region 的 Trae 凭据`);
  if (cred.expiresAtMs !== 0 && cred.expiresAtMs <= Date.now() + REFRESH_MARGIN_MS) {
    if (cred.refreshToken === '') {
      throw new Error('Trae access token 已过期且没有 refreshToken，请在 Trae 桌面端重新登录');
    }
    const mod = await getMod();
    const identity = await getIdentity(region);
    // 当前合约要用本机 storage.json 里的设备密钥对签 DeviceProof；identity.deviceKeyPair
    // 缺失时 refreshTraeCredential 自己会退到旧合约。
    const outcome = await mod.refreshTraeCredential(cred, undefined, identity);
    cred = {
      ...cred,
      accessToken: outcome.accessToken,
      ...outcome.refreshToken === undefined ? {} : { refreshToken: outcome.refreshToken },
      ...outcome.expiresAtMs === undefined ? {} : { expiresAtMs: outcome.expiresAtMs },
      ...outcome.refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs: outcome.refreshExpiresAtMs },
      source: 'refreshed',
    };
  }
  _credCache.set(region, cred);
  return cred;
}

// ───────── 模型目录 ─────────

/**
 * 模型目录（合并 remote 目录骨架 + get_detail_param wire 花名册）。
 * @returns {Promise<Array<TraeModelInfo>>} 插件原生行（带 wireFunction / multimodal / creditMultiplier）
 */
async function traeCatalog(region) {
  const hit = _catalogCache.get(region);
  if (hit && Date.now() - hit.at < CATALOG_TTL_MS) return hit.rows;
  const mod = await getMod();
  const cred = await getCredential(region);
  const identity = await getIdentity(region);

  const solo = new mod.TraeSoloUpstreamClient({
    credential: async () => cred,
    identity: async () => identity,
    log: (m, d) => console.log('[trae] ' + m + (d ? ' ' + JSON.stringify(d).slice(0, 200) : '')),
  });
  const remoteClient = new mod.TraeSoloRemoteCatalogClient({
    credential: async () => cred,
    log: (m) => console.log('[trae] remote: ' + m),
  });

  const wire = await solo.fetchModels();
  let remote = [];
  try { remote = await remoteClient.fetchModels(); } catch (e) {
    console.log('[trae] remote 目录读不到，只用 wire 花名册: ' + String(e?.message ?? e).slice(0, 160));
  }
  const merged = mod.mergeTraeModelSources(remote, wire);
  const rows = mod.withChatCallableFunctions(merged, mod.TRAE_CHANNEL_PRIORITY[region] ?? mod.TRAE_CHANNEL_PRIORITY.cn);
  _catalogCache.set(region, { at: Date.now(), rows });
  return rows;
}

/**
 * 对外模型目录。
 *
 * free：Trae 没有「免费」这一档，CN 目录里最便宜的是 deepseek-v4.1-flash 的 x0.06，
 * 没有任何一行的 creditMultiplier 是 0。所以 `free` 只在真为 0 时为 true，
 * 真正可用的排序依据是 `creditMultiplier`（越小越省）。
 *
 * @returns {Promise<Array<{id:string,name:string,free:boolean,supportsImages:boolean}>>}
 */
export async function traeModels(region = process.env.TRAE_REGION || DEFAULT_REGION) {
  const rows = await traeCatalog(region);
  return rows.map((m) => ({
    id: m.id,
    name: m.name || m.id,
    free: m.creditMultiplier === 0,
    supportsImages: m.multimodal === true,
    creditMultiplier: m.creditMultiplier,
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    wireFunction: m.wireFunction,
    wireConfigName: m.wireConfigName,
    unreachable: m.unreachable === true,
    reasoning: m.reasoning,
  }));
}

/** 某个模型的目录条目（没有就 undefined）。 */
async function modelEntry(modelId, region) {
  try {
    const rows = await traeCatalog(region);
    const key = modelId.trim().toLowerCase();
    return rows.find((m) => m.id === modelId || m.id.trim().toLowerCase() === key);
  } catch { return undefined; }
}

// ───────── bridge（wire 解析 + SSE 翻译） ─────────

/**
 * 构造 TraeSoloBridge。
 *
 * 必须过桥而不是直连 TraeSoloUpstreamClient 的两个实测理由：
 *   1. 桥把 `config_name`（网关真正认的 id）和 `function`（该模型归属的 SOLO 频道）
 *      从目录里解析出来盖进请求体。直连漏掉 function 就是 4001 param is invalid。
 *   2. 桥把 Trae 私有事件流翻译成 OpenAI chunk，并把「HTTP 200 但第一帧是 event:error」
 *      的拒绝提前变成 {ok:false}，否则会伪装成一次空回答。
 */
async function getBridge(region) {
  const cached = _bridgeCache.get(region);
  if (cached) return cached;
  const mod = await getMod();
  const cred = await getCredential(region);
  const identity = await getIdentity(region);

  const solo = new mod.TraeSoloUpstreamClient({
    credential: async () => cred,
    identity: async () => identity,
    log: (m, d) => console.log('[trae] ' + m + (d ? ' ' + JSON.stringify(d).slice(0, 200) : '')),
  });
  const catalog = new mod.TraeCatalog(region);
  try {
    catalog.set(await traeCatalog(region));
  } catch (e) {
    console.log('[trae] 目录读不到，桥只能按裸 id + 默认 function 发: ' + String(e?.message ?? e).slice(0, 160));
  }
  const targets = mod.wireTargetsOf(catalog.current());
  const wireResolver = (id) => targets.byId.get(id) ?? targets.byName.get(String(id).trim().toLowerCase());
  const bridge = new mod.TraeSoloBridge(solo, catalog, wireResolver, () => {});
  _bridgeCache.set(region, bridge);
  return bridge;
}

// ───────── 模型不可用时的兜底 ─────────

/**
 * 实测（2026-12-09，本机）：
 *   - CN 账号 `deepseek-v4.1-flash` 正常流式回答，文字与图片都通；
 *   - ai(SG) 账号同一模型在 HTTP 200 里第一帧回
 *     `event:error {"code":1005,"extra":"{\"plan\":5}"}` —— 套餐门，当前账号用不了；
 *   - 不存在的 id 回 `4001 config_name rejected`（桥把它翻译成 {ok:false,status:400}）。
 * 所以「模型对这个账号不可用」= 4001 / 4023 / 1005 这三个码，换下一个模型才有意义。
 */
const MODEL_UNAVAILABLE_CODES = new Set([4001, 4023, 1005]);

/** 兜底优先级：实测可调、便宜（x0.06~x0.09）、且都能吃图。 */
const FALLBACK_PREFERENCE = [
  'deepseek-v4.1-flash',
  'glm-5.3-flash',
  'qwen3.8-flash',
  'minimax-m3.1-flash',
  'mimo-v2.6-flash',
];

/** 本进程已实测不可用的 id（上游回 4001 / 4023 / 1005）。 */
function deadModelsOf(region) {
  let set = _deadModels.get(region);
  if (!set) { set = new Set(); _deadModels.set(region, set); }
  return set;
}

/** 从桥翻译过的消息里把 Trae 自己的码抠出来（`... · Trae code 4001 · ...`）。 */
function traeCodeOf(result) {
  const text = String(result?.message ?? '');
  const m = /Trae code (\d+)/u.exec(text);
  if (m) return Number(m[1]);
  const body = /"code"\s*:\s*"?(\d+)"?/u.exec(text);
  return body ? Number(body[1]) : undefined;
}

/** 上游说「这个模型不给用」而不是「这次请求有问题」。 */
function isModelUnavailable(result) {
  if (!result || result.ok) return false;
  const code = traeCodeOf(result);
  if (code !== undefined && MODEL_UNAVAILABLE_CODES.has(code)) return true;
  const text = String(result?.message ?? '');
  return /config_name rejected|does not serve this model|does not recognise this model name|paid plan for this model/u.test(text);
}

/**
 * 兜底候选：目录里能吃图（带图时）、本进程没实测死掉的，按「便宜优先」排。
 * Trae 没有免费档，所以这里用 creditMultiplier 升序代替 workbuddy 的 free 过滤。
 */
async function fallbackModelIds(region, hasImages) {
  let catalog = [];
  try { catalog = await traeCatalog(region); } catch { /* 目录读不到就只靠静态偏好 */ }
  const dead = deadModelsOf(region);
  const usable = catalog
    .filter((m) => !dead.has(m.id) && m.unreachable !== true)
    .filter((m) => !hasImages || m.multimodal === true);
  const rate = (m) => (typeof m.creditMultiplier === 'number' ? m.creditMultiplier : 99);
  usable.sort((a, b) => rate(a) - rate(b) || a.id.localeCompare(b.id));
  const ordered = [];
  for (const id of FALLBACK_PREFERENCE) {
    if (usable.some((m) => m.id === id) || catalog.length === 0) ordered.push(id);
  }
  for (const m of usable) {
    if (!ordered.includes(m.id) && ordered.length < 5) ordered.push(m.id);
  }
  return ordered.filter((id) => !dead.has(id));
}

// ───────── 请求体 ─────────

/**
 * 把图片数组塞进最后一条 user 消息的 content（OpenAI 形状）。
 *
 * Trae 的 `/api/agent/v3/llm_utils_chat` 接受的就是 OpenAI 兼容 content 数组，
 * 实测 1x1 红点能正确答出颜色。注意不能把图片单独发成一条消息 —— 上游要求同一条
 * user 消息里既有文字又有图。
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
      // base64 比原始字节长约 4/3，必须按解码后字节数判上限
      const bytes = Buffer.from(m[1], 'base64').byteLength;
      if (bytes > maxBytes) {
        throw new Error(`trae image: 输入图 ${(bytes / 1024 / 1024).toFixed(1)} MB，超过 ${(maxBytes / 1024 / 1024).toFixed(0)} MB 上限`);
      }
    }
    parts.push({ type: 'image_url', image_url: { url } });
  }
  target.content = parts;
  return out;
}

/**
 * 选 reasoning_effort（DSH 档位名，桥会翻译成 wire 名，不认就删掉）。
 *
 * deepseek-v4.1-flash 实测声明 supported = ["low","high","xhigh"]、default = "high"。
 * 不给这个字段就按 high 跑，会先吐一长串 reasoning_content（答题场景纯浪费）。
 * 所以默认给 low（wire: light）；opts.isReasoning === true 才给 high。
 */
async function pickReasoningEffort(modelId, region, opts) {
  if (typeof opts.reasoningEffort === 'string' && opts.reasoningEffort !== '') {
    return opts.reasoningEffort;
  }
  const entry = await modelEntry(modelId, region);
  const supported = entry?.reasoning?.supported;
  const wanted = opts.isReasoning === true ? 'high' : 'low';
  if (!Array.isArray(supported) || supported.length === 0) return undefined; // 不声明就别替上游做主
  if (supported.includes(wanted)) return wanted;
  if (opts.isReasoning !== true && supported.includes('medium')) return 'medium';
  return supported[supported.length - 1];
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
 * 读桥输出的 OpenAI 形状 SSE，拼出正文。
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
    throw new Error(`trae 流内错误：${typeof e === 'string' ? e : JSON.stringify(e).slice(0, 300)}`);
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
 * 一次性对话（自己读桥输出的 SSE 拼增量）。
 *
 * @param {Array<{role:string, content:string|Array}>} messages
 * @param {{model?:string, region?:string, timeoutMs?:number, signal?:AbortSignal,
 *          images?:string[], isReasoning?:boolean, reasoningEffort?:string,
 *          strictModel?:boolean}} opts
 * @returns {Promise<string>} 完整回答正文（已 trim）
 */
export async function traeChat(messages, opts = {}) {
  const region = opts.region || process.env.TRAE_REGION || DEFAULT_REGION;
  const timeoutMs = opts.timeoutMs ?? 90_000;
  // 默认 DeepSeek v4.1 flash。实测 CN 上它可调（x0.06，能吃图）；
  // 显式/环境指定的模型 → 兜底候选（便宜 + 能吃图），死掉的 id 记在本进程里不再重试。
  const requested = opts.model || process.env.TRAE_MODEL || DEFAULT_MODEL;
  const hasImages = Array.isArray(opts.images) && opts.images.length > 0;
  const allowFallback = opts.strictModel !== true;
  const dead = deadModelsOf(region);
  const candidates = [requested];
  if (allowFallback && !dead.has(requested)) {
    for (const id of await fallbackModelIds(region, hasImages)) {
      if (id !== requested && !candidates.includes(id)) candidates.push(id);
    }
  }

  const bridge = await getBridge(region);
  const payload = attachImages(messages, opts.images, MAX_INPUT_IMAGE_BYTES);

  let err = null;

  // 超时必须真的中断请求，不能只设一个变量（engine-qoder.mjs 第 161-179 行的教训：
  // 只写 err 的话 await 完全不受影响，请求卡住就永久挂起，外层 HTTP 也没超时）。
  const ac = new AbortController();
  const timer = setTimeout(() => {
    err = err || new Error(`trae 超时 ${timeoutMs}ms`);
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

      // 桥的 2 个位置参数：bodyJson, signal。credential / identity 在构造函数里。
      result = await bridge.chatStream(JSON.stringify(body), ac.signal);

      if (result.ok) break;

      lastFailure = result;
      if (isModelUnavailable(result)) {
        dead.add(modelId);
        const why = String(result.message ?? '').slice(0, 80);
        const next = candidates[candidates.indexOf(modelId) + 1];
        if (modelId === requested && allowFallback && next !== undefined) {
          console.log(`[trae] 模型 ${modelId} 不可用（${why}），换 ${next}`);
        }
        continue; // 换下一个候选
      }
      break; // 其它失败（限流、额度、账号、策略）换模型没用，直接报错
    }

    if (!result || !result.ok) {
      if (err) throw err; // 超时/取消优先于上游的 transport error
      const code = lastFailure ? traeCodeOf(lastFailure) : undefined;
      throw new Error(
        `trae 上游失败（模型 ${usedModel}）：${lastFailure?.kind} http=${lastFailure?.status}`
        + `${code === undefined ? '' : ` code=${code}`} `
        + `${String(lastFailure?.message || '').slice(0, 300)}`,
      );
    }

    const sink = await readAnswer(result.response, ac.signal);
    if (err) throw err;
    return sink.text.trim();
  } catch (e) {
    if (err) throw err;
    // 桥在回答开始后才到的拒绝会 controller.error(TraeStreamFailure)，表现为 read() 抛异常
    if (e && e.name === 'TraeStreamFailure') {
      throw new Error(`trae 流内失败：kind=${e.kind} status=${e.status} code=${e.traeCode ?? '?'} ${String(e.message).slice(0, 300)}`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener('abort', onOuterAbort);
  }
}

// ───────── CLI 自检 ─────────
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const region = process.env.TRAE_REGION || DEFAULT_REGION;
  const avail = traeAvailable(region);
  console.log('available:', JSON.stringify(avail));
  if (!avail.ok) process.exit(1);

  const mode = process.argv[2] || 'models';

  if (mode === 'models') {
    const t0 = Date.now();
    const list = await traeModels(region);
    console.log(`models(${list.length}) in ${Date.now() - t0}ms:`);
    for (const m of list) {
      const flags = [
        m.free ? 'free' : `x${m.creditMultiplier ?? '?'}`,
        m.supportsImages ? 'img' : 'text',
        m.wireFunction ? `fn=${m.wireFunction}` : '',
        m.unreachable ? 'unreachable' : '',
      ].filter(Boolean).join(' ');
      console.log(`  ${m.id.padEnd(28)} ${String(m.name).padEnd(24)} ${flags}`);
    }
  } else if (mode === 'chat') {
    const q = process.argv[3] || '只回复两个字：收到';
    const t0 = Date.now();
    const out = await traeChat([{ role: 'user', content: q }]);
    console.log(`${Date.now() - t0}ms -> ${out}`);
  } else if (mode === 'vl') {
    // 视觉通道自检：node --import ./dsh-resolve-register.mjs engine-trae.mjs vl <图片路径>
    // 不给路径就用内置 1x1 红点，验证图片通道能通。
    const imgPath = process.argv[3];
    const url = imgPath
      ? 'data:image/png;base64,' + readFileSync(imgPath).toString('base64')
      : 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ'
        + 'AAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const t0 = Date.now();
    const out = await traeChat(
      [{ role: 'user', content: '这张图里有什么？只回一句话。' }],
      { model: process.env.TRAE_VL_MODEL || process.env.TRAE_MODEL || DEFAULT_MODEL, images: [url], timeoutMs: 60_000 },
    );
    console.log(`${Date.now() - t0}ms -> ${out}`);
  } else if (mode === 'strict') {
    // 专测指定模型是否真能用（strictModel：不许换模型，让上游错误原形毕露）
    const model = process.argv[3] || DEFAULT_MODEL;
    const t0 = Date.now();
    try {
      const out = await traeChat([{ role: 'user', content: '只回复两个字：收到' }], { model, strictModel: true, timeoutMs: 60_000 });
      console.log(`${Date.now() - t0}ms -> ${out}`);
    } catch (e) {
      console.log(`${Date.now() - t0}ms -> FAIL ${e.message}`);
    }
  } else if (mode === 'timeout') {
    // 验证超时真的能中断（1ms 上限必然触发）
    const t0 = Date.now();
    try {
      await traeChat([{ role: 'user', content: '写一篇 5000 字散文' }], { timeoutMs: 1 });
      console.log(`${Date.now() - t0}ms -> 没超时（意外）`);
    } catch (e) {
      console.log(`${Date.now() - t0}ms -> ${e.message}`);
    }
  } else if (mode === 'abort') {
    // 验证外层 signal 真的能中断
    const ac = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ac.abort(new Error('外部取消')), 300);
    try {
      await traeChat([{ role: 'user', content: '写一篇 5000 字散文' }], { signal: ac.signal, timeoutMs: 60_000 });
      console.log(`${Date.now() - t0}ms -> 没被取消（意外）`);
    } catch (e) {
      console.log(`${Date.now() - t0}ms -> ${e.message}`);
    }
  } else if (mode === 'fallback') {
    // 验证兜底：指定一个必然 4001 的 id，看它会不会自己换到能用的模型
    const t0 = Date.now();
    try {
      const out = await traeChat([{ role: 'user', content: '只回复两个字：收到' }], { model: 'no-such-model-xyz', timeoutMs: 60_000 });
      console.log(`${Date.now() - t0}ms -> ${out}`);
    } catch (e) {
      console.log(`${Date.now() - t0}ms -> FAIL ${e.message}`);
    }
    console.log('dead now:', JSON.stringify([...deadModelsOf(region)]));
  } else if (mode === 'cred') {
    // 只读诊断：凭据从哪来、哪个 region、还剩多久
    const cred = loadCredentialSync(region);
    console.log(JSON.stringify({
      region,
      file: cred?.filePath,
      accountName: cred?.accountName,
      userId: cred?.userId,
      edition: cred?.edition,
      host: cred?.host,
      userRegion: cred?.userRegion,
      expiresAtMs: cred?.expiresAtMs,
      daysLeft: cred?.expiresAtMs ? ((cred.expiresAtMs - Date.now()) / 86400000).toFixed(1) : null,
      tokenLen: cred?.accessToken.length,
      hasRefresh: !!cred?.refreshToken,
      maxInputImageBytes: MAX_INPUT_IMAGE_BYTES,
      pluginLib: PLUGIN_LIB,
      dshNodeModules: DSH_NODE_MODULES,
    }, null, 2));
  }
}
