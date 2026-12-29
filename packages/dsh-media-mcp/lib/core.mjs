// dsh-media-mcp core: let an agent "watch" media from Bilibili / Douyin / Xiaohongshu / any yt-dlp site.
// Thin layer over two existing tools — no re-implemented downloaders or ASR:
//   * video2agent (pip install video2agent): ingest, transcript (subtitles first, local Whisper otherwise), frames, search
//   * yt-dlp: downloads for platforms video2agent can't fetch itself (Xiaohongshu, generic sites)
// Every function returns a plain JSON-able object; callers (MCP server, dsh plugin) only format it.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as OpenCC from 'opencc-js';

export const DEFAULTS = {
  video2agent: 'video2agent',     // CLI name or absolute path
  ytdlp: 'yt-dlp',
  cacheDir: path.join(os.homedir(), '.dsh-media-mcp'),
  cookies: {},                    // { bilibili: 'C:/.../bili.txt', douyin: ..., xiaohongshu: ... } Netscape cookie files
  xhsMinIntervalSec: 30,          // Xiaohongshu rate guard: min seconds between two downloads
  xhsCdp: '',                     // Optional logged-in Chromium CDP endpoint (e.g. http://127.0.0.1:9222) for XHS fallback
  xhsMaxComments: 15,             // Max top-level comments to include for XHS notes
  maxHeight: 720,                 // download quality cap
  ingestTimeoutMin: 40,
  maxChars: 8000,                 // per tool result budget (keeps agent context small)
  t2s: true,                      // Whisper mixes Traditional into zh output; convert text to Simplified
};

export function config(overrides = {}) {
  const env = process.env;
  const c = { ...DEFAULTS, ...strip(overrides) };
  if (env.MEDIA_MCP_VIDEO2AGENT) c.video2agent = env.MEDIA_MCP_VIDEO2AGENT;
  if (env.MEDIA_MCP_YTDLP) c.ytdlp = env.MEDIA_MCP_YTDLP;
  if (env.MEDIA_MCP_CACHE) c.cacheDir = env.MEDIA_MCP_CACHE;
  if (env.MEDIA_MCP_T2S) c.t2s = !/^(0|false|no|off)$/i.test(env.MEDIA_MCP_T2S);
  if (env.MEDIA_MCP_XHS_CDP) c.xhsCdp = env.MEDIA_MCP_XHS_CDP;
  if (env.MEDIA_MCP_XHS_MAX_COMMENTS) c.xhsMaxComments = Math.max(0, Number(env.MEDIA_MCP_XHS_MAX_COMMENTS) || 0);
  for (const p of ['bilibili', 'douyin', 'xiaohongshu']) {
    const v = env[`MEDIA_MCP_COOKIES_${p.toUpperCase()}`];
    if (v) c.cookies = { ...c.cookies, [p]: v };
  }
  return c;
}
const strip = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ''));

export function platformOf(url) {
  const u = String(url).toLowerCase();
  if (/bilibili\.com|b23\.tv/.test(u)) return 'bilibili';
  if (/douyin\.com|iesdouyin\.com/.test(u)) return 'douyin';
  if (/xiaohongshu\.com|xhslink\.(com|cn)|rednote\.com/.test(u)) return 'xiaohongshu';
  if (/^https?:\/\//.test(u)) return 'other';
  return 'local';
}

// Share text like "3.01 复制打开抖音… https://v.douyin.com/xx/ …" → the URL.
export function extractUrl(text) {
  const m = String(text).match(/https?:\/\/[^\s"'<>，。！）)】]+/);
  return m ? m[0] : String(text).trim();
}

function run(cmd, args, { timeoutMs = 10 * 60_000, env } = {}) {
  return new Promise((resolve) => {
    let out = '', err = '', done = false;
    let child;
    try {
      child = spawn(cmd, args, { env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', ...env }, windowsHide: true });
    } catch (e) { resolve({ code: -1, stdout: '', stderr: String(e) }); return; }
    const t = setTimeout(() => { if (!done) { child.kill(); err += `\n[timeout after ${timeoutMs / 1000}s]`; } }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { err += String(e); });
    child.on('close', (code) => { done = true; clearTimeout(t); resolve({ code: code ?? -1, stdout: out, stderr: err }); });
  });
}

function parseJson(s) {
  try { return JSON.parse(s); } catch { /* fall through */ }
  const i = s.indexOf('{'), j = s.lastIndexOf('}');
  if (i >= 0 && j > i) { try { return JSON.parse(s.slice(i, j + 1)); } catch { /* ignore */ } }
  return null;
}

async function v2a(c, args, opts) {
  const r = await run(c.video2agent, [...args, '--json'], opts);
  if (r.code === -1 && /ENOENT/.test(r.stderr)) {
    return { ok: false, error: { code: 'E_NO_VIDEO2AGENT', message: 'video2agent not found', remedy: 'pip install video2agent (Python ≥3.10, plus ffmpeg), or set MEDIA_MCP_VIDEO2AGENT to its path' } };
  }
  return parseJson(r.stdout) ?? { ok: false, error: { code: 'E_V2A', message: (r.stderr || r.stdout).trim().slice(-800) } };
}

// ---- small persistent state: url → video_id / note_id cache, xhs rate guard
function stateFile(c) { mkdirSync(c.cacheDir, { recursive: true }); return path.join(c.cacheDir, 'state.json'); }
function loadState(c) {
  try {
    const s = JSON.parse(readFileSync(stateFile(c), 'utf8'));
    return { urls: {}, notes: {}, lastXhs: 0, ...s };
  } catch { return { urls: {}, notes: {}, lastXhs: 0 }; }
}
function saveState(c, s) { writeFileSync(stateFile(c), JSON.stringify(s, null, 1)); }

let xhsChain = Promise.resolve();   // serialize Xiaohongshu downloads inside one process
function xhsGuard(c) {
  const p = xhsChain.then(async () => {
    const s = loadState(c);
    const wait = s.lastXhs + c.xhsMinIntervalSec * 1000 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    s.lastXhs = Date.now(); saveState(c, s);
  });
  xhsChain = p.catch(() => {});
  return p;
}

async function ytdlpDownload(c, url, platform) {
  if (platform === 'xiaohongshu') await xhsGuard(c);
  const dir = path.join(c.cacheDir, 'media');
  mkdirSync(dir, { recursive: true });
  const h = c.maxHeight;
  // chunked HTTP: Bilibili's CDN answers 567 to yt-dlp's single big range request, chunks go through without login
  const args = ['--no-playlist', '--no-progress', '--http-chunk-size', '10M', '-f', `bv*[height<=${h}]+ba/b[height<=${h}]/b`, '--merge-output-format', 'mp4',
    '-o', path.join(dir, '%(extractor)s_%(id)s.%(ext)s'), '--print', 'after_move:filepath', '--print', 'title'];
  if (c.cookies[platform]) args.push('--cookies', c.cookies[platform]);
  args.push(url);
  const r = await run(c.ytdlp, args, { timeoutMs: c.ingestTimeoutMin * 60_000 });
  if (r.code !== 0) {
    if (/ENOENT/.test(r.stderr)) return { ok: false, error: { code: 'E_NO_YTDLP', message: 'yt-dlp not found', remedy: 'pip install -U yt-dlp, or set MEDIA_MCP_YTDLP' } };
    const msg = r.stderr.trim().split('\n').filter((l) => /ERROR/.test(l)).join('\n') || r.stderr.trim().slice(-600);
    const imageOnly = /no video formats|No video formats found/i.test(msg);
    return { ok: false, error: { code: imageOnly ? 'E_NOT_VIDEO' : 'E_DOWNLOAD', message: msg,
      remedy: imageOnly ? 'This post has no video (image/text note). For Xiaohongshu notes, use media_note with the full share link (including xsec_token), or set MEDIA_MCP_COOKIES_XIAOHONGSHU / MEDIA_MCP_XHS_CDP.' : `Try a cookie file for ${platform} (MEDIA_MCP_COOKIES_${platform.toUpperCase()}).` } };
  }
  const lines = r.stdout.trim().split(/\r?\n/);
  // --print order: title is printed before download, filepath after move
  const file = lines.filter((l) => existsSync(l.trim())).pop()?.trim();
  return file ? { ok: true, file, title: lines[0] } : { ok: false, error: { code: 'E_DOWNLOAD', message: 'yt-dlp finished but no file was found' } };
}

let _t2s;
const SKIP_KEYS = /^(path|file|files|images|source|url|video_url|uri|resolved|video_id|note_id|id|frame|sheet)$/i;
// Deep-convert user-facing text to Simplified Chinese; paths/ids/urls are left untouched.
export function simp(c, v, key = '') {
  if (!c.t2s || SKIP_KEYS.test(key)) return v;
  if (typeof v === 'string') { if (!/[㐀-鿿]/.test(v)) return v; _t2s ??= OpenCC.Converter({ from: 'tw', to: 'cn' }); return _t2s(v); }
  if (Array.isArray(v)) return v.map((x) => simp(c, x, key));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, simp(c, x, k)]));
  return v;
}

function clip(obj, maxChars) {
  const s = JSON.stringify(obj);
  return s.length <= maxChars ? obj : { ...obj, _truncated: `result clipped to ${maxChars} chars; narrow the request` };
}

const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';

function extractXhsNoteId(url) {
  return String(url || '').match(/\/(?:item|explore|discovery\/item)\/([0-9a-f]{16,32})/i)?.[1] ?? null;
}

/** Parse __INITIAL_STATE__ from Xiaohongshu / RedNote mobile or desktop HTML. */
export function parseXhsState(html) {
  const m = String(html || '').match(/__INITIAL_STATE__\s*=\s*(.*?)<\/script>/s);
  if (!m) return null;
  try {
    const cleaned = m[1].trim().replace(/;\s*$/, '')
      .replace(/:\s*undefined\b/g, ':null')
      .replace(/,\s*undefined\b/g, ',null')
      .replace(/\[\s*undefined\b/g, '[null');
    const s = JSON.parse(cleaned);
    const mobileNote = s.noteData?.data?.noteData;
    if (mobileNote && typeof mobileNote === 'object' && (mobileNote.noteId || mobileNote.title || mobileNote.desc || mobileNote.imageList?.length)) {
      return { note: mobileNote, comments: s.noteData?.data?.commentData?.comments ?? [] };
    }
    const mapEntry = Object.values(s.note?.noteDetailMap ?? {}).find((v) => v?.note && (v.note.noteId || v.note.title || v.note.desc || v.note.imageList?.length));
    if (mapEntry) return { note: mapEntry.note, comments: mapEntry.comments?.list ?? [] };
    return null;
  } catch { return null; }
}

/** Normalize Xiaohongshu comment list (both mobile commentData and desktop noteDetailMap formats). */
export function formatXhsComments(rawComments, maxComments = 15, maxReplies = 3) {
  if (!Array.isArray(rawComments) || maxComments <= 0) return [];
  const out = [];
  for (const cm of rawComments.slice(0, maxComments)) {
    const text = String(cm?.content ?? '').trim();
    if (!text) continue;
    const item = {
      user: cm.userInfo?.nickname ?? cm.userInfo?.nickName ?? cm.user?.nickname ?? cm.user?.nickName ?? undefined,
      text,
      likes: Number(cm.likeCount) > 0 ? cm.likeCount : (cm.likeViewCount ?? cm.likeCount ?? undefined),
      ip: cm.ipLocation || undefined,
    };
    const subs = Array.isArray(cm.subComments) ? cm.subComments.slice(0, maxReplies) : [];
    if (subs.length) {
      item.replies = subs.map((r) => ({
        user: r.userInfo?.nickname ?? r.userInfo?.nickName ?? r.user?.nickname ?? r.user?.nickName ?? undefined,
        text: String(r.content ?? '').trim(),
        likes: Number(r.likeCount) > 0 ? r.likeCount : (r.likeViewCount ?? r.likeCount ?? undefined),
      })).filter((r) => r.text);
    }
    out.push(item);
  }
  return out;
}

function imgExtFromHeaders(contentType, src) {
  if (/webp/i.test(contentType || '') || /\.webp(\?|$)/i.test(src)) return 'webp';
  if (/png/i.test(contentType || '') || /\.png(\?|$)/i.test(src)) return 'png';
  return 'jpg';
}

function readCachedNote(c, noteId, { includeComments = true, maxComments = c.xhsMaxComments } = {}) {
  const dir = path.join(c.cacheDir, 'notes', `xhs_${noteId}`);
  const metaFile = path.join(dir, 'note.json');
  if (!existsSync(metaFile)) return null;
  try {
    const n = JSON.parse(readFileSync(metaFile, 'utf8'));
    const out = { ...n, cached: true };
    if (!includeComments) delete out.comments;
    else if (Array.isArray(out.comments)) out.comments = out.comments.slice(0, maxComments);
    return clip(simp(c, out), c.maxChars);
  } catch { return null; }
}

/** Optional fallback: read a Xiaohongshu note from a logged-in Chromium CDP endpoint (e.g. http://127.0.0.1:9222). */
async function xhsNoteFromCdp(cdpBase, url) {
  const base = String(cdpBase).replace(/\/+$/, '');
  const listRes = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(5000) });
  if (!listRes.ok) throw new Error(`CDP unreachable at ${base}`);
  const tabs = await listRes.json();
  const targetId = extractXhsNoteId(url);
  let tab = targetId ? tabs.find((t) => t.type === 'page' && String(t.url || '').includes(targetId)) : null;
  const created = !tab;
  if (!tab) {
    tab = await (await fetch(`${base}/json/new?${encodeURIComponent(url)}`, { method: 'PUT', signal: AbortSignal.timeout(10_000) })).json();
  }
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('CDP websocket open timeout')), 5000);
    ws.addEventListener('open', () => { clearTimeout(t); res(); }, { once: true });
    ws.addEventListener('error', (e) => { clearTimeout(t); rej(e); }, { once: true });
  });
  let seq = 1;
  const call = (method, params = {}) => new Promise((res, rej) => {
    const id = seq++;
    const fn = (ev) => {
      const d = JSON.parse(ev.data);
      if (d.id === id) { ws.removeEventListener('message', fn); d.error ? rej(new Error(d.error.message)) : res(d.result); }
    };
    ws.addEventListener('message', fn);
    ws.send(JSON.stringify({ id, method, params }));
  });
  try {
    await call('Runtime.enable');
    const deadline = Date.now() + (created ? 15_000 : 3000);
    while (Date.now() < deadline) {
      const r = await call('Runtime.evaluate', {
        expression: `(() => {
          const st = window.__INITIAL_STATE__;
          const map = st?.note?.noteDetailMap || {};
          const id = ${JSON.stringify(targetId)};
          const entry = (id && map[id]?.note) ? map[id] : Object.values(map).find(v => v?.note && (v.note.noteId || v.note.title || v.note.desc));
          if (entry?.note) return { href: location.href, note: entry.note, comments: entry.comments?.list || [] };
          const mn = st?.noteData?.data?.noteData;
          if (mn && (mn.noteId || mn.title || mn.desc)) return { href: location.href, note: mn, comments: st?.noteData?.data?.commentData?.comments || [] };
          return null;
        })()`,
        returnByValue: true,
      }).catch(() => null);
      if (r?.result?.value?.note) return r.result.value;
      await new Promise((res) => setTimeout(res, 1000));
    }
    return null;
  } finally {
    ws.close();
    if (created && tab?.id) await fetch(`${base}/json/close/${tab.id}`).catch(() => {});
  }
}

/** Extract direct mp4 URL and audio metadata from a Xiaohongshu video note (mediaV2 / media.stream / og:video). */
export function extractXhsVideoInfo(note, html = '') {
  const pickStream = (streamObj) => {
    if (!streamObj || typeof streamObj !== 'object') return null;
    for (const codec of ['h264', 'h265', 'av1']) {
      const list = streamObj[codec];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const u = item?.master_url ?? item?.masterUrl ?? item?.backup_urls?.[0] ?? item?.backupUrls?.[0];
        if (u) return { url: String(u).replace(/^http:\/\//i, 'https://'), durationMs: Number(item?.duration) || undefined };
      }
    }
    return null;
  };
  let found = null;
  let durationSec, hasHumanVoice;
  const mv2Raw = note?.video?.mediaV2;
  if (mv2Raw) {
    try {
      const mv2 = typeof mv2Raw === 'string' ? JSON.parse(mv2Raw) : mv2Raw;
      found = pickStream(mv2?.stream);
      const dur = Number(mv2?.video?.duration);
      if (dur > 0) durationSec = dur;
      const hv = mv2?.video?.opaque1?.hasHumanVoice;
      if (hv === 'true' || hv === true) hasHumanVoice = true;
      else if (hv === 'false' || hv === false) hasHumanVoice = false;
    } catch { /* ignore malformed mediaV2 */ }
  }
  if (!found && note?.video?.media?.stream) found = pickStream(note.video.media.stream);
  if (!found && html) {
    const og = String(html).match(/<meta[^>]+(?:property|name)=["']og:video(?::url)?["'][^>]+content=["']([^"']+)["']/i)
      ?? String(html).match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']og:video(?::url)?["']/i);
    if (og?.[1]) found = { url: og[1].replace(/&amp;/g, '&').replace(/^http:\/\//i, 'https://') };
  }
  if (!found?.url) return null;
  if (!durationSec && Number(note?.video?.capa?.duration) > 0) durationSec = Number(note.video.capa.duration);
  else if (!durationSec && found.durationMs) durationSec = Math.round(found.durationMs / 1000);
  return { url: found.url, durationSec, hasHumanVoice };
}

async function downloadDirectVideo(c, videoUrl, noteId) {
  const dir = path.join(c.cacheDir, 'media');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `xhs_${noteId}.mp4`);
  try {
    const res = await fetch(videoUrl, {
      headers: { 'user-agent': MOBILE_UA, referer: 'https://www.xiaohongshu.com/' },
      redirect: 'follow',
      signal: AbortSignal.timeout(c.ingestTimeoutMin * 60_000),
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const ct = res.headers.get('content-type') || '';
    if (/text\/html/i.test(ct)) return { ok: false, error: `unexpected content-type ${ct}` };
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1024) return { ok: false, error: `video too small (${buf.length} bytes)` };
    writeFileSync(file, buf);
    return { ok: true, file };
  } catch (e) { return { ok: false, error: String(e?.message || e) }; }
}

/** Xiaohongshu note reader: mobile public SSR page first, optional logged-in CDP fallback. Saves markdown, JSON metadata, and images. */
export async function xhsNote(c, input, { force = false, comments = true, maxComments = c.xhsMaxComments } = {}) {
  const url = extractUrl(input);
  const st = loadState(c);
  if (!force) {
    const cachedId = st.notes[url] ?? extractXhsNoteId(url);
    if (cachedId) {
      const hit = readCachedNote(c, cachedId, { includeComments: comments, maxComments });
      if (hit) return hit;
    }
  }

  await xhsGuard(c);
  const headers = { 'user-agent': MOBILE_UA, 'accept-language': 'zh-CN,zh;q=0.9' };
  if (c.cookies.xiaohongshu) headers.cookie = netscapeToHeader(c.cookies.xiaohongshu);
  let resolved = url;
  let html = '';
  let parsed = null;
  let fetchErr = null;
  try {
    const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(30_000) });
    resolved = res.url;
    html = await res.text();
    parsed = parseXhsState(html);
  } catch (e) { fetchErr = String(e?.message || e); }

  if (!parsed && c.xhsCdp) {
    try {
      const cdpRes = await xhsNoteFromCdp(c.xhsCdp, url);
      if (cdpRes?.note) { parsed = { note: cdpRes.note, comments: cdpRes.comments }; resolved = cdpRes.href || resolved; }
    } catch { /* fall through to error */ }
  }

  if (!parsed) {
    if (fetchErr && !c.xhsCdp) return { ok: false, error: { code: 'E_FETCH', message: fetchErr } };
    const authBlocked = /\/404\/sec_|\/login/i.test(resolved);
    return { ok: false, resolved, error: {
      code: authBlocked ? 'E_XHS_AUTH' : 'E_XHS_PARSE',
      message: authBlocked
        ? 'Xiaohongshu blocked anonymous access (missing/expired xsec_token or login required)'
        : 'note data not found on the page (deleted, private, or login required)',
      remedy: 'Use the full share link including xsec_token, set MEDIA_MCP_COOKIES_XIAOHONGSHU, or set MEDIA_MCP_XHS_CDP to a logged-in Chromium debug endpoint.',
    } };
  }

  const { note: n, comments: rawComments } = parsed;
  const parsedComments = formatXhsComments(rawComments, Math.max(0, Number(maxComments ?? c.xhsMaxComments) || 0));
  if (n.type === 'video') {
    const vInfo = extractXhsVideoInfo(n, html);
    const id = String(n.noteId ?? extractXhsNoteId(resolved) ?? extractXhsNoteId(url) ?? Date.now());
    const out = { ok: true, kind: 'video', platform: 'xiaohongshu', note_id: id, resolved, title: n.title, author: n.user?.nickname ?? n.user?.nickName, desc: n.desc };
    if (vInfo?.url) out.video_url = vInfo.url;
    if (vInfo?.durationSec !== undefined) out.duration_sec = vInfo.durationSec;
    if (vInfo?.hasHumanVoice !== undefined) out.has_human_voice = vInfo.hasHumanVoice;
    if (comments && parsedComments.length) out.comments = parsedComments;
    return simp(c, out);
  }

  const id = String(n.noteId ?? extractXhsNoteId(resolved) ?? extractXhsNoteId(url) ?? Date.now());
  const dir = path.join(c.cacheDir, 'notes', `xhs_${id}`);
  mkdirSync(dir, { recursive: true });
  const images = [];
  for (const [i, im] of (n.imageList ?? []).entries()) {
    const rawInfo = im.infoList ?? im.info_list ?? [];
    const src = String(im.urlDefault ?? im.url_default ?? im.url ?? rawInfo.at(-1)?.url ?? '').replace(/^http:/, 'https:');
    if (!src) continue;
    const existing = ['jpg', 'webp', 'png'].map((ext) => path.join(dir, `${String(i + 1).padStart(2, '0')}.${ext}`)).find((p) => existsSync(p));
    if (existing) { images.push(existing); continue; }
    try {
      const r = await fetch(src, { headers: { 'user-agent': MOBILE_UA, referer: 'https://www.xiaohongshu.com/' }, signal: AbortSignal.timeout(30_000) });
      if (r.ok) {
        const ext = imgExtFromHeaders(r.headers.get('content-type'), src);
        const file = path.join(dir, `${String(i + 1).padStart(2, '0')}.${ext}`);
        writeFileSync(file, Buffer.from(await r.arrayBuffer()));
        images.push(file);
      }
    } catch { /* skip image */ }
  }
  const tags = (n.tagList ?? []).map((t) => t.name).filter(Boolean);
  const meta = {
    ok: true, kind: 'note', platform: 'xiaohongshu', note_id: id, url: resolved,
    title: n.title, author: n.user?.nickname ?? n.user?.nickName,
    desc: n.desc, tags,
    likes: n.interactInfo?.likedCount, collects: n.interactInfo?.collectedCount, comments_count: n.interactInfo?.commentCount,
    comments: parsedComments,
    images,
    hint: 'Text-heavy posts often put details in the images — open the image paths to read them.',
  };
  writeFileSync(path.join(dir, 'note.json'), JSON.stringify(meta, null, 2));
  const cmtMd = parsedComments.length
    ? `\n## 热门评论\n\n${parsedComments.map((cm) => `- **${cm.user ?? '匿名'}**${cm.likes ? ` (👍${cm.likes})` : ''}: ${cm.text}${cm.replies?.length ? `\n${cm.replies.map((r) => `  - **${r.user ?? '匿名'}**: ${r.text}`).join('\n')}` : ''}`).join('\n')}\n`
    : '';
  writeFileSync(path.join(dir, 'note.md'), `# ${meta.title ?? ''}\n\n> ${meta.author ?? ''} · ${resolved}\n\n${meta.desc ?? ''}\n${cmtMd}\n${images.map((f) => `![](${path.basename(f)})`).join('\n')}\n`);
  st.notes[url] = id;
  if (resolved !== url) st.notes[resolved] = id;
  saveState(c, st);

  const out = { ...meta, cached: false };
  if (!comments) delete out.comments;
  return clip(simp(c, out), c.maxChars);
}

function netscapeToHeader(file) {
  try {
    return readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#')).map((l) => l.split('\t')).filter((p) => p.length >= 7).map((p) => `${p[5]}=${p[6]}`).join('; ');
  } catch { return ''; }
}

/** Download + index a media URL (or share text containing one). Returns video_id plus a compact digest. */
export async function ingest(c, input, { force = false, digestChars = 4000 } = {}) {
  const url = extractUrl(input);
  const platform = platformOf(url);
  const st = loadState(c);
  if (!force && st.urls[url]) {
    const ov = await v2a(c, ['overview', st.urls[url]]);
    if (ov.ok) return { ok: true, cached: true, platform, video_id: st.urls[url], ...(await digest(c, st.urls[url], digestChars)) };
  }
  let source = url, extra = [];
  if (c.cookies[platform]) extra.push('--cookies', c.cookies[platform]);
  let dlUrl = url;
  let res, downloaded, xhsMeta = null;
  if (platform === 'xiaohongshu') {
    // image/text notes return directly (cached); video notes try direct mp4 from mobile SSR first, then yt-dlp
    const note = await xhsNote(c, url, { force });
    if (note.ok && note.kind === 'note') return note;
    if (note.ok && note.kind === 'video') {
      xhsMeta = note;
      if (note.resolved) dlUrl = note.resolved;
      if (note.video_url) {
        const dl = await downloadDirectVideo(c, note.video_url, note.note_id || Date.now());
        if (dl.ok) {
          source = dl.file; downloaded = { ok: true, file: dl.file, title: note.title };
          res = await v2a(c, ['ingest', source, ...(force ? ['--force'] : [])], { timeoutMs: c.ingestTimeoutMin * 60_000 });
        }
      }
    } else if (note.resolved) {
      dlUrl = note.resolved;
    }
  }
  // video2agent fetches Bilibili/Douyin itself (incl. platform subtitles); everything else goes through yt-dlp first.
  if (!res?.ok && (platform === 'bilibili' || platform === 'douyin' || platform === 'local')) {
    res = await v2a(c, ['ingest', source, ...extra, ...(force ? ['--force'] : [])], { timeoutMs: c.ingestTimeoutMin * 60_000 });
  }
  if (!res?.ok && platform !== 'local') {
    const dl = await ytdlpDownload(c, dlUrl, platform);
    if (!dl.ok) return res && !res.ok ? { ...dl, first_error: res.error } : dl;
    source = dl.file; downloaded = dl;
    res = await v2a(c, ['ingest', source, ...(force ? ['--force'] : [])], { timeoutMs: c.ingestTimeoutMin * 60_000 });
  }
  if (!res?.ok) return res;
  const id = res.video_id ?? res.video?.id ?? JSON.stringify(res).match(/vid_[0-9a-f]{8,}/)?.[0];
  if (!id) return { ok: false, error: { code: 'E_NO_ID', message: 'ingest succeeded but returned no video_id' }, raw: res };
  st.urls[url] = id; saveState(c, st);
  const meta = downloaded ? { title: downloaded.title, source: url } : {};
  if (xhsMeta) {
    if (xhsMeta.author) meta.uploader = xhsMeta.author;
    if (xhsMeta.desc) meta.desc = xhsMeta.desc;
    if (xhsMeta.comments?.length) meta.comments = xhsMeta.comments;
    if (xhsMeta.has_human_voice === false) meta.hint = 'No human voice detected in this video — call media_frames to inspect the visuals.';
  }
  return { ok: true, cached: false, platform, video_id: id, ...(await digest(c, id, digestChars)), ...meta };
}

/** One-call overview: title, duration, chapters, transcript excerpt. */
export async function digest(c, id, maxChars = 4000) {
  // overview + transcript head; `video2agent digest` loads a transformers model and takes minutes.
  const [ov, tr] = await Promise.all([v2a(c, ['overview', id]), transcript(c, id, { maxChars })]);
  if (!ov.ok) return { digest_error: ov.error };
  const out = { title: ov.title, uploader: ov.uploader, duration: ov.duration, language: ov.language, source: ov.source?.uri,
    chapters: (ov.chapters ?? []).map((ch) => ({ start_ms: ch.start_ms, end_ms: ch.end_ms, title: ch.title ?? ch.label })),
    transcript: tr.ok ? tr.lines : undefined, transcript_truncated: tr.truncated, next_start_ms: tr.next_start_ms };
  return clip(simp(c, out), c.maxChars);
}

export async function transcript(c, id, { start, end, maxChars } = {}) {
  const a = ['transcript', id, '--max-chars', String(Math.min(maxChars ?? c.maxChars, c.maxChars))];
  if (start != null) a.push('--start', String(start));
  if (end != null) a.push('--end', String(end));
  return simp(c, await v2a(c, a));
}

export async function frames(c, id, { at, start, end, count, sheet } = {}) {
  const a = ['frames', id];
  if (at != null) a.push('--at', String(at));
  if (start != null) a.push('--start', String(start));
  if (end != null) a.push('--end', String(end));
  if (count != null) a.push('--count', String(count));
  if (sheet) a.push('--sheet');
  return v2a(c, a);
}

export async function search(c, query, { videoId, limit = 8 } = {}) {
  const a = ['search', query, '--limit', String(limit), '--compact'];
  if (videoId) a.push('--video', videoId);
  return clip(simp(c, await v2a(c, a)), c.maxChars);
}

function listCachedNotes(c) {
  const dir = path.join(c.cacheDir, 'notes');
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    const sub = path.join(dir, name);
    const metaFile = path.join(sub, 'note.json');
    if (existsSync(metaFile)) {
      try {
        const m = JSON.parse(readFileSync(metaFile, 'utf8'));
        out.push({ note_id: m.note_id ?? name, platform: m.platform ?? 'xiaohongshu', title: m.title, author: m.author, images: m.images?.length ?? 0, url: m.url });
        continue;
      } catch { /* fall through to note.md */ }
    }
    const mdFile = path.join(sub, 'note.md');
    if (existsSync(mdFile)) {
      const first = readFileSync(mdFile, 'utf8').split(/\r?\n/, 1)[0].replace(/^#\s*/, '').trim();
      out.push({ note_id: name.replace(/^xhs_/, ''), platform: 'xiaohongshu', title: first || name, images: readdirSync(sub).filter((f) => /\.(jpg|jpeg|png|webp)$/i.test(f)).length });
    }
  }
  return out;
}

export async function list(c) {
  const notes = listCachedNotes(c);
  const res = await v2a(c, ['list']);
  if (!res.ok) return notes.length ? clip(simp(c, { ok: true, videos: [], notes, video_list_error: res.error }), c.maxChars) : res;
  return clip(simp(c, notes.length ? { ...res, notes } : res), c.maxChars);
}

export async function doctor(c) {
  const [v, y] = await Promise.all([run(c.video2agent, ['--version']), run(c.ytdlp, ['--version'])]);
  return { ok: v.code === 0 && y.code === 0, video2agent: v.code === 0 ? v.stdout.trim() : 'missing (pip install video2agent)',
    ytdlp: y.code === 0 ? y.stdout.trim() : 'missing (pip install -U yt-dlp)', cacheDir: c.cacheDir,
    xhsCdp: c.xhsCdp || 'unset',
    cookies: Object.fromEntries(Object.entries(c.cookies).map(([k, f]) => [k, existsSync(f) ? 'set' : `missing file ${f}`])) };
}

// ---- tool table shared by the MCP server and the dsh plugin
export const TOOLS = [
  { name: 'media_ingest', description: 'Watch a video or read a Xiaohongshu post from Bilibili, Douyin, Xiaohongshu (RedNote) or any yt-dlp site: for videos, download, transcribe (platform subtitles first, local Whisper otherwise) and index it; for Xiaohongshu image/text notes, extract text, tags, comments and images. Accepts a URL or raw share text. Repeated URLs are cached.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'URL or share text containing one' }, force: { type: 'boolean', description: 're-download and re-index' } }, required: ['url'] },
    call: (c, a) => ingest(c, a.url, { force: !!a.force }) },
  { name: 'media_note', description: 'Read a Xiaohongshu (RedNote) image/text post: extracts title, author, full body text, tags, likes/collects, top comments (with replies) and downloads all images locally. Accepts a URL or raw share text (including xhslink.cn). Cached per URL. Optionally falls back to a logged-in Chromium CDP endpoint if MEDIA_MCP_XHS_CDP is configured.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'Xiaohongshu URL or share text containing one' }, force: { type: 'boolean', description: 'bypass cache and re-fetch' }, comments: { type: 'boolean', description: 'include top comments (default true)' }, max_comments: { type: 'number', description: 'max top-level comments (default 15)' } }, required: ['url'] },
    call: (c, a) => xhsNote(c, a.url, { force: !!a.force, comments: a.comments !== false, maxComments: a.max_comments }) },
  { name: 'media_transcript', description: 'Timestamped transcript of an ingested video, optionally a time range (seconds or HH:MM:SS). Use next_start_ms from the result to page.',
    inputSchema: { type: 'object', properties: { video_id: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' }, max_chars: { type: 'number' } }, required: ['video_id'] },
    call: (c, a) => transcript(c, a.video_id, { start: a.start, end: a.end, maxChars: a.max_chars }) },
  { name: 'media_frames', description: 'Extract frame image(s) of an ingested video to look at the picture. at = one moment; start/end = a short dense window (≤5s); sheet = contact sheet. Returns local image paths — open them with your image/file reading tool.',
    inputSchema: { type: 'object', properties: { video_id: { type: 'string' }, at: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' }, count: { type: 'number' }, sheet: { type: 'boolean' } }, required: ['video_id'] },
    call: (c, a) => frames(c, a.video_id, a) },
  { name: 'media_search', description: 'Search spoken text / on-screen text inside ingested videos; returns timecoded hits. Omit video_id to search the whole library.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, video_id: { type: 'string' }, limit: { type: 'number' } }, required: ['query'] },
    call: (c, a) => search(c, a.query, { videoId: a.video_id, limit: a.limit }) },
  { name: 'media_list', description: 'List videos already ingested (id, title, duration, platform).',
    inputSchema: { type: 'object', properties: {} }, call: (c) => list(c) },
  { name: 'media_doctor', description: 'Check that video2agent, yt-dlp and cookie files are available.',
    inputSchema: { type: 'object', properties: {} }, call: (c) => doctor(c) },
];
