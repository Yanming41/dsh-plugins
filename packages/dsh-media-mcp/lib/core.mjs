// dsh-media-mcp core: let an agent "watch" media from Bilibili / Douyin / Xiaohongshu / any yt-dlp site.
// Thin layer over two existing tools — no re-implemented downloaders or ASR:
//   * video2agent (pip install video2agent): ingest, transcript (subtitles first, local Whisper otherwise), frames, search
//   * yt-dlp: downloads for platforms video2agent can't fetch itself (Xiaohongshu, generic sites)
// Every function returns a plain JSON-able object; callers (MCP server, dsh plugin) only format it.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as OpenCC from 'opencc-js';

export const DEFAULTS = {
  video2agent: 'video2agent',     // CLI name or absolute path
  ytdlp: 'yt-dlp',
  cacheDir: path.join(os.homedir(), '.dsh-media-mcp'),
  cookies: {},                    // { bilibili: 'C:/.../bili.txt', douyin: ..., xiaohongshu: ... } Netscape cookie files
  xhsMinIntervalSec: 30,          // Xiaohongshu rate guard: min seconds between two downloads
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
  if (/xiaohongshu\.com|xhslink.(com|cn)|rednote\.com/.test(u)) return 'xiaohongshu';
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

// ---- small persistent state: url → video_id cache, xhs rate guard
function stateFile(c) { mkdirSync(c.cacheDir, { recursive: true }); return path.join(c.cacheDir, 'state.json'); }
function loadState(c) { try { return JSON.parse(readFileSync(stateFile(c), 'utf8')); } catch { return { urls: {}, lastXhs: 0 }; } }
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
      remedy: imageOnly ? 'This post has no video (image/text note). Image notes are not supported yet.' : `Try a cookie file for ${platform} (MEDIA_MCP_COOKIES_${platform.toUpperCase()}).` } };
  }
  const lines = r.stdout.trim().split(/\r?\n/);
  // --print order: title is printed before download, filepath after move
  const file = lines.filter((l) => existsSync(l.trim())).pop()?.trim();
  return file ? { ok: true, file, title: lines[0] } : { ok: false, error: { code: 'E_DOWNLOAD', message: 'yt-dlp finished but no file was found' } };
}

let _t2s;
const SKIP_KEYS = /^(path|file|files|images|source|url|uri|resolved|video_id|id|frame|sheet)$/i;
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

/** Xiaohongshu note via its public mobile share page. Image notes → markdown + downloaded images. */
export async function xhsNote(c, url) {
  await xhsGuard(c);
  const headers = { 'user-agent': MOBILE_UA, 'accept-language': 'zh-CN,zh;q=0.9' };
  if (c.cookies.xiaohongshu) headers.cookie = netscapeToHeader(c.cookies.xiaohongshu);
  let res;
  try { res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(30_000) }); }
  catch (e) { return { ok: false, error: { code: 'E_FETCH', message: String(e?.message || e) } }; }
  const resolved = res.url;
  const html = await res.text();
  const m = html.match(/__INITIAL_STATE__\s*=\s*(.*?)<\/script>/s);
  let n;
  try {
    const s = JSON.parse(m[1].replace(/:undefined/g, ':null'));
    n = s.noteData?.data?.noteData ?? Object.values(s.note?.noteDetailMap ?? {})[0]?.note;
  } catch { /* no state */ }
  if (!n) return { ok: false, resolved, error: { code: 'E_XHS_PARSE', message: 'note data not found on the page (deleted, private, or login required)', remedy: 'Set MEDIA_MCP_COOKIES_XIAOHONGSHU' } };
  if (n.type === 'video') return { ok: true, kind: 'video', resolved };
  const id = n.noteId ?? resolved.match(/item\/([0-9a-f]+)/)?.[1] ?? String(Date.now());
  const dir = path.join(c.cacheDir, 'notes', `xhs_${id}`);
  mkdirSync(dir, { recursive: true });
  const images = [];
  for (const [i, im] of (n.imageList ?? []).entries()) {
    const src = (im.urlDefault ?? im.url ?? im.infoList?.at(-1)?.url ?? '').replace(/^http:/, 'https:');
    if (!src) continue;
    const file = path.join(dir, `${String(i + 1).padStart(2, '0')}.jpg`);
    if (!existsSync(file)) {
      try {
        const r = await fetch(src, { headers: { 'user-agent': MOBILE_UA, referer: 'https://www.xiaohongshu.com/' }, signal: AbortSignal.timeout(30_000) });
        if (r.ok) writeFileSync(file, Buffer.from(await r.arrayBuffer()));
      } catch { /* skip image */ }
    }
    if (existsSync(file)) images.push(file);
  }
  const tags = (n.tagList ?? []).map((t) => t.name).filter(Boolean);
  const out = { ok: true, kind: 'note', platform: 'xiaohongshu', note_id: id, url: resolved, title: n.title, author: n.user?.nickname ?? n.user?.nickName,
    desc: n.desc, tags, likes: n.interactInfo?.likedCount, collects: n.interactInfo?.collectedCount, comments: n.interactInfo?.commentCount,
    images, hint: 'Text-heavy posts often put details in the images — open the image paths to read them.' };
  writeFileSync(path.join(dir, 'note.md'), `# ${out.title ?? ''}\n\n> ${out.author ?? ''} · ${resolved}\n\n${out.desc ?? ''}\n\n${images.map((f) => `![](${path.basename(f)})`).join('\n')}\n`);
  return clip(out, c.maxChars);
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
  if (platform === 'xiaohongshu') {
    // image/text notes are read straight from the page; video notes continue to yt-dlp with the resolved URL
    const note = await xhsNote(c, url);
    if (note.ok && note.kind === 'note') return note;
    if (note.resolved) dlUrl = note.resolved;
  }
  // video2agent fetches Bilibili/Douyin itself (incl. platform subtitles); everything else goes through yt-dlp first.
  let res, downloaded;
  if (platform === 'bilibili' || platform === 'douyin' || platform === 'local') {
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

export async function list(c) { return clip(simp(c, await v2a(c, ['list'])), c.maxChars); }

export async function doctor(c) {
  const [v, y] = await Promise.all([run(c.video2agent, ['--version']), run(c.ytdlp, ['--version'])]);
  return { ok: v.code === 0 && y.code === 0, video2agent: v.code === 0 ? v.stdout.trim() : 'missing (pip install video2agent)',
    ytdlp: y.code === 0 ? y.stdout.trim() : 'missing (pip install -U yt-dlp)', cacheDir: c.cacheDir,
    cookies: Object.fromEntries(Object.entries(c.cookies).map(([k, f]) => [k, existsSync(f) ? 'set' : `missing file ${f}`])) };
}

// ---- tool table shared by the MCP server and the dsh plugin
export const TOOLS = [
  { name: 'media_ingest', description: 'Watch a video from Bilibili, Douyin, Xiaohongshu (RedNote) or any yt-dlp site: download, transcribe (platform subtitles first, local Whisper otherwise) and index it. Accepts a URL or raw share text. Returns video_id plus a digest (title, duration, chapters, transcript excerpt). Slow on first call (minutes); repeated URLs are cached.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'URL or share text containing one' }, force: { type: 'boolean', description: 're-download and re-index' } }, required: ['url'] },
    call: (c, a) => ingest(c, a.url, { force: !!a.force }) },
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
