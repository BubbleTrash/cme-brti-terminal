// Dedicated ES Module Web Worker — offloads BRTI aggregation, Hurst R/S & forecasts
import {
  computeCompositeSnapshot,
  computeRollingTwaps,
  computeHurstAndRegime,
  generateForecasts,
  computeBigMoveRadar,
  computeDeltaHedge
} from './quant-engine.js';

const MAX_HISTORY = 1800;
let workerHistory = [];

self.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg || !msg.type) return;

  if (msg.type === 'init') {
    workerHistory = Array.isArray(msg.history) ? msg.history.slice(-MAX_HISTORY) : [];
    return;
  }

  if (msg.type === 'rehedge') {
    const hedge = computeDeltaHedge(msg.hedgeCfg, msg.spot, workerHistory, msg.futuresPx);
    self.postMessage({ type: 'rehedgeResult', id: msg.id, hedge });
    return;
  }

  if (msg.type === 'tick') {
    const snap = computeCompositeSnapshot(msg.venues, msg.now);
    if (!snap) {
      self.postMessage({ type: 'tickResult', id: msg.id, snap: null });
      return;
    }

    let shiftApplied = 0;
    if (workerHistory.length && workerHistory[workerHistory.length - 1].venuesActive === 0 && !msg.simActive) {
      shiftApplied = snap.brti - workerHistory[workerHistory.length - 1].brti;
      for (const h of workerHistory) { h.brti += shiftApplied; h.mid += shiftApplied; }
    }

    const tick = {
      ts: msg.now, brti: snap.brti, mid: snap.mid,
      futuresPx: Number.isFinite(msg.futuresPx) && msg.futuresPx > 0 ? msg.futuresPx : null,
      imbalance: snap.imbalance, spreadBps: snap.spreadBps,
      bid5: snap.bid5, ask5: snap.ask5, venuesActive: snap.venuesActive,
      twap60: snap.brti, twap120: snap.brti
    };
    workerHistory.push(tick);
    if (workerHistory.length > MAX_HISTORY) workerHistory.shift();

    const twaps = computeRollingTwaps(workerHistory);
    tick.twap60 = twaps.twap60.value;
    tick.twap120 = twaps.twap120.value;

    const regime = computeHurstAndRegime(workerHistory);
    const forecasts = generateForecasts(workerHistory, snap, regime, msg.weights, msg.shrinkage, msg.bias15);
    const radar = computeBigMoveRadar(workerHistory, snap, regime, msg.radarSens);
    const hedge = computeDeltaHedge(msg.hedgeCfg, snap.brti, workerHistory, tick.futuresPx);

    self.postMessage({
      type: 'tickResult', id: msg.id, shiftApplied,
      tick, snap, twaps, regime, forecasts, radar, hedge
    });
  }
};
