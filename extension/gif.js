'use strict';
// Claudezilla GIF export (gif_creator). Draws the recorded frames with optional
// overlays (click circles, drag arrows, action labels, a progress bar, a watermark),
// builds one 256-colour palette from all of them and writes an animated GIF89a.
// Plain JavaScript, no dependencies, runs in the background page.

/* exported ClaudezillaGif */
const ClaudezillaGif = (() => {
  const ACCENT = [217, 119, 87];
  const MAX_WIDTH = 800;

  async function bitmapOf(dataUrl) {
    return createImageBitmap(await (await fetch(dataUrl)).blob());
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function drawOverlays(ctx, f, i, n, W, H, k, o) {
    const accent = `rgb(${ACCENT.join(',')})`;
    if (o.showClickIndicators && f.click) {
      const x = f.click.x * k;
      const y = f.click.y * k;
      ctx.lineWidth = 3;
      ctx.strokeStyle = accent;
      ctx.fillStyle = 'rgba(217,119,87,0.35)';
      ctx.beginPath();
      ctx.arc(x, y, 14, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.arc(x, y, 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
    if (o.showDragPaths && f.drag) {
      const [a, b] = f.drag;
      const x1 = a.x * k;
      const y1 = a.y * k;
      const x2 = b.x * k;
      const y2 = b.y * k;
      ctx.strokeStyle = 'rgb(220,38,38)';
      ctx.fillStyle = 'rgb(220,38,38)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      const ang = Math.atan2(y2 - y1, x2 - x1);
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - 12 * Math.cos(ang - 0.45), y2 - 12 * Math.sin(ang - 0.45));
      ctx.lineTo(x2 - 12 * Math.cos(ang + 0.45), y2 - 12 * Math.sin(ang + 0.45));
      ctx.closePath();
      ctx.fill();
    }
    if (o.showActionLabels && f.label) {
      ctx.font = '600 14px system-ui, -apple-system, "Segoe UI", sans-serif';
      const text = f.label.length > 70 ? f.label.slice(0, 69) + '…' : f.label;
      const tw = Math.min(W - 20, ctx.measureText(text).width + 20);
      const y = H - (o.showProgressBar ? 12 : 6) - 30;
      ctx.fillStyle = 'rgba(0,0,0,0.82)';
      roundRect(ctx, 10, y, tw, 26, 6);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, 20, y + 13, tw - 20);
    }
    if (o.showProgressBar) {
      ctx.fillStyle = 'rgba(0,0,0,0.25)';
      ctx.fillRect(0, H - 6, W, 6);
      ctx.fillStyle = accent;
      ctx.fillRect(0, H - 6, Math.round((W * (i + 1)) / n), 6);
    }
    if (o.showWatermark) {
      ctx.font = '600 12px system-ui, -apple-system, "Segoe UI", sans-serif';
      const label = 'Claude';
      const tw = ctx.measureText(label).width + 30;
      ctx.fillStyle = 'rgba(38,38,36,0.78)';
      roundRect(ctx, W - tw - 8, 8, tw, 22, 11);
      ctx.fill();
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.arc(W - tw + 4, 19, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#faf9f5';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, W - tw + 14, 19);
    }
  }

  // One palette for every frame: the 256 most common colours at 5 bits per channel.
  function buildPalette(images, step) {
    const counts = new Uint32Array(32768);
    for (const img of images) {
      const d = img.data;
      for (let p = 0; p < d.length; p += 4 * step) counts[((d[p] >> 3) << 10) | ((d[p + 1] >> 3) << 5) | (d[p + 2] >> 3)]++;
    }
    const keys = [];
    for (let k = 0; k < 32768; k++) if (counts[k]) keys.push(k);
    keys.sort((a, b) => counts[b] - counts[a]);
    const chosen = keys.slice(0, 256);
    const rgb = new Uint8Array(768);
    chosen.forEach((k, i) => {
      const r = (k >> 10) & 31;
      const g = (k >> 5) & 31;
      const b = k & 31;
      rgb[i * 3] = (r << 3) | (r >> 2);
      rgb[i * 3 + 1] = (g << 3) | (g >> 2);
      rgb[i * 3 + 2] = (b << 3) | (b >> 2);
    });
    return { rgb, size: Math.max(chosen.length, 2) };
  }

  function indexer(pal) {
    const memo = new Int16Array(32768).fill(-1);
    return (r, g, b) => {
      const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      let idx = memo[key];
      if (idx >= 0) return idx;
      let best = 0;
      let bestD = Infinity;
      for (let i = 0; i < pal.size; i++) {
        const dr = pal.rgb[i * 3] - r;
        const dg = pal.rgb[i * 3 + 1] - g;
        const db = pal.rgb[i * 3 + 2] - b;
        const dist = dr * dr * 3 + dg * dg * 4 + db * db * 2;
        if (dist < bestD) {
          bestD = dist;
          best = i;
          if (!dist) break;
        }
      }
      memo[key] = best;
      return best;
    };
  }

  // GIF LZW, 8-bit minimum code size (the same scheme as omggif's writer).
  function lzw(indices, out) {
    const minCode = 8;
    const clearCode = 1 << minCode;
    const eoi = clearCode + 1;
    let codeSize = minCode + 1;
    let next = eoi + 1;
    let table = new Map();
    const bytes = [];
    let cur = 0;
    let bits = 0;
    const emit = (code) => {
      cur |= code << bits;
      bits += codeSize;
      while (bits >= 8) {
        bytes.push(cur & 0xff);
        cur >>>= 8;
        bits -= 8;
      }
    };
    emit(clearCode);
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const k = indices[i];
      const key = (prefix << 8) | k;
      const hit = table.get(key);
      if (hit !== undefined) {
        prefix = hit;
        continue;
      }
      emit(prefix);
      if (next === 4096) {
        emit(clearCode);
        next = eoi + 1;
        codeSize = minCode + 1;
        table = new Map();
      } else {
        if (next >= 1 << codeSize) codeSize++;
        table.set(key, next++);
      }
      prefix = k;
    }
    emit(prefix);
    emit(eoi);
    if (bits > 0) bytes.push(cur & 0xff);
    out.push(minCode);
    for (let i = 0; i < bytes.length; i += 255) {
      const n = Math.min(255, bytes.length - i);
      out.push(n);
      for (let j = 0; j < n; j++) out.push(bytes[i + j]);
    }
    out.push(0);
  }

  const u16 = (out, v) => out.push(v & 0xff, (v >> 8) & 0xff);

  /**
   * frames: [{ dataUrl, cssScale, t, label?, click?: {x, y}, drag?: [{x, y}, {x, y}] }]
   * (click and drag points in CSS pixels of the page). Returns { bytes, width, height }.
   */
  async function encode(frames, options = {}) {
    const o = {
      showClickIndicators: true,
      showDragPaths: true,
      showActionLabels: true,
      showProgressBar: true,
      showWatermark: true,
      quality: 10,
      ...options,
    };
    const step = Math.max(1, Math.min(30, Math.round(Number(o.quality) || 10)));
    const bitmaps = [];
    for (const f of frames) bitmaps.push(await bitmapOf(f.dataUrl));
    const W = Math.min(MAX_WIDTH, bitmaps[0].width) & ~1;
    const H = Math.round((bitmaps[0].height * W) / bitmaps[0].width) & ~1;
    const canvas = new OffscreenCanvas(W, H);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const images = [];
    frames.forEach((f, i) => {
      const bmp = bitmaps[i];
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, W, H);
      const fit = Math.min(W / bmp.width, H / bmp.height);
      ctx.drawImage(bmp, 0, 0, bmp.width * fit, bmp.height * fit);
      // CSS px -> captured px -> output px.
      drawOverlays(ctx, f, i, frames.length, W, H, (f.cssScale || 1) * fit, o);
      images.push(ctx.getImageData(0, 0, W, H));
      bmp.close();
    });
    const pal = buildPalette(images, step);
    const toIndex = indexer(pal);
    const out = [];
    for (const c of 'GIF89a') out.push(c.charCodeAt(0));
    u16(out, W);
    u16(out, H);
    out.push(0xf7, 0, 0); // global colour table, 256 entries
    for (let i = 0; i < 768; i++) out.push(pal.rgb[i]);
    out.push(0x21, 0xff, 0x0b);
    for (const c of 'NETSCAPE2.0') out.push(c.charCodeAt(0));
    out.push(0x03, 0x01, 0x00, 0x00, 0x00); // loop forever
    images.forEach((img, i) => {
      const f = frames[i];
      const nextT = i + 1 < frames.length ? frames[i + 1].t : f.t + 2500;
      const ms = i + 1 < frames.length ? Math.min(2200, Math.max(700, nextT - f.t)) : 2500;
      out.push(0x21, 0xf9, 0x04, 0x04);
      u16(out, Math.round(ms / 10));
      out.push(0x00, 0x00);
      out.push(0x2c);
      u16(out, 0);
      u16(out, 0);
      u16(out, W);
      u16(out, H);
      out.push(0x00);
      const d = img.data;
      const idx = new Uint8Array(W * H);
      for (let p = 0, q = 0; q < idx.length; p += 4, q++) idx[q] = toIndex(d[p], d[p + 1], d[p + 2]);
      lzw(idx, out);
    });
    out.push(0x3b);
    return { bytes: Uint8Array.from(out), width: W, height: H };
  }

  return { encode };
})();
