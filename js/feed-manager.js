// Direct Multi-Exchange WebSocket Feed Manager + Live Futures Basis + iOS Safari Resilience

const CF_STORAGE_KEY = 'cme_brti_cf_key_v1';

const VENUE_META = [
  { id: 'coinbase', name: 'Coinbase', color: '#38BDF8' },
  { id: 'bitstamp', name: 'Bitstamp', color: '#10B981' },
  { id: 'kraken',   name: 'Kraken',   color: '#A78BFA' },
  { id: 'gemini',   name: 'Gemini',   color: '#F59E0B' }
];

function createVenueState(meta) {
  return {
    id: meta.id, name: meta.name, color: meta.color,
    status: 'connecting', lastMsg: 0, msgCount: 0, latencyMs: 0,
    bidMap: new Map(), askMap: new Map(), bids: [], asks: [],
    dirty: false, ws: null, retry: 0, timer: null, altEndpoint: false
  };
}

function pruneMap(map, isBid, limit = 70) {
  if (map.size <= limit * 2) return;
  const sorted = Array.from(map.entries()).sort((a, b) => (isBid ? b[0] - a[0] : a[0] - b[0]));
  map.clear();
  for (let i = 0; i < Math.min(limit, sorted.length); i++) map.set(sorted[i][0], sorted[i][1]);
}

function syncSortedBook(v) {
  if (!v.dirty) return;
  v.dirty = false;
  pruneMap(v.bidMap, true, 70);
  pruneMap(v.askMap, false, 70);
  v.bids = Array.from(v.bidMap.entries()).sort((a, b) => b[0] - a[0]).slice(0, 30);
  v.asks = Array.from(v.askMap.entries()).sort((a, b) => a[0] - b[0]).slice(0, 30);
}

export class FeedManager {
  constructor({ onStatusChange }) {
    this.onStatusChange = onStatusChange;
    this.venues = {};
    for (const m of VENUE_META) this.venues[m.id] = createVenueState(m);

    this.epoch = 0;
    this.paused = false;
    this.simActive = false;
    this.simPrice = 95000;
    this.simTimer = null;
    this.liveBootTs = Date.now();
    this.msgWindow = [];
    this.cfConfig = this.loadCfConfig();
    this.cfLast = { price: null, ts: 0, status: 'idle', error: '' };
    this.cfTimer = null;
    this.futures = { price: null, ts: 0, status: 'connecting', ws: null, retry: 0, timer: null, alt: false };

    this._onVisibility = () => this.handleVisibility();
    this._onOnline = () => this.reconnectAll('Network restored — resyncing venues...');
    this._onOffline = () => this.emitStatus('stale', 'Device offline — waiting for connection...');
  }

  loadCfConfig() {
    try {
      const parsed = JSON.parse(localStorage.getItem(CF_STORAGE_KEY) || '{}');
      return { apiKey: parsed.apiKey || '', endpoint: parsed.endpoint || '' };
    } catch {
      return { apiKey: '', endpoint: '' };
    }
  }

  saveCfConfig(apiKey, endpoint) {
    this.cfConfig = { apiKey: (apiKey || '').trim(), endpoint: (endpoint || '').trim() };
    try { localStorage.setItem(CF_STORAGE_KEY, JSON.stringify(this.cfConfig)); } catch { /* ignore */ }
    this.setupCfPoll();
  }

  setupCfPoll() {
    if (this.cfTimer) { clearInterval(this.cfTimer); this.cfTimer = null; }
    if (!this.cfConfig.apiKey) {
      this.cfLast = { price: null, ts: 0, status: 'idle', error: '' };
      return;
    }
    const poll = async () => {
      if (this.paused || !this.cfConfig.apiKey) return;
      const custom = this.cfConfig.endpoint;
      const url = custom || './api/cf-proxy?id=BRTI';
      const headers = custom
        ? { Authorization: `Bearer ${this.cfConfig.apiKey}`, 'x-api-key': this.cfConfig.apiKey }
        : { 'x-cf-api-key': this.cfConfig.apiKey };
      try {
        const res = await fetch(url, { headers });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const val = Number(json?.payload?.[0]?.value ?? json?.value ?? json?.brti);
        if (Number.isFinite(val) && val > 0) this.cfLast = { price: val, ts: Date.now(), status: 'ok', error: '' };
      } catch (err) {
        this.cfLast = { ...this.cfLast, status: 'cors_or_err', error: String(err?.message || 'CORS/Key') };
      }
    };
    poll();
    this.cfTimer = setInterval(poll, 3000);
  }

  start() {
    document.addEventListener('visibilitychange', this._onVisibility);
    window.addEventListener('pageshow', this._onVisibility);
    window.addEventListener('online', this._onOnline);
    window.addEventListener('offline', this._onOffline);
    this.liveBootTs = Date.now();
    this.reconnectAll('Connecting multi-exchange WebSockets...');
    this.setupCfPoll();
  }

  stop() {
    document.removeEventListener('visibilitychange', this._onVisibility);
    window.removeEventListener('pageshow', this._onVisibility);
    window.removeEventListener('online', this._onOnline);
    window.removeEventListener('offline', this._onOffline);
    this.teardownAll();
    if (this.cfTimer) clearInterval(this.cfTimer);
  }

  handleVisibility() {
    if (document.visibilityState !== 'visible') return;
    const now = Date.now();
    const staleCount = Object.values(this.venues).filter((v) => !v.lastMsg || now - v.lastMsg > 4500).length;
    if (staleCount > 0) this.reconnectAll('Resuming from background — resyncing order books...');
  }

  teardownAll() {
    this.epoch++;
    for (const v of Object.values(this.venues)) {
      if (v.timer) { clearTimeout(v.timer); v.timer = null; }
      if (v.ws) {
        try { v.ws.onopen = v.ws.onmessage = v.ws.onerror = v.ws.onclose = null; v.ws.close(); } catch { /* ignore */ }
        v.ws = null;
      }
    }
    const f = this.futures;
    if (f.timer) { clearTimeout(f.timer); f.timer = null; }
    if (f.ws) {
      try { f.ws.onopen = f.ws.onmessage = f.ws.onerror = f.ws.onclose = null; f.ws.close(); } catch { /* ignore */ }
      f.ws = null;
    }
  }

  reconnectAll(reason = 'Reconnecting exchanges...') {
    this.teardownAll();
    this.simActive = false;
    if (this.simTimer) { clearInterval(this.simTimer); this.simTimer = null; }
    this.liveBootTs = Date.now();
    this.emitStatus('reconnecting', reason);
    const ep = this.epoch;
    for (const v of Object.values(this.venues)) {
      v.retry = 0; v.status = 'connecting';
      this.connectVenue(v, ep);
    }
    this.futures.retry = 0;
    this.connectFutures(ep);
  }

  markMsg(v, serverTs) {
    const now = Date.now();
    v.lastMsg = now; v.msgCount++; v.status = 'live'; v.dirty = true;
    if (serverTs && Math.abs(now - serverTs) < 12000) v.latencyMs = Math.max(12, Math.round(now - serverTs));
    else v.latencyMs = v.latencyMs ? Math.round(v.latencyMs * 0.8 + 38 * 0.2) : 42;

    this.msgWindow.push(now);
    const cutoff = now - 3000;
    while (this.msgWindow.length && this.msgWindow[0] < cutoff) this.msgWindow.shift();

    if (this.simActive) {
      this.simActive = false;
      if (this.simTimer) { clearInterval(this.simTimer); this.simTimer = null; }
    }
  }

  connectVenue(v, ep) {
    if (ep !== this.epoch) return;
    if (v.timer) { clearTimeout(v.timer); v.timer = null; }
    if (v.ws) {
      try { v.ws.onopen = v.ws.onmessage = v.ws.onerror = v.ws.onclose = null; v.ws.close(); } catch { /* ignore */ }
      v.ws = null;
    }

    let url = '';
    if (v.id === 'coinbase') url = v.altEndpoint ? 'wss://ws-feed.exchange.coinbase.com' : 'wss://advanced-trade-ws.coinbase.com';
    else if (v.id === 'bitstamp') url = 'wss://ws.bitstamp.net';
    else if (v.id === 'kraken') url = 'wss://ws.kraken.com/v2';
    else if (v.id === 'gemini') url = 'wss://api.gemini.com/v1/marketdata/BTCUSD?heartbeat=true&top_of_book=false';

    let ws;
    try { ws = new WebSocket(url); } catch { this.scheduleRetry(v, ep); return; }
    v.ws = ws; v.status = 'connecting';

    ws.onopen = () => {
      if (ep !== this.epoch) { ws.close(); return; }
      v.retry = 0;
      if (v.id === 'coinbase') {
        if (!v.altEndpoint) {
          ws.send(JSON.stringify({ type: 'subscribe', product_ids: ['BTC-USD'], channel: 'level2' }));
          ws.send(JSON.stringify({ type: 'subscribe', product_ids: ['BTC-USD'], channel: 'heartbeats' }));
        } else {
          ws.send(JSON.stringify({ type: 'subscribe', product_ids: ['BTC-USD'], channels: ['level2_batch', 'heartbeat'] }));
        }
      } else if (v.id === 'bitstamp') {
        ws.send(JSON.stringify({ event: 'bts:subscribe', data: { channel: 'order_book_btcusd' } }));
      } else if (v.id === 'kraken') {
        ws.send(JSON.stringify({ method: 'subscribe', params: { channel: 'book', symbol: ['BTC/USD'], depth: 10 } }));
      }
    };

    ws.onmessage = (ev) => {
      if (ep !== this.epoch) return;
      try { this.parseMessage(v, JSON.parse(ev.data)); } catch { /* ignore */ }
    };
    ws.onerror = () => { if (ep === this.epoch && v.id === 'coinbase') v.altEndpoint = !v.altEndpoint; };
    ws.onclose = () => { if (ep === this.epoch) { v.status = 'disconnected'; this.scheduleRetry(v, ep); } };
  }

  scheduleRetry(v, ep) {
    if (ep !== this.epoch) return;
    const delay = Math.min(15000, 1200 * Math.pow(1.7, v.retry));
    v.retry = Math.min(v.retry + 1, 7);
    v.timer = setTimeout(() => this.connectVenue(v, ep), delay);
  }

  connectFutures(ep) {
    if (ep !== this.epoch) return;
    const f = this.futures;
    if (f.timer) { clearTimeout(f.timer); f.timer = null; }
    if (f.ws) {
      try { f.ws.onopen = f.ws.onmessage = f.ws.onerror = f.ws.onclose = null; f.ws.close(); } catch { /* ignore */ }
      f.ws = null;
    }
    const url = f.alt ? 'wss://futures.kraken.com/ws/v1' : 'wss://uws.kraken.com/v2/public';
    let ws;
    try { ws = new WebSocket(url); } catch { return; }
    f.ws = ws; f.status = 'connecting';

    ws.onopen = () => {
      if (ep !== this.epoch) { ws.close(); return; }
      f.retry = 0;
      if (!f.alt) {
        ws.send(JSON.stringify({ method: 'subscribe', params: { channel: 'ticker', asset_class: 'derivatives', symbol: ['PF_XBTUSD'] } }));
      } else {
        ws.send(JSON.stringify({ event: 'subscribe', feed: 'ticker', product_ids: ['PF_XBTUSD'] }));
      }
    };
    ws.onmessage = (ev) => {
      if (ep !== this.epoch) return;
      try {
        const m = JSON.parse(ev.data);
        let px = 0;
        if (m.channel === 'ticker' && Array.isArray(m.data) && m.data[0]) {
          const d = m.data[0];
          px = Number(d.mark_price ?? d.last ?? ((Number(d.bid) + Number(d.ask)) * 0.5));
        } else if (m.feed === 'ticker' && m.product_id === 'PF_XBTUSD') {
          px = Number(m.markPrice ?? m.last ?? ((Number(m.bid) + Number(m.ask)) * 0.5));
        }
        if (Number.isFinite(px) && px > 0) { f.price = px; f.ts = Date.now(); f.status = 'live'; }
      } catch { /* ignore */ }
    };
    ws.onerror = () => { if (ep === this.epoch) f.alt = !f.alt; };
    ws.onclose = () => {
      if (ep !== this.epoch) return;
      f.status = 'disconnected';
      const delay = Math.min(20000, 1500 * Math.pow(1.7, f.retry));
      f.retry = Math.min(f.retry + 1, 7);
      f.timer = setTimeout(() => this.connectFutures(ep), delay);
    };
  }

  getLiveFuturesPrice() {
    return (this.futures.price && Date.now() - this.futures.ts <= 8000) ? this.futures.price : null;
  }

  exportPlainVenues() {
    const out = {};
    for (const [id, v] of Object.entries(this.venues)) {
      out[id] = { id: v.id, name: v.name, color: v.color, status: v.status, lastMsg: v.lastMsg, msgCount: v.msgCount, bids: v.bids, asks: v.asks };
    }
    return out;
  }

  parseMessage(v, msg) {
    if (v.id === 'coinbase') {
      if (msg.channel === 'heartbeats' || msg.type === 'heartbeat') { this.markMsg(v); return; }
      if (msg.channel === 'l2_data' && Array.isArray(msg.events)) {
        for (const ev of msg.events) {
          if (ev.type === 'snapshot') { v.bidMap.clear(); v.askMap.clear(); }
          for (const u of ev.updates || []) {
            const px = Number(u.price_level), sz = Number(u.new_quantity);
            if (!Number.isFinite(px)) continue;
            const target = u.side === 'bid' ? v.bidMap : v.askMap;
            if (sz <= 0) target.delete(px); else target.set(px, sz);
          }
        }
        this.markMsg(v, msg.timestamp ? Date.parse(msg.timestamp) : 0);
      } else if (msg.type === 'snapshot') {
        v.bidMap.clear(); v.askMap.clear();
        for (const [p, s] of (msg.bids || []).slice(0, 60)) v.bidMap.set(+p, +s);
        for (const [p, s] of (msg.asks || []).slice(0, 60)) v.askMap.set(+p, +s);
        this.markMsg(v);
      } else if (msg.type === 'l2update' && Array.isArray(msg.changes)) {
        for (const [side, p, s] of msg.changes) {
          const px = +p, sz = +s;
          const target = side === 'buy' ? v.bidMap : v.askMap;
          if (sz <= 0) target.delete(px); else target.set(px, sz);
        }
        this.markMsg(v, msg.time ? Date.parse(msg.time) : 0);
      }
      return;
    }
    if (v.id === 'bitstamp') {
      if (msg.event === 'data' && msg.data?.bids && msg.data?.asks) {
        v.bidMap.clear(); v.askMap.clear();
        for (const [p, s] of msg.data.bids.slice(0, 40)) { const sz = +s; if (sz > 0) v.bidMap.set(+p, sz); }
        for (const [p, s] of msg.data.asks.slice(0, 40)) { const sz = +s; if (sz > 0) v.askMap.set(+p, sz); }
        const ts = msg.data.microtimestamp ? Math.floor(Number(msg.data.microtimestamp) / 1000) : 0;
        this.markMsg(v, ts);
      }
      return;
    }
    if (v.id === 'kraken') {
      if (msg.channel === 'heartbeat') { this.markMsg(v); return; }
      if (msg.channel === 'book' && Array.isArray(msg.data)) {
        for (const d of msg.data) {
          if (msg.type === 'snapshot') { v.bidMap.clear(); v.askMap.clear(); }
          for (const b of d.bids || []) {
            const p = +b.price, q = +b.qty;
            if (q <= 0) v.bidMap.delete(p);
            else { v.bidMap.set(p, q); for (const ap of v.askMap.keys()) if (ap <= p) v.askMap.delete(ap); }
          }
          for (const a of d.asks || []) {
            const p = +a.price, q = +a.qty;
            if (q <= 0) v.askMap.delete(p);
            else { v.askMap.set(p, q); for (const bp of v.bidMap.keys()) if (bp >= p) v.bidMap.delete(bp); }
          }
          this.markMsg(v, d.timestamp ? Date.parse(d.timestamp) : 0);
        }
      }
      return;
    }
        }
      }
      return;
    }
    if (v.id === 'gemini') {
      if (msg.type === 'heartbeat') { this.markMsg(v); return; }
      if (msg.type === 'update' && Array.isArray(msg.events)) {
        for (const ev of msg.events) {
          if (ev.type !== 'change') continue;
          const px = +ev.price, sz = +ev.remaining;
          if (!Number.isFinite(px)) continue;
          const target = ev.side === 'bid' ? v.bidMap : v.askMap;
          if (sz <= 0) target.delete(px); else target.set(px, sz);
        }
        this.markMsg(v, msg.timestampms || 0);
      }
    }
  }

  async fetchHistoricalSeed() {
    const nowSec = Math.floor(Date.now() / 1000);
    let candles = null;
    try {
      const r = await fetch('https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60');
      if (r.ok) {
        const rows = await r.json();
        if (Array.isArray(rows) && rows.length >= 10) candles = rows.slice(0, 32).reverse().map((c) => ({ t: c[0], o: c[3], h: c[2], l: c[1], c: c[4] }));
      }
    } catch { /* fallback */ }

    if (!candles) {
      try {
        const r = await fetch('https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=1');
        if (r.ok) {
          const j = await r.json();
          const key = Object.keys(j?.result || {}).find((k) => k !== 'last');
          const rows = key ? j.result[key] : null;
          if (Array.isArray(rows) && rows.length >= 10) candles = rows.slice(-32).map((c) => ({ t: +c[0], o: +c[1], h: +c[2], l: +c[3], c: +c[4] }));
        }
      } catch { /* offline */ }
    }

    const ticks = [];
    if (candles && candles.length >= 5) {
      this.simPrice = candles[candles.length - 1].c;
      for (const c of candles) {
        const span = Math.max(c.h - c.l, c.c * 0.0001);
        for (let s = 0; s < 60; s++) {
          const tsSec = c.t + s;
          if (tsSec > nowSec - 1) break;
          const frac = s / 59;
          const px = c.o + (c.c - c.o) * frac + Math.sin(frac * Math.PI * 2) * span * 0.22;
          ticks.push({ ts: tsSec * 1000, brti: px, mid: px, futuresPx: null, imbalance: Math.sin(tsSec / 17) * 0.25, spreadBps: 0.45, bid5: 6.2, ask5: 5.9, venuesActive: 4 });
        }
      }
      return ticks.slice(-1795);
    }

    let p = this.simPrice;
    for (let i = 1795; i >= 1; i--) {
      p += (Math.sin(i / 43) * 1.6 + (Math.random() - 0.5) * 9.5);
      ticks.push({ ts: (nowSec - i) * 1000, brti: p, mid: p, futuresPx: null, imbalance: Math.sin(i / 19) * 0.3, spreadBps: 0.5, bid5: 6.0, ask5: 6.0, venuesActive: 0 });
    }
    this.simPrice = p;
    return ticks;
  }

  activateSimFallback() {
    if (this.simActive) return;
    this.simActive = true;
    const stepSim = () => {
      if (!this.simActive) return;
      const now = Date.now();
      this.simPrice += (Math.random() - 0.498) * 11 + Math.sin(now / 18000) * 3.2;
      const offsets = { coinbase: 0.8, bitstamp: -1.1, kraken: 0.3, gemini: -0.6 };
      for (const v of Object.values(this.venues)) {
        const base = this.simPrice + offsets[v.id] + (Math.random() - 0.5) * 1.4;
        v.bidMap.clear(); v.askMap.clear();
        for (let l = 0; l < 16; l++) {
          v.bidMap.set(+(base - 0.5 - l * 2.2).toFixed(2), +(0.35 + Math.random() * 2.4).toFixed(4));
          v.askMap.set(+(base + 0.5 + l * 2.2).toFixed(2), +(0.35 + Math.random() * 2.4).toFixed(4));
        }
        v.lastMsg = now; v.msgCount++; v.latencyMs = 28 + Math.round(Math.random() * 18); v.status = 'sim'; v.dirty = true;
      }
      this.msgWindow.push(now);
      while (this.msgWindow.length && this.msgWindow[0] < now - 3000) this.msgWindow.shift();
    };
    stepSim();
    this.simTimer = setInterval(stepSim, 500);
    this.emitStatus('sim', 'Public WS blocked — SIM FALLBACK active (tap RECONNECT for live)');
  }

  checkHealthAndSync() {
    const now = Date.now();
    let liveCount = 0, avgLat = 0;
    for (const v of Object.values(this.venues)) {
      syncSortedBook(v);
      if (v.lastMsg > 0 && now - v.lastMsg <= 4500 && v.bids.length && v.asks.length) {
        liveCount++; avgLat += v.latencyMs || 45;
      }
    }
    if (!this.simActive && liveCount === 0 && now - this.liveBootTs > 5500) {
      this.activateSimFallback();
      for (const v of Object.values(this.venues)) syncSortedBook(v);
      liveCount = 4;
    }
    const tps = +(this.msgWindow.length / 3).toFixed(1);
    const lat = liveCount ? Math.round(avgLat / liveCount) : 0;
    if (this.simActive) this.emitStatus('sim', 'SIM FALLBACK (live WS unreachable — retrying in background)', { liveCount, lat, tps });
    else if (liveCount === 0) this.emitStatus('reconnecting', 'Connecting to Coinbase, Bitstamp, Kraken, Gemini...', { liveCount, lat, tps });
    else if (liveCount < 4) this.emitStatus('degraded', `${liveCount}/4 venues live — guarding stale books`, { liveCount, lat, tps });
    else this.emitStatus('live', 'All 4 venues live', { liveCount, lat, tps });
    return { liveCount, lat, tps, simActive: this.simActive };
  }

  emitStatus(state, text, meta = {}) {
    if (this.onStatusChange) this.onStatusChange({ state, text, ...meta });
  }
}
