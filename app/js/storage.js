// storageAdapter: 永続ストレージ(Claude Artifacts db)の読み書きを閉じ込める。
// UI・学習ロジックはこのモジュール経由でのみ保存にアクセスする。

export const KEYS = {
  settings: 'ankifact:settings',
  progress: (setId, n) => `ankifact:progress:${setId}:${String(n).padStart(3, '0')}`,
  progressPrefix: (setId) => `ankifact:progress:${setId}:`,
  stats: (setId) => `ankifact:stats:${setId}`,
  session: (setId) => `ankifact:session:${setId}`,
};

export class StorageAdapter {
  constructor() {
    this.db = null;
    this.uid = null;
    this.persistent = false;   // db/user が使え、初回読み込みが確定した
    this.unavailable = false;  // db または user が使えない
    this.noUser = false;       // 利用者IDが取れない(複製せずリンクから閲覧している状態)
    this.loadFailed = false;   // 読み込みが確定しなかった(fromCache / 例外)
    this.docs = new Map();     // docId -> オブジェクト(メモリ上の正)
    this.exists = new Set();   // ストアに存在が確認できた docId
    this.dirty = new Set();    // 保存に失敗して未保存の docId
    this.queues = new Map();   // docId -> Promise(書き込み直列化)
    this.onDirtyChange = null; // 未保存状態の変化通知
  }

  async init(timeoutMs = 10000) {
    try {
      const caps = Promise.all([claude.use('db'), claude.use('user')]);
      const timeout = new Promise((res) => setTimeout(() => res('timeout'), timeoutMs));
      const result = await Promise.race([caps, timeout]);
      if (result === 'timeout') {
        // 機能の解決待ち。読み込み未確定として扱い、再試行できるようにする。
        this.loadFailed = true;
        this.persistent = false;
        return;
      }
      const [db, user] = result;
      if (!user) { this.unavailable = true; this.noUser = true; return; }
      if (!db) { this.unavailable = true; return; }
      this.uid = await user.id();
      if (!this.uid) { this.unavailable = true; this.noUser = true; return; }
      this.db = db;
      this.unavailable = false;
      await this.loadAll();
    } catch (e) {
      this.loadFailed = true;
      this.persistent = false;
    }
  }

  async loadAll() {
    this.loadFailed = false;
    try {
      const col = this.db.collection('data/users/' + this.uid);
      let snap = await col.get();
      if (snap.metadata && snap.metadata.fromCache) {
        snap = await col.get(); // 1回だけ再試行
      }
      if (snap.metadata && snap.metadata.fromCache) {
        // 確定した応答が得られない: データ未登録と判断せず、書き込みを保留する
        this.loadFailed = true;
        this.persistent = false;
        return;
      }
      // 保存できていないメモリ上の変更は、読み込んだ内容より優先して保持する
      const preserved = new Map();
      for (const id of this.dirty) preserved.set(id, this.docs.get(id));
      this.docs.clear();
      this.exists.clear();
      for (const d of snap.docs) {
        this.docs.set(d.id, structuredClone(d.data()));
        this.exists.add(d.id);
      }
      for (const [id, v] of preserved) {
        if (v === undefined) this.docs.delete(id); else this.docs.set(id, v);
      }
      this.persistent = true;
    } catch (e) {
      this.loadFailed = true;
      this.persistent = false;
    }
  }

  get(docId) { return this.docs.get(docId) ?? null; }

  list(prefix) {
    const out = [];
    for (const [id, data] of this.docs) {
      if (id.startsWith(prefix)) out.push([id, data]);
    }
    return out.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  }

  _doc(docId) { return this.db.doc('data/users/' + this.uid + '/' + docId); }

  _enqueue(docId, job) {
    const prev = this.queues.get(docId) || Promise.resolve();
    const next = prev.then(job, job); // 前の失敗に関わらず直列に実行
    this.queues.set(docId, next);
    return next;
  }

  _markDirty(docId, isDirty) {
    const had = this.dirty.has(docId);
    if (isDirty) this.dirty.add(docId); else this.dirty.delete(docId);
    if (had !== isDirty && this.onDirtyChange) this.onDirtyChange(this.dirty.size);
  }

  // patch をメモリに反映し、永続化する。merge=true なら update(部分書き込み)。
  save(docId, patch, { merge = true } = {}) {
    const cur = this.docs.get(docId);
    const merged = merge && cur ? Object.assign(structuredClone(cur), patch) : structuredClone(patch);
    this.docs.set(docId, merged);
    if (!this.persistent) {
      if (!this.unavailable) this._markDirty(docId, true);
      return Promise.resolve(false);
    }
    return this._enqueue(docId, async () => {
      try {
        if (this.exists.has(docId) && merge) {
          await this._doc(docId).update(structuredClone(patch));
        } else {
          // 初回作成時(または全体置換)は全体書き込み
          await this._doc(docId).set(structuredClone(this.docs.get(docId)));
          this.exists.add(docId);
        }
        this._markDirty(docId, false);
        return true;
      } catch (e) {
        this._markDirty(docId, true);
        return false;
      }
    });
  }

  remove(docId) {
    this.docs.delete(docId);
    if (!this.persistent) {
      if (!this.unavailable) this._markDirty(docId, true);
      return Promise.resolve(false);
    }
    return this._enqueue(docId, async () => {
      try {
        await this._doc(docId).delete();
        this.exists.delete(docId);
        this._markDirty(docId, false);
        return true;
      } catch (e) {
        this._markDirty(docId, true);
        return false;
      }
    });
  }

  // 保存失敗した未保存ドキュメントを、メモリ上の全体で書き直す
  async retryDirty() {
    const ids = [...this.dirty];
    let ok = true;
    for (const docId of ids) {
      if (!this.docs.has(docId)) {
        const r = await this._enqueue(docId, async () => {
          try { await this._doc(docId).delete(); this.exists.delete(docId); this._markDirty(docId, false); return true; }
          catch (e) { return false; }
        });
        ok = ok && r;
        continue;
      }
      const r = await this._enqueue(docId, async () => {
        try {
          await this._doc(docId).set(structuredClone(this.docs.get(docId)));
          this.exists.add(docId);
          this._markDirty(docId, false);
          return true;
        } catch (e) { return false; }
      });
      ok = ok && r;
    }
    return ok;
  }
}

// 分割された単語別学習状態を統合する。
// 戻り値: { states: Map<wordId, state>, misplaced: Map<wordId, chunkNo> }
export function mergeProgress(store, setId, chunkOf) {
  const states = new Map();
  const foundIn = new Map();
  for (const [docId, data] of store.list(KEYS.progressPrefix(setId))) {
    const chunkNo = parseInt(docId.slice(KEYS.progressPrefix(setId).length), 10);
    for (const [wordId, st] of Object.entries(data)) {
      if (wordId === '_v' || st == null) continue; // null は移動済みの跡
      const prev = states.get(wordId);
      if (!prev || String(st.lastReviewedAt || '') > String(prev.lastReviewedAt || '')) {
        states.set(wordId, st);
        foundIn.set(wordId, chunkNo);
      }
    }
  }
  const misplaced = new Map();
  for (const [wordId, chunkNo] of foundIn) {
    const correct = chunkOf(wordId);
    if (correct !== null && correct !== chunkNo) misplaced.set(wordId, chunkNo);
  }
  return { states, misplaced };
}
