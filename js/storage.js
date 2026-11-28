// IndexedDB persistence for 30-minute 1s BRTI ticks & Time x Price heatmap slices

const DB_NAME = 'cme_brti_terminal_db';
const DB_VER = 1;
const STORE = 'state_snapshots';
const KEY = 'ring_v1';
const MAX_AGE_MS = 30 * 60 * 1000;

function openDb() {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    try {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function loadPersistedRing() {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(KEY);
      req.onsuccess = () => {
        const val = req.result;
        db.close();
        if (!val || !Array.isArray(val.history)) return resolve(null);
        const cutoff = Date.now() - MAX_AGE_MS;
        const history = val.history.filter((t) => t && Number.isFinite(t.brti) && t.ts >= cutoff).slice(-1800);
        const heatSlices = Array.isArray(val.heatSlices)
          ? val.heatSlices.filter((s) => s && s.ts >= cutoff).slice(-160)
          : [];
        resolve({ history, heatSlices });
      };
      req.onerror = () => { db.close(); resolve(null); };
    } catch {
      db.close();
      resolve(null);
    }
  });
}

export async function savePersistedRing(history, heatSlices) {
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put({
        savedAt: Date.now(),
        history: history.slice(-1800),
        heatSlices: heatSlices.slice(-160)
      }, KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); resolve(); };
    } catch {
      db.close();
      resolve();
    }
  });
}
