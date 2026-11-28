// Pure quantitative business logic for CME BRTI Terminal (zero DOM/network I/O)

export const FACTORY_PRIORS = Object.freeze({
  weights: Object.freeze({ ofi: 0.34, momentum: 0.28, meanRev: 0.18, leadLag: 0.20 }),
  shrinkage: 0.85
});

export const CONTRACT_SIZES = Object.freeze({ MBT: 0.1, CME: 5.0, PERP: 1.0 });
export const SENS_THRESHOLDS = Object.freeze({ low: 2.4, med: 1.8, high: 1.3 });
const LEARNING_STORAGE_KEY = 'cme_brti_learning_v1';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
const std = (arr, m = mean(arr)) => {
  if (arr.length < 2) return 0;
  let s = 0;
  for (let i = 0; i < arr.length; i++) { const d = arr[i] - m; s += d * d; }
  return Math.sqrt(s / (arr.length - 1));
};

export function normCdf(x) {
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return 0.5 * (1 + sign * y);
}

export function normPdf(x) {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

// 1. CME CF BRTI-Style Composite Index & Consolidated 10-Level Depth
export function computeCompositeSnapshot(venuesObj, nowMs) {
  const all = Object.values(venuesObj);
  const fresh = [];
  for (const v of all) {
    const ageMs = v.lastMsg ? nowMs - v.lastMsg : Infinity;
    const bestBid = v.bids.length ? v.bids[0][0] : 0;
    const bestAsk = v.asks.length ? v.asks[0][0] : 0;
    const mid = bestBid > 0 && bestAsk > 0 ? (bestBid + bestAsk) * 0.5 : 0;
    v._ageMs = ageMs; v._bestBid = bestBid; v._bestAsk = bestAsk; v._mid = mid;
    v._l5Bid = v.bids.slice(0, 5).reduce((s, l) => s + l[1], 0);
    v._l5Ask = v.asks.slice(0, 5).reduce((s, l) => s + l[1], 0);
    v._spreadBps = mid > 0 ? ((bestAsk - bestBid) / mid) * 10000 : 0;
    if (mid > 0 && ageMs <= 4500 && v.status !== 'disconnected') fresh.push(v);
  }
  if (!fresh.length) return null;

  const mids = fresh.map((v) => v._mid).sort((a, b) => a - b);
  const medianMid = mids[Math.floor(mids.length / 2)];
  const active = fresh.filter((v) => Math.abs(v._mid - medianMid) / medianMid <= 0.005);
  const used = active.length ? active : fresh;

  const bidBuckets = new Map(), askBuckets = new Map();
  const bucketSize = medianMid >= 50000 ? 1 : 0.5;
  const addSide = (map, levels, venueId) => {
    for (let i = 0; i < Math.min(levels.length, 30); i++) {
      const [px, sz] = levels[i];
      if (!Number.isFinite(px) || !Number.isFinite(sz) || sz <= 0) continue;
      const key = Math.round(px / bucketSize) * bucketSize;
      let row = map.get(key);
      if (!row) { row = { price: key, size: 0, venues: {} }; map.set(key, row); }
      row.size += sz;
      row.venues[venueId] = (row.venues[venueId] || 0) + sz;
    }
  };
  for (const v of used) { addSide(bidBuckets, v.bids, v.id); addSide(askBuckets, v.asks, v.id); }

  const bids = Array.from(bidBuckets.values()).sort((a, b) => b.price - a.price);
  const asks = Array.from(askBuckets.values()).sort((a, b) => a.price - b.price);
  if (!bids.length || !asks.length) return null;

  let cBid = 0, cAsk = 0;
  for (const b of bids) { cBid += b.size; b.cum = cBid; }
  for (const a of asks) { cAsk += a.size; a.cum = cAsk; }

  const utilizedVwap = (levels, capBtc = 10.0) => {
    let rem = capBtc, notional = 0, filled = 0;
    for (const l of levels) {
      const take = Math.min(rem, l.size);
      notional += take * l.price; filled += take; rem -= take;
      if (rem <= 1e-9) break;
    }
    return filled > 0 ? notional / filled : levels[0].price;
  };

  const brti = (utilizedVwap(bids, 10.0) + utilizedVwap(asks, 10.0)) * 0.5;
  const l1Mid = (bids[0].price + asks[0].price) * 0.5;
  const bid5 = bids.slice(0, 5).reduce((s, l) => s + l.size, 0);
  const ask5 = asks.slice(0, 5).reduce((s, l) => s + l.size, 0);
  const imbalance = (bid5 + ask5) > 0 ? (bid5 - ask5) / (bid5 + ask5) : 0;

  const totalDepth = used.reduce((s, v) => s + v._l5Bid + v._l5Ask, 0) || 1;
  const usedIds = new Set(used.map((v) => v.id));
  const venueStats = all.map((v) => {
    const included = usedIds.has(v.id);
    return {
      id: v.id, name: v.name, color: v.color, status: v.status,
      included, stale: v._ageMs > 4000, ageMs: Math.min(99999, Math.round(v._ageMs)),
      bestBid: v._bestBid, bestAsk: v._bestAsk, mid: v._mid,
      spreadBps: v._spreadBps, l5Bid: v._l5Bid, l5Ask: v._l5Ask,
      weight: included ? ((v._l5Bid + v._l5Ask) / totalDepth) * 100 : 0,
      devBps: v._mid > 0 ? ((v._mid - brti) / brti) * 10000 : 0,
      msgCount: v.msgCount, topBids: v.bids.slice(0, 10), topAsks: v.asks.slice(0, 10)
    };
  });

  const leaders = used.filter((v) => v.id === 'coinbase' || v.id === 'kraken');
  const leadMid = leaders.length ? mean(leaders.map((v) => v._mid)) : brti;
  const leadLagBps = ((leadMid - brti) / brti) * 10000;

  return {
    ts: nowMs, brti, mid: l1Mid, spread: asks[0].price - bids[0].price,
    spreadBps: ((asks[0].price - bids[0].price) / brti) * 10000,
    bid5, ask5, imbalance, leadLagBps,
    venuesActive: used.length, venuesTotal: all.length,
    bids: bids.slice(0, 24), asks: asks.slice(0, 24),
    bidLevels10: bids.slice(0, 10), askLevels10: asks.slice(0, 10),
    venueStats
  };
}

// 2. Rolling TWAPs (BRTI-60S, BRTI-MID, BRTI-2M)
export function computeRollingTwaps(history) {
  const summarize = (slice, key) => {
    if (!slice.length) return { value: 0, n: 0, min: 0, max: 0, std: 0 };
    const vals = slice.map((t) => t[key]);
    const m = mean(vals);
    return { value: m, n: vals.length, min: Math.min(...vals), max: Math.max(...vals), std: std(vals, m) };
  };
  return {
    twap60: summarize(history.slice(-60), 'brti'),
    mid: summarize(history.slice(-30), 'mid'),
    twap120: summarize(history.slice(-120), 'brti')
  };
}

// 3. R/S Hurst Exponent & Market Regime Classifier
export function computeHurstAndRegime(history) {
  if (history.length < 40) {
    return { hurst: 0.5, hint: 'CALIBRATING', regime: 'CALIBRATING', tone: 'cyan', vol1s: 0.00012, volRatio: 1, slope60: 0 };
  }
  const win = history.slice(-240);
  const rets = [];
  for (let i = 1; i < win.length; i++) {
    const r = Math.log(win[i].brti / win[i - 1].brti);
    if (Number.isFinite(r)) rets.push(r);
  }
  const scales = [8, 16, 32, 64].filter((s) => s * 2 <= rets.length);
  const xs = [], ys = [];
  for (const s of scales) {
    const chunks = Math.floor(rets.length / s);
    let rsSum = 0, valid = 0;
    for (let c = 0; c < chunks; c++) {
      const seg = rets.slice(c * s, (c + 1) * s);
      const m = mean(seg);
      let cum = 0, hi = -Infinity, lo = Infinity, vSum = 0;
      for (const r of seg) {
        const d = r - m; cum += d;
        if (cum > hi) hi = cum; if (cum < lo) lo = cum; vSum += d * d;
      }
      const sd = Math.sqrt(vSum / s);
      if (sd > 1e-9 && hi > lo) { rsSum += (hi - lo) / sd; valid++; }
    }
    if (valid > 0) { xs.push(Math.log(s)); ys.push(Math.log(rsSum / valid)); }
  }

  let hurst = 0.5;
  if (xs.length >= 2) {
    const mx = mean(xs), my = mean(ys);
    let num = 0, den = 0;
    for (let i = 0; i < xs.length; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
    if (den > 0) hurst = clamp(num / den, 0.2, 0.85);
  }

  const volShort = std(rets.slice(-25)) || 0.00008;
  const volLong = std(rets.slice(-180)) || 0.0001;
  const volRatio = clamp(volShort / Math.max(volLong, 1e-6), 0.3, 4.0);
  const pNow = win[win.length - 1].brti;
  const p60 = win[Math.max(0, win.length - 61)].brti;
  const slope60 = (pNow - p60) / p60;

  let regime = 'RANGE COMPRESSION', tone = 'cyan';
  if (volRatio > 1.75) { regime = 'VOL EXPANSION'; tone = 'gold'; }
  else if (hurst >= 0.56 && slope60 > 0.00035) { regime = 'TRENDING UP'; tone = 'up'; }
  else if (hurst >= 0.56 && slope60 < -0.00035) { regime = 'TRENDING DOWN'; tone = 'dn'; }
  else if (hurst <= 0.44) { regime = 'MEAN REVERTING'; tone = 'cyan'; }
  else if (Math.abs(slope60) > 0.0006) { regime = slope60 > 0 ? 'TRENDING UP' : 'TRENDING DOWN'; tone = slope60 > 0 ? 'up' : 'dn'; }

  const hint = hurst >= 0.56 ? 'PERSISTENT' : hurst <= 0.44 ? 'MEAN-REV' : 'RANDOM WALK';
  return { hurst, hint, regime, tone, vol1s: Math.max(volLong, 0.00005), volRatio, slope60 };
}

// 4. Multi-Horizon Forecast Engine (+15s, +120s, +15m Carbon 4)
export function generateForecasts(history, snap, reg, weights, shrinkage, bias15 = 0) {
  const p = snap.brti, n = history.length;
  const pAt = (ago) => history[Math.max(0, n - 1 - ago)]?.brti ?? p;
  const imbPrev = history[Math.max(0, n - 11)]?.imbalance ?? snap.imbalance;
  const twap120 = history[n - 1]?.twap120 ?? p;
  const sigmaDollar1s = Math.max(p * reg.vol1s, p * 0.00004);

  const fOfi = clamp(snap.imbalance * 1.4 + (snap.imbalance - imbPrev) * 0.9, -2, 2);
  const mom15 = (p - pAt(15)) / Math.max(sigmaDollar1s * Math.sqrt(15), 1);
  const mom60 = (p - pAt(60)) / Math.max(sigmaDollar1s * Math.sqrt(60), 1);
  const persistBoost = reg.hurst >= 0.5 ? 1 + (reg.hurst - 0.5) * 1.6 : 0.7;
  const fMom = clamp((mom15 * 0.6 + mom60 * 0.4) * persistBoost, -2, 2);
  const zTwap = (p - twap120) / Math.max(sigmaDollar1s * Math.sqrt(60), 1);
  const fMeanRev = clamp(-zTwap * (reg.hurst < 0.5 ? 1.25 : 0.55), -2, 2);
  const fLeadLag = clamp(snap.leadLagBps / 1.5, -2, 2);

  const features = { ofi: fOfi, momentum: fMom, meanRev: fMeanRev, leadLag: fLeadLag };
  const score = (weights.ofi * fOfi + weights.momentum * fMom + weights.meanRev * fMeanRev + weights.leadLag * fLeadLag) * shrinkage;
  const sign = Math.sign(score) || 1;
  const agreement = [fOfi, fMom, fMeanRev, fLeadLag].filter((v) => Math.sign(v) === sign && Math.abs(v) > 0.12).length / 4;
  const baseCert = clamp(Math.round(38 + Math.min(Math.abs(score), 1.4) * 32 + agreement * 20), 22, 95);

  const p5Points = [];
  for (let s = 1; s <= 15; s++) {
    const drift = score * sigmaDollar1s * Math.sqrt(s) * 0.62 * (1 - Math.exp(-s / 7.5)) + bias15 * (s / 15);
    const band = sigmaDollar1s * Math.sqrt(s) * 1.25;
    p5Points.push({ dt: s, ts: snap.ts + s * 1000, value: p + drift, upper: p + drift + band, lower: p + drift - band });
  }
  const p5Delta = p5Points[14].value - p;
  const pred5 = {
    points: p5Points, t5: p5Points[4].value, t10: p5Points[9].value, t15: p5Points[14].value,
    delta: p5Delta, pct: (p5Delta / p) * 100,
    certainty: clamp(baseCert + (Math.abs(fOfi) > 0.4 ? 4 : -2), 20, 96),
    direction: p5Delta > p * 0.00003 ? 'up' : p5Delta < -p * 0.00003 ? 'down' : 'neutral',
    features
  };

  const p120Points = [];
  const drift120Scale = reg.hurst >= 0.54 ? 0.56 : 0.38;
  for (let s = 3; s <= 120; s += 3) {
    const pullTwap = (twap120 - p) * (1 - Math.exp(-s / 240)) * (reg.hurst < 0.48 ? 0.45 : 0.12);
    const drift = score * sigmaDollar1s * Math.sqrt(s) * drift120Scale + pullTwap;
    const band = sigmaDollar1s * Math.sqrt(s) * 1.48;
    p120Points.push({ dt: s, ts: snap.ts + s * 1000, value: p + drift, upper: p + drift + band, lower: p + drift - band });
  }
  const t120 = p120Points[p120Points.length - 1].value, d120 = t120 - p;
  const pred120 = {
    points: p120Points, target: t120, delta: d120, pct: (d120 / p) * 100,
    certainty: clamp(baseCert - (reg.volRatio > 1.7 ? 10 : 0) + (Math.abs(reg.hurst - 0.5) > 0.07 ? 6 : 0), 20, 94),
    direction: d120 > p * 0.00008 ? 'up' : d120 < -p * 0.00008 ? 'down' : 'neutral',
    features
  };

  const p15mPoints = [];
  let hi15 = p, lo15 = p, t3m = p;
  for (let s = 20; s <= 900; s += 20) {
    const hPow = clamp(reg.hurst, 0.35, 0.72);
    const val = p + score * sigmaDollar1s * Math.pow(s, hPow) * 0.36
      + (twap120 - p) * (1 - Math.exp(-s / 600)) * (reg.hurst < 0.52 ? 0.35 : 0.08)
      + Math.sin(s / 180) * sigmaDollar1s * 2.1 * Math.sign(fOfi || 1);
    const band = sigmaDollar1s * Math.sqrt(s) * 1.15;
    if (val + band * 0.45 > hi15) hi15 = val + band * 0.45;
    if (val - band * 0.45 < lo15) lo15 = val - band * 0.45;
    if (s === 180) t3m = val;
    p15mPoints.push({ dt: s, ts: snap.ts + s * 1000, value: val, upper: val + band, lower: val - band });
  }
  const t15m = p15mPoints[p15mPoints.length - 1].value, d15m = t15m - p;
  const pred15m = {
    points: p15mPoints, target: t15m, delta: d15m, pct: (d15m / p) * 100,
    t3m, high15m: hi15, low15m: lo15, certainty: clamp(baseCert - 4, 22, 90),
    direction: d15m > p * 0.00018 ? 'up' : d15m < -p * 0.00018 ? 'down' : 'neutral'
  };

  return { pred5, pred120, pred15m };
}

// 5. Big Move Radar Detector
export function computeBigMoveRadar(history, snap, reg, sensitivity = 'med') {
  const thresh = SENS_THRESHOLDS[sensitivity] ?? 1.8;
  const n = history.length;
  const prevImb = history[Math.max(0, n - 11)]?.imbalance ?? snap.imbalance;
  const p10 = history[Math.max(0, n - 11)]?.brti ?? snap.brti;
  const sigma10 = Math.max(snap.brti * reg.vol1s * Math.sqrt(10), 1);

  const imbZ = clamp(Math.abs(snap.imbalance) * 2.1 + Math.abs(snap.imbalance - prevImb) * 1.5, 0, 4);
  const volZ = clamp((reg.volRatio - 0.85) * 1.9, 0, 4);
  const basisZ = clamp(Math.abs(snap.leadLagBps) * 0.75 + Math.max(0, snap.spreadBps - 0.8) * 0.45, 0, 4);
  const momZ = clamp(Math.abs(snap.brti - p10) / sigma10, 0, 4);

  const zScore = +(imbZ * 0.36 + volZ * 0.24 + basisZ * 0.2 + momZ * 0.2).toFixed(2);
  const biasVal = snap.imbalance * 0.6 + Math.sign(snap.brti - p10) * 0.4;
  const direction = biasVal > 0.15 ? 'UP' : biasVal < -0.15 ? 'DOWN' : 'NEUTRAL';

  let level = 'CALM', message = 'Balanced L5 depth & normal tick variance';
  if (zScore >= thresh * 1.35) {
    level = 'IMMINENT'; message = `Pre-move ${direction} surge: OFI ${Math.round(snap.imbalance * 100)}% & ${reg.volRatio.toFixed(2)}x vol`;
  } else if (zScore >= thresh) {
    level = 'ELEVATED'; message = `Elevated ${direction} pressure (${zScore.toFixed(2)}σ >= ${thresh}σ)`;
  } else if (zScore >= thresh * 0.72) {
    level = 'WATCH'; message = `Building microstructure skew (${direction} bias)`;
  }

  return {
    zScore, threshold: thresh, sensitivity, level, direction, message, triggered: zScore >= thresh,
    components: { imbZ: +imbZ.toFixed(2), volZ: +volZ.toFixed(2), basisZ: +basisZ.toFixed(2), momZ: +momZ.toFixed(2) }
  };
}

// 6. Self-Learning Online Engine & Carbon 4 Prompt Lab
export class SelfLearningEngine {
  constructor() {
    this.autoApply = true; this.locked = false;
    this.weights = { ...FACTORY_PRIORS.weights }; this.shrinkage = FACTORY_PRIORS.shrinkage;
    this.bias15 = 0; this.pending = []; this.lastQueued = { p15: 0, p120: 0, radar: 0 };
    this.history15 = []; this.history120 = []; this.historyRadar = [];
    this.load();
  }

  load() {
    try {
      const d = JSON.parse(localStorage.getItem(LEARNING_STORAGE_KEY) || 'null');
      if (!d) return;
      if (d.weights && typeof d.weights.ofi === 'number') {
        this.weights = {
          ofi: clamp(d.weights.ofi, 0.05, 0.65), momentum: clamp(d.weights.momentum, 0.05, 0.65),
          meanRev: clamp(d.weights.meanRev, 0.05, 0.65), leadLag: clamp(d.weights.leadLag, 0.05, 0.65)
        };
      }
      if (typeof d.shrinkage === 'number') this.shrinkage = clamp(d.shrinkage, 0.45, 1.15);
      if (typeof d.autoApply === 'boolean') this.autoApply = d.autoApply;
      if (typeof d.locked === 'boolean') this.locked = d.locked;
      if (typeof d.bias15 === 'number') this.bias15 = clamp(d.bias15, -80, 80);
      if (Array.isArray(d.history15)) this.history15 = d.history15.slice(-120);
      if (Array.isArray(d.history120)) this.history120 = d.history120.slice(-80);
      if (Array.isArray(d.historyRadar)) this.historyRadar = d.historyRadar.slice(-80);
    } catch { /* ignore */ }
  }

  save() {
    try {
      localStorage.setItem(LEARNING_STORAGE_KEY, JSON.stringify({
        weights: this.weights, shrinkage: this.shrinkage, autoApply: this.autoApply, locked: this.locked,
        bias15: this.bias15, history15: this.history15.slice(-120),
        history120: this.history120.slice(-80), historyRadar: this.historyRadar.slice(-80)
      }));
    } catch { /* ignore */ }
  }

  queuePredictions(nowTs, price, forecasts, radar) {
    if (nowTs - this.lastQueued.p15 >= 3000) {
      this.lastQueued.p15 = nowTs;
      this.pending.push({ kind: 'p15', targetTs: nowTs + 15000, base: price, pred: forecasts.pred5.t15, features: forecasts.pred5.features });
    }
    if (nowTs - this.lastQueued.p120 >= 15000) {
      this.lastQueued.p120 = nowTs;
      this.pending.push({ kind: 'p120', targetTs: nowTs + 120000, base: price, pred: forecasts.pred120.target, features: forecasts.pred120.features });
    }
    if (radar.triggered && nowTs - this.lastQueued.radar >= 12000) {
      this.lastQueued.radar = nowTs;
      this.pending.push({ kind: 'radar', targetTs: nowTs + 30000, base: price, dir: radar.direction, z: radar.zScore });
    }
    if (this.pending.length > 260) this.pending.splice(0, this.pending.length - 260);
  }

  evaluate(nowTs, currentPrice) {
    let updated = false;
    const stillPending = [];
    for (const item of this.pending) {
      if (nowTs < item.targetTs) { stillPending.push(item); continue; }
      updated = true;
      const realizedDelta = currentPrice - item.base;
      if (item.kind === 'radar') {
        const moveBps = Math.abs(realizedDelta / item.base) * 10000;
        const dirOk = item.dir === 'NEUTRAL' || (item.dir === 'UP' && realizedDelta > 0) || (item.dir === 'DOWN' && realizedDelta < 0);
        this.historyRadar.push({ hit: moveBps >= 2.2 && dirOk ? 1 : 0, moveBps });
        if (this.historyRadar.length > 100) this.historyRadar.shift();
        continue;
      }
      const predDelta = item.pred - item.base, err = currentPrice - item.pred, absErr = Math.abs(err);
      const hit = (Math.sign(predDelta) === Math.sign(realizedDelta) || Math.abs(realizedDelta) < 0.25) ? 1 : 0;
      const bucket = item.kind === 'p15' ? this.history15 : this.history120;
      bucket.push({ err, absErr, hit });
      if (bucket.length > 120) bucket.shift();

      if (this.autoApply && !this.locked && item.features) {
        const lr = item.kind === 'p15' ? 0.018 : 0.025, realSign = Math.sign(realizedDelta);
        for (const k of Object.keys(this.weights)) {
          const align = Math.sign(item.features[k]) === realSign ? 1 : -1;
          this.weights[k] = clamp(this.weights[k] + lr * align * Math.min(Math.abs(item.features[k]), 1), 0.05, 0.65);
        }
        const sumW = Object.values(this.weights).reduce((a, b) => a + b, 0) || 1;
        for (const k of Object.keys(this.weights)) this.weights[k] /= sumW;
        const errRatio = Math.abs(predDelta) > 0.5 ? absErr / Math.max(Math.abs(predDelta), 1) : 1;
        this.shrinkage = clamp(this.shrinkage + (errRatio > 1.35 ? -0.012 : 0.008), 0.45, 1.15);
        if (item.kind === 'p15') this.bias15 = clamp(this.bias15 * 0.92 + err * 0.08, -60, 60);
      }
    }
    this.pending = stillPending;
    if (updated) this.save();
  }

  getStats(win5s = 30) {
    const agg = (arr, limit) => {
      const s = limit ? arr.slice(-limit) : arr;
      if (!s.length) return { n: 0, hitRate: null, mae: null, bias: 0 };
      return { n: s.length, hitRate: Math.round(mean(s.map((x) => x.hit)) * 100), mae: mean(s.map((x) => x.absErr)), bias: mean(s.map((x) => x.err || 0)) };
    };
    return {
      p15: agg(this.history15, win5s), p15All: agg(this.history15, 120), p120: agg(this.history120, 80),
      radar: { n: this.historyRadar.length, hitRate: this.historyRadar.length ? Math.round(mean(this.historyRadar.map((x) => x.hit)) * 100) : null }
    };
  }

  recalibrateMicroBias() {
    const s = this.history15.slice(-30);
    if (s.length) this.bias15 = clamp(mean(s.map((x) => x.err)) * 0.65, -60, 60);
    this.save();
  }
  applyAndLock() { this.locked = true; this.autoApply = false; this.save(); }
  resetFactoryPriors() {
    this.weights = { ...FACTORY_PRIORS.weights }; this.shrinkage = FACTORY_PRIORS.shrinkage;
    this.bias15 = 0; this.locked = false; this.autoApply = true; this.save();
  }

  buildCarbon4Prompt(ctx) {
    const st = this.getStats(60), w = this.weights;
    return [
      `# CARBON 4 — CME CF BRTI QUANT OPTIMIZATION BRIEF`,
      `Timestamp (UTC): ${new Date(ctx.ts).toISOString()}`,
      `Live BRTI: $${ctx.brti.toFixed(2)} | BRTI-60S: $${ctx.twap60.toFixed(2)} | BRTI-2M: $${ctx.twap120.toFixed(2)}`,
      `Active Regime: ${ctx.regime} | Hurst H=${ctx.hurst.toFixed(3)} (${ctx.hurstHint}) | VolRatio=${ctx.volRatio.toFixed(2)}x`,
      `L5 Imbalance: ${(ctx.imbalance * 100).toFixed(1)}% | Spread: ${ctx.spreadBps.toFixed(2)} bps | Lead-Lag: ${ctx.leadLagBps.toFixed(2)} bps`,
      ``,
      `## Learned Parameters (${this.locked ? 'LOCKED' : this.autoApply ? 'AUTO-APPLY' : 'MANUAL'})`,
      `- OFI ${(w.ofi * 100).toFixed(1)}% | Momentum ${(w.momentum * 100).toFixed(1)}% | MeanRev ${(w.meanRev * 100).toFixed(1)}% | LeadLag ${(w.leadLag * 100).toFixed(1)}%`,
      `- Shrinkage λ=${this.shrinkage.toFixed(3)} | Micro Bias=$${this.bias15.toFixed(2)}`,
      ``,
      `## Realized Rolling Telemetry`,
      `- +15s Micro: Hit=${st.p15All.hitRate ?? 'N/A'}%, MAE=$${st.p15All.mae?.toFixed(2) ?? 'N/A'} (N=${st.p15All.n})`,
      `- +120s Macro: Hit=${st.p120.hitRate ?? 'N/A'}%, MAE=$${st.p120.mae?.toFixed(2) ?? 'N/A'} (N=${st.p120.n})`,
      `- Radar: Precision=${st.radar.hitRate ?? 'N/A'}% (N=${st.radar.n}), Current Z=${ctx.radarZ}σ (${ctx.radarLevel})`,
      ``,
      `## Optimization Task`,
      `1. Diagnose regime-specific alpha decay across +15s, +120s, and +15m horizons under H=${ctx.hurst.toFixed(3)}.`,
      `2. Propose updated normalized weights [ofi, momentum, meanRev, leadLag] and shrinkage λ minimizing MAE.`,
      `3. Specify quarter-hour (:00/:15/:30/:45 ET) settlement drift guards and optimal Big Move Radar σ thresholds.`
    ].join('\n');
  }
}

// 7. Black-Scholes Delta & True Live-Futures Minimum-Variance Hedge Ratio h*
export function computeDeltaHedge(cfg, spot, history, liveFuturesPx = null) {
  const S = Math.max(spot || 95000, 1);
  const sideSign = cfg.direction === 'LONG' ? 1 : -1;
  let unitDelta = 1.0, gamma = 0, vega = 0;

  if (cfg.instrument === 'CALL' || cfg.instrument === 'PUT') {
    const K = Math.max(Number(cfg.strike) || S, 1);
    const T = Math.max(Number(cfg.dte) || 7, 0.05) / 365;
    const sigma = clamp((Number(cfg.iv) || 58) / 100, 0.05, 3.0);
    const r = 0.045, sqrtT = Math.sqrt(T);
    const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
    unitDelta = cfg.instrument === 'CALL' ? normCdf(d1) : normCdf(d1) - 1;
    gamma = normPdf(d1) / (S * sigma * sqrtT);
    vega = (S * normPdf(d1) * sqrtT) / 100;
  }

  const posDeltaBtc = sideSign * cfg.sizeBtc * unitDelta;
  let hStar = 0.985, futuresSource = 'BASIS PROXY';
  const latestFut = (Number.isFinite(liveFuturesPx) && liveFuturesPx > 0) ? liveFuturesPx : history[history.length - 1]?.futuresPx ?? null;
  const basisBps = latestFut ? ((latestFut - S) / S) * 10000 : 0;

  if (history.length >= 25) {
    const win = history.slice(-120);
    const dSLive = [], dFLive = [];
    for (let i = 1; i < win.length; i++) {
      if (win[i].futuresPx > 0 && win[i - 1].futuresPx > 0) {
        dSLive.push((win[i].brti - win[i - 1].brti) / win[i - 1].brti);
        dFLive.push((win[i].futuresPx - win[i - 1].futuresPx) / win[i - 1].futuresPx);
      }
    }
    let dS = dSLive, dF = dFLive;
    if (dSLive.length >= 20) {
      futuresSource = 'LIVE PF_XBTUSD';
    } else {
      dS = []; dF = [];
      for (let i = 1; i < win.length; i++) {
        const ds = (win[i].brti - win[i - 1].brti) / win[i - 1].brti;
        const basisStep = ((win[i].imbalance - win[i - 1].imbalance) * 0.000045) + ((win[i].spreadBps - win[i - 1].spreadBps) * 0.00001);
        dS.push(ds); dF.push(ds * 1.015 + basisStep);
      }
    }
    const mS = mean(dS), mF = mean(dF);
    let cov = 0, varF = 0;
    for (let i = 0; i < dS.length; i++) { cov += (dS[i] - mS) * (dF[i] - mF); varF += (dF[i] - mF) ** 2; }
    if (varF > 1e-12) {
      const wSample = Math.min(1, dS.length / 60);
      hStar = clamp(wSample * (cov / varF) + (1 - wSample) * 0.99, 0.78, 1.12);
    }
  }

  const cSize = CONTRACT_SIZES[cfg.contract] || 0.1;
  const optContracts = Math.round((-posDeltaBtc * hStar) / cSize);
  const residualDeltaBtc = posDeltaBtc + cfg.activeContracts * cSize;
  const residualPct = residualDeltaBtc / Math.max(Math.abs(posDeltaBtc), 0.05);

  return {
    unitDelta: sideSign * unitDelta, gamma, vega, posDeltaBtc, hStar, basisBps, futuresSource,
    contractSize: cSize, optContracts, activeContracts: cfg.activeContracts,
    residualDeltaBtc, residualPct, withinTol: Math.abs(residualPct) <= cfg.tolerance
  };
}
