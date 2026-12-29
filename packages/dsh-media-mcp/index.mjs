// dsh plugin entry: registers the same media_* tools for dsh's own agent (hot-reloadable).
// External agents (Claude Code, Gemini CLI, Codex…) use the stdio MCP server in bin/media-mcp.mjs instead.
import { TOOLS, config as makeConfig } from './lib/core.mjs';

export const name = 'dsh-media-mcp';
export const inject = ['tools'];

let Schema = null;
try { const m = await import('@deepseek-ai/schemastery'); Schema = m.default ?? m; } catch { Schema = null; }

export const Config = Schema
  ? Schema.object({
    video2agent: Schema.string().default('video2agent').description('video2agent CLI name or path'),
    ytdlp: Schema.string().default('yt-dlp').description('yt-dlp CLI name or path'),
    cacheDir: Schema.string().description('Cache directory (default ~/.dsh-media-mcp)'),
    cookiesBilibili: Schema.string().description('Netscape cookie file for Bilibili (unlocks downloads and AI subtitles)'),
    cookiesDouyin: Schema.string().description('Netscape cookie file for Douyin'),
    cookiesXiaohongshu: Schema.string().description('Netscape cookie file for Xiaohongshu'),
    xhsMinIntervalSec: Schema.natural().default(30).description('Minimum seconds between two Xiaohongshu downloads'),
    xhsCdp: Schema.string().description('Optional logged-in Chromium CDP endpoint (e.g. http://127.0.0.1:9222) for Xiaohongshu fallback'),
    xhsMaxComments: Schema.natural().default(15).description('Max top-level comments to return for Xiaohongshu notes'),
    maxHeight: Schema.natural().default(720).description('Download resolution cap'),
    t2s: Schema.boolean().default(true).description('Convert Chinese transcripts/titles to Simplified (OpenCC)'),
  })
  : undefined;

export function apply(ctx, cfg = {}) {
  const c = makeConfig({
    video2agent: cfg.video2agent, ytdlp: cfg.ytdlp, cacheDir: cfg.cacheDir,
    xhsMinIntervalSec: cfg.xhsMinIntervalSec, xhsCdp: cfg.xhsCdp, xhsMaxComments: cfg.xhsMaxComments, maxHeight: cfg.maxHeight, t2s: cfg.t2s,
    cookies: Object.fromEntries([['bilibili', cfg.cookiesBilibili], ['douyin', cfg.cookiesDouyin], ['xiaohongshu', cfg.cookiesXiaohongshu]].filter(([, v]) => v)),
  });
  const tools = ctx.tools;
  const out = { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: v?.text ?? JSON.stringify(v) }] };
  for (const t of TOOLS) {
    tools.register({
      name: t.name,
      description: t.description,
      parameters: { ...t.inputSchema, additionalProperties: false },
      output: out,
      execute: async (args) => {
        try {
          const r = await t.call(c, args ?? {});
          return { ok: r?.ok !== false, text: JSON.stringify(r, null, 1) };
        } catch (e) {
          return { ok: false, text: `error: ${e?.message || e}` };
        }
      },
    });
  }
}
