// High-DPI HTML5 Canvas Charts & Non-Scroll-Hijacking iOS Touch Engine

const NY_HM = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', hour12: false, hour: '2-digit', minute: '2-digit'
});
const NY_HMS = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit'
});

export const fmtNY = (ts) => NY_HM.format(new Date(ts));
export const fmtNYSec = (ts) => NY_HMS.format(new Date(ts));
export const fmtUsd = (p, dec = 2) =>
  Number.isFinite(p) ? '$' + p.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec }) : '--';

function setupCanvas(canvas, cssHeight) {
  const w = Math.max(260, Math.floor(canvas.parentElement?.clientWidth || canvas.clientWidth || 340));
  if (!canvas.dataset.cssH) {
    canvas.dataset.cssH = String(cssHeight || Number(canvas.getAttribute('height')) || 210);
  }
  const h = cssHeight || Number(canvas.dataset.cssH);
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const targetW = Math.round(w * dpr);
  const targetH = Math.round(h * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  canvas.style.width = `${w}px`;
  canvas.style.height = `${h}px`;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}
function drawRoundedRect(ctx, x, y, w, h, r) {
  if (typeof ctx.roundRect === 'function') {
    ctx.beginPath(); ctx.roundRect(x, y, w, h, r); return;
  }
  const rr = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

const gridCache = new Map();
function blitStaticGrid(ctx, plotL, plotR, plotT, plotB, rows = 4) {
  const key = `${Math.round(plotL)}_${Math.round(plotR)}_${Math.round(plotT)}_${Math.round(plotB)}_${rows}`;
  let off = gridCache.get(key);
  if (!off && typeof document !== 'undefined') {
    off = document.createElement('canvas');
    off.width = Math.max(1, Math.ceil(plotR + 2));
    off.height = Math.max(1, Math.ceil(plotB + 2));
    const g = off.getContext('2d');
    g.strokeStyle = 'rgba(148, 163, 184, 0.11)';
    g.lineWidth = 1;
    for (let i = 0; i <= rows; i++) {
      const y = Math.round(plotT + (i / rows) * (plotB - plotT)) + 0.5;
      g.beginPath(); g.moveTo(plotL, y); g.lineTo(plotR, y); g.stroke();
    }
    if (gridCache.size > 16) gridCache.clear();
    gridCache.set(key, off);
  }
  if (off) ctx.drawImage(off, 0, 0);
}

function drawYAxis(ctx, minP, maxP, plotL, plotR, plotT, plotB) {
  const rows = 4;
  blitStaticGrid(ctx, plotL, plotR, plotT, plotB, rows);
  ctx.font = '600 10px "SF Mono", ui-monospace, Menlo, monospace';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#9BB0C9';
  const dec = (maxP - minP) < 15 ? 2 : 0;
  for (let i = 0; i <= rows; i++) {
    const frac = i / rows;
    const y = plotT + frac * (plotB - plotT);
    const val = maxP - frac * (maxP - minP);
    ctx.fillText(val.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec }), plotR + 6, y);
  }
}

function drawQuarterMarkers(ctx, minTs, maxTs, xOfTs, plotL, plotR, plotT, plotB) {
  const step = 900000;
  let t = Math.ceil(minTs / step) * step;
  while (t <= maxTs) {
    const x = xOfTs(t);
    if (x >= plotL + 4 && x <= plotR - 4) {
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.52)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, plotT); ctx.lineTo(x, plotB); ctx.stroke();
      ctx.restore();

      const label = `${fmtNY(t)} ET`;
      ctx.font = '700 9.5px "SF Mono", ui-monospace, Menlo, monospace';
      const tw = ctx.measureText(label).width + 10;
      const bx = Math.max(plotL + 2, Math.min(plotR - tw - 2, x - tw / 2));
      const by = plotB + 4;
      ctx.fillStyle = '#20190C';
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.72)';
      ctx.lineWidth = 1;
      drawRoundedRect(ctx, bx, by, tw, 16, 8);
      ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#FDE68A';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(label, bx + tw / 2, by + 8.5);
    }
    t += step;
  }
}

export function attachChartGestures(canvas, { onScrub, onScrubEnd, onTwoFingerPan }) {
  let intent = 'none', startX = 0, startY = 0, lastMidX = 0, holdTimer = null;
  const localPos = (cx, cy) => { const r = canvas.getBoundingClientRect(); return { x: cx - r.left, y: cy - r.top, w: r.width, h: r.height }; };
  const clearHold = () => { if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; } };

  canvas.addEventListener('touchstart', (e) => {
    clearHold();
    if (e.touches.length === 2 && onTwoFingerPan) {
      intent = 'pan'; lastMidX = (e.touches[0].clientX + e.touches[1].clientX) * 0.5;
      onScrubEnd?.(); return;
    }
    if (e.touches.length === 1) {
      intent = 'pending'; startX = e.touches[0].clientX; startY = e.touches[0].clientY;
      holdTimer = setTimeout(() => { if (intent === 'pending') { intent = 'scrub'; onScrub?.(localPos(startX, startY)); } }, 170);
    }
  }, { passive: true });

  canvas.addEventListener('touchmove', (e) => {
    if (e.touches.length === 2 && onTwoFingerPan) {
      const mx = (e.touches[0].clientX + e.touches[1].clientX) * 0.5, dx = mx - lastMidX;
      if (Math.abs(dx) > 1.5) { e.preventDefault(); lastMidX = mx; onTwoFingerPan(dx); }
      return;
    }
    if (e.touches.length !== 1) return;
    const t = e.touches[0], dx = t.clientX - startX, dy = t.clientY - startY;
    if (intent === 'pending' && Math.hypot(dx, dy) > 7) {
      clearHold();
      intent = Math.abs(dx) > Math.abs(dy) * 1.15 ? 'scrub' : 'scroll';
    }
    if (intent === 'scrub') { e.preventDefault(); onScrub?.(localPos(t.clientX, t.clientY)); }
  }, { passive: false });

  const endTouch = () => { clearHold(); if (intent === 'scrub') onScrubEnd?.(); intent = 'none'; };
  canvas.addEventListener('touchend', endTouch, { passive: true });
  canvas.addEventListener('touchcancel', endTouch, { passive: true });
  canvas.addEventListener('mousemove', (e) => onScrub?.(localPos(e.clientX, e.clientY)));
  canvas.addEventListener('mouseleave', () => onScrubEnd?.());
}

// 1. Unified Prediction Chart Renderer (120s Macro & 5s/+15s Micro)
export function renderPredictionChart(canvas, hudEl, {
  history, windowSec, offsetSec, forecast, show1mMA = false, waypoints = null, scrubPos = null
}) {
  const { ctx, w, h } = setupCanvas(canvas);
  const plotL = 8, plotR = w - 66, plotT = 18, plotB = h - 24;
  if (!history.length) return;

  const endIdx = Math.max(0, history.length - 1 - offsetSec);
  const anchorTick = history[endIdx];
  const anchorTs = anchorTick.ts;
  const winStartTs = anchorTs - windowSec * 1000;

  // Strict wall-clock windowing (prevents tab-sleep gaps from squishing the forecast)
  const histSlice = [];
  for (let i = endIdx; i >= 0; i--) {
    if (history[i].ts < winStartTs) break;
    histSlice.push(history[i]);
  }
  histSlice.reverse();
  if (!histSlice.length) histSlice.push(anchorTick);

  const isLive = offsetSec === 0;
  const fPts = isLive && forecast?.points ? forecast.points : [];
  const fMaxTs = fPts.length ? fPts[fPts.length - 1].ts : anchorTs;
  const splitX = isLive && fPts.length ? plotL + (plotR - plotL) * 0.64 : plotR;
  const hSpan = Math.max(windowSec * 1000, 1000);
  const fSpan = Math.max(fMaxTs - anchorTs, 1000);

  const xOfTs = (ts) => ts <= anchorTs
    ? plotL + ((ts - winStartTs) / hSpan) * (splitX - plotL)
    : splitX + ((ts - anchorTs) / fSpan) * (plotR - splitX);

  let minP = Infinity, maxP = -Infinity;
  for (const t of histSlice) {
    if (t.brti < minP) minP = t.brti; if (t.brti > maxP) maxP = t.brti;
    if (show1mMA && t.twap60) { if (t.twap60 < minP) minP = t.twap60; if (t.twap60 > maxP) maxP = t.twap60; }
  }
  for (const p of fPts) { if (p.lower < minP) minP = p.lower; if (p.upper > maxP) maxP = p.upper; }
  const pad = Math.max((maxP - minP) * 0.14, anchorTick.brti * 0.00018);
  minP -= pad; maxP += pad;
  const yOfP = (p) => plotT + ((maxP - p) / (maxP - minP)) * (plotB - plotT);

  drawYAxis(ctx, minP, maxP, plotL, plotR, plotT, plotB);
  if (isLive && fPts.length) {
    ctx.fillStyle = 'rgba(56, 189, 248, 0.045)';
    ctx.fillRect(splitX, plotT, plotR - splitX, plotB - plotT);
  }
  drawQuarterMarkers(ctx, winStartTs, fMaxTs, xOfTs, plotL, plotR, plotT, plotB);

  if (show1mMA && histSlice.length > 1) {
    ctx.save(); ctx.setLineDash([4, 3]); ctx.strokeStyle = 'rgba(245, 158, 11, 0.85)'; ctx.lineWidth = 1.4;
    ctx.beginPath();
    histSlice.forEach((t, i) => {
      const x = xOfTs(t.ts), y = yOfP(t.twap60 || t.brti);
      if (i === 0 || (t.ts - histSlice[i - 1].ts > 8000)) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke(); ctx.restore();
  }

  // Dedicated 36% Forecast Zone with cleanly spaced waypoints
  if (isLive && fPts.length) {
    const strokeCol = forecast.direction === 'up' ? '#10B981' : forecast.direction === 'down' ? '#F43F5E' : '#38BDF8';
    const fillCol = forecast.direction === 'up' ? 'rgba(16,185,129,0.14)' : forecast.direction === 'down' ? 'rgba(244,63,94,0.14)' : 'rgba(56,189,248,0.14)';
    ctx.beginPath(); ctx.moveTo(splitX, yOfP(anchorTick.brti));
    for (const p of fPts) ctx.lineTo(xOfTs(p.ts), yOfP(p.upper));
    for (let i = fPts.length - 1; i >= 0; i--) ctx.lineTo(xOfTs(fPts[i].ts), yOfP(fPts[i].lower));
    ctx.closePath(); ctx.fillStyle = fillCol; ctx.fill();

    ctx.strokeStyle = strokeCol; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(splitX, yOfP(anchorTick.brti));
    for (const p of fPts) ctx.lineTo(xOfTs(p.ts), yOfP(p.value));
    ctx.stroke();

    if (waypoints) {
      ctx.font = '700 9px "SF Mono", ui-monospace, monospace'; ctx.textAlign = 'center';
      waypoints.forEach((sec, wi) => {
        const pt = fPts.find((p) => p.dt === sec);
        if (!pt) return;
        const wx = xOfTs(pt.ts), wy = yOfP(pt.value);
        ctx.fillStyle = strokeCol; ctx.beginPath(); ctx.arc(wx, wy, 3, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#E6EDF7';
        ctx.fillText(`+${sec}s`, Math.min(plotR - 14, wx), wi % 2 === 0 ? wy - 9 : wy + 14);
      });
    }
  }

  // Historical BRTI line (breaks cleanly across any >8s gap)
  if (histSlice.length > 1) {
    ctx.beginPath();
    histSlice.forEach((t, i) => {
      const x = xOfTs(t.ts), y = yOfP(t.brti);
      if (i === 0 || (t.ts - histSlice[i - 1].ts > 8000)) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = '#38BDF8'; ctx.lineWidth = 2; ctx.stroke();
  }

  const lastY = yOfP(anchorTick.brti);
  ctx.save(); ctx.setLineDash([2, 3]); ctx.strokeStyle = isLive ? 'rgba(56,189,248,0.65)' : 'rgba(245,158,11,0.65)';
  ctx.beginPath(); ctx.moveTo(splitX, plotT); ctx.lineTo(splitX, plotB); ctx.stroke(); ctx.restore();
  ctx.fillStyle = isLive ? '#38BDF8' : '#F59E0B'; ctx.beginPath(); ctx.arc(splitX, lastY, 4, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#F0F9FF'; ctx.beginPath(); ctx.arc(splitX, lastY, 1.8, 0, Math.PI * 2); ctx.fill();

  ctx.font = '800 9px "SF Mono", ui-monospace, monospace'; ctx.fillStyle = isLive ? '#38BDF8' : '#FBBF24'; ctx.textAlign = 'center';
  ctx.fillText(isLive ? 'NOW' : `-${Math.floor(offsetSec / 60)}m${String(offsetSec % 60).padStart(2, '0')}s`, Math.min(plotR - 18, Math.max(plotL + 22, splitX)), 9);

  if (scrubPos && scrubPos.x >= plotL && scrubPos.x <= plotR) {
    let ptInfo = null;
    if (scrubPos.x <= splitX || !fPts.length) {
      const targetTs = winStartTs + ((scrubPos.x - plotL) / Math.max(splitX - plotL, 1)) * hSpan;
      let best = histSlice[0], bd = Infinity;
      for (const t of histSlice) { const d = Math.abs(t.ts - targetTs); if (d < bd) { bd = d; best = t; } }
      ptInfo = { x: xOfTs(best.ts), y: yOfP(best.brti), html: `<b>${fmtNYSec(best.ts)} ET</b> (HIST)<br>BRTI ${fmtUsd(best.brti)}${show1mMA && best.twap60 ? ` &middot; 1m MA ${fmtUsd(best.twap60)}` : ''}` };
    } else {
      const targetTs = anchorTs + ((scrubPos.x - splitX) / Math.max(plotR - splitX, 1)) * fSpan;
      let best = fPts[0], bd = Infinity;
      for (const p of fPts) { const d = Math.abs(p.ts - targetTs); if (d < bd) { bd = d; best = p; } }
      ptInfo = { x: xOfTs(best.ts), y: yOfP(best.value), html: `<b>${fmtNYSec(best.ts)} ET</b> (+${best.dt}s)<br>Pred ${fmtUsd(best.value)}<br>Band ${fmtUsd(best.lower, 0)}&ndash;${fmtUsd(best.upper, 0)}` };
    }
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.55)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(ptInfo.x, plotT); ctx.lineTo(ptInfo.x, plotB); ctx.stroke();
    ctx.fillStyle = '#F8FAFC'; ctx.beginPath(); ctx.arc(ptInfo.x, ptInfo.y, 4, 0, Math.PI * 2); ctx.fill();
    if (hudEl) { hudEl.innerHTML = ptInfo.html; hudEl.classList.remove('hidden'); }
  } else if (hudEl) hudEl.classList.add('hidden');
}
// 2. BRTI 1s Index + 15m Carbon 4 Projection Chart
export function renderCarbon15mChart(canvas, hudEl, { history, tfSec, pred15m, scrubPos = null }) {
  const { ctx, w, h } = setupCanvas(canvas);
  const plotL = 8, plotR = w - 66, plotT = 14, plotB = h - 24;
  if (!history.length || !pred15m?.points?.length) return;

  const histSlice = history.slice(-Math.max(15, tfSec));
  const lastH = histSlice[histSlice.length - 1], fPts = pred15m.points;
  const splitX = plotL + (plotR - plotL) * 0.38;
  const hMinTs = histSlice[0].ts, hSpan = Math.max(lastH.ts - hMinTs, 1000);
  const fMaxTs = fPts[fPts.length - 1].ts, fSpan = Math.max(fMaxTs - lastH.ts, 1000);
  const xOfTs = (ts) => ts <= lastH.ts ? plotL + ((ts - hMinTs) / hSpan) * (splitX - plotL) : splitX + ((ts - lastH.ts) / fSpan) * (plotR - splitX);

  let minP = Infinity, maxP = -Infinity;
  for (const t of histSlice) { minP = Math.min(minP, t.brti, t.twap120 || t.brti); maxP = Math.max(maxP, t.brti, t.twap120 || t.brti); }
  for (const p of fPts) { minP = Math.min(minP, p.lower); maxP = Math.max(maxP, p.upper); }
  const pad = Math.max((maxP - minP) * 0.12, lastH.brti * 0.00025);
  minP -= pad; maxP += pad;
  const yOfP = (p) => plotT + ((maxP - p) / (maxP - minP)) * (plotB - plotT);

  drawYAxis(ctx, minP, maxP, plotL, plotR, plotT, plotB);
  ctx.fillStyle = 'rgba(129, 140, 248, 0.05)'; ctx.fillRect(splitX, plotT, plotR - splitX, plotB - plotT);
  drawQuarterMarkers(ctx, hMinTs, fMaxTs, xOfTs, plotL, plotR, plotT, plotB);

  ctx.strokeStyle = 'rgba(245, 158, 11, 0.9)'; ctx.lineWidth = 1.5; ctx.beginPath();
  histSlice.forEach((t, i) => { const x = xOfTs(t.ts), y = yOfP(t.twap120 || t.brti); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.stroke();

  ctx.beginPath(); ctx.moveTo(splitX, yOfP(lastH.brti));
  for (const p of fPts) ctx.lineTo(xOfTs(p.ts), yOfP(p.upper));
  for (let i = fPts.length - 1; i >= 0; i--) ctx.lineTo(xOfTs(fPts[i].ts), yOfP(fPts[i].lower));
  ctx.closePath(); ctx.fillStyle = 'rgba(129, 140, 248, 0.14)'; ctx.fill();

  ctx.strokeStyle = pred15m.direction === 'up' ? '#10B981' : pred15m.direction === 'down' ? '#F43F5E' : '#818CF8';
  ctx.lineWidth = 2.1; ctx.beginPath(); ctx.moveTo(splitX, yOfP(lastH.brti));
  for (const p of fPts) ctx.lineTo(xOfTs(p.ts), yOfP(p.value));
  ctx.stroke();

  const wp3 = fPts.find((p) => p.dt === 180);
  if (wp3) {
    const wx = xOfTs(wp3.ts), wy = yOfP(wp3.value);
    ctx.fillStyle = '#F59E0B'; ctx.beginPath(); ctx.arc(wx, wy, 3.5, 0, Math.PI * 2); ctx.fill();
    ctx.font = '700 9px "SF Mono", ui-monospace, monospace'; ctx.fillStyle = '#FDE68A'; ctx.textAlign = 'center';
    ctx.fillText('T+3m', wx, wy - 8);
  }

  ctx.strokeStyle = '#38BDF8'; ctx.lineWidth = 2; ctx.beginPath();
  histSlice.forEach((t, i) => { const x = xOfTs(t.ts), y = yOfP(t.brti); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.stroke();

  ctx.save(); ctx.setLineDash([2, 3]); ctx.strokeStyle = 'rgba(56, 189, 248, 0.65)';
  ctx.beginPath(); ctx.moveTo(splitX, plotT); ctx.lineTo(splitX, plotB); ctx.stroke(); ctx.restore();
  ctx.fillStyle = '#38BDF8'; ctx.beginPath(); ctx.arc(splitX, yOfP(lastH.brti), 4, 0, Math.PI * 2); ctx.fill();

  if (scrubPos && scrubPos.x >= plotL && scrubPos.x <= plotR) {
    let info = null;
    if (scrubPos.x <= splitX) {
      const ts = hMinTs + ((scrubPos.x - plotL) / (splitX - plotL)) * hSpan;
      let best = histSlice[0], bd = Infinity;
      for (const t of histSlice) { const d = Math.abs(t.ts - ts); if (d < bd) { bd = d; best = t; } }
      info = { x: xOfTs(best.ts), y: yOfP(best.brti), html: `<b>${fmtNYSec(best.ts)} ET</b><br>BRTI ${fmtUsd(best.brti)} &middot; TWAP2m ${fmtUsd(best.twap120 || best.brti)}` };
    } else {
      const ts = lastH.ts + ((scrubPos.x - splitX) / (plotR - splitX)) * fSpan;
      let best = fPts[0], bd = Infinity;
      for (const p of fPts) { const d = Math.abs(p.ts - ts); if (d < bd) { bd = d; best = p; } }
      info = { x: xOfTs(best.ts), y: yOfP(best.value), html: `<b>${fmtNY(best.ts)} ET</b> (+${Math.round(best.dt / 60)}m)<br>Carbon 4 ${fmtUsd(best.value)}<br>Range ${fmtUsd(best.lower, 0)}&ndash;${fmtUsd(best.upper, 0)}` };
    }
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.55)'; ctx.beginPath(); ctx.moveTo(info.x, plotT); ctx.lineTo(info.x, plotB); ctx.stroke();
    ctx.fillStyle = '#F8FAFC'; ctx.beginPath(); ctx.arc(info.x, info.y, 4, 0, Math.PI * 2); ctx.fill();
    if (hudEl) { hudEl.innerHTML = info.html; hudEl.classList.remove('hidden'); }
  } else if (hudEl) hudEl.classList.add('hidden');
}

// 3. Hedge Ratio Rolling h* vs Drift Sparkline
export function renderHedgeSparkline(canvas, samples) {
  const { ctx, w, h } = setupCanvas(canvas, 62);
  if (samples.length < 2) return;
  const pad = 6;
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)'; ctx.beginPath(); ctx.moveTo(0, h / 2); ctx.lineTo(w, h / 2); ctx.stroke();
  ctx.strokeStyle = '#38BDF8'; ctx.lineWidth = 1.6; ctx.beginPath();
  samples.forEach((s, i) => {
    const x = (i / (samples.length - 1)) * w, y = h - pad - ((s.hStar - 0.78) / 0.34) * (h - pad * 2);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();

  ctx.strokeStyle = '#F59E0B'; ctx.lineWidth = 1.4; ctx.beginPath();
  samples.forEach((s, i) => {
    const x = (i / (samples.length - 1)) * w, c = Math.max(-0.25, Math.min(0.25, s.drift));
    const y = h / 2 - (c / 0.25) * (h / 2 - pad);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();
}

// 4. Dual-Mode Liquidity Depth Heatmap (Depth Overlay + Time x Price Heat)
export function renderHeatmapChart(canvas, { mode, snap, heatSlices, inspectPos }) {
  const { ctx, w, h } = setupCanvas(canvas, 196);
  if (!snap || !snap.bids.length || !snap.asks.length) return null;
  const plotL = 8, plotR = w - 64, plotT = 10, plotB = h - 18;
  let inspected = null;

  if (mode === 'overlay') {
    const bids = snap.bids.slice(0, 20), asks = snap.asks.slice(0, 20);
    const minP = bids[bids.length - 1].price, maxP = asks[asks.length - 1].price, spanP = Math.max(maxP - minP, 2);
    const maxCum = Math.max(bids[bids.length - 1].cum, asks[asks.length - 1].cum, 1);
    const xOfP = (p) => plotL + ((p - minP) / spanP) * (plotR - plotL);
    const yOfC = (c) => plotB - (c / maxCum) * (plotB - plotT);

    const bidGrad = ctx.createLinearGradient(0, plotT, 0, plotB);
    bidGrad.addColorStop(0, 'rgba(16,185,129,0.55)'); bidGrad.addColorStop(1, 'rgba(16,185,129,0.06)');
    ctx.beginPath(); ctx.moveTo(xOfP(bids[0].price), plotB);
    for (const b of bids) ctx.lineTo(xOfP(b.price), yOfC(b.cum));
    ctx.lineTo(xOfP(bids[bids.length - 1].price), plotB); ctx.closePath();
    ctx.fillStyle = bidGrad; ctx.fill(); ctx.strokeStyle = '#10B981'; ctx.lineWidth = 1.8; ctx.stroke();

    const askGrad = ctx.createLinearGradient(0, plotT, 0, plotB);
    askGrad.addColorStop(0, 'rgba(244,63,94,0.55)'); askGrad.addColorStop(1, 'rgba(244,63,94,0.06)');
    ctx.beginPath(); ctx.moveTo(xOfP(asks[0].price), plotB);
    for (const a of asks) ctx.lineTo(xOfP(a.price), yOfC(a.cum));
    ctx.lineTo(xOfP(asks[asks.length - 1].price), plotB); ctx.closePath();
    ctx.fillStyle = askGrad; ctx.fill(); ctx.strokeStyle = '#F43F5E'; ctx.lineWidth = 1.8; ctx.stroke();

    const maxSz = Math.max(...bids.map((b) => b.size), ...asks.map((a) => a.size), 0.5);
    for (const b of bids) { const bh = (b.size / maxSz) * 34; ctx.fillStyle = `rgba(52,211,153,${0.25 + (b.size / maxSz) * 0.7})`; ctx.fillRect(xOfP(b.price) - 2, plotB - bh, 4, bh); }
    for (const a of asks) { const ah = (a.size / maxSz) * 34; ctx.fillStyle = `rgba(251,113,133,${0.25 + (a.size / maxSz) * 0.7})`; ctx.fillRect(xOfP(a.price) - 2, plotB - ah, 4, ah); }

    const midX = xOfP(snap.brti);
    ctx.strokeStyle = '#38BDF8'; ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(midX, plotT); ctx.lineTo(midX, plotB); ctx.stroke(); ctx.setLineDash([]);
    ctx.font = '600 10px "SF Mono", ui-monospace, monospace'; ctx.fillStyle = '#9BB0C9'; ctx.textAlign = 'left';
    for (let i = 0; i <= 3; i++) ctx.fillText(`${(maxCum * (1 - i / 3)).toFixed(1)} BTC`, plotR + 6, plotT + (i / 3) * (plotB - plotT) + 4);
    ctx.textAlign = 'center'; ctx.fillStyle = '#38BDF8'; ctx.fillText(fmtUsd(snap.brti, 0), midX, h - 5);

    if (inspectPos && inspectPos.x >= plotL && inspectPos.x <= plotR) {
      const p = minP + ((inspectPos.x - plotL) / (plotR - plotL)) * spanP;
      const side = p <= snap.brti ? 'BID' : 'ASK', list = side === 'BID' ? bids : asks;
      let best = list[0], bd = Infinity;
      for (const lv of list) { const d = Math.abs(lv.price - p); if (d < bd) { bd = d; best = lv; } }
      const ix = xOfP(best.price);
      ctx.strokeStyle = '#F8FAFC'; ctx.beginPath(); ctx.moveTo(ix, plotT); ctx.lineTo(ix, plotB); ctx.stroke();
      inspected = { side, price: best.price, size: best.size, cum: best.cum, bps: ((best.price - snap.brti) / snap.brti) * 10000 };
    }
    return inspected;
  }

  const slices = heatSlices.length ? heatSlices : [{ ts: snap.ts, brti: snap.brti, bids: snap.bids, asks: snap.asks }];
  let minP = Infinity, maxP = -Infinity, maxSz = 0.5;
  for (const sl of slices) {
    for (const b of sl.bids) { if (b.price < minP) minP = b.price; if (b.size > maxSz) maxSz = b.size; }
    for (const a of sl.asks) { if (a.price > maxP) maxP = a.price; if (a.size > maxSz) maxSz = a.size; }
  }
  if (!Number.isFinite(minP) || maxP <= minP) { minP = snap.brti - 40; maxP = snap.brti + 40; }
  const yOfP = (p) => plotT + ((maxP - p) / (maxP - minP)) * (plotB - plotT);
  const colW = Math.max(2, (plotR - plotL) / Math.max(slices.length, 1));

  slices.forEach((sl, idx) => {
    const x = plotL + idx * colW;
    for (const b of sl.bids) { ctx.fillStyle = `rgba(16,185,129,${Math.min(0.92, 0.12 + (b.size / maxSz) * 0.85)})`; ctx.fillRect(x, yOfP(b.price) - 2, colW + 0.6, 4); }
    for (const aLv of sl.asks) { ctx.fillStyle = `rgba(244,63,94,${Math.min(0.92, 0.12 + (aLv.size / maxSz) * 0.85)})`; ctx.fillRect(x, yOfP(aLv.price) - 2, colW + 0.6, 4); }
  });

  drawYAxis(ctx, minP, maxP, plotL, plotR, plotT, plotB);
  ctx.strokeStyle = '#E0F2FE'; ctx.lineWidth = 1.8; ctx.beginPath();
  slices.forEach((sl, i) => { const x = plotL + (i + 0.5) * colW, y = yOfP(sl.brti); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.stroke();

  if (inspectPos && inspectPos.x >= plotL && inspectPos.x <= plotR && inspectPos.y >= plotT && inspectPos.y <= plotB) {
    const sl = slices[Math.max(0, Math.min(slices.length - 1, Math.floor((inspectPos.x - plotL) / colW)))];
    const price = maxP - ((inspectPos.y - plotT) / (plotB - plotT)) * (maxP - minP);
    const side = price <= sl.brti ? 'BID' : 'ASK', list = side === 'BID' ? sl.bids : sl.asks;
    let best = list[0] || { price, size: 0, cum: 0 }, bd = Infinity;
    for (const lv of list) { const d = Math.abs(lv.price - price); if (d < bd) { bd = d; best = lv; } }
    ctx.strokeStyle = 'rgba(248,250,252,0.65)'; ctx.beginPath();
    ctx.moveTo(inspectPos.x, plotT); ctx.lineTo(inspectPos.x, plotB);
    ctx.moveTo(plotL, inspectPos.y); ctx.lineTo(plotR, inspectPos.y); ctx.stroke();
    inspected = { side, price: best.price, size: best.size, cum: best.cum, bps: ((best.price - sl.brti) / sl.brti) * 10000, ts: sl.ts };
  }
  return inspected;
}
