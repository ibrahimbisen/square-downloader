// content_ui.js — isolated world. Draws the Square Downloader button + menu in
// the YouTube player, drives the MAIN-world capture hook over window.postMessage,
// then streams the captured tracks to the offscreen ffmpeg worker for muxing.
(function () {
  const BTN_ID = 'ytdl-btn';
  // Clips up to this length get an exact (re-encoded) cut; longer ones are copied
  // instantly and start at the keyframe before the requested point. Re-encoding costs
  // roughly the clip's own length at 1080p, so ~1 minute is a comfortable ceiling.
  const EXACT_CUT_MAX_SEC = 60;
  let reqSeq = 1;
  const pending = new Map();

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || ev.data.__ytdl_from_hook !== true) return;
    const p = pending.get(ev.data.reqId);
    if (p) p(ev.data);
  });
  function callHook(cmd, extra) {
    return new Promise((resolve) => {
      const reqId = reqSeq++;
      pending.set(reqId, resolve);
      window.postMessage(Object.assign({ __ytdl_to_hook: true, cmd, reqId }, extra || {}), '*');
    });
  }
  // download drives streaming progress + a final result
  function download(params, onProgress) {
    return new Promise((resolve, reject) => {
      const reqId = reqSeq++;
      const handler = (ev) => {
        if (ev.source !== window || !ev.data || ev.data.__ytdl_from_hook !== true || ev.data.reqId !== reqId) return;
        const d = ev.data;
        if (d.progress != null && !d.done) { onProgress(d); return; }
        window.removeEventListener('message', handler);
        if (d.ok && d.done) resolve(d); else reject(new Error(d.error || 'capture failed'));
      };
      window.addEventListener('message', handler);
      window.postMessage(Object.assign({ __ytdl_to_hook: true, cmd: 'download', reqId }, params), '*');
    });
  }

  // ---- time helpers --------------------------------------------------------
  function fmtTime(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h + ':' + pad(m) + ':' + pad(s);
  }
  function parseTime(str) {
    const parts = String(str).trim().split(':').map((p) => Number(p));
    if (!parts.length || parts.some((n) => Number.isNaN(n))) return null;
    let s = 0; for (const p of parts) s = s * 60 + p;
    return s;
  }

  // ---- dom helpers (no innerHTML — the page enforces Trusted Types) ---------
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  // ---- inline panel --------------------------------------------------------
  // Mounted in the page flow directly under the player rather than inside the
  // player chrome, so it stays visible and never overlaps the video controls.
  const WRAP_ID = 'ytdl-wrap';
  let overEl = null;
  function closeOver() { if (overEl) { overEl.remove(); overEl = null; } }

  function fmtSize(bytes, exact) {
    if (!bytes) return '';
    const mb = bytes / (1024 * 1024);
    const t = mb >= 1024 ? (mb / 1024).toFixed(2) + ' GB' : mb.toFixed(2) + ' MB';
    return (exact ? '' : '~') + t;
  }
  function noteSvg() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'ytdl-note');
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('d', 'M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z');
    svg.appendChild(path);
    return svg;
  }
  function chevSvg() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'ytdl-chev');
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '2');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('d', 'M6 15l6-6 6 6');
    svg.appendChild(path);
    return svg;
  }
  function makeRow(opt) {
    const row = el('div', 'ytdl-row');
    const badge = el('span', 'ytdl-badge', opt.badge);
    row.appendChild(badge);
    if (opt.hd) badge.appendChild(el('sup', 'ytdl-hd', 'HD'));
    row.appendChild(el('span', 'ytdl-desc', opt.desc));
    if (opt.kind === 'audio') row.appendChild(noteSvg());
    return row;
  }

  // Where to sit: directly under the player, above the title block.
  function mountPoint() {
    const inner = document.querySelector('#primary-inner');
    if (inner) {
      const below = inner.querySelector('#below');
      if (below) return { parent: inner, before: below };
    }
    const below = document.querySelector('#below');
    if (below) return { parent: below, before: below.firstChild };
    return null;
  }

  function removeWrap() {
    closeOver();
    const w = document.getElementById(WRAP_ID);
    if (w) w.remove();
    document.removeEventListener('click', onDocClick, true);
  }
  function onDocClick(e) {
    const w = document.getElementById(WRAP_ID);
    if (!w) return;
    if (!w.contains(e.target)) {
      closeOver();
      const l = w.querySelector('.ytdl-list');
      if (l) l.classList.remove('open');
    }
  }

  async function populate(wrap, attempt) {
    attempt = attempt || 0;
    const info = await callHook('info');
    const fmts = await callHook('formats');
    const duration = Math.floor((info && info.duration) || 0);
    const vids = (fmts && fmts.video) || [];
    // The player may not have published its format table yet on a cold load.
    if (!vids.length && attempt < 8) {
      setTimeout(() => { if (wrap.isConnected) populate(wrap, attempt + 1); }, 500);
      if (attempt > 0) return;
    }
    const { transcode = false, withSubs = false } = await chrome.storage.local.get(['transcode', 'withSubs']);
    let transcodeState = !!transcode;

    const opts = [];
    if (vids.length) {
      vids.forEach((v) => opts.push({
        kind: 'video', height: v.height, badge: v.label, hd: v.height >= 720,
        desc: [
          v.width && v.height ? v.width + 'x' + v.height : '',
          v.fps ? v.fps + 'FPS' : '',
          fmtSize(v.bytes, v.exact),
        ].filter(Boolean).join(' - '),
      }));
    } else {
      ((info && info.heights) || [1080, 720]).slice().sort((a, b) => b - a).forEach((h) => opts.push({
        kind: 'video', height: h, badge: h + 'p', hd: h >= 720, desc: 'mp4',
      }));
    }
    const aud = ((fmts && fmts.audio) || [])[0];
    opts.push({
      kind: 'audio', badge: 'Audio',
      desc: 'MP3' + (aud ? ' - ' + fmtSize(aud.bytes, aud.exact) : ''),
    });

    let sel = opts.findIndex((o) => o.kind === 'video' && o.height === 1080);
    if (sel < 0) sel = 0;

    // rebuild contents (populate may run again after a retry)
    while (wrap.firstChild) wrap.removeChild(wrap.firstChild);

    // --- dropdown list, opens upward over the video ---
    const list = el('div', 'ytdl-list');
    const rows = [];
    opts.forEach((opt, idx) => {
      const row = makeRow(opt);
      row.addEventListener('click', (ev) => {
        ev.stopPropagation();
        sel = idx;
        rows.forEach((r, k) => r.classList.toggle('sel', k === sel));
        syncBar();
        list.classList.remove('open');
      });
      rows.push(row);
      list.appendChild(row);
    });
    if (rows[sel]) rows[sel].classList.add('sel');
    wrap.appendChild(list);

    // --- clip range ---
    const frag = el('div', 'ytdl-frag');
    const inStart = document.createElement('input');
    const inEnd = document.createElement('input');
    inStart.className = inEnd.className = 'ytdl-time';
    inStart.value = fmtTime(0);
    inEnd.value = fmtTime(duration);
    [inStart, inEnd].forEach((x) => x.addEventListener('click', (ev) => ev.stopPropagation()));
    frag.appendChild(el('span', 'ytdl-frag-lbl', 'Clip'));
    frag.appendChild(inStart);
    frag.appendChild(el('span', 'ytdl-frag-dash', '—'));
    frag.appendChild(inEnd);
    wrap.appendChild(frag);

    function fragment() {
      let a = parseTime(inStart.value);
      let b = parseTime(inEnd.value);
      if (a == null) a = 0;
      if (b == null || b <= 0) b = duration;
      a = Math.max(0, Math.min(a, duration));
      b = Math.max(a + 1, Math.min(b, duration));
      return { start: a, end: b };
    }

    // --- always-visible bar ---
    const bar = el('div', 'ytdl-bar');
    const pick = el('button', 'ytdl-pick');
    const pickBadge = el('span', 'ytdl-badge');
    const pickDesc = el('span', 'ytdl-desc');
    pick.appendChild(pickBadge);
    pick.appendChild(pickDesc);
    pick.appendChild(chevSvg());
    pick.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closeOver();
      list.classList.toggle('open');
    });
    function syncBar() {
      const o = opts[sel];
      if (!o) return;
      pickBadge.textContent = o.badge;
      if (o.hd) pickBadge.appendChild(el('sup', 'ytdl-hd', 'HD'));
      pickDesc.textContent = o.desc;
      pick.dataset.desc = o.desc;
    }
    syncBar();

    // Subtitles ride along with the download rather than being a separate action.
    const subsLbl = el('label', 'ytdl-check');
    const subsBox = document.createElement('input');
    subsBox.type = 'checkbox';
    subsBox.checked = !!withSubs;
    subsBox.addEventListener('change', () => chrome.storage.local.set({ withSubs: subsBox.checked }));
    subsLbl.appendChild(subsBox);
    subsLbl.appendChild(el('span', null, 'Subtitles'));
    subsLbl.addEventListener('click', (ev) => ev.stopPropagation());

    const dl = el('button', 'ytdl-dl', 'Download');
    const more = el('button', 'ytdl-more', '⋮');

    function run(saveAs) {
      const o = opts[sel];
      if (!o) return;
      const f = fragment();
      closeOver();
      list.classList.remove('open');
      startDownload({
        format: o.kind === 'audio' ? 'mp3' : 'mp4',
        height: o.kind === 'audio' ? null : o.height,
        start: f.start, end: f.end, saveAs: !!saveAs, withSubs: subsBox.checked,
      }, info);
    }
    dl.addEventListener('click', (ev) => { ev.stopPropagation(); run(false); });

    more.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (overEl) { closeOver(); return; }
      list.classList.remove('open');
      overEl = el('div', 'ytdl-over');
      const add = (label, fn, checked) => {
        const it = el('div', 'ytdl-over-item' + (checked ? ' on' : ''), label);
        it.addEventListener('click', (e2) => { e2.stopPropagation(); fn(); });
        overEl.appendChild(it);
      };
      add('Save as…', () => run(true));
      add('Clip range', () => { frag.classList.toggle('show'); closeOver(); },
        frag.classList.contains('show'));
      add('H.264 (compatible, slower)', () => {
        transcodeState = !transcodeState;
        chrome.storage.local.set({ transcode: transcodeState });
        closeOver();
      }, transcodeState);
      bar.appendChild(overEl);
    });

    bar.appendChild(pick);
    bar.appendChild(subsLbl);
    bar.appendChild(dl);
    bar.appendChild(more);
    wrap.appendChild(bar);
  }

  function ensureBar() {
    if (!/\/watch/.test(location.pathname)) { removeWrap(); return; }
    if (document.getElementById(WRAP_ID)) return;
    const mp = mountPoint();
    if (!mp) return;
    const wrap = el('div');
    wrap.id = WRAP_ID;
    mp.parent.insertBefore(wrap, mp.before);
    document.addEventListener('click', onDocClick, true);
    populate(wrap).catch((e) => console.error('[Square]', e));
  }

  // ---- progress ------------------------------------------------------------
  // Rendered inside the picker in the bar rather than as a separate floating
  // card, so the extension only ever occupies one place on the page.
  function toast() {
    const wrap = document.getElementById(WRAP_ID);
    const pick = wrap && wrap.querySelector('.ytdl-pick');
    const desc = pick && pick.querySelector('.ytdl-desc');
    const dlBtn = wrap && wrap.querySelector('.ytdl-dl');
    let fill = pick && pick.querySelector('.ytdl-fill');
    if (pick && !fill) {
      fill = el('div', 'ytdl-fill');
      pick.insertBefore(fill, pick.firstChild);
    }
    return {
      set(txt, pct) {
        if (!pick) return;
        pick.classList.add('busy');
        if (dlBtn) dlBtn.disabled = true;
        desc.textContent = txt;
        fill.style.width = Math.round((pct || 0) * 100) + '%';
      },
      hide(delay) {
        setTimeout(() => {
          if (!pick) return;
          pick.classList.remove('busy');
          if (dlBtn) dlBtn.disabled = false;
          fill.style.width = '0%';
          // restore the quality line the picker normally shows
          if (desc) desc.textContent = pick.dataset.desc || '';
        }, delay || 0);
      },
    };
  }

  function safeName(s) {
    return (s || 'video').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  }
  function fragSuffix(start, end, duration) {
    if (start <= 0 && end >= duration - 0.5) return '';
    return ' (' + fmtTime(start).replace(/:/g, '.') + '-' + fmtTime(end).replace(/:/g, '.') + ')';
  }

  async function downloadSubtitles(info) {
    const t = toast();
    t.set('Opening transcript…', 0.3);
    try {
      const res = await callHook('subtitles');
      if (!res || !res.ok) throw new Error((res && res.error) || 'no subtitles available');
      const filename = safeName(info.title) + ' [' + (res.lang || 'txt') + '].txt';
      // small text → a data URL is enough; BOM keeps Cyrillic correct on Windows
      const url = 'data:text/plain;charset=utf-8,' + encodeURIComponent('﻿' + res.text);
      const save = await chrome.runtime.sendMessage({ t: 'ytdl-save', url, filename });
      if (!save || !save.ok) throw new Error((save && save.error) || 'could not save file');
      t.set('Done: ' + filename, 1);
      t.hide(4000);
    } catch (err) {
      t.set('Error: ' + (err.message || err), 1);
      t.hide(6000);
      console.error('[Square]', err);
    }
  }

  async function startDownload(opts, info) {
    const { format, height, start, end, saveAs, withSubs } = opts;
    const duration = Math.floor(info.duration || 0);
    const isMp3 = format === 'mp3';
    const label = isMp3 ? 'MP3' : height + 'p';
    const t = toast();
    t.set('Preparing ' + label + ' — fetching segments…', 0.02);

    const { transcode = false } = await chrome.storage.local.get('transcode');

    const onProg = (msg) => {
      if (msg && msg.t === 'ytdl-progress') {
        t.set((isMp3 ? 'Encoding MP3… ' : 'Exact trim (re-encoding)… ') +
          Math.round(msg.value * 100) + '%', 0.55 + msg.value * 0.45);
      }
    };
    chrome.runtime.onMessage.addListener(onProg);
    try {
      const result = await download({ height, format, start, end }, (d) => {
        t.set('Fetching segments ' + label + '… ' + Math.round(d.progress * 100) + '%', d.progress * 0.5);
      });

      const ext = isMp3 ? '.mp3' : '.mp4';
      const filename = safeName(info.title) + (isMp3 ? '' : ' [' + height + 'p]') +
        fragSuffix(start, end, duration) + ext;

      // Capture starts at a segment boundary at or before `start`, so trimming must be
      // RELATIVE to the captured file — ffmpeg's -ss counts from the file's own start,
      // not from the video's absolute timeline.
      const capturedFrom = typeof result.capturedFrom === 'number' ? result.capturedFrom : start;
      const trimStart = Math.max(0, start - capturedFrom);
      const trimDuration = Math.max(0, end - start);
      const isFragment = start > 0 || end < duration - 0.5;

      // A copied stream can only start on a keyframe, so an exact start needs
      // re-encoding. That costs roughly the clip's own length, so we only do it
      // automatically for short clips; longer ones stay instant and start at the
      // keyframe just before the requested point.
      const needsExactCut = isFragment && trimStart > 0.3;
      const shortEnough = trimDuration > 0 && trimDuration <= EXACT_CUT_MAX_SEC;
      const exactCut = !isMp3 && needsExactCut && shortEnough;
      const doTranscode = isMp3 ? true : (!!transcode || exactCut);
      const alignedStart = !isMp3 && needsExactCut && !doTranscode;

      t.set(isMp3 ? 'Encoding MP3…'
        : (exactCut ? 'Exact clip trim (re-encoding)…'
          : (transcode ? 'Re-encoding to H.264 (slower than the video itself)…'
            : 'Merging tracks…')), 0.55);

      const res = await muxViaOffscreen({
        format,
        video: isMp3 ? null : result._v,
        audio: result._a,
        videoMime: result.video && result.video.mime,
        audioMime: result.audio && result.audio.mime,
        filename, saveAs: !!saveAs, transcode: doTranscode, quickEncode: exactCut && !transcode,
        trimStart,
        // only limit duration when a real fragment was requested
        trimDuration: isFragment ? trimDuration : 0,
      });

      if (!res || !res.ok) throw new Error(res && res.error || 'mux failed');
      t.set('Done: ' + (res.filename || filename) +
        (alignedStart ? ' — start aligned to nearest keyframe' : ''), 1);
      if (withSubs) {
        // the video is already saved; a subtitle failure must not read as a
        // failed download, so it reports itself and does not throw upward
        await downloadSubtitles(info);
      } else {
        t.hide(alignedStart ? 7000 : 4000);
      }
    } catch (err) {
      t.set('Error: ' + (err.message || err), 1);
      t.hide(6000);
      console.error('[Square]', err);
    } finally {
      chrome.runtime.onMessage.removeListener(onProg);
    }
  }

  // ---- transfer to offscreen ffmpeg ---------------------------------------
  function b64encode(u8) {
    let s = '';
    const STEP = 0x8000;
    for (let i = 0; i < u8.length; i += STEP) {
      s += String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + STEP, u8.length)));
    }
    return btoa(s);
  }

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // The ffmpeg side lives in an offscreen document that the service worker creates on
  // demand. Only that document answers begin/chunk/finalize, so sending before it is
  // listening rejects with a bare "message port closed". Wait for it to answer a ping
  // first — and give a failed send one more try, since the worker may have been asleep.
  async function offscreenReady(timeoutMs = 8000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try {
        const r = await chrome.runtime.sendMessage({ t: 'ytdl-ping' });
        if (r && r.ok) return true;
      } catch (e) { /* not listening yet */ }
      await wait(200);
    }
    return false;
  }

  async function sendToOffscreen(msg, retries = 1) {
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const r = await chrome.runtime.sendMessage(msg);
        if (r) return r;                     // includes negative answers — those are real
        lastErr = new Error('no response from the ffmpeg handler');
      } catch (e) { lastErr = e; }
      if (attempt < retries) {
        try { await chrome.runtime.sendMessage({ t: 'ytdl-ensure' }); } catch (e) {}
        await wait(300);
      }
    }
    throw lastErr || new Error('ffmpeg handler is not responding');
  }

  async function muxViaOffscreen(job) {
    const CHUNK = 4 * 1024 * 1024;
    await chrome.runtime.sendMessage({ t: 'ytdl-ensure' });
    if (!await offscreenReady()) throw new Error('ffmpeg handler failed to start');

    await sendToOffscreen({
      t: 'ytdl-begin', filename: job.filename, format: job.format, saveAs: !!job.saveAs,
      videoMime: job.videoMime, audioMime: job.audioMime,
      transcode: !!job.transcode, quickEncode: !!job.quickEncode,
      trimStart: job.trimStart || 0, trimDuration: job.trimDuration || 0,
    });

    let seq = 0; // lets the receiver drop a repeated chunk instead of doubling the data
    const sendTrack = async (name, buf) => {
      if (!buf) return;
      const view = new Uint8Array(buf);
      for (let off = 0; off < view.length; off += CHUNK) {
        const slice = view.subarray(off, Math.min(off + CHUNK, view.length));
        const r = await sendToOffscreen({ t: 'ytdl-chunk', track: name, seq, b64: b64encode(slice) });
        if (!r || !r.ok) {
          throw new Error('data transfer interrupted (' + name + ')' + (r && r.error ? ': ' + r.error : ''));
        }
        seq++;
      }
    };
    await sendTrack('video', job.video);
    await sendTrack('audio', job.audio);
    // No retry here: a repeated finalize would re-run ffmpeg on already-freed data.
    return sendToOffscreen({ t: 'ytdl-finalize' }, 0);
  }

  const mo = new MutationObserver(() => ensureBar());
  mo.observe(document.documentElement, { childList: true, subtree: true });
  // A new video reuses the same DOM, so tear the panel down and rebuild it
  // against the new format table rather than leaving stale sizes on screen.
  document.addEventListener('yt-navigate-finish', () => { removeWrap(); ensureBar(); });
  ensureBar();
})();
