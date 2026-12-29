// Plays the rendered film by scroll. The film is one small video file; a few frames around the playhead
// are decoded at a time, so it can be scrubbed both ways at full sharpness.
export class Film {
  constructor(canvas, { src, keep, maxDpr }) {
    this.c = canvas; canvas.film = this; this.g = canvas.getContext('2d', { alpha: false }); this.src = src; this.keep = keep; this.maxDpr = maxDpr;
    this.frames = new Map(); this.pending = []; this.starts = []; this.loaded = 0; this.at = 0; this.way = 1; this.shown = -1; this.count = 0;
    new ResizeObserver(() => this.size()).observe(canvas); this.size();
  }
  size() {
    const d = Math.min(devicePixelRatio || 1, this.maxDpr), w = Math.round(this.c.clientWidth * d), h = Math.round(this.c.clientHeight * d);
    if (w && h && (this.c.width !== w || this.c.height !== h)) { this.c.width = w; this.c.height = h; this.shown = -1; this.paint(); }
  }
  async load(opening, lasts, ready) {
    const index = await (await fetch(this.src + '.json?v=5')).json();
    let sum = index.start; this.starts = index.sizes.map((n) => (sum += n) - n); this.count = index.sizes.length; this.marks = index.marks || [[0, 0], [1, this.count - 1]];
    const config = { codec: index.codec, description: Uint8Array.from(atob(index.setup), (c) => c.charCodeAt(0)), optimizeForLatency: true };
    const able = 'VideoDecoder' in window && (await VideoDecoder.isConfigSupported(config).catch(() => null))?.supported;
    if (!able) return this.fallback(ready);
    this.decoder = new VideoDecoder({ output: (f) => this.take(f), error: () => this.fallback(ready) }); this.decoder.configure(config);
    this.bytes = new Uint8Array(sum); this.index = index;
    const enough = this.starts[Math.min(this.count - 1, Math.ceil(this.place(opening)) + index.group)];
    const reader = (await fetch(this.src + '.mp4?v=5')).body.getReader(), begun = performance.now(); let told = false;
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      this.bytes.set(value.subarray(0, sum - this.loaded), this.loaded); this.loaded = Math.min(sum, this.loaded + value.length);
      this.work(); if (!told && this.ahead(enough, performance.now() - begun, lasts)) { told = true; this.primed(ready); }
    }
    if (!told) this.primed(ready);
  }
  // True once the opening can play to its end without catching up with the download
  ahead(enough, spent, lasts) {
    if (this.loaded >= enough) return true;
    if (spent < 250 || this.loaded < this.starts[this.index.group * 4]) return false;
    const rate = this.loaded / spent * .75;
    for (let t = .1; t <= 1; t += .1) if (this.loaded + rate * lasts * t < enough * Math.min(1, t * t * (3 - 2 * t) + .06)) return false;
    return true;
  }
  // Wait for the first pictures, so playback never starts ahead of the decoder
  primed(ready) {
    const n = Math.min(this.count, Math.min(this.keep, this.index.group * 3)), t0 = performance.now();
    const look = () => { if (this.video) return; this.work(); this.frames.size >= n || performance.now() - t0 > 3000 ? ready() : setTimeout(look, 30); }; look();
  }
  take(frame) {
    const n = Math.round(frame.timestamp / 1000);
    this.pending.push(createImageBitmap(frame).then((b) => { frame.close(); this.frames.get(n)?.close(); this.frames.set(n, b); this.paint(); }, () => frame.close()));
  }
  // The film holds more frames where it moves fastest: marks say which frame sits at which position
  place(p) {
    const m = this.marks || [[0, 0], [1, 0]]; let i = 1; while (i < m.length - 1 && p > m[i][0]) i++;
    const [a, x] = m[i - 1], [b, y] = m[i]; return x + (y - x) * (p - a) / (b - a);
  }
  // p: 0..1 through the film
  seek(p) {
    const f = this.place(Math.max(0, Math.min(1, p)));
    if (f !== this.at) this.way = f > this.at ? 1 : -1;
    this.at = f;
    if (this.video) { const t = (f + .5) / 60; if (!this.video.seeking && Math.abs(this.video.currentTime - t) > .008) this.video.currentTime = t; return; }
    this.work(); this.paint();
  }
  async work() {
    const x = this.index; if (this.working || !x || this.decoder?.state !== 'configured') return;
    this.working = true;
    for (;;) {
      const here = Math.floor(Math.round(this.at) / x.group), near = [0, 1, 2, -1].map((d) => here + d * this.way).slice(0, Math.max(2, Math.floor(this.keep / x.group)));
      const g = near.find((g) => {
        const end = Math.min(this.count, (g + 1) * x.group) - 1;
        if (g < 0 || g * x.group >= this.count || this.starts[end] + x.sizes[end] > this.loaded) return false;
        for (let f = g * x.group; f <= end; f++) if (!this.frames.has(f)) return true;
        return false;
      });
      if (g === undefined) break;
      for (let f = g * x.group; f < Math.min(this.count, (g + 1) * x.group); f++)
        this.decoder.decode(new EncodedVideoChunk({ type: f % x.group ? 'delta' : 'key', timestamp: f * 1000, data: this.bytes.subarray(this.starts[f], this.starts[f] + x.sizes[f]) }));
      try { await this.decoder.flush(); await Promise.all(this.pending.splice(0)); } catch { break; }
      const far = [...this.frames.keys()].filter((f) => !near.includes(Math.floor(f / x.group)) && f !== this.shown).sort((a, b) => Math.abs(b - this.at) - Math.abs(a - this.at));
      for (const f of far.slice(0, Math.max(0, this.frames.size - this.keep))) { this.frames.get(f).close(); this.frames.delete(f); }
    }
    this.working = false;
  }
  fallback(ready) {
    if (this.video) return;
    const v = this.video = document.createElement('video'); v.muted = v.playsInline = true; v.preload = 'auto'; v.src = this.src + '.mp4?v=5';
    v.addEventListener('seeked', () => { this.shown = -1; this.paint(); }); v.addEventListener('loadeddata', () => { this.shown = -1; this.paint(); ready(); }, { once: true });
  }
  paint() {
    let b, id;
    if (this.video) { if (this.video.readyState < 2) return; b = this.video; id = -2; }
    else {
      let gap = 1e9;
      for (const i of this.frames.keys()) { const d = Math.abs(i - this.at); if (d < gap) { gap = d; id = i; } }
      if (id === undefined || id === this.shown) return; b = this.frames.get(id);
    }
    const { width: W, height: H } = this.c, bw = b.videoWidth || b.width, bh = b.videoHeight || b.height, s = Math.max(W / bw, H / bh);
    this.g.imageSmoothingQuality = 'high'; this.g.drawImage(b, (W - bw * s) / 2, (H - bh * s) / 2, bw * s, bh * s); this.shown = id;
  }
}
