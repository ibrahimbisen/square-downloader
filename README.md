# Square Downloader

A Chrome/Brave extension (Manifest V3) that downloads YouTube video, audio and
subtitles by capturing the player's own stream. Everything runs locally in your
browser — no server, no `yt-dlp`, no account, no paywall.

It adds a bar directly under the player: pick a quality, tick subtitles if you
want them, hit Download.

![Square Downloader below the YouTube player](docs/hero.png)

---

## 100% open source

Every line of code that runs in your browser is in this repository. There is no
backend, no telemetry, and no paid tier. You can read all of it, change it, and
build from it — that is what the GPL guarantees.

This matters because the extension this UI is modelled on, **Tubly Downloader**,
is not open source despite appearances:

- Its public repository publishes only a popup shell. The `manifest.json` there
  declares `src/background.js` and `src/content.js`, and neither file exists in
  the repository — the working code ships only in the paid `.crx`.
- The paid extension requests host permissions for its own backend and sends
  requests there. Downloads route through a server you don't control.
- 720p and 1080p sit behind a paywall.

Square Downloader has none of that. Its permissions are `downloads`, `offscreen`
and `storage`, its host access is limited to `www.youtube.com`, and the source
contains no network calls to any host — the only URL literal anywhere in the
codebase is the SVG namespace string. Verify it yourself:

```bash
grep -rnE '\b(fetch|XMLHttpRequest|WebSocket|sendBeacon)\s*\(' extension/*.js
grep -rohE 'https?://[a-zA-Z0-9._/-]+' extension/*.js | sort -u
```

## Features

- **Video** — every quality the player can decode, up to 4K where the video
  offers it in VP9, saved as `.mp4`
- **Audio** — `.mp3`
- **Subtitles** — a checkbox in the bar; tick it and a `.txt` transcript is saved
  alongside the video
- **Clip range** — set a start and end, and only that range is fetched. Ten
  seconds out of an hour-long video takes seconds
- **Save as…** — choose the destination instead of using the default folder
- **Format** — "Fast" (VP9 in mp4, no re-encoding) or H.264 for older players

## What it looks like

### The bar

Sits in the page under the player — always visible, never covering the video
controls.

![The Square Downloader bar](docs/bar.png)

### Quality picker

Every quality the video actually offers, with real resolution, frame rate and
file size read from the player's own format table. Nothing is greyed out, and
nothing costs money.

![Quality list showing 2160p through 144p and audio](docs/qualities.png)

### Options

Save as…, clip range, and an H.264 toggle for older players.

![Overflow menu](docs/menu.png)

### Progress, in place

Downloads report inside the bar itself rather than in a separate floating panel.
Here a clipped 8-second range has just finished.

![A completed download shown in the bar](docs/progress.png)

### Dark theme

Follows YouTube's own theme.

![Dark theme](docs/dark.png)

<sub>Screenshots use <a href="https://peach.blender.org/">Big Buck Bunny</a>
(© Blender Foundation, <a href="https://creativecommons.org/licenses/by/3.0/">CC BY 3.0</a>).</sub>

## Recommended: Brave, or an ad blocker

**Use this with [Brave](https://brave.com/) or an ad blocker such as
[uBlock Origin](https://ublockorigin.com/) enabled.**

This is not a preference — it is a requirement for reliable capture. Without ad
blocking, YouTube splices ad breaks directly into the media stream, which makes
the capture unstable or aborts it partway. Brave blocks these by default via
Shields, so no extra setup is needed there.

## Install

Not on the Chrome Web Store — Google does not allow YouTube downloaders there.
Load it unpacked:

1. Clone or download this repository
2. Open `chrome://extensions` (or `brave://extensions`)
3. Enable **Developer mode**
4. Click **Load unpacked** and select the **`extension/`** folder
5. Open any `youtube.com/watch` page — the bar appears under the player

## How it works

YouTube no longer serves HD as a single fetchable file. Under the SABR protocol,
video and audio arrive as separate encrypted streams that the player decrypts and
stitches together in memory through Media Source Extensions, so there is no file
URL to request. This extension hooks in after the data is already decrypted:

1. `content_hook.js` runs before the player and captures media segments at
   `SourceBuffer.appendBuffer`. The player is steered toward VP9, which the
   bundled ffmpeg build can process.
2. To download, the extension locks the chosen quality and seeks along the
   buffered region until it has every segment of the selected range.
3. `offscreen.js` runs `ffmpeg.wasm` and assembles the file — a fast `-c copy`
   remux by default, re-encoding only for `.mp3` and H.264.
4. Subtitles are read from the transcript panel, which is already rendered into
   the page, so no tokens or request interception are involved.

## Limitations

These are consequences of capturing from the player rather than fetching files.
They are not artificial limits, and no paid tier removes them:

- **Capture takes time proportional to video length**, since it works by seeking
  through the buffer.
- **4K only when the video offers it in VP9.** Many newer 4K uploads are AV1 at
  the top tiers, which the bundled ffmpeg cannot process — those cap at 1080p.
- **Long 4K videos may fail during the merge.** `ffmpeg.wasm` holds both input
  tracks and the output in memory, with roughly a 2 GB ceiling.
- In "Fast" mode the `.mp4` contains VP9/Opus. It plays in Chrome, Brave, VLC and
  modern players; use H.264 for older ones.
- Works on `youtube.com/watch` pages.

## Credits

Square Downloader is based on **[Triangle Downloader](https://github.com/HelpFreedom/Triangle-Downloader)**
by **Black Triangle** ([@HelpFreedom](https://github.com/HelpFreedom)), released
under the GPL-3.0.

The entire capture engine — the `appendBuffer` hook, the quality-locking and
buffer-seeking capture loop, the offscreen ffmpeg muxing pipeline, and the
transcript reader — is their work. That engine is the hard part of this problem
and it is solved well. Thank you for building it and for releasing it under a
license that made this possible.

### Changes from upstream

- Rebuilt the in-page interface: a persistent bar below the player, replacing the
  menu inside the player controls
- Quality list is driven by the player's own format table, showing real
  resolution, frame rate and file size per quality
- Exposed every capture-capable quality (144p–2160p) rather than 720p/1080p only
- Subtitles became a checkbox that downloads alongside the video
- Added "Save as…"
- Download progress renders inside the bar instead of a separate floating card
- Interface and messages translated to English; subtitle track preference set to
  English
- Renamed, with new icons

## Third-party components

`extension/vendor/ffmpeg/` contains builds of
[ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) — the `@ffmpeg/ffmpeg`
and `@ffmpeg/core` packages, single-threaded build.

## License

**GNU General Public License v3.0** — see [LICENSE](LICENSE).

Inherited from Triangle Downloader and kept deliberately. Any fork or derivative
of this project must also remain open source under the GPL.
