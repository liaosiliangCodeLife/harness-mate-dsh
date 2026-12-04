/**
 * HarnessMate —— 把 DSH 接入 HarnessMate 平台（本机 Agent 的手机/浏览器入口）
 *
 * 平台项目：https://github.com/liaosiliangCodeLife/harness-mate-plat
 * 参照对端实现：hermes 的 plugin/adapter.py（harness_mate 平台适配器）
 * 协议规范：hermes_channel_protocol.md v0.5.2
 *
 * 角色定位：本插件 = 网关上的一个「Agent 端」（与 Hermes 对等，不是 Peer）
 *
 *   手机 App (Peer)  ──{to, data:message}──▶  WS Gateway  ──▶  本插件
 *   手机 App (Peer)  ◀──{from, data:reply}──  WS Gateway  ◀──  本插件
 *
 * 网关硬性要求（协议 §9.1）：
 *   - 连接必须带 JWT：ws(s)://<host>:<port>/ws?token=<jwt>
 *   - JWT claims: { ws_session_id: <bot_id>, exp, iat }，HS256，密钥 = bot_key
 *   - bot_key 必须与网关 JWT_SECRET 一致，否则 401
 *   - 回复信封的 to 必须等于入站 from（用 from_device 会被判 target is offline）
 *   - 客户端 ping 间隔 50s；网关读超时 90s
 *
 * 本插件只做两件事 + 一条连接：
 *   1. 连网关（JWT 鉴权、重连、ping）
 *   2. 订阅 agent/assistant-stream → 按 reply 协议流式发出
 *   3. 拦截 approval/request → 推给 App，等用户同意/拒绝
 */

import { createHmac } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import * as nodeFs from 'node:fs';
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { basename, isAbsolute, join } from 'node:path';
// ★ 官方姿势（dsh-headless 同款）：Agent 的模型选择必须通过 installModelSelection
// 安装到 agent 作用域；它负责在 system-prompt/assemble 时注入 {{provider}}/{{model}}
// 变量（否则整轮 prompt 组装报 "prompt variable {{model}} has no value"），
// 并在 agent/request 时带上 provider/model。不加它会得到空回复。
import { installModelSelection } from '@deepseek-ai/dsh-agent';
import { buildApprovalMeta } from './approval.js';

export const name = 'harness-mate';

/** 字面量兜底：DSH 运行副本里 import.meta.url 旁常无 package.json；发版时请同步改这里 */
const PLUGIN_VERSION_FALLBACK = '0.2.12';

/** 插件版本：每帧 reply 上报；多路径读 package.json，首个成功即用 */
const PLUGIN_VERSION = (() => {
  const tryRead = (file) => {
    try {
      const v = String(JSON.parse(readFileSync(file, 'utf8')).version ?? '').trim();
      return v || '';
    } catch {
      return '';
    }
  };
  const candidates = [
    () => {
      try { return new URL('./package.json', import.meta.url); } catch { return null; }
    },
    () => join(process.cwd(), 'package.json'),
    () => join(process.cwd(), 'plugin', 'dsh', 'package.json'),
  ];
  for (const get of candidates) {
    let pathOrUrl;
    try { pathOrUrl = get(); } catch { continue; }
    if (!pathOrUrl) continue;
    // readFileSync 接受 URL 或 path
    const v = tryRead(pathOrUrl);
    if (v) return v;
  }
  return PLUGIN_VERSION_FALLBACK;
})();

// ⚠️ 刻意不声明 inject。
// 实测（探针 v3）：`agents` 服务在插件加载后约 500ms 才可用，
// 声明 inject 会让 apply() 一直等待而不执行（实测 apply 从未运行）。
// 因此改为「apply 先跑，服务就绪后再初始化」——见下方 waitForService。
// 若未来需要严格顺序，可加回 inject，但要先确认服务在本插件加载时已激活。

/**
 * 启动自证：把加载痕迹写到工作区文件。
 * 原因：DSH 不往磁盘写运行日志，在 GUI 外看不到插件日志，无法判断插件是否被加载。
 * 落盘位置在 apply() 时确定：CFG.traceFile ?? <workspace>/.harness-mate-trace.log（HOME 兜底）。
 * 模块加载 → apply 之间的日志先缓冲，写入点就绪后一并刷出（写失败时保留，最多 500 条）。
 */
let tracePath = null;
const traceBuffer = [];
function trace(msg) {
  traceBuffer.push(`${new Date().toISOString()} ${msg}\n`);
  if (tracePath === null) return;
  try {
    appendFileSync(tracePath, traceBuffer.join(''));
    traceBuffer.length = 0;
  } catch { /* 忽略；缓冲保留 */
    if (traceBuffer.length > 500) traceBuffer.splice(0, traceBuffer.length - 500);
  }
}

// 模块被 import 时就留痕 —— 能区分「bundle 没加载」和「插件 apply 没跑」
trace('module imported (bundle 已被加载)');

// ⚠️ 刻意不声明 Config。
// 实测教训：Config 必须是 z.object({...}) 或 Schema.object({...}) 这类真实 schema 校验器。
// 直接写普通对象字面量会让插件挂载失败 —— apply() 永远不被调用，且无任何报错，
// 表现为「模块已加载但插件不工作」，极难排查（本次就是这么卡住的）。
// 本插件所有配置项都有默认值，所以不声明 Config，改在 apply 内读参数并兜底。
// 将来若需 schema 校验：用 Schema.object（Cordis 自带）或从 zod 导入 z。

const TYPE_MESSAGE = 'message';
const TYPE_APPROVAL_RESULT = 'approval_result';
const TYPE_REPLY = 'reply';
const RECONNECT_MIN = 1000;
const RECONNECT_MAX = 30000;
const RECONNECT_STABLE_MS = 30000;   // 稳定存活超过此时长才重置 attempt（防互踢风暴）

// ── 文件传输（协议 §5.3 入站 / §6.3 出站）──
// 出站：本地文件先 POST 上传到网关 open-api（multipart: bot_id/bot_key/thread_id/file），
//       再把返回的可访问 url + file_name + media_type 作为 reply 发出，手机端即可下载/预览。
// 入站：消息可能带 url（协议字段）或文本里的文件链接（App 会把文件拼成 markdown 链接），
//       下载到本地后把路径告诉 agent（agent 用 read/read_image 等工具处理）。
const DEFAULT_UPLOAD_URL = 'https://harness.alltman.com/api/open-api/upload-file';
const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'svg']);
const DOC_EXT = new Set(['txt', 'markdown', 'md', 'pdf', 'html', 'htm', 'xlsx', 'xls', 'doc', 'docx', 'csv']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'oga', 'opus', 'amr', 'wma', 'aiff', 'mka']);
const VIDEO_EXT = new Set(['mp4', 'mov', 'm4v', 'avi', 'mkv', 'webm', 'flv', 'wmv', 'mpeg', 'mpg', 'ts', '3gp']);
const UPLOAD_ALLOWED_EXT = new Set([...IMAGE_EXT, ...DOC_EXT, ...AUDIO_EXT, ...VIDEO_EXT]);
const UPLOAD_MAX_PLAIN_BYTES = 16 * 1024 * 1024;      // 普通文件上限（协议）
const UPLOAD_MAX_MEDIA_BYTES = 1024 * 1024 * 1024;    // 音视频上限（协议）
const DOWNLOAD_MAX_BYTES = 200 * 1024 * 1024;
const DOWNLOAD_MAX_REDIRECTS = 5;
const MAX_FILES_PER_ROUND = 5;

/** 私网 / 保留 / 链路本地 / ULA 判定（字面量 IP 与 DNS 解析结果共用） */
export function isUnsafeResolvedAddress(addr) {
  const host = String(addr ?? '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return true;
  const ipVer = isIP(host);
  if (ipVer === 4) {
    const parts = host.split('.').map((n) => Number(n));
    const [a, b] = parts;
    return (
      a === 0 || a === 10 || a === 127
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127)   // CGNAT
      || a >= 224                             // 组播/保留
    );
  }
  if (ipVer === 6) {
    return (
      host === '::1' || host === '::'
      || host.startsWith('fc') || host.startsWith('fd')   // fc00::/7 ULA
      || host.startsWith('fe80:')                         // link-local
      || host.startsWith('::ffff:')                       // IPv4-mapped
    );
  }
  return false;
}

/** 入站 URL SSRF 护栏：仅 http(s)；拒绝 localhost / 私网 / 链路本地 / ULA / 非公网裸 IP */
export function assertSafeInboundUrl(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl ?? '')); } catch {
    throw new Error(`非法 URL：${String(rawUrl ?? '').slice(0, 80)}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`拒绝非 http(s) 协议：${u.protocol}`);
  }
  const host = String(u.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw new Error('URL 缺少主机名');
  if (host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0') {
    throw new Error(`拒绝本地主机：${host}`);
  }
  if (isIP(host) && isUnsafeResolvedAddress(host)) {
    throw new Error(`拒绝非公网地址：${host}`);
  }
  return u.href;
}

/** DNS 级 SSRF：lookup 全部地址，任一命中私网/保留即拒；解析失败也拒（兜住数字形式 IP） */
export async function assertSafeResolvedHost(host) {
  const h = String(host ?? '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!h) throw new Error('URL 缺少主机名');
  let results;
  try {
    results = await dnsLookup(h, { all: true });
  } catch (e) {
    throw new Error(`DNS 解析失败：${h}（${e?.code ?? e?.message ?? e}）`);
  }
  if (!Array.isArray(results) || results.length === 0) {
    throw new Error(`DNS 解析失败：${h}`);
  }
  for (const r of results) {
    const addr = String(r?.address ?? '');
    if (isUnsafeResolvedAddress(addr)) {
      throw new Error(`拒绝解析到非公网地址：${h} → ${addr}`);
    }
  }
}

export function apply(ctx, config) {
  const CFG = config ?? {};
  // 通用 JSON 解析兜底（上移到常量区，避免文件末尾定义/前文引用）
  const safeJson = (s) => { try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };
  // trace 落盘位置：显式配置优先，否则 workspace 下（与 state/inbox 同址；HOME 兜底）
  tracePath = CFG.traceFile ?? join(CFG.workspace ?? process.env.HOME ?? process.env.USERPROFILE ?? process.cwd(), '.harness-mate-trace.log');
  trace('PLUGIN_VERSION=' + JSON.stringify(PLUGIN_VERSION) + ' url=' + (import.meta.url || ''));
  // ⚠️ 教训(实测事故):cordis 的 LoggerService 的 info/warn 方法内部是 `this()[type](...)`,
  // 依赖 this 指向 logger 本身。写成 `(ctx.logger?.info ?? console.log)(...)` 把方法取出来
  // 裸调用会丢 this → 抛 "TypeError: this is not a function" → apply() 直接崩、插件不激活。
  // 正确写法:保持 `ctx.logger.info(...)` 方法调用形式。
  const log = (...a) => {
    trace('LOG ' + a.join(' '));
    if (ctx.logger?.info) { try { ctx.logger.info(...a); return; } catch (e) { trace('ctx.logger.info 调用失败: ' + (e?.message ?? e)); } }
    try { console.log('[HarnessMate]', ...a); } catch { /* 忽略 */ }
  };
  const warn = (...a) => {
    trace('WARN ' + a.join(' '));
    if (ctx.logger?.warn) { try { ctx.logger.warn(...a); return; } catch (e) { trace('ctx.logger.warn 调用失败: ' + (e?.message ?? e)); } }
    try { console.warn('[HarnessMate]', ...a); } catch { /* 忽略 */ }
  };

  trace(`apply() 已执行；配置: gatewayUrl=${CFG.gatewayUrl ?? '(缺)'} botId=${CFG.botId ?? '(缺)'} botKey=${CFG.botKey ? '(有)' : '(缺)'}`);

  // ───────────────────────── 状态 ─────────────────────────
  let ws = null;
  let attempt = 0;
  let pingTimer = null;
  let disposed = false;
  let connGen = 0;                   // 连接代际：旧 socket 回调一律忽略
  let connState = 'idle';            // idle | connecting | open
  let reconnectTimer = null;
  let openedAt = 0;                  // 本次 open 时刻；稳定存活后才重置 attempt
  // ⚠️ 教训(实测事故):agents 服务句柄必须缓存在闭包变量里,不能写 `ctx.agents = ...`。
  // cordis 的 context 代理禁止向 ctx 写别的 fiber 已注册的服务名,否则抛
  // "cannot set property \"agents\" in multiple fibers";若发生在异步回调里还会
  // 升级为 fatal load failure(整棵树加载失败)。ctx.get('agents') 随时可取,这里只是做单点缓存。
  let agentsService = null;

  // ★ 会话连续性(原设计"每条消息新建会话"会导致:连续消息没有上下文、聊天记录被切碎)。
  //   同一个「对话线程」(accountId:threadId) 复用同一个 DSH 会话:
  //   live(进程内活跃) → resume(持久化会话恢复,DSH 重启后上下文不丢) → create(首次) 三级回退。
  //   thread → sessionId 的映射持久化到磁盘,重启后仍能找到旧会话。
  const statePath = CFG.stateFile ?? join(CFG.workspace ?? '.', '.harness-mate-state.json');
  let bridgeState = { threads: {} };
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.threads && typeof parsed.threads === 'object') bridgeState = parsed;
  } catch { /* 首次运行或文件损坏 → 从空状态开始 */ }
  function saveState() {
    try { writeFileSync(statePath, JSON.stringify(bridgeState, null, 2)); }
    catch (e) { trace('saveState 失败: ' + (e?.message ?? e)); }
  }

  // 同一线程的消息串行处理:快速连发时避免同一 agent 上多轮并发把输出流搅乱
  const threadQueues = new Map();   // key → Promise
  function enqueueThreadTask(key, task) {
    const prev = threadQueues.get(key) ?? Promise.resolve();
    const next = prev.then(task, task).catch(() => {});
    threadQueues.set(key, next);
    // 队列跑空即删键，避免每个会话留一条永久 Promise 链（长跑内存泄漏）
    next.finally(() => {
      if (threadQueues.get(key) === next) threadQueues.delete(key);
    });
    return next;
  }

  /**
   * 取一个可用的 agent：优先复用进程内仍活跃的会话，其次恢复持久化的会话
   * （DSH 重启后聊天记录与上下文不丢），最后才新建。
   *
   * 创建/恢复的 setup 必须做两件事（对照 dsh-api-session-controller 的 composeAgent，GUI 同款）：
   *   ① installModelSelection —— 提供 {{model}} 变量与请求路由（否则整轮报错/空回复）；
   *   ② agentPresets.mount —— 给 agent 挂上预设（默认 standard）的插件组合。
   *      不挂预设的 agent 只有 1 个桌面工具（load_workspace_dependencies），
   *      没有 bash/read/write/web/read_image/present 等任何实用工具。
   * preset 选择记入 state，恢复会话时沿用同一个预设。
   */
  async function acquireAgent({ agents, key, cwd }) {
    const defaultModel = ctx.get?.('agentDefaultModel');
    const selection = defaultModel?.currentSelection?.();
    const agentOptions = CFG.agentOptions
      ?? (selection ? { provider: selection.provider, model: selection.model } : undefined);
    const presets = ctx.get?.('agentPresets');

    /** setup：模型选择 + 预设挂载（⚠️ 无返回值，工厂会调用返回值?.commit()） */
    const setupFor = (presetId) => async (agentCtx) => {
      if (selection) installModelSelection(agentCtx, { current: selection, assembled: void 0 });
      if (presets) {
        try { await presets.mount(agentCtx, presetId ?? undefined); }
        catch (e) { warn(`挂载 agent 预设失败（agent 将缺少工具）: ${e?.message ?? e}`); }
      }
    };
    const opts = agentOptions ? { agentOptions } : {};
    const sessionId = bridgeState.threads[key]?.sessionId;

    // 1) 会话在进程内仍然活跃（首选）
    if (sessionId && typeof agents.get === 'function') {
      try {
        const live = agents.get(sessionId);
        if (live && typeof live.followup === 'function') return { agent: live, sessionId, mode: 'live' };
      } catch (e) { trace('agents.get 查询失败: ' + (e?.message ?? e)); }
    }

    // 2) 恢复持久化会话（DSH 重启后继续接上旧会话）
    if (sessionId) {
      try {
        const resumed = await agents.resume({
          resumeSessionId: sessionId,
          ...opts,
          setup: setupFor(bridgeState.threads[key]?.presetId),
        });
        const agent = resumed?.agent ?? resumed;
        if (agent && typeof agent.followup === 'function') {
          log(`恢复会话 ${sessionId}（线程 ${key}）`);
          return { agent, sessionId, mode: 'resumed' };
        }
      } catch (e) {
        warn(`恢复会话 ${sessionId} 失败，将新建: ${e?.message ?? e}`);
      }
    }

    // 3) 新建会话
    let presetId;
    if (presets) {
      try { presetId = (await presets.resolve(CFG.presetId ?? undefined)).id; }
      catch (e) { warn(`解析 agent 预设失败: ${e?.message ?? e}`); }
    }
    const newId = `session-${cryptoRandomId()}`;
    const created = await agents.create({
      sessionId: newId,
      meta: { cwd, ...(presetId ? { agentPreset: presetId } : {}) },
      ...opts,
      setup: setupFor(presetId),
    });
    const agent = created?.agent ?? created;
    if (!agent || typeof agent.followup !== 'function') {
      throw new Error('agents.create 未返回可用的 agent（无 followup 方法）');
    }
    bridgeState.threads[key] = { sessionId: newId, presetId, updatedAt: Date.now() };
    saveState();
    log(`新建会话 ${newId}（线程 ${key}${presetId ? `, 预设 ${presetId}` : ''}）`);
    return { agent, sessionId: newId, mode: 'created' };
  }

  // ───────────────────────── 文件传输（入站下载 / 出站上传）─────────────────────────
  const fileExtOf = (name) => {
    const n = String(name || '').split(/[\\/]/).pop() ?? '';
    const i = n.lastIndexOf('.');
    return i > 0 ? n.slice(i + 1).toLowerCase() : '';
  };
  const mediaKindFor = (name) => {
    const ext = fileExtOf(name);
    if (IMAGE_EXT.has(ext)) return 'image';
    if (VIDEO_EXT.has(ext)) return 'video';
    if (AUDIO_EXT.has(ext)) return 'audio';
    return 'file';
  };
  const safeFileName = (name) => {
    let n = String(name || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f]/g, '').trim().slice(0, 120);
    if (process.platform === 'win32') n = n.replace(/[<>:"|?*]/g, '_');   // Windows 文件名非法字符
    return n || 'file.bin';
  };
  /** 下载/本地文件名的展示形态（去掉入站下载时加的时间戳前缀） */
  const cleanLocalName = (localPath) => safeFileName(basename(localPath).replace(/^\d{13}-/, ''));

  function inboxDir() {
    const dir = CFG.inboxDir ?? join(CFG.workspace ?? process.cwd(), '.harness-mate-inbox');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** 下载一个文件到收件目录，返回本地绝对路径（SSRF 校验 + 逐跳重定向 + 流式累计上限） */
  async function downloadToInbox(url, nameHint) {
    let current = assertSafeInboundUrl(url);
    let res = null;
    for (let hop = 0; hop <= DOWNLOAD_MAX_REDIRECTS; hop++) {
      current = assertSafeInboundUrl(current);
      await assertSafeResolvedHost(new URL(current).hostname);
      res = await fetch(current, {
        redirect: 'manual',
        signal: AbortSignal.timeout(120000),
      });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        if (hop === DOWNLOAD_MAX_REDIRECTS) throw new Error(`重定向超过 ${DOWNLOAD_MAX_REDIRECTS} 跳`);
        const loc = res.headers.get('location');
        if (!loc) throw new Error(`HTTP ${res.status} 重定向但无 Location`);
        current = assertSafeInboundUrl(new URL(loc, current).href);
        continue;
      }
      break;
    }
    if (!res?.ok) throw new Error(`HTTP ${res?.status ?? '?'}`);
    if (!res.body) throw new Error('响应无 body');

    const chunks = [];
    let total = 0;
    try {
      for await (const chunk of res.body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > DOWNLOAD_MAX_BYTES) {
          try { await res.body.cancel?.(); } catch { /* 忽略 */ }
          throw new Error(`文件过大（>${(DOWNLOAD_MAX_BYTES / 1048576).toFixed(0)}MB）`);
        }
        chunks.push(buf);
      }
    } catch (e) {
      if (String(e?.message ?? e).includes('文件过大')) throw e;
      throw e;
    }
    if (total === 0) throw new Error('文件内容为空');
    const fileBuf = Buffer.concat(chunks, total);

    let name = safeFileName(nameHint || '');
    if (name === 'file.bin') {
      try { name = safeFileName(decodeURIComponent(new URL(current).pathname.split('/').pop() || '')); } catch { /* 保持默认名 */ }
    }
    const local = join(inboxDir(), `${Date.now()}-${name}`);
    writeFileSync(local, fileBuf);
    trace(`已下载入站文件 → ${local}（${fileBuf.length} bytes）`);
    return local;
  }

  /** 消息文本里可能带文件链接（App 会把上传的文件拼成 markdown 链接），下载后把本地路径替换进去 */
  const MD_LINK_RE = /!?\[([^\]]*)\]\(\s*<?([^)\s<>]+)>?\s*\)/g;
  function isOurFileHost(url) {
    const pattern = CFG.fileHostPattern ?? 'myqcloud\\.com|alltman\\.com';
    try { return new RegExp(pattern, 'i').test(new URL(url).host); } catch { return false; }
  }
  function looksLikeImage(kind, nameOrPath) {
    if (String(kind ?? '').toLowerCase() === 'image') return true;
    return /\.(jpe?g|png|gif|webp|bmp|heic)$/i.test(String(nameOrPath ?? ''));
  }

  /**
   * 入站附件：下载到 inbox，正文末尾汇总一段本地路径说明。
   * @param {string} text
   * @param {null|object|object[]} inboundFiles 兼容 null / 单对象 / 数组
   */
  async function inlineInboundFiles(text, inboundFiles) {
    let out = text;
    const list = Array.isArray(inboundFiles)
      ? inboundFiles
      : (inboundFiles && typeof inboundFiles === 'object' ? [inboundFiles] : []);
    const jobs = [];
    for (const f of list) {
      const url = String(f?.url ?? '').trim();
      if (!url) continue;
      jobs.push({
        url,
        name: String(f?.name ?? '').trim(),
        kind: String(f?.kind ?? '').trim().toLowerCase(),
      });
    }
    for (const m of String(text ?? '').matchAll(MD_LINK_RE)) {
      const url = m[2];
      if (!/^https?:\/\//i.test(url)) continue;      // 只处理上传回来的文件链接
      if (!isOurFileHost(url)) continue;             // 普通网页链接不下载
      jobs.push({ url, name: m[1] || '', kind: '' });
    }
    if (!jobs.length) return out;

    const seen = new Set();
    const lines = [];   // 汇总行（成功 / 失败）
    let okCount = 0;
    for (const job of jobs) {
      if (seen.has(job.url)) continue;
      seen.add(job.url);
      const displayName = safeFileName(job.name) || job.url;
      try {
        const local = await downloadToInbox(job.url, job.name);
        // 文本里的链接 → 替换为本地路径（agent 可直接按路径读取）
        if (out.includes(job.url)) {
          out = out.split(`(${job.url})`).join(`(${local})`).split(`(<${job.url}>)`).join(`(${local})`);
        }
        const img = looksLikeImage(job.kind, local) || looksLikeImage(job.kind, job.name);
        lines.push(img
          ? `- ${local}（图片，可直接用 read_image / 读图工具打开）`
          : `- ${local}`);
        okCount += 1;
      } catch (e) {
        warn(`下载入站文件失败 ${job.url}: ${e?.message ?? e}`);
        lines.push(`- ${displayName}（下载失败：${e?.message ?? e}）`);
      }
    }
    // 全部失败或无成功项：不加尾巴；有成功则一段汇总（含失败行）
    if (okCount > 0 && lines.length) {
      out += `\n\n（用户通过手机发来了 ${lines.length} 个文件，已下载到：\n${lines.join('\n')}）`;
    }
    return out;
  }

  /** 上传本地文件到网关 open-api（免授权接口，协议 §6.3），返回可访问 url */
  async function uploadToGateway(filePath, threadId) {
    const tid = String(threadId ?? '').trim();
    if (!tid) throw new Error('thread_id 不能为空');
    const name = cleanLocalName(filePath);
    const ext = fileExtOf(name);
    if (!UPLOAD_ALLOWED_EXT.has(ext)) throw new Error(`扩展名 .${ext || '(无)'} 不在网关允许列表`);
    const st = statSync(filePath);
    if (!st?.size) throw new Error('文件为空');
    const limit = (AUDIO_EXT.has(ext) || VIDEO_EXT.has(ext)) ? UPLOAD_MAX_MEDIA_BYTES : UPLOAD_MAX_PLAIN_BYTES;
    if (st.size > limit) throw new Error(`超过大小上限（${(st.size / 1048576).toFixed(1)}MB）`);
    // Node 19.7+/18.19+：优先 openAsBlob 走文件句柄，避免整文件读进内存；旧环境回退 readFileSync
    let fileBlob;
    if (typeof nodeFs.openAsBlob === 'function') {
      fileBlob = await nodeFs.openAsBlob(filePath);
    } else {
      fileBlob = new Blob([readFileSync(filePath)]);
    }
    const form = new FormData();
    form.append('bot_id', String(CFG.botId ?? ''));
    form.append('bot_key', String(CFG.botKey ?? ''));
    form.append('thread_id', tid);                      // 平台用 Conversation.thread_id 定位会话（必填）
    form.append('file', fileBlob, name);
    const res = await fetch(CFG.uploadUrl ?? DEFAULT_UPLOAD_URL, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(180000),
    });
    const raw = await res.text();
    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw new Error(`上传接口返回非 JSON：${raw.slice(0, 120)}`); }
    if (String(parsed?.code) !== 'success') throw new Error(parsed?.message || '上传失败');
    const url = parsed?.data?.url;
    if (!url) throw new Error('上传成功但未返回 url');
    return url;
  }

  /** ws_session_id(peer) → 该 peer 最近的业务身份，用于回信路由（§7.1） */
  const replyTargets = new Map();   // `${accountId}:${threadId}` → peerSession
  // P3：房间上下文（入站帧带 room_id 时记录，出站回包原样带回，平台据此把回复落回房间）
  const roomCtx = new Map();        // `${peer}:${threadId}` → { roomId, replyTo }
  const peerByDevice = new Map();   // from_device → peerSession
  let lastPeer = '';

  /** 去重（§9.2：重复 msg_id 忽略） */
  const seen = new Set();

  /** agent → 当前这一轮的回复上下文 */
  const ownedAgents = new Map();    // agent → { peerSession, accountId, threadId, messageId, mux }
  /** approvalId → resolver */
  const approvals = new Map();

  /** 活跃轮次：有登记才发心跳；空闲时一条帧都不发 */
  const activeRounds = new Map();   // `${accountId}:${threadId}` → { peer, threadId, accountId }
  setInterval(() => {
    for (const round of activeRounds.values()) {
      try {
        sendReply(round.peer, round.threadId, {
          text: '',
          status: 'running',
          heartbeat: true,
          done: false,
        }, round.accountId);
      } catch { /* 心跳失败不影响主流程 */ }
    }
  }, 30000);

  /**
   * 解析上传所需的 thread_id（对齐 Hermes 0.6.2 出站兜底）：
   *   入参 threadId → ownedAgents 同 peer 的 threadId → replyTargets 反查。
   */
  function resolveThreadId(peer, threadId) {
    const direct = String(threadId ?? '').trim();
    if (direct) return direct;
    for (const value of ownedAgents.values()) {
      if (value?.peerSession === peer) {
        const tid = String(value.threadId ?? '').trim();
        if (tid) return tid;
      }
    }
    for (const [key, value] of replyTargets.entries()) {
      if (value !== peer) continue;
      const i = key.indexOf(':');
      if (i < 0) continue;
      const tid = key.slice(i + 1).trim();
      if (tid) return tid;
    }
    return '';
  }

  /**
   * 每轮结束后把本轮的交付文件发给手机：
   *   ① session 事件里的 deliverables/presented（present 工具显式声明的交付物，主通道）；
   *   ② 回复文本里指向本地文件的 markdown 链接（兜底，仅收录本轮新写入/修改的文件）；
   *   ③ 正文里的裸绝对路径（Windows `C:\...` 等，受白名单 + mtime + 扩展名 + 单轮上限约束）。
   */
  async function deliverRoundFiles({ agent, peer, threadId, accountId, startSeq, roundStartMs, roundText }) {
    try {
      const cwd = agent.session?.header?.cwd ?? CFG.workspace ?? process.cwd();
      const found = new Map();   // absPath → { description, explicit }
      const inbox = inboxDir();
      const workspaceRoot = String(CFG.workspace ?? cwd ?? '').trim();
      const norm = (p) => String(p ?? '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
      const under = (abs, root) => {
        const a = norm(abs); const r = norm(root);
        return !!r && (a === r || a.startsWith(r + '\\'));
      };
      // 白名单 = workspace ∪ inbox（inbox 里是用户发来的，允许出现在正文，但不回传）
      const pathAllowed = (abs) => under(abs, workspaceRoot) || under(abs, inbox);
      const pathBlocked = (abs) => under(abs, inbox);
      const addFile = (p, description, explicit) => {
        if (!p || typeof p !== 'string' || !p.trim()) return;
        const abs = isAbsolute(p) ? p : join(cwd, p);
        if (!pathAllowed(abs) || pathBlocked(abs)) return;   // 越界 / 入站附件不回传
        const prev = found.get(abs);
        if (!prev) { found.set(abs, { description: description || '', explicit }); return; }
        if (explicit && !prev.explicit) found.set(abs, { description: description || prev.description || '', explicit: true });
      };

      // ① present 事件（本轮新增）
      try {
        const events = agent.session?.snapshotEvents?.(startSeq) ?? [];
        for (const ev of events) {
          if (ev?.type !== 'deliverables/presented') continue;
          for (const f of ev.data?.files ?? []) addFile(f?.path, f?.description, true);
        }
      } catch (e) { trace('读取 session 事件失败: ' + (e?.message ?? e)); }

      // ② 文本里的本地文件链接
      if (roundText) {
        for (const m of roundText.matchAll(MD_LINK_RE)) {
          const target = m[2];
          if (/^https?:\/\//i.test(target)) continue;
          let t = target;
          try { t = decodeURIComponent(target); } catch { /* 保留原样 */ }
          t = t.replace(/^<|>$/g, '').replace(/#L\d+(-L\d+)?$/, '').replace(/:\d+(-\d+)?$/, '');
          if (!/\.[a-z0-9]{1,8}$/i.test(t)) continue;
          addFile(t, m[1] || '', false);
        }
      }

      // ③ 正文里的裸绝对路径（Windows `C:\...` / `D:/...`，含中文与空格边界处理）
      //    闸门：白名单在 addFile 内统一判；mtime 由下面的 !explicit 分支判；扩展名这里先筛一遍
      if (roundText) {
        const RAW_ABS_RE = /[A-Za-z]:[\\/][^\s"'`<>|*?，。；：、“”‘’（）【】]+/g;
        for (const m of roundText.matchAll(RAW_ABS_RE)) {
          const raw = String(m[0] ?? '').trim().replace(/[.,;:)\]}]+$/, '');
          if (!raw) continue;
          if (!/\.[a-z0-9]{1,8}$/i.test(raw)) continue;            // 必须像文件名（带扩展名）
          const ext = raw.split('.').pop().toLowerCase();
          if (!UPLOAD_ALLOWED_EXT.has(ext)) continue;              // 只收可上传类型
          addFile(raw, '', false);
        }
      }

      if (!found.size) return;
      let sent = 0;
      for (const [abs, meta] of found) {
        if (sent >= MAX_FILES_PER_ROUND) { trace(`本轮文件超过 ${MAX_FILES_PER_ROUND} 个，其余跳过`); break; }
        try {
          const st = statSync(abs, { throwIfNoEntry: false });
          if (!st?.isFile()) continue;
          if (!meta.explicit && st.mtimeMs < roundStartMs - 1000) continue;   // 兜底通道只发本轮新文件
          const tid = resolveThreadId(peer, threadId);
          if (!tid) { warn(`发送文件失败 ${abs}: 拿不到 thread_id`); continue; }
          const url = await uploadToGateway(abs, tid);
          const name = cleanLocalName(abs);
          const mediaKind = mediaKindFor(name);
          sendReply(peer, threadId, {
            text: meta.description || '',
            message_id: cryptoRandomId(),
            url,
            file_name: name,
            media_type: mediaKind,
            files: [
              {
                url,
                name,
                media_kind: mediaKind,
                is_image: mediaKind === 'image',
              },
            ],
            delta: true,
            done: true,
          }, accountId);
          sent++;
          log(`已发送文件到手机：${name}`);
          trace(`出站文件 ${abs} → ${url}`);
        } catch (e) {
          warn(`发送文件失败 ${abs}: ${e?.message ?? e}`);
        }
      }
    } catch (e) {
      trace('deliverRoundFiles 异常: ' + (e?.message ?? e));
    }
  }

  /**
   * 等待用户回答的 agent 提问（ask_user_question）：
   *   threadKey → { callId, questions, finish(answers), cancel(reason), timer }
   * 提问到达时（waterfall 拦截）推送手机；用户在等待期内回复即作为答案注入；
   * 超时后抛 ASK_TIMED_OUT 形态错误 → 工具返回 pending，agent 继续（官方语义：
   * "the user can still answer"，后续普通消息 agent 会自行按上下文理解）。
   */
  const openQuestions = new Map();

  // ───────────────────────── JWT（§3.3）─────────────────────────
  function buildToken() {
    const now = Math.floor(Date.now() / 1000);
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const head = b64({ alg: 'HS256', typ: 'JWT' });
    const body = b64({ ws_session_id: CFG.botId, iat: now, exp: now + 86400 * 30 });
    const sig = createHmac('sha256', CFG.botKey).update(`${head}.${body}`).digest('base64url');
    return `${head}.${body}.${sig}`;
  }

  // ───────────────────────── 发送 ─────────────────────────
  function sendEnvelope(to, data) {
    if (!ws || ws.readyState !== 1) { warn('网关未连接，丢弃:', data?.type); return false; }
    ws.send(JSON.stringify({ to, data }));   // 信封只有 to + data（§4.1）
    return true;
  }

  /** 发 reply（§6）；accountId 优先用入站真实账号，缺省回落到配置 */
  function sendReply(peer, threadId, payload, accountId) {
    const envelope = {
      type: TYPE_REPLY,
      account_id: accountId || CFG.accountId,
      thread_id: threadId ?? '',
      bot_id: CFG.botId ?? '',          // 平台据此在房间里定位是哪个 agent 回的话
      data: {
        ...payload,
        plugin_version: PLUGIN_VERSION,
        hermes_version: payload?.hermes_version ?? '',
      },
    };
    // P3：房间消息的回包必须带回 room_id + 原 message_id，平台才能把回复归到房间
    const room = roomCtx.get(`${peer}:${threadId ?? ''}`);
    if (room?.roomId) {
      envelope.room_id = room.roomId;
      envelope.reply_to = room.replyTo ?? '';
      if (envelope.data && typeof envelope.data === 'object') {
        envelope.data.room_id = room.roomId;
        envelope.data.reply_to = room.replyTo ?? '';
      }
    }
    return sendEnvelope(peer, envelope);
  }

  const cryptoRandomId = () => globalThis.crypto?.randomUUID?.()
    ?? `m-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  // ───────────────────────── 工具步骤分桶（对标 Hermes）─────────────────────────
  // 桶键：thread|turn，禁止全局单例累积（多会话并发会串步）
  const stepBuckets = new Map();   // `${threadId}|${turnId}` → [step...]
  const MAX_STEPS = 30;

  function recordStep(threadId, turnId, step) {
    const key = `${threadId ?? ''}|${turnId ?? ''}`;
    const arr = stepBuckets.get(key) ?? [];
    arr.push({
      id: step.id || cryptoRandomId(),
      event: 'agent_action',
      thought: '',
      tool: step.tool || 'tool',
      tool_input: String(step.input ?? '').slice(0, 500),
      observation: String(step.observation ?? '').slice(0, 300),
      latency: Math.round((step.latency ?? 0) * 100) / 100,
      created_at: Math.floor(Date.now() / 1000),
    });
    while (arr.length > MAX_STEPS) arr.shift();
    stepBuckets.set(key, arr);
    return arr;
  }

  function snapshotSteps(threadId, turnId) {
    return [...(stepBuckets.get(`${threadId ?? ''}|${turnId ?? ''}`) ?? [])];
  }

  function drainSteps(threadId, turnId) {
    const key = `${threadId ?? ''}|${turnId ?? ''}`;
    const arr = stepBuckets.get(key) ?? [];
    stepBuckets.delete(key);
    return arr;
  }

  /** 按 callId 回填 observation / latency；找不到返回 false */
  function patchStep(threadId, turnId, callId, patch) {
    const arr = stepBuckets.get(`${threadId ?? ''}|${turnId ?? ''}`);
    if (!arr) return false;
    const s = arr.find((x) => x.id === callId);
    if (!s) return false;
    if (patch.observation != null) s.observation = String(patch.observation).slice(0, 300);
    if (patch.latency != null) s.latency = Math.round(Number(patch.latency) * 100) / 100;
    return true;
  }

  /** 每步进度帧：空正文 + 全量 tool_events/agent_thoughts，done=false */
  function pushProgress(peer, threadId, accountId, messageId, turnId) {
    const snap = snapshotSteps(threadId, turnId);
    if (!snap.length) return;
    sendReply(peer, threadId, {
      text: '',
      message_id: messageId,
      status: 'thinking',
      tool_events: snap,
      agent_thoughts: snap,
      done: false,
    }, accountId);
  }

  function stopToolPoll(round) {
    if (round?.toolPoll) {
      clearInterval(round.toolPoll);
      round.toolPoll = null;
    }
  }

  /**
   * 1500ms 轮询 session.snapshotEvents：用 tool/result 回填 observation+latency。
   * 不用订阅 session/event（插件根 ctx 不保证收得到）。
   */
  function ensureToolPoll(round) {
    if (!round || round.toolPoll || round.progressDone) return;
    round.toolPoll = setInterval(() => {
      if (round.progressDone) {
        stopToolPoll(round);
        return;
      }
      try {
        const events = round.agent?.session?.snapshotEvents?.(round.startSeq) ?? [];
        const callTimes = new Map(round.toolCallAt ?? []);
        for (const ev of events) {
          if (ev?.type !== 'tool/call') continue;
          const id = ev.data?.callId;
          if (id && ev.time != null) callTimes.set(id, Number(ev.time));
        }
        let updated = false;
        for (const ev of events) {
          if (ev?.type !== 'tool/result') continue;
          const msg = ev.data?.message;
          const callId = msg?.toolCallId ?? msg?.source?.callId;
          if (!callId || round.toolFilled?.has(callId)) continue;
          let obs = '';
          const content = msg?.content;
          if (Array.isArray(content)) obs = content.map((c) => c?.text ?? '').join('');
          else if (typeof content === 'string') obs = content;
          if (msg?.isError) obs = `[error] ${obs}`;
          const callTime = callTimes.get(callId) ?? round.toolCallAt?.get(callId) ?? 0;
          const resultTime = Number(ev.time) || Date.now();
          const latency = callTime ? resultTime - callTime : 0;
          if (patchStep(round.threadId, round.messageId, callId, { observation: obs, latency })) {
            round.toolFilled.add(callId);
            updated = true;
          }
        }
        if (updated) {
          pushProgress(
            round.peerSession,
            round.threadId,
            round.accountId,
            round.messageId,
            round.messageId,
          );
        }
      } catch (e) {
        trace('toolPoll 失败: ' + (e?.message ?? e));
      }
    }, 1500);
  }

  // ───────────────────────── 流式分片 ─────────────────────────
  /**
   * 协议 §6.5：非 done 帧只发新增后缀（delta:true）；done / 群聊发全量。
   * finish(extra) 可把 tool_events / reasoning 等合并进最终帧。
   */
  function makeStream(peer, threadId, messageId, accountId) {
    let acc = '';
    let sent = '';                 // 已发送出去的正文基线
    let timer = null;
    let finished = false;
    // 群聊：正文一律发全量、不带 delta（与 Hermes 一致，避免多端累加不一致）
    const isRoom = () => !!roomCtx.get(`${peer}:${threadId}`)?.roomId;

    const flush = (final = false, extra = {}) => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (finished) return;
      if (!acc && !final) return;

      const limit = CFG.maxReplyChars ?? 40960;
      const suffix = '…（已截断）';
      const truncated = acc.length > limit;
      // 先扣后缀长度，避免 full+suffix 顶破平台 40960 整条被拒
      const body = acc.slice(0, Math.max(0, truncated ? limit - suffix.length : limit));
      let text = '';
      let delta = false;

      if (final || isRoom()) {
        // done 帧 / 群聊：发全量（截断时 body+suffix ≤ limit）
        text = final && truncated ? body + suffix : body;
        sent = body;
      } else if (body.startsWith(sent)) {
        // 正常流式：只发新增后缀
        text = body.slice(sent.length);
        sent = body;
        delta = true;
      } else {
        // 内容被重写/回退：发全量重置基线
        text = body;
        sent = body;
      }

      if (!text && !final) return;
      sendReply(peer, threadId, {
        text,
        message_id: messageId,
        ...(delta ? { delta: true } : {}),
        ...(final ? { done: true, ...extra } : {}),
      }, accountId);
      if (final) finished = true;
    };

    return {
      push(t) {
        if (finished) return;
        acc += t;
        if (acc.length >= (CFG.flushChars ?? 1200)) return flush(false);
        if (!timer) timer = setTimeout(() => flush(false), CFG.flushIntervalMs ?? 700);
      },
      /** 立即冲刷当前累积文本（非最终帧） */
      flush() { flush(false); },
      /** 发送最终帧 done=true；extra 合并进 payload（tool_events / reasoning） */
      finish(extra = {}) { flush(true, extra); },
      /** 本轮累计的完整文本（出站文件解析用） */
      getText: () => acc,
    };
  }

  const typingLast = new Map();   // `${peer}:${threadId}` → ts
  function sendTyping(peer, threadId, accountId) {
    const key = `${peer}:${threadId}`;
    const now = Date.now();
    if (now - (typingLast.get(key) ?? 0) < (CFG.typingThrottleMs ?? 8000)) return;
    typingLast.set(key, now);
    sendReply(peer, threadId, { status: 'thinking', text: '思考中...' }, accountId);
  }

  // ───────────────────────── 访问控制（§3.1）─────────────────────────
  function peerAllowed(peer) {
    if (CFG.dmPolicy === 'disabled') return false;
    if (CFG.dmPolicy === 'open') return true;
    const list = (CFG.allowFrom ?? []).map((s) => String(s).toLowerCase());
    if (!list.length) return CFG.dmPolicy !== 'allowlist';
    return list.includes('*') || list.includes(String(peer).toLowerCase());
  }

  // ───────────────────────── 回复路由（§7）─────────────────────────
  function resolveTarget(accountId, threadId) {
    return (
      replyTargets.get(`${accountId}:${threadId}`)
      ?? [...replyTargets.entries()].find(([k]) => k.startsWith(`${accountId}:`))?.[1]
      ?? lastPeer
      ?? ''
    );
  }

  // ───────────────────────── ① 订阅输出 ─────────────────────────
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    const round = ownedAgents.get(agent);
    if (!round) return;                                  // 不是本插件发起的会话 → 放行

    if (frame.type === 'start' || frame.type === 'end') { round.stream?.flush?.(); return; }

    const chunk = frame.chunk;
    if (!chunk) return;
    switch (chunk.type) {
      case 'text-delta':                                 // ★ 正文
        round.stream.push(chunk.text ?? '');
        return;
      case 'reasoning-delta':                            // 推理：累积到 round.reasoning，done 帧带出；不得进正文
        if (CFG.forwardReasoning) {
          round.reasoning = (round.reasoning || '') + (chunk.text ?? '');
        }
        return;
      case 'block-start':
        return;
      case 'block-end': {
        // tool-call 完整入参在 block-end.block；立刻记 step，再靠 snapshotEvents 回填结果
        const block = chunk.block;
        if (block?.type === 'tool-call' || chunk.blockType === 'tool-call') {
          const callId = block?.id || chunk.id || cryptoRandomId();
          const toolName = block?.name || 'tool';
          const args = block?.arguments ?? '';
          recordStep(round.threadId, round.messageId, {
            id: callId,
            tool: toolName,
            input: args,
            observation: '',
            latency: 0,
          });
          if (!round.toolCallAt) round.toolCallAt = new Map();
          if (!round.toolFilled) round.toolFilled = new Set();
          round.toolCallAt.set(callId, Date.now());
          ensureToolPoll(round);
          pushProgress(
            round.peerSession,
            round.threadId,
            round.accountId,
            round.messageId,
            round.messageId,
          );
        }
        return;
      }
      case 'tool-call-delta':
        // 入参分片仅作降级参考；正式步骤以 block-end 为准（见 Step 1 探测结论）
        return;
      case 'usage':
      case 'finish':
        return;
      default:
        return;                                          // 闭集合兜底
    }
  });

  // ───────────────────────── ② 拦截提问（ask_user_question → 手机）─────────────────────────
  //
  // dsh-tool-ask-user 的工具实现：agent 调 ask_user_question → 走 scope-filtered waterfall
  // "user-questions/request"（default 120 秒前台等待；无 UI 认领时本应永久挂起或等超时）。
  // 桌面 GUI 的转发器（dsh-api-remotes）注册在树加载期，且"有 Client 认领但无人操作"时会
  // 一直挂着——所以这里用 { prepend: true } 抢先接住：只要是本插件发起的会话，
  // 就由插件接管：推送手机 → 等用户回答 → resolve；超时 → 抛 ASK_TIMED_OUT → agent 转 pending 继续。
  // （代价：该问题不再出现在桌面 GUI 的问题卡片里——手机是主交互面，接受。）
  //
  // 返回值契约：resolve({ answers: [{ id, selected: [...], custom? }] })（见工具内 answerResult）。
  /** 把一批问题渲染成给手机看的文本 */
  function formatQuestionsForUser(questions) {
    const lines = ['❓ Agent 想请你确认（直接回复本条消息即可作答）：'];
    questions.forEach((q, qi) => {
      if (q.header) lines.push('', questions.length > 1 ? `【问题 ${qi + 1}/${questions.length}・${q.header}】` : `【${q.header}】`);
      else if (questions.length > 1) lines.push('', `【问题 ${qi + 1}/${questions.length}】`);
      else lines.push('');
      lines.push(q.question);
      for (const [oi, opt] of (q.options ?? []).entries()) {
        lines.push(`${oi + 1}. ${opt.label}${opt.description ? ` —— ${opt.description}` : ''}`);
      }
    });
    if (questions.length > 1) lines.push('', '（多个问题请按顺序分行回复，一行一个答案）');
    else if ((questions[0]?.options ?? []).length) lines.push('', '（回复选项序号，或直接输入你的回答）');
    return lines.join('\n');
  }
  /** 单个问题：文本 → { selected, custom }（数字序号/选项名 → 选中；其余 → 自定义回答） */
  function parseOneAnswer(question, text) {
    const t = String(text ?? '').trim();
    const options = question.options ?? [];
    const m = t.match(/^\d+$/);
    if (m && options.length) {
      const idx = Number(t) - 1;
      if (idx >= 0 && idx < options.length) return { selected: [options[idx].label] };
    }
    const norm = (s) => String(s ?? '').replace(/\s+/g, '').toLowerCase();
    const hit = options.find((o) => norm(o.label) === norm(t));
    if (hit) return { selected: [hit.label] };
    return { selected: [], custom: t };
  }
  /** 整段文本 → 答案批次（多问题按行对应；行数不匹配时缺的行按跳过处理） */
  function parseAnswerBatch(questions, text) {
    if (questions.length === 1) {
      return { answers: [{ id: questions[0].id, ...parseOneAnswer(questions[0], text) }] };
    }
    const lines = String(text ?? '').split(/\n+/).map((s) => s.trim()).filter((s) => s.length > 0);
    return { answers: questions.map((q, i) => ({ id: q.id, ...parseOneAnswer(q, lines[i] ?? '') })) };
  }
  ctx.on('user-questions/request', (request, next) => {
    const agent = request?.agent;
    const round = agent ? ownedAgents.get(agent) : undefined;
    if (!round) return next();                          // 不是本插件的会话 → 交给下游（桌面 GUI 等）
    const key = `${round.accountId}:${round.threadId}`;
    if (openQuestions.has(key)) { trace('同一会话已有等待中的问题，放行给下游'); return next(); }

    const questions = request.questions ?? [];
    const callId = request.wait?.callId ?? request.callId ?? null;
    const text = formatQuestionsForUser(questions);
    log(`收到 agent 提问（${questions.length} 个问题），推送到手机等待回答…`);
    trace('提问推送: ' + JSON.stringify(questions).slice(0, 400));
    sendReply(round.peerSession, round.threadId, {
      text,
      message_id: cryptoRandomId(),
      // 自定义载荷：手机 App 认识时可渲染成问题卡片，不认识则忽略（文本里已有全部信息）
      question: { call_id: callId, questions },
      delta: true,
      done: true,
    }, round.accountId);

    return new Promise((resolve, reject) => {
      // 官方 TimedQuestionWait 的 deadline 只在「没有 Client 认领」时才生效；
      // 本插件用 { prepend: true } 认领后，官方定时器不会再跑，必须自建兜底，
      // 否则用户不答会永久挂起。finish / abort / 超时 三路都要清定时器。
      const signal = request.signal;
      const questionTimeoutMs = Number(CFG.questionTimeoutMs ?? 120000) || 120000;
      let settled = false;
      let timer = null;
      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        signal?.removeEventListener('abort', onAbort);
        openQuestions.delete(key);
      };
      const settleReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const onAbort = () => {
        warn(`提问等待被中断（${signal?.reason?.code ?? signal?.reason?.name ?? 'abort'}），透传官方机制`);
        settleReject(signal?.reason);                // 官方取消原因，原样透传
      };
      timer = setTimeout(() => {
        warn(`提问等待超时（${questionTimeoutMs}ms），按 ASK_TIMED_OUT 拒绝`);
        const err = Object.assign(new Error('ASK_TIMED_OUT'), {
          code: 'ASK_TIMED_OUT',
          name: 'UserQuestionError',
        });
        settleReject(err);
      }, questionTimeoutMs);
      openQuestions.set(key, {
        callId,
        questions,
        timer,
        finish(batch) {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(batch);                            // batch 已是 { answers: [...] }（answerResult 直接取 .answers）
        },
        dispose() {
          const err = Object.assign(new Error('ASK_DISPOSED'), {
            code: 'ASK_DISPOSED',
            name: 'UserQuestionError',
          });
          settleReject(err);
        },
      });
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }, { prepend: true });

  // ───────────────────────── ③ 拦截审批 ─────────────────────────
  ctx.on('approval/request', (request, next) => {
    const agent = request?.agent;
    const round = agent ? ownedAgents.get(agent) : undefined;
    // 诊断留痕：先打真实字段名（DSH 各版本不一致，别猜）；GUI 应答者若排前会先吃掉，必须 prepend
    const requestKeys = request && typeof request === 'object' ? Object.keys(request) : [];
    trace(
      `approval/request 触发: hasAgent=${Boolean(agent)} matched=${Boolean(round)}`
      + ` keys=[${requestKeys.join(',')}]`
      + ` title=${request?.title ?? request?.toolName ?? ''}`,
    );
    if (!round) return next();                           // 非本插件会话 → 交给下游（GUI 弹窗）

    const approvalId = `a-${cryptoRandomId().slice(0, 12)}`;
    // DSH approval/request 不带 args；用 callId 从本轮 session 事件取真实 tool/call.arguments
    let realArgs = null;
    try {
      const events = agent?.session?.snapshotEvents?.(round.startSeq) ?? [];
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i];
        if (ev?.type !== 'tool/call') continue;
        if (String(ev.data?.callId ?? '') !== String(request.callId ?? '')) continue;
        const raw = ev.data?.arguments;
        if (typeof raw === 'string' && raw.trim()) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) realArgs = parsed;
          } catch { /* 解析失败退回 null，走 reason 兜底 */ }
        }
        break;
      }
    } catch (e) {
      trace('审批入参读取失败: ' + (e?.message ?? e));
    }
    // 平台侧要靠 action / risk_level / payload / payload_digest 落库、路由与防篡改校验
    const meta = buildApprovalMeta(request, realArgs);
    const title = meta.title || request.title || request.reason || request.toolName || request.callId || '需要授权的操作';
    log(`审批 ${approvalId}: action=${meta.action} risk=${meta.risk_level} digest=${meta.payload_digest} title=${title}`);

    // 用 reply 协议推给 App（status 之外的自定义载荷，客户端可识别 approval 字段）
    // 只带 approval：不带 text / message_id，避免覆盖同一条主回复气泡
    sendReply(round.peerSession, round.threadId, {
      approval: {
        approval_id: approvalId,
        title,
        action: meta.action,
        risk_level: meta.risk_level,
        payload: meta.payload,             // 平台 preview 看 command/cwd
        payload_digest: meta.payload_digest,
        options: [
          { option_id: 'allow-once', kind: 'allow_once', name: '允许一次' },
          { option_id: 'reject-once', kind: 'reject_once', name: '拒绝' },
        ],
        expires_in_ms: CFG.approvalTimeoutMs ?? 300000,
      },
    }, round.accountId);

    return new Promise((resolve) => {
      let settled = false;
      const timeoutMs = CFG.approvalTimeoutMs ?? 300000;

      const finish = (decision) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        approvals.delete(approvalId);
        log(`审批 ${approvalId} → ${decision}`);
        resolve(decision);
      };

      const timer = setTimeout(() => {
        warn(`审批 ${approvalId} 超时 → 拒绝`);
        finish('rejected');
      }, timeoutMs);

      // 平台点「允许/拒绝」后经 WS 下发 approval_result 帧（handleApprovalResult）resolve；
      // GUI 等其它通道也写这个 Map，谁先到用谁。插件只需要 bot_id + bot_key。
      approvals.set(approvalId, (decision) => {
        finish(decision === 'approve' ? 'allowed-once' : 'rejected');
      });
    });
  }, { prepend: true });   // 必须排在 DSH GUI 应答者之前，否则请求会被 GUI 先吃掉

  // ───────────────────────── ③ 连网关 ─────────────────────────
  function clearReconnectTimer() {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  }

  /** 丢弃当前 socket：清回调、terminate/close，避免旧代际继续触发重连 */
  function dropSocket(reason) {
    const old = ws;
    ws = null;
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    connState = 'idle';
    if (!old) return;
    try {
      old.onopen = null;
      old.onmessage = null;
      old.onclose = null;
      old.onerror = null;
      try { old.terminate?.(); } catch { /* 忽略 */ }
      if (old.readyState !== 3) { try { old.close(); } catch { /* 忽略 */ } }
    } catch { /* 忽略 */ }
    trace(`旧连接已丢弃: ${reason}`);
  }

  /** 指数退避重连；仅「稳定存活」过才重置 attempt，避免互踢 0.5s 风暴 */
  function scheduleReconnect(ev) {
    if (disposed) return;
    clearReconnectTimer();
    if (openedAt && Date.now() - openedAt > RECONNECT_STABLE_MS) attempt = 0;
    const delay = Math.min(RECONNECT_MAX, RECONNECT_MIN * 2 ** attempt) * (0.5 + Math.random() / 2);
    attempt++;
    warn(`网关断开 code=${ev?.code ?? ''}，${Math.round(delay)}ms 后重连`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function connect() {
    if (disposed) return;
    if (connState !== 'idle') {
      trace('connect 被忽略，当前状态=' + connState);
      return;
    }
    clearReconnectTimer();
    dropSocket('新建连接前');
    const gen = ++connGen;
    connState = 'connecting';
    openedAt = 0;

    const url = `${CFG.gatewayUrl}${CFG.gatewayUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(buildToken())}`;
    log('连接网关', CFG.gatewayUrl.replace(/\/\/[^@]*@/, '//'));

    trace(`WebSocket 构造前: typeof WebSocket=${typeof WebSocket}`);
    try {
      ws = new WebSocket(url);
    } catch (e) {
      trace('WebSocket 构造抛错: ' + e?.message);
      warn('WebSocket 构造失败:', e?.message);
      connState = 'idle';
      scheduleReconnect({});
      return;
    }
    const socket = ws;
    trace(`WebSocket 已构造: readyState=${socket.readyState} (0=CONNECTING,1=OPEN)`);

    // 状态轮询：若一直停在 CONNECTING，说明握手没完成（网络/代理/证书）
    let polls = 0;
    const poll = setInterval(() => {
      if (gen !== connGen || socket !== ws) { clearInterval(poll); return; }
      polls++;
      if (socket.readyState !== 0) { clearInterval(poll); return; }
      trace(`握手仍挂起 ${polls * 2}s (readyState=0)`);
      if (polls >= 15) {
        clearInterval(poll);
        trace('握手超时 30s，销毁本次连接');
        dropSocket('握手超时');
        scheduleReconnect({ code: 'timeout' });
      }
    }, 2000);

    socket.onopen = () => {
      if (gen !== connGen || socket !== ws) return;
      clearInterval(poll);
      connState = 'open';
      openedAt = Date.now();
      log(`已连接网关 bot_id=${CFG.botId}`);
      trace('WS onopen —— 网关握手成功');
      // 协议 §10：客户端 ping 间隔 50s
      pingTimer = setInterval(() => {
        if (socket.readyState === 1) { try { socket.send(JSON.stringify({ type: 'ping' })); } catch {} }
      }, 50000);
    };

    socket.onmessage = (e) => {
      if (gen !== connGen || socket !== ws) return;
      trace('WS 收到原始帧: ' + String(e.data).slice(0, 300));
      let raw; try { raw = JSON.parse(e.data); } catch { return warn('网关发来非 JSON'); }
      void onGatewayMessage(raw);
    };

    socket.onclose = (ev) => {
      clearInterval(poll);
      if (gen !== connGen || socket !== ws) {
        trace('忽略旧代际 onclose');
        return;
      }
      trace(`WS onclose code=${ev?.code} reason=${ev?.reason || '(空)'}`);
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      connState = 'idle';
      ws = null;
      scheduleReconnect(ev);
    };
    socket.onerror = () => {
      if (gen !== connGen || socket !== ws) return;
      trace('WS onerror');
      warn('网关连接错误');
    };
  }

  // ───────────────────────── 入站处理 ─────────────────────────
  /**
   * 处理平台下行推送的审批决策帧（approval_result）。
   * 命中本地等待中的审批请求时立即 resolve，不必等本地超时兜底。
   */
  function handleApprovalResult(data) {
    const result = (data && typeof data.approval_result === 'object' && data.approval_result) || data || {};
    const approvalId = String(result.approval_id ?? '').trim();
    const status = Number(result.status);
    if (!approvalId) { trace('审批决策帧缺 approval_id'); return; }
    if (!Number.isFinite(status)) { trace('审批决策帧 status 无效: ' + result.status); return; }
    const resolver = approvals.get(approvalId);
    if (!resolver) { trace('审批决策找不到对应请求: ' + approvalId); return; }
    // status 1 通过；2 拒绝 / 3 超时 都按拒绝解阻塞
    const decision = status === 1 ? 'approve' : 'reject';
    log(`收到审批决策推送 approval_id=${approvalId} status=${status} decision=${decision}`);
    resolver(decision);
  }

  async function onGatewayMessage(raw) {
    const from = String(raw?.from ?? '').trim();
    trace('入站: from=' + JSON.stringify(raw?.from) + ' dataType=' + JSON.stringify(raw?.data?.type));
    if (!from) { trace('丢弃: 缺 from'); return; }          // §9.2：缺 from 忽略
    const data = typeof raw.data === 'string' ? safeJson(raw.data) : (raw.data ?? {});
    // 平台下行的审批决策：命中本地等待立即 resolve，不必等轮询或超时
    if (data.type === TYPE_APPROVAL_RESULT) {
      handleApprovalResult(data);
      return;
    }
    if (data.type !== TYPE_MESSAGE) { trace('丢弃: type 不是 message，实际=' + data.type); return; }  // §9.2

    const nested = typeof data.data === 'string' ? safeJson(data.data) : (data.data ?? {});
    const kind = String(nested.kind ?? data.kind ?? '').trim().toLowerCase();
    let text = String(nested.text ?? data.text ?? '').trim();
    // 文件消息：协议字段 url/file_name；群聊也可能是 kind+content(URL)
    let inboundFile = {
      url: String(nested.url ?? nested.file_url ?? data.url ?? '').trim(),
      name: String(nested.file_name ?? nested.name ?? '').trim(),
    };
    if (!inboundFile.url) {
      const content = String(nested.content ?? data.content ?? '').trim();
      if (
        ['image', 'file', 'audio', 'video'].includes(kind) &&
        (content.startsWith('http://') || content.startsWith('https://'))
      ) {
        const extra = (nested.extra && typeof nested.extra === 'object')
          ? nested.extra
          : ((data.extra && typeof data.extra === 'object') ? data.extra : {});
        inboundFile = {
          url: content,
          name: String(extra.name ?? '').trim(),
        };
        // 媒体消息不要把 URL 当用户话术
        text = String(extra.name ?? '').trim();
      }
    } else if (['image', 'file', 'audio', 'video'].includes(kind)) {
      // 已有 url 但仍带 kind 时，content/text 若是纯 URL 也清空
      const content = String(nested.content ?? data.content ?? '').trim();
      if (text === content && (text.startsWith('http://') || text.startsWith('https://'))) {
        text = inboundFile.name || '';
      }
    }
    // 平台标准字段：files: [{url, name, media_kind, is_image}]（单聊/群聊都有）
    const rawFiles = Array.isArray(nested.files) ? nested.files
      : (Array.isArray(data.files) ? data.files : []);
    const inboundFiles = [];
    for (const f of rawFiles) {
      if (!f || typeof f !== 'object') continue;
      const u = String(f.url ?? f.file_url ?? '').trim();
      if (!u) continue;                                  // 过滤空 url
      inboundFiles.push({
        url: u,
        name: String(f.name ?? f.file_name ?? '').trim(),
        kind: String(f.media_kind ?? f.kind ?? (f.is_image ? 'image' : '')).trim().toLowerCase(),
      });
    }
    // 老的单文件字段（url/file_url/content）也并进来，且保证第一个仍是它（单文件路径不回归）
    if (inboundFile.url && !inboundFiles.some((f) => f.url === inboundFile.url)) {
      inboundFiles.unshift({ url: inboundFile.url, name: inboundFile.name, kind });
    }
    if (inboundFiles.length) {
      inboundFile = inboundFiles[0];                     // 第一个附件仍赋给 inboundFile
    }
    if (!text && !inboundFile.url && !inboundFiles.length) { trace('丢弃: 无文本内容'); return; }   // §9.2：无文本且无文件时忽略

    const msgId = String(data.msg_id ?? nested.message_id ?? nested.msg_id ?? '').trim();
    if (msgId) {
      if (seen.has(msgId)) return;                       // §9.2：重复忽略
      seen.add(msgId);
      if (seen.size > 1000) seen.delete(seen.values().next().value);
    }

    if (!peerAllowed(from)) { trace('丢弃: 对端未授权 ' + from); log(`对端未授权，忽略: ${from}`); return; }

    const accountId = String(data.account_id ?? CFG.accountId);
    const threadId = String(data.thread_id ?? '');
    // P3：房间消息（平台按 target_agent_ids 下发时会带 room_id + message_id）
    const roomId = String(data.room_id ?? nested.room_id ?? '').trim();
    const roomMessageId = String(data.message_id ?? nested.message_id ?? '').trim();
    if (roomId) {
      roomCtx.set(`${from}:${threadId}`, { roomId, replyTo: roomMessageId });
      trace(`房间消息 room_id=${roomId} reply_to=${roomMessageId}`);
    }
    const deviceId = String(data.from_device ?? data.device_id ?? from);

    // §7：记录回复目标
    replyTargets.set(`${accountId}:${threadId}`, from);
    peerByDevice.set(deviceId, from);
    lastPeer = from;

    log(`收到消息 peer=${from} thread=${threadId}: ${JSON.stringify(text.slice(0, 60))}${inboundFiles.length ? ` [含 ${inboundFiles.length} 个文件]` : ''}`);

    // ★ 审批决策：#approval <approval_id> <option_id>，命中后回调 resolver，不投给 agent
    const approvalMatch = text.match(/^#approval\s+(\S+)\s+(allow-once|reject-once)\s*$/);
    if (approvalMatch) {
      const approvalId = approvalMatch[1];
      const optionId = approvalMatch[2];
      const resolver = approvals.get(approvalId);
      if (!resolver) {
        warn(`审批决策找不到对应请求: ${approvalId}`);
        return;
      }
      const decision = optionId === 'allow-once' ? 'approve' : 'reject';
      log(`审批决策 approval_id=${approvalId} decision=${decision}`);
      resolver(decision);
      return;
    }

    // ★ 若该会话有等待中的提问（ask_user_question），本条文本消息优先作为回答注入（不进对话队列，
    //   避免与"挂起等待回答中的轮次"在串行队列中相互死锁）。
    const openQ = openQuestions.get(`${accountId}:${threadId}`);
    if (openQ && text) {
      const answers = parseAnswerBatch(openQ.questions, text);
      log(`检测到等待中的提问 → 本条消息作为回答注入: ${JSON.stringify(answers).slice(0, 200)}`);
      trace('回答注入: ' + JSON.stringify(answers));
      openQ.finish(answers);
      return;                                          // 已消费
    }

    // 同一线程串行处理（快速连发时保持顺序与上下文）；不阻塞 WS 消息循环
    void enqueueThreadTask(`${accountId}:${threadId}`, () => handlePrompt({ peer: from, accountId, threadId, text, inboundFile, inboundFiles }));
  }

  /**
   * 把 prompt 交给 agent。
   *
   * 接线依据：dsh-headless/lib/index.js:316-336 的官方写法（已核对源码）：
   *   const { agent } = await agents.create({ sessionId, meta: { cwd }, agentOptions, setup });
   *   await agent.whenIdle();
   *   agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }));
   *   await agent.whenIdle();
   *
   * createUserMessage 只是 createMessage({...input, role:'user'})，而 createMessage 做的是
   *   deepFreeze(structuredClone({ ...input, id: randomUUID() }))
   * 所以本插件直接构造等价对象，不 import 内部包（保持零依赖）。
   */
  async function handlePrompt({ peer, accountId, threadId, text, inboundFile, inboundFiles }) {
    const messageId = cryptoRandomId();
    const stream = makeStream(peer, threadId, messageId, accountId);
    sendTyping(peer, threadId, accountId);

    // ★ 入站文件：files 数组 / 单文件字段 / 文本里的 markdown 链接 → 下载到本地，路径交给 agent
    let agentText = text;
    try { agentText = await inlineInboundFiles(text, inboundFiles ?? inboundFile); }
    catch (e) { warn('处理入站文件失败: ' + (e?.message ?? e)); }

    let round = null;
    try {
      // 优先用就绪门控拿到的实例；若还没就绪则现场再试一次
      let agents = agentsService;
      if (!agents) { try { agents = ctx.get?.('agents'); } catch { agents = undefined; } }
      if (typeof agents?.create !== 'function') {
        throw new Error('agents 服务尚未就绪（插件的服务门控还没完成）');
      }

      const cwd = CFG.workspace ?? process.cwd();

      // 会话获取（含 agentOptions/setup/preset 挂载，详见 acquireAgent）
      const key = `${accountId}:${threadId}`;
      const { agent, sessionId, mode } = await acquireAgent({ agents, key, cwd });
      trace(`线程 ${key} → 会话 ${sessionId}（${mode}）`);

      const startSeq = agent.session?.seq ?? 0;     // 本轮事件起点（工具回填 + 出站文件）
      round = {
        peerSession: peer,
        accountId,
        threadId,
        messageId,
        stream,
        agent,
        startSeq,
        reasoning: '',
        toolCallAt: new Map(),
        toolFilled: new Set(),
        toolPoll: null,
        progressDone: false,
      };
      ownedAgents.set(agent, round);                // ★ 让 assistant-stream / approval 认得出这是我们的会话
      // 运行态心跳：peer/threadId 就绪后登记，立刻补一帧，再每 30s 续期
      activeRounds.set(key, { peer, threadId, accountId });
      sendReply(peer, threadId, {
        text: '',
        status: 'running',
        heartbeat: true,
        done: false,
      }, accountId);

      await agent.whenIdle?.();

      // 构造用户消息（等价于 createUserMessage）
      const message = Object.freeze({
        id: cryptoRandomId(),
        role: 'user',
        content: Object.freeze([{ type: 'text', text: agentText }]),
        source: Object.freeze({ kind: 'user' }),
      });

      const roundStartMs = Date.now();
      agent.followup(message);                      // ★ 就是这一步：投递并触发一轮
      log(`已投递 prompt 给 agent，等待完成…`);

      await agent.whenIdle?.();                     // 等本轮结束
      // finish 前停轮询，避免 done 后再发进度帧
      stopToolPoll(round);
      round.progressDone = true;
      const steps = drainSteps(threadId, messageId);
      const doneExtra = {
        ...(steps.length ? { tool_events: steps, agent_thoughts: steps } : {}),
        ...(round.reasoning ? { reasoning: round.reasoning } : {}),
      };
      // 先摘活跃登记再发 done：顺序反了心跳会把状态重新点亮
      activeRounds.delete(key);
      stream.finish(doneExtra);
      // ★ 把本轮的交付文件发给手机（present 事件 + 文本链接），失败不影响主流程
      await deliverRoundFiles({ agent, peer, threadId, accountId, startSeq, roundStartMs, roundText: stream.getText() });
      // 立即把会话刷盘，保证聊天记录可靠落盘（headless 同款做法）
      try { await ctx.get?.('sessions')?.flush?.(agent.session); } catch (e) { trace('sessions.flush 失败: ' + (e?.message ?? e)); }
      log(`本轮完成 peer=${peer} thread=${threadId}`);
    } catch (err) {
      warn('处理 prompt 失败:', err?.message);
      if (round) {
        stopToolPoll(round);
        round.progressDone = true;
      }
      drainSteps(threadId, messageId);
      activeRounds.delete(`${accountId}:${threadId}`);
      stream.finish();
      sendReply(peer, threadId, {
        text: `[DSH 插件错误] ${err?.message ?? err}`,
        message_id: messageId,
        done: true,
      }, accountId);
    } finally {
      // 兜底摘登记（与 try/catch 里的 delete 幂等）
      activeRounds.delete(`${accountId}:${threadId}`);
      if (round) {
        stopToolPoll(round);
        round.progressDone = true;
      }
      if (round?.agent && ownedAgents.get(round.agent) === round) ownedAgents.delete(round.agent);
    }
  }

  // ───────────────────────── 启动 / 清理 ─────────────────────────
  //
  // 实测：`agents` 服务在插件加载后需等一会儿才激活（探针显示 +500ms）。
  // 因此这里不阻塞 apply()，而是轮询等待服务就绪后再初始化。
  function waitForService(name, timeoutMs = 30000) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const tick = () => {
        if (disposed) return resolve(null);
        let svc;
        try { svc = ctx.get?.(name); } catch { svc = undefined; }
        if (svc) { trace(`服务 ${name} 已就绪（等待 ${Date.now() - t0}ms）`); return resolve(svc); }
        if (Date.now() - t0 > timeoutMs) { warn(`等待服务 ${name} 超时（${timeoutMs}ms）`); return resolve(null); }
        setTimeout(tick, 200);
      };
      tick();
    });
  }

  if (!CFG.gatewayUrl || !CFG.botId || !CFG.botKey) {
    warn('缺少配置：gatewayUrl / botId / botKey 三者必填，插件不会连接');
  } else {
    // 先连网关（不依赖 DSH 服务），再做服务就绪门控
    connect();
    log('插件已加载，正在等待 agents 服务就绪…');

    void waitForService('agents').then((agents) => {
      if (!agents) { warn('agents 服务始终未就绪，收消息后将无法调用 agent'); return; }
      agentsService = agents;                  // 供 handlePrompt 使用（闭包变量，勿写 ctx.agents）
      log('agents 服务已就绪，插件完全可用');
      trace('初始化完成：网关已连 + agents 服务已就绪');
    });
  }

  ctx.on('dispose', () => {
    disposed = true;
    const pending = [...openQuestions.values()];
    for (const q of pending) {
      try { q.dispose?.(); } catch { /* 忽略单条清理失败 */ }
    }
    openQuestions.clear();
    clearReconnectTimer();
    dropSocket('插件卸载');
  });
}
