/**
 * Lightweight in-memory ACID transactional database for Partial Refunds.
 */
export class InMemoryDatabase {
  constructor(initialTables = {}) {
    /** @type {Map<string, Map<string, any>>} */
    this._tables = new Map();
    for (const [name, entries] of Object.entries(initialTables)) {
      const tbl = new Map();
      if (entries instanceof Map) {
        for (const [k, v] of entries.entries()) {
          tbl.set(k, structuredClone(v));
        }
      } else if (Array.isArray(entries)) {
        for (const [k, v] of entries) {
          tbl.set(k, structuredClone(v));
        }
      } else if (entries && typeof entries === "object") {
        for (const [k, v] of Object.entries(entries)) {
          tbl.set(k, structuredClone(v));
        }
      }
      this._tables.set(name, tbl);
    }
    this._inTx = false;
    this._txQueue = Promise.resolve();
    /** @type {Array<(db: InMemoryDatabase) => void | Promise<void>>} */
    this._beforeCommitHooks = [];
  }

  getTable(name) {
    if (!this._tables.has(name)) {
      this._tables.set(name, new Map());
    }
    return this._tables.get(name);
  }

  isInTransaction() {
    return this._inTx;
  }

  onBeforeCommit(fn) {
    this._beforeCommitHooks.push(fn);
    return () => {
      const idx = this._beforeCommitHooks.indexOf(fn);
      if (idx >= 0) this._beforeCommitHooks.splice(idx, 1);
    };
  }

  _takeSnapshot() {
    const snap = new Map();
    for (const [name, tbl] of this._tables.entries()) {
      const copy = new Map();
      for (const [k, v] of tbl.entries()) {
        copy.set(k, structuredClone(v));
      }
      snap.set(name, copy);
    }
    return snap;
  }

  _restoreSnapshot(snap) {
    for (const key of [...this._tables.keys()]) {
      if (!snap.has(key)) this._tables.delete(key);
    }
    for (const [name, savedTbl] of snap.entries()) {
      const current = this._tables.get(name) ?? new Map();
      current.clear();
      for (const [k, v] of savedTbl.entries()) {
        current.set(k, v);
      }
      this._tables.set(name, current);
    }
  }

  async runInTransaction(fn) {
    if (this._inTx) {
      return await fn(this);
    }
    let release;
    const prev = this._txQueue;
    this._txQueue = new Promise((r) => {
      release = r;
    });
    await prev;

    const snapshot = this._takeSnapshot();
    this._inTx = true;
    try {
      const result = await fn(this);
      for (const hook of [...this._beforeCommitHooks]) {
        await hook(this);
      }
      return result;
    } catch (err) {
      this._restoreSnapshot(snapshot);
      throw err;
    } finally {
      this._inTx = false;
      release();
    }
  }
}
