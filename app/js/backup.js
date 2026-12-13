// backup: JSONエクスポート・検証・インポート(仕様 8章)

import { KEYS } from './storage.js';

const SCHEMA_VERSION = 1;
const RE_DATE = /^\d{4}-\d{2}-\d{2}$/;
const RE_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

// 個人用領域の全ドキュメントから、全セットの学習記録を列挙して組み立てる。
// 未収録セットの履歴も破棄せず出力する。
export function buildExport(store, settings, knownSets, nowIso, today) {
  const wordSets = {};
  const ensure = (setId) => {
    if (!wordSets[setId]) {
      wordSets[setId] = {
        wordSetVersion: knownSets.get(setId)?.meta.version ?? null,
        progress: {},
        dailyStats: {},
        session: null,
      };
    }
    return wordSets[setId];
  };
  for (const [docId, data] of store.list('ankifact:progress:')) {
    const rest = docId.slice('ankifact:progress:'.length);
    const sep = rest.lastIndexOf(':');
    if (sep < 0) continue;
    const setId = rest.slice(0, sep);
    const target = ensure(setId).progress;
    for (const [wordId, st] of Object.entries(data)) {
      if (st == null) continue;
      const prev = target[wordId];
      if (!prev || String(st.lastReviewedAt || '') > String(prev.lastReviewedAt || '')) {
        target[wordId] = st;
      }
    }
  }
  for (const [docId, data] of store.list('ankifact:stats:')) {
    const setId = docId.slice('ankifact:stats:'.length);
    ensure(setId).dailyStats = data.days || {};
  }
  for (const [docId, data] of store.list('ankifact:session:')) {
    const setId = docId.slice('ankifact:session:'.length);
    ensure(setId).session = data;
  }
  return {
    appId: 'ankifact',
    schemaVersion: SCHEMA_VERSION,
    exportedAt: nowIso,
    settings: { ...settings },
    wordSets,
    filename: undefined,
  };
}

export function exportFilename(today) { return `ankifact-backup-${today}.json`; }

function isObj(v) { return v != null && typeof v === 'object' && !Array.isArray(v); }
function isCount(v) { return Number.isInteger(v) && v >= 0; }

function validateState(st, path, errors) {
  if (!isObj(st)) { errors.push(`${path}: オブジェクトではありません`); return; }
  if (!Number.isInteger(st.level) || st.level < 0 || st.level > 8) errors.push(`${path}.level が不正です`);
  for (const k of ['attempts', 'correct', 'incorrect', 'unknown', 'streak']) {
    if (!isCount(st[k])) errors.push(`${path}.${k} が不正です`);
  }
  for (const k of ['firstReviewedAt', 'lastReviewedAt']) {
    if (typeof st[k] !== 'string' || !RE_ISO.test(st[k])) errors.push(`${path}.${k} が不正です`);
  }
  if (st.nextReviewDate != null && (typeof st.nextReviewDate !== 'string' || !RE_DATE.test(st.nextReviewDate))) {
    errors.push(`${path}.nextReviewDate が不正です`);
  }
}

function validateDay(day, path, errors) {
  if (!isObj(day)) { errors.push(`${path}: オブジェクトではありません`); return; }
  for (const k of ['answered', 'correct', 'incorrect', 'unknown', 'newWords', 'extraNew']) {
    if (day[k] !== undefined && !isCount(day[k])) errors.push(`${path}.${k} が不正です`);
  }
}

// インポートデータの検証。検証完了前に既存データを変更しない。
export function validateImport(raw) {
  const errors = [];
  let obj;
  try {
    obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (e) {
    return { ok: false, errors: ['JSONとして読み込めません: ' + e.message], data: null, summary: null };
  }
  if (!isObj(obj)) return { ok: false, errors: ['オブジェクトではありません'], data: null, summary: null };
  if (obj.appId !== 'ankifact') errors.push('appId が ankifact ではありません');
  if (obj.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`未対応のスキーマバージョンです (${String(obj.schemaVersion)})`);
  }
  if (obj.settings !== undefined && !isObj(obj.settings)) errors.push('settings が不正です');
  if (!isObj(obj.wordSets)) errors.push('wordSets がありません');
  if (errors.length) return { ok: false, errors, data: null, summary: null };

  const summary = [];
  for (const [setId, ws] of Object.entries(obj.wordSets)) {
    const path = `wordSets[${setId}]`;
    if (setId.includes(':') || setId.includes('/')) { errors.push(`${path}: セットIDが不正です`); continue; }
    if (!isObj(ws)) { errors.push(`${path} が不正です`); continue; }
    const progress = ws.progress ?? {};
    const dailyStats = ws.dailyStats ?? {};
    if (!isObj(progress)) errors.push(`${path}.progress が不正です`);
    else {
      for (const [wordId, st] of Object.entries(progress)) {
        if (wordId.includes('/')) { errors.push(`${path}.progress の単語ID ${wordId} が不正です`); continue; }
        validateState(st, `${path}.progress.${wordId}`, errors);
        if (errors.length > 30) break;
      }
    }
    if (!isObj(dailyStats)) errors.push(`${path}.dailyStats が不正です`);
    else {
      for (const [date, day] of Object.entries(dailyStats)) {
        if (!RE_DATE.test(date)) { errors.push(`${path}.dailyStats の日付 ${date} が不正です`); continue; }
        validateDay(day, `${path}.dailyStats.${date}`, errors);
        if (errors.length > 30) break;
      }
    }
    if (ws.session !== undefined && ws.session !== null && !isObj(ws.session)) {
      errors.push(`${path}.session が不正です`);
    }
    summary.push({
      setId,
      words: isObj(progress) ? Object.keys(progress).length : 0,
      days: isObj(dailyStats) ? Object.keys(dailyStats).length : 0,
      hasSession: isObj(ws.session),
    });
    if (errors.length > 30) break;
  }
  if (errors.length) return { ok: false, errors, data: null, summary: null };
  return { ok: true, errors: [], data: obj, summary };
}

// 検証済みデータで履歴と設定を復元する(全体置換方式)。
// knownSets: Map<setId, {meta, orderIndex: Map<wordId, number>}>
export async function applyImport(store, data, knownSets) {
  // 置換対象: バックアップに含まれる各セットの既存ドキュメント
  for (const setId of Object.keys(data.wordSets)) {
    for (const [docId] of store.list(KEYS.progressPrefix(setId))) store.remove(docId);
    if (store.get(KEYS.stats(setId))) store.remove(KEYS.stats(setId));
    if (store.get(KEYS.session(setId))) store.remove(KEYS.session(setId));
  }
  for (const [setId, ws] of Object.entries(data.wordSets)) {
    const known = knownSets.get(setId);
    const chunkSize = known?.meta.progressChunkSize ?? 200;
    const chunks = new Map();
    const entries = Object.entries(ws.progress ?? {});
    // 現在の分割規則で書き込む。未収録セットはIDの辞書順で分割する。
    const order = known
      ? (wordId) => known.orderIndex.get(wordId)
      : (() => {
          const sorted = entries.map(([w]) => w).sort();
          const idx = new Map(sorted.map((w, i) => [w, i]));
          return (wordId) => idx.get(wordId);
        })();
    for (const [wordId, st] of entries) {
      const pos = order(wordId);
      const chunkNo = pos == null ? 0 : Math.floor(pos / chunkSize);
      if (!chunks.has(chunkNo)) chunks.set(chunkNo, {});
      chunks.get(chunkNo)[wordId] = st;
    }
    for (const [chunkNo, content] of chunks) {
      store.save(KEYS.progress(setId, chunkNo), content, { merge: false });
    }
    if (ws.dailyStats && Object.keys(ws.dailyStats).length) {
      store.save(KEYS.stats(setId), { days: ws.dailyStats }, { merge: false });
    }
    if (ws.session) {
      store.save(KEYS.session(setId), ws.session, { merge: false });
    }
  }
  if (data.settings) return data.settings;
  return null;
}
