#!/usr/bin/env node
// stdio MCP server: `npx dsh-media-mcp` / `claude mcp add media -- npx -y dsh-media-mcp`
// Configuration via env: MEDIA_MCP_VIDEO2AGENT, MEDIA_MCP_YTDLP, MEDIA_MCP_CACHE, MEDIA_MCP_COOKIES_{BILIBILI,DOUYIN,XIAOHONGSHU}
import { readFileSync } from 'node:fs';
import readline from 'node:readline';
import { TOOLS, config } from '../lib/core.mjs';

const c = config();
const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// CLI mode for agents that only have a shell: media-mcp ingest <url|share text> | note <url|share text>
//   | transcript <id> [start] [end] | frames <id> <at> | search <query> [id] | list | doctor
const [cmd, ...rest] = process.argv.slice(2);
if (cmd) {
  const a = {
    ingest: () => ({ name: 'media_ingest', args: { url: rest.join(' ') } }),
    note: () => ({ name: 'media_note', args: { url: rest.join(' ') } }),
    transcript: () => ({ name: 'media_transcript', args: { video_id: rest[0], start: rest[1], end: rest[2] } }),
    frames: () => ({ name: 'media_frames', args: { video_id: rest[0], at: rest[1] ?? '0' } }),
    search: () => ({ name: 'media_search', args: { query: rest[0], video_id: rest[1] } }),
    list: () => ({ name: 'media_list', args: {} }),
    doctor: () => ({ name: 'media_doctor', args: {} }),
  }[cmd];
  if (!a) { console.error('usage: media-mcp ingest <url> | note <url> | transcript <id> [start] [end] | frames <id> <at> | search <query> [id] | list | doctor\n(no args = stdio MCP server)'); process.exit(2); }
  const { name, args } = a();
  const r = await TOOLS.find((t) => t.name === name).call(c, args);
  process.stdout.write(`${JSON.stringify(r, null, 1)}\n`);
  process.exit(r?.ok === false ? 1 : 0);
}
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} },
      serverInfo: { name: 'dsh-media-mcp', version: pkgVersion },
      instructions: 'Watch online videos and read Xiaohongshu posts. Call media_ingest(url) for videos (or media_note(url) for Xiaohongshu image/text notes with text, comments, and images), then media_transcript / media_frames / media_search with the returned video_id. Do not re-ingest the same URL. Xiaohongshu downloads are rate-limited; avoid bursts.' } });
  } else if (method === 'tools/list') {
    send({ id, result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } });
  } else if (method === 'tools/call') {
    const tool = TOOLS.find((t) => t.name === params?.name);
    if (!tool) { send({ id, error: { code: -32602, message: `unknown tool ${params?.name}` } }); return; }
    try {
      const r = await tool.call(c, params.arguments ?? {});
      send({ id, result: { content: [{ type: 'text', text: JSON.stringify(r, null, 1) }], isError: r?.ok === false } });
    } catch (e) {
      send({ id, result: { content: [{ type: 'text', text: `error: ${e?.stack || e}` }], isError: true } });
    }
  } else if (method === 'ping') {
    send({ id, result: {} });
  } else if (id !== undefined) {
    send({ id, error: { code: -32601, message: `unknown method ${method}` } });
  }
});
