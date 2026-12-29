# dsh-media-mcp

Let any agent **watch online media**: Bilibili, Douyin (抖音), Xiaohongshu (小红书 / RedNote) and every site [yt-dlp](https://github.com/yt-dlp/yt-dlp) supports.
Platform subtitles first, local Whisper otherwise; timestamped transcripts, frames and in-video search.

It is a thin layer over two proven tools instead of yet another downloader:
[video2agent](https://pypi.org/project/video2agent/) (indexing, ASR, frames, search) and yt-dlp (downloads video2agent doesn't do itself).

One package, three ways to use it:

| Use | How |
|---|---|
| **MCP server** (Claude Code, Gemini CLI, Codex, Cursor…) | `claude mcp add media -- npx -y dsh-media-mcp` |
| **dsh plugin** (hot-reloadable, tools for dsh's own agent) | `dsh plugin add dsh-media-mcp` |
| **Agent skill** `media-watch` (teaches the agent the workflow) | copy `skills/media-watch/` into your skills dir, e.g. `~/.claude/skills/` |

## Requirements
```
pip install -U video2agent yt-dlp     # Python ≥ 3.10
# plus ffmpeg on PATH
```
Run the `media_doctor` tool to check.

## Tools
| Tool | What it does |
|---|---|
| `media_ingest(url, force?)` | Download + transcribe + index a video (or auto-read a Xiaohongshu image/text note). Accepts raw share text. Cached per URL. |
| `media_note(url, force?, comments?, max_comments?)` | Read a Xiaohongshu (RedNote) post: title, author, body text, tags, stats, top comments (with replies), and downloaded images. Cached per URL. |
| `media_transcript(video_id, start?, end?, max_chars?)` | Timestamped transcript range; page with `next_start_ms`. |
| `media_frames(video_id, at? \| start,end? , sheet?)` | Frame images → local paths for the agent to open. |
| `media_search(query, video_id?)` | Timecoded hits in speech / on-screen text. |
| `media_list()` / `media_doctor()` | Library listing (videos + cached notes) / installation check. |

Every result is capped at ~8 KB so it never floods the agent's context.

## Configuration
Environment variables (MCP) or plugin config (dsh):

| Env | Plugin key | Default |
|---|---|---|
| `MEDIA_MCP_VIDEO2AGENT` | `video2agent` | `video2agent` |
| `MEDIA_MCP_YTDLP` | `ytdlp` | `yt-dlp` |
| `MEDIA_MCP_CACHE` | `cacheDir` | `~/.dsh-media-mcp` |
| `MEDIA_MCP_COOKIES_BILIBILI` / `_DOUYIN` / `_XIAOHONGSHU` | `cookiesBilibili` … | — (Netscape cookie files) |
| — | `xhsMinIntervalSec` | `30` |
| `MEDIA_MCP_XHS_CDP` | `xhsCdp` | — (optional logged-in Chromium CDP URL, e.g. `http://127.0.0.1:9222`, used as fallback when Xiaohongshu blocks anonymous fetch) |
| `MEDIA_MCP_XHS_MAX_COMMENTS` | `xhsMaxComments` | `15` |
| `MEDIA_MCP_T2S` (`0` to disable) | `t2s` | on — Chinese text converted to Simplified with OpenCC (Whisper mixes in Traditional) |

**Bilibili** often answers anonymous downloads with HTTP 412/567; give a logged-in cookie file (or run `video2agent biliauth`).
**Xiaohongshu** downloads are serialized and spaced ≥ 30 s apart to stay polite.

### GPU / transcription hooks
Transcription runs inside video2agent (faster-whisper). To route it through your own GPU scheduler, wrap
`video2agent.text.transcribe_with_faster_whisper` with a Python import hook or point `MEDIA_MCP_VIDEO2AGENT` at a wrapper script.

## Limits
- Xiaohongshu video and image/text notes both work anonymously via share links containing `xsec_token` (`media_ingest` downloads video notes straight from mobile SSR `mediaV2`/`og:video` streams without login, falling back to `yt-dlp`; `media_note` returns text, tags, top comments, and downloaded images). Bare `/explore/<id>` links without `xsec_token` require either `MEDIA_MCP_COOKIES_XIAOHONGSHU` or `MEDIA_MCP_XHS_CDP`.
- Douyin image notes are not supported yet.
- Live streams are not supported.
- Respect each platform's terms of service; this tool is for personal research and accessibility.

## License
MIT
