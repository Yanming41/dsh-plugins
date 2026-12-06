---
name: media-watch
description: Watch and understand online videos from Bilibili, Douyin (抖音), Xiaohongshu (小红书/RedNote) and any yt-dlp site through the dsh-media-mcp tools. Use whenever the user shares a video link or share text ("复制打开抖音…", b23.tv, xhslink), asks "帮我看看这个视频", wants a summary, quotes with timestamps, or what is shown on screen at some moment.
---

# media-watch

Tools come from the `dsh-media-mcp` MCP server (`media_*`). If they are missing, tell the user to install it:
`claude mcp add media -- npx -y dsh-media-mcp` (needs `pip install video2agent yt-dlp` and ffmpeg).

## Workflow
1. **`media_ingest(url)`** once per link. Paste the raw share text if that is what you got — the URL is extracted.
   First call takes minutes (download + subtitles or Whisper); the same URL again returns from cache in seconds.
   The result already contains title, duration, chapters and the first ~4000 chars of transcript — often enough to answer.
2. Need more text? **`media_transcript(video_id, start, end)`**; page with `next_start_ms`. Don't pull the whole transcript of a long video if one range answers the question.
3. Need to *see* something (slides, code, product, on-screen text)? **`media_frames(video_id, at="mm:ss")`** then open the returned image path. Use `sheet:true` for a quick visual overview.
4. Looking for where something is said? **`media_search(query, video_id)`** instead of reading everything.

## Rules
- Quote with timestamps (`03:30`) so the user can jump there.
- Output is converted to Simplified Chinese, but Whisper may still have homophone errors (e.g. 自闭亮→自变量); fix obvious ones silently, flag uncertain ones.
- Xiaohongshu is rate-limited (≥30 s between downloads). Never batch-ingest many XHS links.
- Xiaohongshu image/text notes (图文笔记) come back as `kind:"note"` with `desc` and local `images` — open the images, the details are often in them. Douyin image notes are not supported yet (`E_NOT_VIDEO`).
- On any error, report the `error.code` and `remedy`; never invent content you didn't get from the tools.
- `media_doctor` checks the installation and cookie files.
