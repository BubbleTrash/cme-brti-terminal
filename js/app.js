// CME BRTI Terminal — State Controller, Wall-Clock Worker, IndexedDB & Gemini Quant AI Desk

import {
  FACTORY_PRIORS, SelfLearningEngine, computeCompositeSnapshot,
  computeRollingTwaps, computeHurstAndRegime, generateForecasts,
  computeBigMoveRadar, computeDeltaHedge
} from './quant-engine.js';
import { FeedManager } from './feed-manager.js';
import { loadPersistedRing, savePersistedRing } from './storage.js';
import {
  attachChartGestures, renderPredictionChart, renderCarbon15mChart,
  renderHedgeSparkline, renderHeatmapChart, fmtNY, fmtNYSec, fmtUsd
} from './charts.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const GLOW_KEY = 'cme_brti_glow_v1';
const GEMINI_KEY = 'cme_brti_gemini_key_v1';
const MAX_HISTORY = 1800;

const state = {
  history: [], heatSlices: [], snap: null, twaps: null, regime: null,
  forecasts: null, radar: null, hedge: null, hedgeSpark: [],
  feedMeta: { state: 'reconnecting', text: 'Connecting...', liveCount: 0, lat: 0, tps: 0 },
  paused: false, glowLevel: 'standard', radarSens: 'med', calWin5s: 30,
  c15TfSec: 120, heatmapMode: 'overlay', selectedBidIdx: 0, exchangeSort: 'bid',
  offset120: 0, offset5: 0, scrub120: null, scrub5: null, scrub15m: null, heatInspect: null,
  lastQuarterBucket: -1,
  hedgeCfg: {
    direction: 'LONG', instrument: 'SPOT', sizeBtc: 1, contract: 'MBT',
    activeContracts: -10, tolerance: 0.08, strike: 95000, dte: 7, iv: 58, strikeAutoInit: true
  },
  aiMessages: [
    { role: 'bot', text: 'Quant AI Desk ready. Every reply is grounded in live CME CF BRTI ticks, Hurst regime, order-book imbalance, and your Delta/Hedge state. Tap a quick chip below or add a Google Gemini API key for live Gemini analysis.' }
  ]
};

const learner = new SelfLearningEngine();
const feed = new FeedManager({ onStatusChange: handleFeedStatus });

let quantWorker = null, workerBusy = false, workerTickSeq = 0, lastPersistTs = 0, toastTimer = null;

function showToast(msg) {
  const el = $('toast'); el.textContent = msg; el.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
}

function openModal({ kicker, title, bodyHtml, footHtml = '' }) {
  $('modal-kicker').textContent = kicker; $('modal-title').textContent = title;
  $('modal-body').innerHTML = bodyHtml; $('modal-foot').innerHTML = footHtml;
  $('modal-backdrop').classList.remove('hidden');
}
function closeModal() { $('modal-backdrop').classList.add('hidden'); }

function applyGlowLevel(lvl) {
  state.glowLevel = ['off', 'subtle', 'standard', 'vivid'].includes(lvl) ? lvl : 'standard';
  document.body.dataset.glowLevel = state.glowLevel;
  try { localStorage.setItem(GLOW_KEY, state.glowLevel); } catch { /* ignore */ }
  $('glow-selector').querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.glow === state.glowLevel));
}

function setCardGlow(cardId, direction, certainty) {
  const el = $(cardId);
  if (!el) return;
  el.dataset.glowDir = direction || 'neutral';
  el.style.setProperty('--cert-intensity', ((certainty || 50) / 100).toFixed(2));
}

function handleFeedStatus(meta) {
  state.feedMeta = { ...state.feedMeta, ...meta };
  document.body.classList.toggle('is-reconnecting', meta.state === 'reconnecting');
  $('staleness-text').textContent = meta.text || '';
  $('staleness-banner').classList.toggle('ok', meta.state === 'live');
  $('staleness-banner').classList.toggle('danger', meta.state === 'stale');
  $('btn-force-reconnect').classList.toggle('hidden', meta.state === 'live');

  const dotCls = meta.state === 'live' ? 'live' : meta.state === 'sim' ? 'sim' : meta.state === 'stale' ? 'stale' : '';
  $('hdr-dot').className = `brand-dot ${dotCls}`;
  $('ctrl-dot').className = `brand-dot ${dotCls}`;
  const cnt = meta.liveCount ?? state.snap?.venuesActive ?? 0;
  $('hdr-venues').textContent = meta.state === 'sim' ? 'SIM 4/4' : `${cnt}/4 ${meta.state === 'live' ? 'LIVE' : 'SYNC'}`;
  $('ctrl-stream-status').textContent = state.paused ? 'STREAM PAUSED' : meta.state === 'sim' ? 'SIM FALLBACK ACTIVE' : meta.state === 'live' ? 'ALL 4 VENUES LIVE' : `SYNCING (${cnt}/4)`;
  if (Number.isFinite(meta.lat)) $('ctrl-latency').textContent = `${meta.lat} ms`;
  if (Number.isFinite(meta.tps)) $('ctrl-tps').textContent = meta.tps.toFixed(1);
}

function updateCountdown() {
  const now = Date.now(), period = 900000, bucket = Math.floor(now / period);
  const remMs = period - (now % period), remSec = Math.max(1, Math.ceil(remMs / 1000));
  $('countdown-time').textContent = `${String(Math.floor(remSec / 60)).padStart(2, '0')}:${String(remSec % 60).padStart(2, '0')}`;
  $('countdown-next').textContent = fmtNY((bucket + 1) * period);
  $('countdown-bar').style.width = `${((remMs / period) * 100).toFixed(1)}%`;
  if (state.lastQuarterBucket !== -1 && bucket !== state.lastQuarterBucket) {
    const box = $('countdown-box'); box.classList.add('roll-pulse');
    setTimeout(() => box.classList.remove('roll-pulse'), 1400);
  }
  state.lastQuarterBucket = bucket;
}

function initQuantWorker(initialHistory) {
  try {
    quantWorker = new Worker('./js/quant-worker.js', { type: 'module' });
    quantWorker.postMessage({ type: 'init', history: initialHistory });
    quantWorker.onmessage = (ev) => {
      const m = ev.data;
      if (m?.type === 'tickResult') { workerBusy = false; if (m.snap) applyComputedTick(m); }
    };
    quantWorker.onerror = () => { quantWorker?.terminate(); quantWorker = null; workerBusy = false; };
  } catch { quantWorker = null; }
}

function applyComputedTick({ tick, shiftApplied, snap, twaps, regime, forecasts, radar, hedge }) {
  if (shiftApplied) { for (const h of state.history) { h.brti += shiftApplied; h.mid += shiftApplied; } }
  $('hdr-cf-badge').classList.toggle('hidden', !feed.cfConfig.apiKey);

  state.history.push(tick);
  if (state.history.length > MAX_HISTORY) state.history.shift();

  const maxOff = Math.max(0, Math.min(1740, state.history.length - 60));
  if (state.offset120 > 0) state.offset120 = Math.min(maxOff, state.offset120 + 1);
  if (state.offset5 > 0) state.offset5 = Math.min(maxOff, state.offset5 + 1);

  if (!state.heatSlices.length || tick.ts - state.heatSlices[state.heatSlices.length - 1].ts >= 2000) {
    state.heatSlices.push({
      ts: tick.ts, brti: snap.brti,
      bids: snap.bids.slice(0, 14).map((b) => ({ price: b.price, size: b.size, cum: b.cum })),
      asks: snap.asks.slice(0, 14).map((a) => ({ price: a.price, size: a.size, cum: a.cum }))
    });
    if (state.heatSlices.length > 160) state.heatSlices.shift();
  }

  if (state.hedgeCfg.strikeAutoInit && snap.brti > 0) {
    state.hedgeCfg.strikeAutoInit = false;
    state.hedgeCfg.strike = Math.round(snap.brti / 500) * 500;
    $('opt-strike').value = state.hedgeCfg.strike;
  }

  learner.evaluate(tick.ts, snap.brti);
  learner.queuePredictions(tick.ts, snap.brti, forecasts, radar);

  state.hedgeSpark.push({ hStar: hedge.hStar, drift: hedge.residualPct });
  if (state.hedgeSpark.length > 90) state.hedgeSpark.shift();

  state.snap = snap; state.twaps = twaps; state.regime = regime;
  state.forecasts = forecasts; state.radar = radar; state.hedge = hedge;

  if (tick.ts - lastPersistTs >= 15000) {
    lastPersistTs = tick.ts;
    savePersistedRing(state.history, state.heatSlices);
  }
  if (!state.paused) renderAll();
}

function runOneSecondTick() {
  const health = feed.checkHealthAndSync();
  const now = Date.now(), futuresPx = feed.getLiveFuturesPrice();

  if (quantWorker && !workerBusy) {
    workerBusy = true;
    quantWorker.postMessage({
      type: 'tick', id: ++workerTickSeq, now, venues: feed.exportPlainVenues(), futuresPx,
      weights: learner.weights, shrinkage: learner.shrinkage, bias15: learner.bias15,
      radarSens: state.radarSens, hedgeCfg: state.hedgeCfg, simActive: health.simActive
    });
    return;
  }

  const snap = computeCompositeSnapshot(feed.venues, now);
  if (!snap) return;
  let shiftApplied = 0;
  if (state.history.length && state.history[state.history.length - 1].venuesActive === 0 && !health.simActive) {
    shiftApplied = snap.brti - state.history[state.history.length - 1].brti;
    for (const h of state.history) { h.brti += shiftApplied; h.mid += shiftApplied; }
  }
  const tick = {
    ts: now, brti: snap.brti, mid: snap.mid, futuresPx, imbalance: snap.imbalance,
    spreadBps: snap.spreadBps, bid5: snap.bid5, ask5: snap.ask5, venuesActive: snap.venuesActive,
    twap60: snap.brti, twap120: snap.brti
  };
  const nextHist = [...state.history, tick].slice(-MAX_HISTORY);
  const twaps = computeRollingTwaps(nextHist);
  tick.twap60 = twaps.twap60.value; tick.twap120 = twaps.twap120.value;
  const regime = computeHurstAndRegime(nextHist);
  const forecasts = generateForecasts(nextHist, snap, regime, learner.weights, learner.shrinkage, learner.bias15);
  const radar = computeBigMoveRadar(nextHist, snap, regime, state.radarSens);
  const hedge = computeDeltaHedge(state.hedgeCfg, snap.brti, nextHist, futuresPx);
  applyComputedTick({ tick, shiftApplied: 0, snap, twaps, regime, forecasts, radar, hedge });
}

function scheduleWallSecondTick() {
  setTimeout(() => { runOneSecondTick(); scheduleWallSecondTick(); }, Math.max(40, 1000 - (Date.now() % 1000)));
}

function recomputeHedgeNow() {
  if (!state.snap) return;
  state.hedge = computeDeltaHedge(state.hedgeCfg, state.snap.brti, state.history, feed.getLiveFuturesPrice());
  renderHedgeSection(state.hedge);
}

function renderAll() {
  const { snap, twaps, regime, forecasts, radar, hedge } = state;
  if (!snap || !forecasts) return;

  const p0 = state.history[Math.max(0, state.history.length - 61)]?.brti || snap.brti;
  const d1m = snap.brti - p0, pct1m = (d1m / p0) * 100;
  $('hdr-brti').textContent = fmtUsd(snap.brti);
  const hd = $('hdr-delta');
  hd.textContent = `${d1m >= 0 ? '+' : ''}${d1m.toFixed(2)} (${pct1m >= 0 ? '+' : ''}${pct1m.toFixed(2)}%) 1m`;
  hd.className = `hero-delta mono ${d1m >= 0 ? 'up' : 'dn'}`;

  const rb = $('regime-badge'); rb.textContent = regime.regime; rb.className = `regime-badge ${regime.tone}`;
  $('hurst-val').textContent = regime.hurst.toFixed(3);
  $('hurst-hint').textContent = regime.hint;
  $('ctrl-buf').textContent = `${state.history.length}/${MAX_HISTORY}s`;

  const p120 = forecasts.pred120;
  $('p120-target').textContent = fmtUsd(p120.target);
  const d120El = $('p120-delta');
  d120El.textContent = `${p120.delta >= 0 ? '+' : ''}${p120.delta.toFixed(2)} (${p120.pct >= 0 ? '+' : ''}${p120.pct.toFixed(2)}%)`;
  d120El.className = p120.delta >= 0 ? 'up' : 'dn';
  $('p120-cert').textContent = `CERT ${p120.certainty}%`;
  setCardGlow('card-pred-120', p120.direction, p120.certainty);
  syncSlideUI('120s', state.offset120);
  renderPredictionChart($('chart-120s'), $('hud-120s'), {
    history: state.history, windowSec: 300, offsetSec: state.offset120, forecast: p120, show1mMA: true, scrubPos: state.scrub120
  });

  const rl = $('btn-radar-modal');
  rl.classList.toggle('alert', radar.level === 'IMMINENT' || radar.level === 'ELEVATED');
  rl.classList.toggle('watch', radar.level === 'WATCH');
  const rCol = radar.level === 'IMMINENT' ? '#F43F5E' : radar.level === 'ELEVATED' ? '#FB7185' : radar.level === 'WATCH' ? '#F59E0B' : '#10B981';
  $('radar-dot').style.background = rCol;
  $('radar-status').textContent = radar.level === 'CALM' ? 'CALM' : `${radar.level} ${radar.direction}`;
  $('radar-status').style.color = rCol;
  $('radar-msg').textContent = radar.message;
  $('radar-bar').style.width = `${Math.min(100, (radar.zScore / 3.5) * 100)}%`;
  $('radar-bar').style.background = rCol;
  $('radar-z').textContent = `${radar.zScore.toFixed(1)}σ`;

  const p5 = forecasts.pred5;
  $('p5-t15').textContent = fmtUsd(p5.t15);
  $('p5-t5').textContent = fmtUsd(p5.t5, 0);
  $('p5-t10').textContent = fmtUsd(p5.t10, 0);
  $('p5-cert').textContent = `CERT ${p5.certainty}%`;
  setCardGlow('card-pred-5', p5.direction, p5.certainty);
  syncSlideUI('5s', state.offset5);
  renderPredictionChart($('chart-5s'), $('hud-5s'), {
    history: state.history, windowSec: 60, offsetSec: state.offset5, forecast: p5, waypoints: [5, 10, 15], scrubPos: state.scrub5
  });

  const st = learner.getStats(state.calWin5s);
  $('m5-hit').textContent = st.p15.hitRate != null ? `${st.p15.hitRate}%` : '--%';
  $('m5-mae').textContent = st.p15.mae != null ? `$${st.p15.mae.toFixed(1)}` : '$--';
  $('m5-bias').textContent = `${learner.bias15 >= 0 ? '+' : ''}$${learner.bias15.toFixed(1)}`;
  $('ls-15-hit').textContent = st.p15All.hitRate != null ? `${st.p15All.hitRate}%` : '--%';
  $('ls-15-mae').textContent = st.p15All.mae != null ? `$${st.p15All.mae.toFixed(1)}` : '$--';
  $('ls-15-n').textContent = st.p15All.n;
  $('ls-120-hit').textContent = st.p120.hitRate != null ? `${st.p120.hitRate}%` : '--%';
  $('ls-120-mae').textContent = st.p120.mae != null ? `$${st.p120.mae.toFixed(1)}` : '$--';
  $('ls-120-n').textContent = st.p120.n;
  $('ls-rad-hit').textContent = st.radar.hitRate != null ? `${st.radar.hitRate}%` : '--%';
  $('ls-rad-n').textContent = st.radar.n;
  $('ls-shrink').textContent = learner.shrinkage.toFixed(2);
  $('toggle-auto-apply').checked = learner.autoApply;
  $('learn-lock-status').textContent = learner.locked ? 'Weights: LOCKED (saved in localStorage)' : learner.autoApply ? 'Weights: Adaptive Live (auto-saving to localStorage)' : 'Weights: Manual Hold';

  $('learn-weights').innerHTML = [['ofi', 'OFI Imbalance'], ['momentum', 'Tick Momentum'], ['meanRev', 'TWAP Mean-Rev'], ['leadLag', 'Venue Lead-Lag']].map(([k, lbl]) => {
    const pct = Math.round(learner.weights[k] * 100), prior = Math.round(FACTORY_PRIORS.weights[k] * 100);
    return `<div class="w-row mono"><span>${lbl}</span><div class="w-bar-track"><div class="w-bar-fill" style="width:${pct}%"></div><div class="w-prior-mark" style="left:${prior}%"></div></div><span style="text-align:right">${pct}%</span></div>`;
  }).join('');

  renderHedgeSection(hedge);

  const c15 = forecasts.pred15m;
  $('c15-now').textContent = fmtUsd(snap.brti); $('c15-pred').textContent = fmtUsd(c15.target);
  const c15d = $('c15-delta');
  c15d.textContent = `${c15.delta >= 0 ? '+' : ''}${c15.delta.toFixed(1)} (${c15.pct >= 0 ? '+' : ''}${c15.pct.toFixed(2)}%)`;
  c15d.className = `c15-delta ${c15.delta >= 0 ? 'up' : 'dn'}`;
  $('c15-t3').textContent = fmtUsd(c15.t3m); $('c15-hi').textContent = fmtUsd(c15.high15m); $('c15-lo').textContent = fmtUsd(c15.low15m);
  setCardGlow('card-carbon15', c15.direction, c15.certainty);
  renderCarbon15mChart($('chart-15m'), $('hud-15m'), { history: state.history, tfSec: state.c15TfSec, pred15m: c15, scrubPos: state.scrub15m });

  const renderTwapTile = (idVal, idBps, v) => {
    $(idVal).textContent = fmtUsd(v);
    const bps = ((snap.brti - v) / v) * 10000, el = $(idBps);
    el.textContent = `Spot ${bps >= 0 ? '+' : ''}${bps.toFixed(1)} bps`;
    el.className = `twap-bps mono ${bps >= 0 ? 'up' : 'dn'}`;
  };
  renderTwapTile('val-twap60', 'bps-twap60', twaps.twap60.value);
  renderTwapTile('val-twapmid', 'bps-twapmid', twaps.mid.value);
  renderTwapTile('val-twap2m', 'bps-twap2m', twaps.twap120.value);

  const hmInfo = renderHeatmapChart($('chart-heatmap'), { mode: state.heatmapMode, snap, heatSlices: state.heatSlices, inspectPos: state.heatInspect });
  if (hmInfo) {
    $('heatmap-inspect').textContent = `${hmInfo.side} ${fmtUsd(hmInfo.price)} (${hmInfo.bps >= 0 ? '+' : ''}${hmInfo.bps.toFixed(1)} bps) · Size ${hmInfo.size.toFixed(3)} BTC ($${Math.round(hmInfo.size * hmInfo.price).toLocaleString()}) · Cum ${hmInfo.cum.toFixed(2)} BTC`;
  }

  renderBidDepth(snap);
  renderExchangeList(snap);
  $('ai-ctx-strip').textContent = `Live Context: BRTI ${fmtUsd(snap.brti)} · ${regime.regime} (H=${regime.hurst.toFixed(2)}) · Imb ${Math.round(snap.imbalance * 100)}%`;
}

function syncSlideUI(tag, offset) {
  const maxOff = Math.max(0, Math.min(1740, state.history.length - 60)), sl = $(`slider-${tag}`);
  sl.max = String(maxOff); sl.value = String(Math.min(offset, maxOff));
  $(`offset-${tag}`).textContent = offset === 0 ? 'LIVE' : `-${Math.floor(offset / 60)}m${String(offset % 60).padStart(2, '0')}s`;
  $(`live-${tag}`).disabled = offset === 0;
}

function renderHedgeSection(h) {
  if (!h) return;
  const pill = $('hedge-status-pill'); pill.textContent = h.withinTol ? 'IN BAND' : 'REBALANCE'; pill.className = `pill-xs mono ${h.withinTol ? 'up' : 'dn'}`;
  $('hedge-bs-delta').textContent = `${h.unitDelta >= 0 ? '+' : ''}${h.unitDelta.toFixed(3)}`;
  $('hedge-hstar').textContent = h.hStar.toFixed(3);
  $('hedge-qty').textContent = `${h.optContracts} / ${h.activeContracts}`;
  const rd = $('hedge-res-delta');
  rd.textContent = `${h.residualDeltaBtc >= 0 ? '+' : ''}${h.residualDeltaBtc.toFixed(3)} BTC`; rd.className = h.withinTol ? 'up' : 'dn';
  const pct = h.residualPct * 100;
  $('hedge-res-pct').textContent = `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}% (tol ±${Math.round(state.hedgeCfg.tolerance * 100)}%)`;
  const tolW = Math.min(100, (state.hedgeCfg.tolerance / 0.3) * 100);
  $('hedge-tol-zone').style.left = `${50 - tolW / 2}%`; $('hedge-tol-zone').style.width = `${tolW}%`;
  const needle = $('hedge-res-needle');
  needle.style.left = `${Math.max(4, Math.min(96, 50 + (h.residualPct / 0.3) * 50))}%`;
  needle.style.background = h.withinTol ? '#10B981' : '#F43F5E';

  const srcTag = `${h.futuresSource}${h.basisBps ? ` ${h.basisBps >= 0 ? '+' : ''}${h.basisBps.toFixed(1)}bps` : ''}`;
  $('hedge-greeks').textContent = state.hedgeCfg.instrument === 'SPOT' ? srcTag : `Γ ${(h.gamma * 1e4).toFixed(2)}e-4 · ${srcTag}`;
  renderHedgeSparkline($('chart-hedge-spark'), state.hedgeSpark);
}

function renderBidDepth(snap) {
  const imbPct = Math.round(snap.imbalance * 100), pill = $('l5-imb-pill');
  pill.textContent = `L5 IMB ${imbPct >= 0 ? '+' : ''}${imbPct}%`; pill.className = `mono imb-pill ${imbPct >= 0 ? 'up' : 'dn'}`;
  const levels = snap.bidLevels10; if (!levels.length) return;
  const maxCum = levels[levels.length - 1].cum || 1, idxSel = Math.min(state.selectedBidIdx, levels.length - 1);
  const cols = { coinbase: '#38BDF8', bitstamp: '#10B981', kraken: '#A78BFA', gemini: '#F59E0B' };
  $('bid-depth-bars').innerHTML = levels.map((lv, i) => `<button type="button" class="bid-row ${i === idxSel ? 'selected' : ''}" data-bidx="${i}">
    <div class="bid-bar-bg" style="width:${Math.min(100, (lv.cum / maxCum) * 100).toFixed(1)}%"></div>
    <span class="bid-lvl">L${i + 1}</span><span class="bid-px">${fmtUsd(lv.price)}</span>
    <span class="venue-dots">${Object.keys(lv.venues).map((v) => `<i class="v-dot" style="background:${cols[v] || '#94A3B8'}"></i>`).join('')}</span>
    <span class="bid-sz">${lv.size.toFixed(3)}</span><span class="bid-cum">${lv.cum.toFixed(2)}</span>
  </button>`).join('');
  const sel = levels[idxSel], slip = ((snap.brti - sel.price) / snap.brti) * 10000;
  const shares = Object.entries(sel.venues).map(([k, v]) => `${k[0].toUpperCase()}${k.slice(1)} ${Math.round((v / sel.size) * 100)}%`).join(' · ');
  $('bid-depth-detail').textContent = `L${idxSel + 1} ${fmtUsd(sel.price)} (-${slip.toFixed(1)} bps) · $${Math.round(sel.size * sel.price).toLocaleString()} · ${shares}`;
}

function renderExchangeList(snap) {
  const list = [...snap.venueStats], s = state.exchangeSort;
  list.sort((a, b) => s === 'bid' ? b.bestBid - a.bestBid : s === 'depth' ? b.l5Bid - a.l5Bid : s === 'weight' ? b.weight - a.weight : s === 'spread' ? (a.spreadBps || 999) - (b.spreadBps || 999) : a.ageMs - b.ageMs);
  $('exchange-list').innerHTML = list.map((v) => {
    const dotCol = v.included ? (v.status === 'sim' ? '#F59E0B' : '#10B981') : '#F43F5E';
    return `<button type="button" class="venue-row" data-vid="${esc(v.id)}">
      <div class="venue-head">
        <span><i class="v-dot" style="background:${dotCol};margin-right:6px"></i>${esc(v.name)} <span class="muted">${v.included ? `${v.weight.toFixed(1)}% WT` : 'EXCLUDED'}</span></span>
        <span class="muted">${v.ageMs < 90000 ? `${v.ageMs}ms` : 'WAIT'} &middot; ${v.devBps >= 0 ? '+' : ''}${v.devBps.toFixed(1)} bps</span>
      </div>
      <div class="venue-metrics">
        <div><span class="lbl">BEST BID</span><span class="up">${v.bestBid ? fmtUsd(v.bestBid) : '--'}</span></div>
        <div><span class="lbl">BEST ASK</span><span class="dn">${v.bestAsk ? fmtUsd(v.bestAsk) : '--'}</span></div>
        <div><span class="lbl">SPREAD</span><span>${v.spreadBps.toFixed(2)} bps</span></div>
        <div><span class="lbl">L5 BID</span><span>${v.l5Bid.toFixed(2)} BTC</span></div>
      </div>
    </button>`;
  }).join('');
}

function openRadarModal() {
  const r = state.radar; if (!r) return;
  const st = learner.getStats();
  openModal({
    kicker: 'PRE-MOVE CALIBRATION INSPECTOR', title: `Big Move Radar — ${r.level} (${r.zScore.toFixed(2)}σ)`,
    bodyHtml: `<div class="kv-grid mono">
      <div class="kv-cell"><span class="lbl">OFI / L5 SURGE Z</span><strong>${r.components.imbZ.toFixed(2)}σ</strong></div>
      <div class="kv-cell"><span class="lbl">VOL EXPANSION Z</span><strong>${r.components.volZ.toFixed(2)}σ</strong></div>
      <div class="kv-cell"><span class="lbl">CROSS-VENUE BASIS Z</span><strong>${r.components.basisZ.toFixed(2)}σ</strong></div>
      <div class="kv-cell"><span class="lbl">TICK MOMENTUM Z</span><strong>${r.components.momZ.toFixed(2)}σ</strong></div>
      <div class="kv-cell"><span class="lbl">ACTIVE THRESHOLD</span><strong>${r.threshold.toFixed(1)}σ (${r.sensitivity.toUpperCase()})</strong></div>
      <div class="kv-cell"><span class="lbl">HISTORICAL PRECISION</span><strong>${st.radar.hitRate ?? '--'}% (N=${st.radar.n})</strong></div>
    </div><p class="muted" style="margin:0">Radar triggers when composite Z-score breaches the selected sensitivity sigma ahead of a breakout.</p>`
  });
}

function openPromptLabModal() {
  if (!state.snap || !state.regime) return showToast('Waiting for initial BRTI tick...');
  const txt = learner.buildCarbon4Prompt({
    ts: state.snap.ts, brti: state.snap.brti, twap60: state.twaps.twap60.value, twap120: state.twaps.twap120.value,
    regime: state.regime.regime, hurst: state.regime.hurst, hurstHint: state.regime.hint, volRatio: state.regime.volRatio,
    imbalance: state.snap.imbalance, spreadBps: state.snap.spreadBps, leadLagBps: state.snap.leadLagBps,
    radarZ: state.radar.zScore, radarLevel: state.radar.level
  });
  openModal({
    kicker: 'SELF-LEARNING OPTIMIZATION BRIEF', title: 'Carbon 4 Prompt Lab',
    bodyHtml: `<pre class="prompt-pre">${esc(txt)}</pre>`,
    footHtml: `<button type="button" class="btn-accent" id="btn-copy-c4">Copy to Clipboard</button>`
  });
  $('btn-copy-c4').onclick = async () => {
    try { await navigator.clipboard.writeText(txt); showToast('Carbon 4 prompt copied'); } catch { showToast('Select text to copy'); }
  };
}

function openCfKeyModal() {
  const cf = feed.cfConfig;
  const stTxt = feed.cfLast.price ? `Active CF Value: ${fmtUsd(feed.cfLast.price)} (Δ ${(feed.cfLast.price - (state.snap?.brti || 0)).toFixed(2)})`
    : feed.cfLast.error ? `Last status: ${feed.cfLast.error}` : 'Optional: leave blank to use live 4-exchange composite (uses /api/cf-proxy when server.mjs is running).';
  openModal({
    kicker: 'INSTITUTIONAL BENCHMARK HOOK', title: 'CF Benchmarks API Key',
    bodyHtml: `<label class="lbl">API KEY (LOCALSTORAGE ONLY)</label><input type="password" class="modal-input" id="cf-key-input" value="${esc(cf.apiKey)}" placeholder="cf_live_...">
      <label class="lbl">OPTIONAL CUSTOM PROXY / ENDPOINT URL</label><input type="url" class="modal-input" id="cf-url-input" value="${esc(cf.endpoint)}" placeholder="Leave blank for ./api/cf-proxy?id=BRTI">
      <div class="inspect-strip mono">${esc(stTxt)}</div>`,
    footHtml: `<button type="button" class="btn-ghost" id="btn-cf-clear">Clear</button><button type="button" class="btn-accent" id="btn-cf-save">Save Key</button>`
  });
  $('btn-cf-save').onclick = () => { feed.saveCfConfig($('cf-key-input').value, $('cf-url-input').value); $('hdr-cf-badge').classList.toggle('hidden', !feed.cfConfig.apiKey); closeModal(); showToast('CF Benchmarks hook updated'); };
  $('btn-cf-clear').onclick = () => { feed.saveCfConfig('', ''); $('hdr-cf-badge').classList.add('hidden'); closeModal(); showToast('CF Benchmarks key cleared'); };
}

function openTwapModal(key) {
  if (!state.twaps || !state.snap) return;
  const meta = {
    twap60: { name: 'BRTI-60S (60s Rolling TWAP)', desc: 'Equal-weighted mean of 1-second composite BRTI ticks over trailing 60 seconds.' },
    mid: { name: 'BRTI-MID (30s Consolidated Mid)', desc: 'Trailing 30-second consolidated Level-1 midpoint across active constituent venues.' },
    twap120: { name: 'BRTI-2M (120s Rolling TWAP)', desc: 'Trailing 120-second CME-style rolling settlement TWAP for drift anchoring.' }
  }[key];
  const d = state.twaps[key], bps = ((state.snap.brti - d.value) / d.value) * 10000;
  openModal({
    kicker: 'ROLLING SETTLEMENT INSPECTOR', title: meta.name,
    bodyHtml: `<div class="kv-grid mono">
      <div class="kv-cell"><span class="lbl">TWAP VALUE</span><strong class="gold-txt">${fmtUsd(d.value)}</strong></div>
      <div class="kv-cell"><span class="lbl">SPOT BASIS</span><strong class="${bps >= 0 ? 'up' : 'dn'}">${bps >= 0 ? '+' : ''}${bps.toFixed(2)} bps</strong></div>
      <div class="kv-cell"><span class="lbl">WINDOW HIGH</span><strong>${fmtUsd(d.max)}</strong></div>
      <div class="kv-cell"><span class="lbl">WINDOW LOW</span><strong>${fmtUsd(d.min)}</strong></div>
      <div class="kv-cell"><span class="lbl">TICK STD DEV</span><strong>$${d.std.toFixed(2)}</strong></div>
      <div class="kv-cell"><span class="lbl">SAMPLES</span><strong>${d.n} ticks</strong></div>
    </div><p class="muted" style="margin:0">${meta.desc}</p>`
  });
}

function openVenueModal(vid) {
  const v = state.snap?.venueStats.find((x) => x.id === vid); if (!v) return;
  const rows = (arr, cls) => arr.map(([p, s]) => `<div class="book-line mono"><span class="${cls}">${fmtUsd(p)}</span><span>${s.toFixed(4)}</span></div>`).join('');
  openModal({
    kicker: 'CONSTITUENT VENUE TELEMETRY', title: `${v.name} BTC-USD`,
    bodyHtml: `<div class="kv-grid mono">
      <div class="kv-cell"><span class="lbl">STATUS</span><strong>${v.included ? 'INCLUDED IN BRTI' : 'EXCLUDED/STALE'}</strong></div>
      <div class="kv-cell"><span class="lbl">INDEX WEIGHT</span><strong>${v.weight.toFixed(1)}%</strong></div>
      <div class="kv-cell"><span class="lbl">LAST TICK AGE</span><strong>${v.ageMs} ms</strong></div>
      <div class="kv-cell"><span class="lbl">FRAMES</span><strong>${v.msgCount.toLocaleString()}</strong></div>
    </div><div class="book-split"><div class="book-col"><span class="lbl">TOP 10 BIDS</span>${rows(v.topBids, 'up')}</div><div class="book-col"><span class="lbl">TOP 10 ASKS</span>${rows(v.topAsks, 'dn')}</div></div>`
  });
}

function renderAiMessages() {
  const box = $('ai-messages'); box.innerHTML = '';
  for (const m of state.aiMessages) {
    const div = document.createElement('div'); div.className = `ai-msg ${m.role}`; div.textContent = m.text; box.appendChild(div);
  }
  box.scrollTop = box.scrollHeight;
}

function buildTelemetrySnapshotText() {
  if (!state.snap || !state.regime) return 'Terminal bootstrapping.';
  const { snap, twaps, regime, forecasts, radar, hedge } = state, st = learner.getStats(60);
  return JSON.stringify({
    timeET: fmtNYSec(snap.ts), brti: +snap.brti.toFixed(2), twap60: +twaps.twap60.value.toFixed(2), twap120: +twaps.twap120.value.toFixed(2),
    regime: regime.regime, hurst: +regime.hurst.toFixed(3), volRatio: +regime.volRatio.toFixed(2), imbalancePct: Math.round(snap.imbalance * 100),
    pred15s: { target: +forecasts.pred5.t15.toFixed(2), cert: forecasts.pred5.certainty },
    pred120s: { target: +forecasts.pred120.target.toFixed(2), cert: forecasts.pred120.certainty },
    pred15m: { target: +forecasts.pred15m.target.toFixed(2), t3m: +forecasts.pred15m.t3m.toFixed(2), hi: +forecasts.pred15m.high15m.toFixed(2), lo: +forecasts.pred15m.low15m.toFixed(2) },
    radar: { level: radar.level, z: radar.zScore, dir: radar.direction },
    learning: { hit15: st.p15All.hitRate, mae15: st.p15All.mae?.toFixed(2), shrinkage: +learner.shrinkage.toFixed(2) },
    hedge: { pos: `${state.hedgeCfg.direction} ${state.hedgeCfg.sizeBtc} BTC ${state.hedgeCfg.instrument}`, hStar: +hedge.hStar.toFixed(3), src: hedge.futuresSource, residualBtc: +hedge.residualDeltaBtc.toFixed(3) }
  });
}

function generateLocalQuantReply(question) {
  if (!state.snap || !state.forecasts) return 'Waiting for initial BRTI ticks.';
  const { snap, twaps, regime, forecasts, radar, hedge } = state, q = question.toLowerCase();
  const lines = [`[Local Quant Telemetry Desk — ${fmtNYSec(snap.ts)} ET]`, `BRTI ${fmtUsd(snap.brti)} | Regime: ${regime.regime} (H=${regime.hurst.toFixed(3)}) | L5 Imb: ${Math.round(snap.imbalance * 100)}%.`];
  if (q.includes('hedge') || q.includes('delta')) {
    lines.push(`Position: ${state.hedgeCfg.direction} ${state.hedgeCfg.sizeBtc} BTC ${state.hedgeCfg.instrument} | BS Δ=${hedge.unitDelta.toFixed(3)}, Min-Var h*=${hedge.hStar.toFixed(3)} (${hedge.futuresSource}).`);
    lines.push(`Optimal: ${hedge.optContracts} ${state.hedgeCfg.contract} vs Active: ${hedge.activeContracts}. Residual Δ: ${hedge.residualDeltaBtc.toFixed(3)} BTC (${hedge.withinTol ? 'IN BAND' : 'REBALANCE RECOMMENDED'}).`);
  } else if (q.includes('15m') || q.includes('settle') || q.includes('twap')) {
    const basis = ((snap.brti - twaps.twap120.value) / twaps.twap120.value) * 10000;
    lines.push(`15m Carbon 4 Target: ${fmtUsd(forecasts.pred15m.target)} (T+3m ${fmtUsd(forecasts.pred15m.t3m)}, Range ${fmtUsd(forecasts.pred15m.low15m, 0)}–${fmtUsd(forecasts.pred15m.high15m, 0)}).`);
    lines.push(`Spot vs BRTI-2M TWAP: ${basis >= 0 ? '+' : ''}${basis.toFixed(1)} bps. Next mark: ${$('countdown-next').textContent} ET (${$('countdown-time').textContent}).`);
  } else if (q.includes('wall') || q.includes('liquid') || q.includes('book')) {
    const wall = [...snap.bidLevels10].sort((a, b) => b.size - a.size)[0];
    lines.push(`L5 Depth: Bids ${snap.bid5.toFixed(2)} BTC vs Asks ${snap.ask5.toFixed(2)} BTC (${Math.round(snap.imbalance * 100)}% imbalance).`);
    if (wall) lines.push(`Strongest near bid wall: ${fmtUsd(wall.price)} (${wall.size.toFixed(3)} BTC). Lead-lag: ${snap.leadLagBps.toFixed(2)} bps.`);
  } else {
    lines.push(`Confluence: +15s ${fmtUsd(forecasts.pred5.t15)} (${forecasts.pred5.certainty}%) · +120s ${fmtUsd(forecasts.pred120.target)} (${forecasts.pred120.certainty}%). Radar: ${radar.level} (${radar.zScore.toFixed(2)}σ ${radar.direction}).`);
  }
  return lines.join('\n\n');
}

async function askQuantAi(question) {
  const clean = question.trim(); if (!clean) return;
  state.aiMessages.push({ role: 'user', text: clean }); renderAiMessages();
  let apiKey = ''; try { apiKey = localStorage.getItem(GEMINI_KEY) || ''; } catch { /* ignore */ }
  if (!apiKey) { state.aiMessages.push({ role: 'bot', text: generateLocalQuantReply(clean) }); renderAiMessages(); return; }

  state.aiMessages.push({ role: 'bot', text: 'Analyzing live CME BRTI telemetry via Gemini...' }); renderAiMessages();
  const idx = state.aiMessages.length - 1;
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: `You are an institutional CME BTC derivatives quant desk analyst inside CME BRTI Terminal. Be concise, quantitative, and cite exact numbers from this live telemetry: ${buildTelemetrySnapshotText()}` }] },
        contents: [{ role: 'user', parts: [{ text: clean }] }],
        generationConfig: { temperature: 0.35, maxOutputTokens: 450 }
      })
    });
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
    const data = await res.json();
    state.aiMessages[idx].text = data?.candidates?.[0]?.content?.parts?.[0]?.text || generateLocalQuantReply(clean);
  } catch (err) {
    state.aiMessages[idx].text = `Gemini API fallback (${err.message}):\n\n${generateLocalQuantReply(clean)}`;
  }
  renderAiMessages();
}

function bindUI() {
  let savedGlow = 'standard'; try { savedGlow = localStorage.getItem(GLOW_KEY) || 'standard'; } catch { /* ignore */ }
  applyGlowLevel(savedGlow);
  $('glow-selector').addEventListener('click', (e) => { const b = e.target.closest('[data-glow]'); if (b) applyGlowLevel(b.dataset.glow); });
  $('btn-force-reconnect').onclick = () => feed.reconnectAll('Manual live reconnect requested...');

  for (const [tag, key] of [['120s', 'offset120'], ['5s', 'offset5']]) {
    $(`slider-${tag}`).addEventListener('input', (e) => { state[key] = Number(e.target.value) || 0; renderAll(); });
    $(`live-${tag}`).addEventListener('click', () => { state[key] = 0; renderAll(); });
  }
  const pan = (key, sc) => (dx) => {
    const maxOff = Math.max(0, Math.min(1740, state.history.length - 60));
    state[key] = Math.max(0, Math.min(maxOff, Math.round(state[key] + dx * sc))); renderAll();
  };
  attachChartGestures($('chart-120s'), { onScrub: (p) => { state.scrub120 = p; renderAll(); }, onScrubEnd: () => { state.scrub120 = null; renderAll(); }, onTwoFingerPan: pan('offset120', 2.2) });
  attachChartGestures($('chart-5s'), { onScrub: (p) => { state.scrub5 = p; renderAll(); }, onScrubEnd: () => { state.scrub5 = null; renderAll(); }, onTwoFingerPan: pan('offset5', 1.4) });
  attachChartGestures($('chart-15m'), { onScrub: (p) => { state.scrub15m = p; renderAll(); }, onScrubEnd: () => { state.scrub15m = null; renderAll(); } });
  attachChartGestures($('chart-heatmap'), { onScrub: (p) => { state.heatInspect = p; renderAll(); }, onScrubEnd: () => { state.heatInspect = null; renderAll(); } });

  const bindSeg = (id, attr, fn) => $(id).addEventListener('click', (e) => {
    const b = e.target.closest(`[data-${attr}]`); if (!b) return;
    $(id).querySelectorAll('.seg-btn').forEach((x) => x.classList.toggle('active', x === b));
    fn(b.dataset[attr]); renderAll();
  });
  bindSeg('radar-sens-group', 'sens', (v) => { state.radarSens = v; });
  bindSeg('cal-win-group', 'cal', (v) => { state.calWin5s = Number(v); });
  bindSeg('c15-tf-group', 'tf', (v) => { state.c15TfSec = Number(v); });
  bindSeg('heatmap-mode-group', 'hm', (v) => { state.heatmapMode = v; state.heatInspect = null; });
  bindSeg('hedge-dir-group', 'dir', (v) => { state.hedgeCfg.direction = v; recomputeHedgeNow(); });
  bindSeg('hedge-inst-group', 'inst', (v) => { state.hedgeCfg.instrument = v; $('opt-params').classList.toggle('hidden', v === 'SPOT'); recomputeHedgeNow(); });
  bindSeg('hedge-size-group', 'size', (v) => { state.hedgeCfg.sizeBtc = Number(v); recomputeHedgeNow(); });
  bindSeg('hedge-contract-group', 'contract', (v) => { state.hedgeCfg.contract = v; recomputeHedgeNow(); });
  bindSeg('hedge-tol-group', 'tol', (v) => { state.hedgeCfg.tolerance = Number(v); recomputeHedgeNow(); });

  for (const [id, k] of [['opt-strike', 'strike'], ['opt-dte', 'dte'], ['opt-iv', 'iv']]) {
    $(id).addEventListener('input', (e) => { state.hedgeCfg[k] = Number(e.target.value) || state.hedgeCfg[k]; recomputeHedgeNow(); });
  }
  $('btn-hedge-sync').onclick = () => { if (!state.hedge) return; state.hedgeCfg.activeContracts = state.hedge.optContracts; recomputeHedgeNow(); showToast(`Hedge synced to ${state.hedgeCfg.activeContracts} ${state.hedgeCfg.contract}`); };
  $('btn-hedge-flat').onclick = () => { state.hedgeCfg.activeContracts = 0; recomputeHedgeNow(); };
  $('btn-hedge-plus').onclick = () => { state.hedgeCfg.activeContracts += 1; recomputeHedgeNow(); };
  $('btn-hedge-minus').onclick = () => { state.hedgeCfg.activeContracts -= 1; recomputeHedgeNow(); };

  $('btn-radar-modal').onclick = openRadarModal; $('btn-radar-inspect').onclick = openRadarModal;
  $('btn-recal-5s').onclick = () => { learner.recalibrateMicroBias(); renderAll(); showToast('Micro bias recalibrated'); };
  $('toggle-auto-apply').addEventListener('change', (e) => { learner.autoApply = e.target.checked; if (learner.autoApply) learner.locked = false; learner.save(); renderAll(); });
  $('btn-apply-lock').onclick = () => { learner.applyAndLock(); renderAll(); showToast('Learned weights applied & locked'); };
  $('btn-reset-priors').onclick = () => { learner.resetFactoryPriors(); renderAll(); showToast('Factory priors restored'); };
  $('btn-prompt-lab').onclick = openPromptLabModal; $('btn-ctrl-prompt').onclick = openPromptLabModal;
  $('btn-cf-modal').onclick = openCfKeyModal;

  $('btn-pause').onclick = () => {
    state.paused = !state.paused; feed.paused = state.paused;
    const b = $('btn-pause'); b.textContent = state.paused ? 'PAUSED' : 'LIVE'; b.classList.toggle('active', !state.paused);
    handleFeedStatus(state.feedMeta); if (!state.paused) renderAll();
  };
  $('card-twaps').addEventListener('click', (e) => { const t = e.target.closest('[data-twap]'); if (t) openTwapModal(t.dataset.twap); });
  $('bid-depth-bars').addEventListener('click', (e) => { const r = e.target.closest('[data-bidx]'); if (r && state.snap) { state.selectedBidIdx = Number(r.dataset.bidx); renderBidDepth(state.snap); } });
  $('exchange-sort').addEventListener('change', (e) => { state.exchangeSort = e.target.value; if (state.snap) renderExchangeList(state.snap); });
  $('exchange-list').addEventListener('click', (e) => { const r = e.target.closest('[data-vid]'); if (r) openVenueModal(r.dataset.vid); });

  $('modal-close').onclick = closeModal;
  $('modal-backdrop').addEventListener('click', (e) => { if (e.target === $('modal-backdrop')) closeModal(); });
  $('fab-ai').onclick = () => { $('drawer-ai-backdrop').classList.remove('hidden'); renderAiMessages(); };
  $('btn-ai-close').onclick = () => $('drawer-ai-backdrop').classList.add('hidden');
  $('drawer-ai-backdrop').addEventListener('click', (e) => { if (e.target === $('drawer-ai-backdrop')) $('drawer-ai-backdrop').classList.add('hidden'); });
  $('btn-ai-key').onclick = () => { $('ai-key-bar').classList.toggle('hidden'); try { $('input-gemini-key').value = localStorage.getItem(GEMINI_KEY) || ''; } catch { /* ignore */ } };
  $('btn-save-gemini-key').onclick = () => { try { localStorage.setItem(GEMINI_KEY, $('input-gemini-key').value.trim()); } catch { /* ignore */ } $('ai-key-bar').classList.add('hidden'); showToast('Gemini API key saved locally'); };
  $('ai-quick-chips').addEventListener('click', (e) => { const b = e.target.closest('[data-q]'); if (b) askQuantAi(b.dataset.q); });
  $('ai-form').addEventListener('submit', (e) => { e.preventDefault(); const inp = $('ai-input'); const q = inp.value; inp.value = ''; askQuantAi(q); });
  window.addEventListener('resize', () => renderAll(), { passive: true });
}

async function boot() {
  bindUI();
  updateCountdown();
  setInterval(updateCountdown, 250);

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  const [saved, restSeed] = await Promise.all([loadPersistedRing(), feed.fetchHistoricalSeed()]);
  if (saved?.history?.length) {
    const prefix = restSeed.filter((t) => t.ts < saved.history[0].ts - 1000);
    state.history = [...prefix, ...saved.history].slice(-MAX_HISTORY);
    state.heatSlices = saved.heatSlices || [];
  } else {
    state.history = restSeed;
  }

  for (let i = 0; i < state.history.length; i++) {
    const s60 = state.history.slice(Math.max(0, i - 59), i + 1);
    const s120 = state.history.slice(Math.max(0, i - 119), i + 1);
    state.history[i].twap60 = s60.reduce((a, b) => a + b.brti, 0) / s60.length;
    state.history[i].twap120 = s120.reduce((a, b) => a + b.brti, 0) / s120.length;
  }

  initQuantWorker(state.history);
  window.addEventListener('pagehide', () => savePersistedRing(state.history, state.heatSlices));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') savePersistedRing(state.history, state.heatSlices); });

  feed.start();
  runOneSecondTick();
  scheduleWallSecondTick();
}

boot();
