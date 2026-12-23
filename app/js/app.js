/*
 * あんきfact - 英単語暗記アプリ
 * Copyright (C) 2026 Atsuo Ishimoto
 * SPDX-License-Identifier: GPL-3.0-or-later
 * ソースコード・変更履歴: https://github.com/atsuoishimoto/ankifact
 * Artifactの更新手順は index.html 冒頭のコメントを参照。
 */
// あんきfact: アプリ本体(UI・画面遷移・セッション制御)

import { StorageAdapter, KEYS, mergeProgress } from './storage.js';
import {
  localDate, applyAnswer, buildQueue, makeChoices, makeRng, shuffled,
  summarize, streakDays, MASTERED_LEVEL,
} from './engine.js';
import { buildExport, exportFilename, validateImport, applyImport } from './backup.js';

const APP_VERSION = '0.1.3';
const APP_UPDATED_AT = '2026-12-23 18:05 JST'; // 再公開時に更新する
const SET_REGISTRY = [
  { id: 'ngsl-spoken-1.2', setUrl: 'data/set-ngsl-spoken-1.2.json', quizUrl: 'data/quiz-ngsl-spoken-1.2.json' },
];
const DEFAULT_SETTINGS = {
  schemaVersion: 1,
  activeWordSetId: 'ngsl-spoken-1.2',
  mode: 'normal',          // normal | new | review | weak | random
  format: 'en-ja',         // en-ja | ja-en | mix
  sessionSize: 10,         // 10 | 20 | 30 | 50
  dailyNew: 10,            // 5 | 10 | 20
  showPronunciation: true,
  showExample: true,
  ttsAuto: false,
  ttsRate: 1,
};
const MODE_LABEL = {
  normal: '通常学習', new: '新出単語のみ', review: '復習のみ',
  weak: '苦手単語', random: 'ランダム', retry: '間違えた単語の復習',
};
const FORMAT_LABEL = { 'en-ja': '英語 → 日本語', 'ja-en': '日本語 → 英語', mix: 'ミックス' };
const INFL_LABEL = {
  past: '過去形', pp: '過去分詞', ing: 'ing形', '3rd': '三人称単数現在',
  pl: '複数形', comp: '比較級', sup: '最上級',
};

const S = {
  store: new StorageAdapter(),
  sets: new Map(),       // setId -> {meta, words, wordById, orderIndex, quiz, chunkOf}
  settings: { ...DEFAULT_SETTINGS },
  progress: new Map(),
  misplaced: new Map(),
  statsDays: {},
  recentAsks: {},        // wordId -> [出題時刻(エポックms)] 直近24時間分
  session: null,
  tts: null,
  downloads: null,
  dataError: null,
};

// ---------- DOM helpers ----------
const $ = (sel) => document.querySelector(sel);
function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children) {
    if (c == null) continue;
    n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return n;
}
function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

function nowIso() { return new Date().toISOString(); }

// ---------- 初期化 ----------
async function loadSetData(entry) {
  const [setRes, quizRes] = await Promise.all([fetch(entry.setUrl), fetch(entry.quizUrl)]);
  if (!setRes.ok || !quizRes.ok) throw new Error('データファイルを読み込めませんでした');
  const meta = await setRes.json();
  const quizData = await quizRes.json();
  const words = meta.words;
  const wordById = new Map(words.map((w) => [w.id, w]));
  const orderIndex = new Map(words.map((w, i) => [w.id, i]));
  const quiz = new Map(quizData.items.map((q) => [q.wordId + '|' + q.format, q]));
  const chunkSize = meta.progressChunkSize || 200;
  const chunkOf = (wordId) => {
    const idx = orderIndex.get(wordId);
    return idx == null ? null : Math.floor(idx / chunkSize);
  };
  if (quizData.wordSetId !== meta.id) throw new Error('問題データのセットIDが一致しません');
  return { meta, words, wordById, orderIndex, quiz, chunkOf, chunkSize };
}

async function init() {
  // 機能は遅延解決(初回描画を待たせない)
  claude.use('tts').then((t) => { S.tts = t; refreshTtsUI(); }).catch(() => {});
  claude.use('downloads').then((d) => { S.downloads = d; renderBanner(); }).catch(() => {});

  try {
    for (const entry of SET_REGISTRY) {
      S.sets.set(entry.id, await loadSetData(entry));
    }
  } catch (e) {
    S.dataError = e.message || String(e);
    renderAll();
    return;
  }

  await S.store.init(10000);
  S.store.onDirtyChange = () => renderBanner();
  adoptStoredState();
  renderAll();
}

function adoptStoredState() {
  const stored = S.store.get(KEYS.settings);
  S.settings = { ...DEFAULT_SETTINGS };
  if (stored && typeof stored === 'object') {
    for (const k of Object.keys(DEFAULT_SETTINGS)) {
      if (stored[k] !== undefined) S.settings[k] = stored[k];
    }
  }
  if (!S.sets.has(S.settings.activeWordSetId)) {
    S.settings.activeWordSetId = SET_REGISTRY[0].id;
  }
  loadActiveSetState();
}

function activeSet() { return S.sets.get(S.settings.activeWordSetId); }

function loadActiveSetState() {
  const setId = S.settings.activeWordSetId;
  const set = activeSet();
  const { states, misplaced } = mergeProgress(S.store, setId, set.chunkOf);
  S.progress = states;
  S.misplaced = misplaced;
  const statsDoc = S.store.get(KEYS.stats(setId)) || {};
  S.statsDays = statsDoc.days || {};
  S.recentAsks = pruneRecentAsks(statsDoc.recentAsks || {});
  const sess = S.store.get(KEYS.session(setId));
  S.session = (sess && sess.v === 1 && !sess.finishedAt && Array.isArray(sess.queue) && sess.current)
    ? structuredClone(sess) : null;
}

// ---------- 保存 ----------
function persistSettings() {
  S.store.save(KEYS.settings, structuredClone(S.settings), { merge: false });
  renderBanner();
}
function persistWordState(wordId) {
  const setId = S.settings.activeWordSetId;
  const set = activeSet();
  const chunkNo = set.chunkOf(wordId);
  if (chunkNo == null) return;
  const st = structuredClone(S.progress.get(wordId));
  S.store.save(KEYS.progress(setId, chunkNo), { [wordId]: st });
  if (S.misplaced.has(wordId)) {
    const oldChunk = S.misplaced.get(wordId);
    S.store.save(KEYS.progress(setId, oldChunk), { [wordId]: null });
    S.misplaced.delete(wordId);
  }
}
function persistStats() {
  const setId = S.settings.activeWordSetId;
  S.store.save(KEYS.stats(setId), {
    days: structuredClone(S.statsDays),
    recentAsks: structuredClone(S.recentAsks),
  });
}

// ---------- 直近24時間の出題履歴(仕様 4.1 先取り復習の重み) ----------
const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

function pruneRecentAsks(obj) {
  const cutoff = Date.now() - RECENT_WINDOW_MS;
  const out = {};
  for (const [id, ts] of Object.entries(obj)) {
    if (!Array.isArray(ts)) continue;
    const kept = ts.filter((t) => typeof t === 'number' && t > cutoff);
    if (kept.length) out[id] = kept;
  }
  return out;
}

function recordRecentAsk(wordId) {
  S.recentAsks = pruneRecentAsks(S.recentAsks);
  (S.recentAsks[wordId] = S.recentAsks[wordId] || []).push(Date.now());
}

function recentAskCounts() {
  const cutoff = Date.now() - RECENT_WINDOW_MS;
  const m = new Map();
  for (const [id, ts] of Object.entries(S.recentAsks)) {
    const n = ts.filter((t) => t > cutoff).length;
    if (n) m.set(id, n);
  }
  return m;
}
function persistSession() {
  const setId = S.settings.activeWordSetId;
  if (S.session) S.store.save(KEYS.session(setId), structuredClone(S.session), { merge: false });
  renderBanner();
}

// ---------- セッション ----------
// 今日の新出残り枠 = 設定上限 + 当日の追加枠(extraNew) - 当日の新出消化数
function newBudgetToday(today) {
  const day = S.statsDays[today] || {};
  return Math.max(0, S.settings.dailyNew + (day.extraNew || 0) - (day.newWords || 0));
}

// 「単語を追加」: 当日限りの新出枠を1日分追加する
function addExtraNew() {
  const today = localDate();
  const day = S.statsDays[today]
    || { answered: 0, correct: 0, incorrect: 0, unknown: 0, newWords: 0 };
  day.extraNew = (day.extraNew || 0) + S.settings.dailyNew;
  S.statsDays[today] = day;
  persistStats();
}

function availableTargets(today) {
  const set = activeSet();
  let due = 0, unlearned = 0, learned = 0;
  for (const w of set.words) {
    const st = S.progress.get(w.id);
    if (!st) { unlearned += 1; continue; }
    learned += 1;
    if (st.nextReviewDate != null && st.nextReviewDate <= today) due += 1;
  }
  const newBudget = newBudgetToday(today);
  return { due, unlearned, learned, newBudget, newAvailable: Math.min(unlearned, newBudget) };
}

function startSession(mode, queueOverride) {
  const today = localDate();
  const set = activeSet();
  let queue;
  if (queueOverride) {
    queue = queueOverride.slice(0, S.settings.sessionSize);
  } else {
    queue = buildQueue(mode, set.words, S.progress, today, newBudgetToday(today), S.settings.sessionSize, recentAskCounts());
  }
  if (!queue.length) {
    renderStudy('empty', { mode });
    return;
  }
  // 選定後のセッション内の出題順はランダムにする
  queue = shuffled(queue, makeRng('order:' + Date.now()));
  S.session = {
    v: 1,
    setId: S.settings.activeWordSetId,
    mode,
    size: S.settings.sessionSize,
    startedAt: nowIso(),
    startedDate: today,
    idx: 0,
    queue,
    reasks: {},
    counts: { answered: 0, correct: 0, incorrect: 0, unknown: 0, newCount: 0, reviewCount: 0 },
    wrongIds: [],
    finishedAt: null,
    current: null,
  };
  buildQuestion();
  persistSession();
  renderStudy('question');
}

function resolveFormat(idx) {
  const f = S.settings.format;
  if (f !== 'mix') return f;
  const rng = makeRng((S.session ? S.session.startedAt : '') + ':fmt:' + idx);
  return rng() < 0.5 ? 'en-ja' : 'ja-en';
}

function buildQuestion() {
  const sess = S.session;
  const set = activeSet();
  const wordId = sess.queue[sess.idx];
  let fmt = resolveFormat(sess.idx);
  let item = set.quiz.get(wordId + '|' + fmt);
  if (!item) { // 念のため他形式で代替
    fmt = fmt === 'en-ja' ? 'ja-en' : 'en-ja';
    item = set.quiz.get(wordId + '|' + fmt);
  }
  const attempts = (S.progress.get(wordId) || {}).attempts || 0;
  const variant = `${attempts}:${sess.idx}:${sess.startedAt}`;
  const { choices, correctIndex } = makeChoices(item, variant);
  sess.current = {
    wordId, format: fmt, type: item.type, context: item.context, hint: item.hint,
    answer: item.answer, choices, correctIndex,
    answered: false, selected: null, result: null,
  };
}

function onAnswer(selected) {
  const sess = S.session;
  const q = sess.current;
  if (!sess || !q || q.answered) return; // 二重回答防止
  const today = localDate();
  const result = selected === 'unknown'
    ? 'unknown'
    : (selected === q.correctIndex ? 'correct' : 'incorrect');
  q.answered = true;
  q.selected = selected;
  q.result = result;

  const prev = S.progress.get(q.wordId) || null;
  const wasDue = !!(prev && prev.nextReviewDate != null && prev.nextReviewDate <= today);
  const { state, reask, isNew } = applyAnswer(prev, result, today, nowIso());
  S.progress.set(q.wordId, state);

  const c = sess.counts;
  c.answered += 1;
  if (result === 'correct') c.correct += 1;
  else if (result === 'incorrect') c.incorrect += 1;
  else c.unknown += 1;
  if (isNew) c.newCount += 1;
  else if (wasDue) c.reviewCount += 1;
  if (result !== 'correct' && !sess.wrongIds.includes(q.wordId)) sess.wrongIds.push(q.wordId);

  // セッション内再出題(仕様 5.3)
  if (reask && (sess.reasks[q.wordId] || 0) < 2) {
    const rng = makeRng(`reask:${q.wordId}:${sess.idx}:${sess.startedAt}`);
    const gap = 3 + Math.floor(rng() * 3); // 3〜5問を挟む
    const pos = sess.idx + 1 + gap;
    if (pos <= sess.queue.length && pos < sess.size) {
      sess.queue.splice(pos, 0, q.wordId);
      sess.reasks[q.wordId] = (sess.reasks[q.wordId] || 0) + 1;
    }
  }

  // 日別統計(仕様 6.2)
  const day = S.statsDays[today] || { answered: 0, correct: 0, incorrect: 0, unknown: 0, newWords: 0 };
  day.answered += 1;
  if (result === 'correct') day.correct += 1;
  else if (result === 'incorrect') day.incorrect += 1;
  else day.unknown += 1;
  if (isNew) day.newWords += 1;
  S.statsDays[today] = day;
  recordRecentAsk(q.wordId);

  persistWordState(q.wordId);
  persistStats();
  persistSession();
  renderStudy('answer'); // 回答したら解説画面に遷移する

  if (S.settings.ttsAuto && speechAvailable()) speakWord(q.wordId);
}

function onNext() {
  const sess = S.session;
  if (!sess || !sess.current || !sess.current.answered) return;
  const done = sess.counts.answered >= sess.size || sess.idx + 1 >= sess.queue.length;
  if (done) {
    sess.finishedAt = nowIso();
    sess.current = null;
    persistSession();
    renderStudy('result');
    return;
  }
  sess.idx += 1;
  buildQuestion();
  persistSession();
  renderStudy('question');
}

function endSessionToStart() {
  S.session = null;
  const setId = S.settings.activeWordSetId;
  S.store.remove(KEYS.session(setId));
  renderStudy('start');
}

// ---------- 読み上げ ----------
// Web Speech API(speechSynthesis)を優先し、使えない環境ではttsにフォールバックする
const nativeSpeech = typeof window.speechSynthesis !== 'undefined'
  && typeof window.SpeechSynthesisUtterance !== 'undefined';
let enVoice = null;
if (nativeSpeech) {
  const pickVoice = () => {
    const vs = window.speechSynthesis.getVoices();
    enVoice = vs.find((v) => v.lang === 'en-US' && v.default)
      || vs.find((v) => v.lang === 'en-US')
      || vs.find((v) => v.lang && v.lang.startsWith('en'))
      || null;
  };
  pickVoice();
  if (window.speechSynthesis.addEventListener) {
    window.speechSynthesis.addEventListener('voiceschanged', pickVoice);
  }
}

function speechAvailable() { return nativeSpeech || !!S.tts; }

function speakNative(text) {
  return new Promise((resolve, reject) => {
    try {
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'en-US';
      if (enVoice) u.voice = enVoice;
      u.rate = S.settings.ttsRate;
      u.onend = () => resolve();
      u.onerror = (ev) => reject({ code: (ev && ev.error) || 'speech-error' });
      window.speechSynthesis.cancel(); // 直前の読み上げを止めてから再生する
      window.speechSynthesis.speak(u);
    } catch (e) {
      reject({ code: 'speech-error' });
    }
  });
}

function ttsErrorMessage(code) {
  switch (code) {
    case 'not_granted': return '発音がオフになっています。Claudeアプリの音声設定をご確認ください。';
    case 'rate_limited': return '再生回数の上限に達しました。しばらく待ってから再生してください。';
    case 'busy': return '音声入力中は再生できません。';
    default: return `再生できませんでした${code ? `（${code}）` : ''}。`;
  }
}

// クリック操作からの再生。再生状態をボタンに表示し、失敗理由を画面に出す
async function playTts(text, btn, statusEl) {
  if (!speechAvailable() || !text) return;
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = '再生中…';
  if (statusEl) statusEl.textContent = '';
  try {
    if (nativeSpeech) {
      await speakNative(text);
    } else {
      await S.tts.speak(text, { language: 'en', rate: S.settings.ttsRate });
    }
  } catch (e) {
    const code = e && e.code;
    if (code === 'interrupted' || code === 'canceled') {
      // 別の再生で置き換えられただけなので通知しない
    } else {
      if (statusEl) statusEl.textContent = ttsErrorMessage(code);
      if (code === 'not_granted') {
        // 視聴者が発音をオフにしている: 以後のボタンを非表示にする
        S.tts = null;
        refreshTtsUI();
      }
    }
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

// 回答後の自動再生(失敗は通知しない)
function speakWord(wordId) {
  const w = activeSet().wordById.get(wordId);
  if (!w || !speechAvailable()) return;
  if (nativeSpeech) {
    speakNative(w.word).catch(() => {});
    return;
  }
  S.tts.speak(w.word, { language: 'en', rate: S.settings.ttsRate }).catch((e) => {
    if (e && e.code === 'not_granted') { S.tts = null; refreshTtsUI(); }
  });
}

// ---------- 描画 ----------
function renderAll() {
  if (S.store.noUser) { renderDuplicateGuide(); return; }
  renderBanner();
  renderNav();
  if (S.dataError) {
    const root = $('#view-study');
    clear(root);
    root.appendChild(el('div', { class: 'card error-card' },
      el('h2', { text: '読み込みエラー' }),
      el('p', { text: '単語データを読み込めませんでした。ページを再読み込みしてください。' }),
      el('p', { class: 'muted', text: S.dataError }),
    ));
    return;
  }
  renderSettingsView();
  if (S.session && !S.session.finishedAt && S.session.current) {
    renderStudy(S.session.current.answered ? 'answer' : 'question');
  } else {
    renderStudy('start');
  }
}

// リンク閲覧状態(複製していない閲覧者)では、複製の案内だけを表示する
function renderDuplicateGuide() {
  $('#banner').hidden = true;
  document.querySelector('header.topbar').hidden = true;
  $('#view-settings').hidden = true;
  const root = $('#view-study');
  root.hidden = false;
  clear(root);
  // 縦横ともスクロールなしで収まるよう、ビューポートの残り高さを縦flexで使い、動画だけを縮める
  const wrap = el('div', {
    style: 'display:flex;flex-direction:column;min-height:0;'
      + 'height:calc(100vh - 68px);height:calc(100dvh - 68px);',
  });
  wrap.appendChild(el('div', { class: 'card guide-card', style: 'flex:none;' },
    el('img', { src: 'assets/icon.png', alt: '', width: '64', height: '64', style: 'border-radius:14px;' }),
    el('p', { text: 'あんきfactを使うには、右上のメニューからこのArtifactを複製してください。' }),
  ));
  const videoBox = el('div', {
    style: 'flex:1 1 auto;min-height:0;display:flex;justify-content:center;align-items:flex-start;margin:16px 0 0;',
  });
  const video = el('video', {
    src: 'assets/howto-duplicate.mp4',
    autoplay: true, loop: true, muted: true, playsinline: true,
    'aria-label': '複製手順のデモ動画',
    style: 'display:block;max-height:100%;max-width:90%;width:auto;height:auto;'
      + 'box-sizing:border-box;border-radius:12px;border:5px solid #FF9500;',
  });
  video.muted = true; // 属性だけでは効かない環境があるためプロパティでも設定
  videoBox.appendChild(video);
  wrap.appendChild(videoBox);
  root.appendChild(wrap);
}

let currentView = 'study';
function switchView(view) {
  currentView = view;
  $('#view-study').hidden = view !== 'study';
  $('#view-settings').hidden = view !== 'settings';
  renderNav();
  if (view === 'settings') renderSettingsView();
  window.scrollTo(0, 0);
}
function renderNav() {
  $('#nav-study').setAttribute('aria-pressed', String(currentView === 'study'));
  $('#nav-settings').setAttribute('aria-pressed', String(currentView === 'settings'));
}

function renderBanner() {
  const banner = $('#banner');
  clear(banner);
  const st = S.store;
  let msg = null, retry = null;
  if (st.unavailable) {
    if (st.noUser) {
      // 公開リンクから複製せずに閲覧している状態
      msg = 'このアプリを使うには、右上のメニューからこのArtifactを複製してください。';
    } else {
      // エクスポートの案内は、ファイル保存を使える場合のみ出す
      msg = 'この環境では学習履歴を保存できません。学習はできますが、記録はこのページを閉じると失われます。'
        + (S.downloads ? '設定ページからエクスポートできます。' : '');
    }
  } else if (st.loadFailed) {
    msg = '保存データの読み込みを確認できませんでした。既存の記録を守るため、保存を一時停止しています。';
    retry = async () => { await st.init(10000); if (st.persistent) { await st.retryDirty(); adoptStoredState(); renderAll(); } else renderBanner(); };
  } else if (st.dirty.size > 0) {
    msg = `保存できていない変更が ${st.dirty.size} 件あります。`;
    retry = async () => { await st.retryDirty(); renderBanner(); };
  }
  if (!msg) { banner.hidden = true; return; }
  banner.hidden = false;
  banner.appendChild(el('span', { text: msg }));
  if (retry) banner.appendChild(el('button', { class: 'btn small', onclick: retry, text: '再試行' }));
}

function studyRoot() { return $('#view-study'); }

function renderStudy(screen, extra) {
  const root = studyRoot();
  clear(root);
  if (screen === 'start') root.appendChild(buildStartScreen());
  else if (screen === 'question') root.appendChild(buildQuestionScreen());
  else if (screen === 'answer') root.appendChild(buildAnswerScreen());
  else if (screen === 'result') root.appendChild(buildResultScreen());
  else if (screen === 'empty') root.appendChild(buildEmptyScreen(extra));
  window.scrollTo(0, 0); // 画面遷移として先頭から表示する
}

// 統計タイル。ラベルは '\n' の位置で明示的に改行する
function statTile(label, value) {
  const l = el('div', { class: 'stat-l' });
  String(label).split('\n').forEach((part, i) => {
    if (i) l.appendChild(el('br'));
    l.appendChild(document.createTextNode(part));
  });
  return el('div', { class: 'stat' },
    el('div', { class: 'stat-v', text: String(value) }), l);
}

function buildSummaryCard() {
  const today = localDate();
  const set = activeSet();
  const sum = summarize(set.words, S.progress, today);
  const streak = streakDays(S.statsDays, today);
  const t = availableTargets(today);
  const pct = Math.round(sum.masteredRate * 100);
  const bar = el('div', { class: 'bar', role: 'img', 'aria-label': `習得率 ${pct}%` },
    el('div', { class: 'bar-fill', style: `width:${pct}%` }));
  return el('div', { class: 'card summary' },
    el('div', { class: 'summary-head' },
      el('h2', { text: '学習状況' }),
      el('span', { class: 'chip', text: set.meta.name })),
    el('div', { class: 'stats' },
      statTile('学習済み', `${sum.learned} / ${sum.total}`),
      statTile('習得済み', sum.mastered),
      statTile('今日の\n復習対象', t.due),
      statTile('今日の\n新出残り', t.newAvailable),
      statTile('連続学習', `${streak}日`),
    ),
    el('div', { class: 'rate-row' },
      el('span', { class: 'muted', text: `習得率 ${pct}%（Lv.${MASTERED_LEVEL}以上）` }), bar),
  );
}

function buildStartScreen() {
  const wrap = el('div', { class: 'stack' });
  wrap.appendChild(el('div', { class: 'hero card' },
    el('img', { src: 'assets/hero.jpg', alt: 'あんきfact — くり返し学んで、英単語をしっかり記憶する学習アプリ' })));
  const mode = S.settings.mode;
  // 最初の問題で止まっているだけのセッションには再開ボタンを出さない
  const resumable = S.session && !S.session.finishedAt && S.session.current
    && S.session.counts.answered > 0;
  const startCard = el('div', { class: 'card start-card' },
    el('div', { class: 'start-info' },
      el('span', { class: 'chip', text: MODE_LABEL[mode] }),
      el('span', { class: 'chip', text: FORMAT_LABEL[S.settings.format] }),
      el('span', { class: 'chip', text: `${S.settings.sessionSize}問` })));
  if (resumable) {
    startCard.appendChild(el('button', {
      class: 'btn primary big-btn',
      onclick: () => renderStudy(S.session.current.answered ? 'answer' : 'question'),
      text: `学習を再開する（${S.session.counts.answered} / ${S.session.size} 問）`,
    }));
    startCard.appendChild(el('button', {
      class: 'btn big-btn', onclick: () => { endSessionToStart(); startSession(mode); },
      text: '最初から始める',
    }));
  } else {
    startCard.appendChild(el('button', {
      class: 'btn primary big-btn', onclick: () => startSession(mode), text: '学習を始める',
    }));
  }
  startCard.appendChild(el('p', { class: 'muted center', text: '学習対象や出題形式は設定ページで変更できます。' }));
  wrap.appendChild(startCard);
  wrap.appendChild(buildSummaryCard());
  // 新出枠を使い切ったときは、一番下に追加パネルを置く
  const today = localDate();
  const t = availableTargets(today);
  if (t.newAvailable === 0 && t.unlearned > 0) {
    wrap.appendChild(el('div', { class: 'card start-card' },
      el('p', {
        class: 'muted center',
        text: '今日の新出単語を使い切りました。今日の枠を1日分追加できます。',
      }),
      el('button', {
        class: 'btn big-btn',
        onclick: () => { addExtraNew(); renderStudy('start'); },
        text: `新出単語を追加（+${S.settings.dailyNew}語）`,
      })));
  }
  return wrap;
}

function buildEmptyScreen({ mode }) {
  const today = localDate();
  const t = availableTargets(today);
  const lines = [];
  lines.push(`「${MODE_LABEL[mode]}」で今出題できる単語がありません。`);
  const hints = [];
  if (t.due > 0) hints.push(`復習対象が ${t.due} 語あります（通常学習・復習のみ）`);
  if (t.newAvailable > 0) hints.push(`新出単語を ${t.newAvailable} 語まで学習できます（通常学習・新出単語のみ）`);
  if (t.newBudget === 0 && t.unlearned > 0) hints.push('今日の新出単語数の上限に達しています。上限は設定ページで変更できます');
  if (t.learned > 0) hints.push('「苦手単語」「ランダム」はいつでも学習できます');
  const card = el('div', { class: 'card empty-card' },
    el('h2', { text: '出題対象がありません' }),
    el('p', { text: lines.join('') }));
  if (hints.length) {
    const ul = el('ul');
    for (const h of hints) ul.appendChild(el('li', { text: h }));
    card.appendChild(ul);
  }
  const row = el('div', { class: 'btn-row' });
  if (t.newBudget === 0 && t.unlearned > 0 && ['normal', 'new', 'random'].includes(mode)) {
    row.appendChild(el('button', {
      class: 'btn primary',
      onclick: () => { addExtraNew(); startSession(mode); },
      text: `新出単語を追加して始める（+${S.settings.dailyNew}語）`,
    }));
  }
  row.appendChild(el('button', { class: 'btn', onclick: () => renderStudy('start'), text: '戻る' }));
  row.appendChild(el('button', { class: 'btn', onclick: () => switchView('settings'), text: '設定を開く' }));
  card.appendChild(row);
  return card;
}

function contextNode(context, wordText) {
  // "___" を含む短文に単語(または空欄)を埋めて表示する
  const node = el('p', { class: 'context' });
  const parts = String(context).split('___');
  parts.forEach((part, i) => {
    node.appendChild(document.createTextNode(part));
    if (i < parts.length - 1) {
      node.appendChild(wordText != null
        ? el('strong', { class: 'context-word', text: wordText })
        : el('span', { class: 'blank', 'aria-label': '空欄', text: '＿＿＿' }));
    }
  });
  return node;
}

function buildSessionHead() {
  const sess = S.session;
  const q = sess.current;
  const pos = Math.min(sess.counts.answered + (q && !q.answered ? 1 : 0), sess.size);
  const planned = Math.min(sess.queue.length, sess.size);
  return el('div', { class: 'session-head' },
    el('span', { class: 'chip', text: MODE_LABEL[sess.mode] }),
    el('span', { class: 'progress-text', text: `${pos} / ${planned} 問` }),
    el('button', { class: 'btn small ghost', onclick: () => renderStudy('start'), text: '中断' }));
}

function buildPromptCard(q, w) {
  const card = el('div', { class: 'card q-card' });
  const isEnJa = q.format === 'en-ja';
  card.appendChild(el('div', { class: 'q-label', text: isEnJa ? 'この単語の意味は？' : 'この意味の英単語は？' }));
  card.appendChild(el('div', {
    class: 'q-prompt', lang: isEnJa ? 'en' : 'ja',
    text: isEnJa ? w.word : primaryMeaning(w),
  }));
  if (q.type === 'context' && q.context) {
    const ctx = contextNode(q.context, isEnJa ? w.word : null);
    // 日英形式では空欄が正解の英単語そのものなので、読み上げボタンは英日形式のみ
    if (isEnJa && speechAvailable()) {
      const status = el('p', { class: 'tts-status', 'aria-live': 'polite' });
      const btn = el('button', { class: 'btn small', 'aria-label': '例文を発音', text: '🔊' });
      btn.addEventListener('click', () => playTts(q.context.split('___').join(w.word), btn, status));
      ctx.appendChild(document.createTextNode(' '));
      ctx.appendChild(btn);
      card.appendChild(ctx);
      card.appendChild(status);
    } else {
      card.appendChild(ctx);
    }
  }
  if (q.hint) card.appendChild(el('span', { class: 'chip hint', text: 'ヒント: ' + q.hint }));
  return card;
}

function buildChoicesBox(q) {
  const isEnJa = q.format === 'en-ja';
  const box = el('div', { class: 'choices', role: 'group', 'aria-label': '選択肢' });
  q.choices.forEach((text, i) => {
    box.appendChild(el('button', {
      class: 'btn choice', lang: isEnJa ? 'ja' : 'en',
      onclick: () => onAnswer(i),
    },
      el('span', { class: 'choice-mark', 'aria-hidden': 'true', text: '' }),
      el('span', { text: text })));
  });
  return box;
}

// 「わからない」はパネルの下に単独で配置する
function buildUnknownButton() {
  return el('div', { class: 'unknown-box' },
    el('button', {
      class: 'btn choice',
      onclick: () => onAnswer('unknown'),
    },
      el('span', { class: 'choice-mark', 'aria-hidden': 'true', text: '' }),
      el('span', { text: 'わからない' })));
}

// 出題画面(未回答)
function buildQuestionScreen() {
  const sess = S.session;
  const q = sess.current;
  const w = activeSet().wordById.get(q.wordId);
  if (q.answered) return buildAnswerScreen();
  const wrap = el('div', { class: 'stack' });
  wrap.appendChild(buildSessionHead());
  const card = buildPromptCard(q, w);
  card.appendChild(buildChoicesBox(q));
  wrap.appendChild(card);
  wrap.appendChild(buildUnknownButton());
  return wrap;
}

// 解説画面(回答後に遷移)。問題・選択肢は再表示せず、解説情報のみを示す
function buildAnswerScreen() {
  const sess = S.session;
  const q = sess.current;
  const w = activeSet().wordById.get(q.wordId);
  const wrap = el('div', { class: 'stack' });
  wrap.appendChild(buildSessionHead());
  wrap.appendChild(buildExplanation(w, q));
  return wrap;
}

function primaryMeaning(w) { return w.senses[0].meanings[0]; }

function buildExplanation(w, q) {
  const box = el('div', { class: 'card explain' });
  const ok = q.result === 'correct';
  box.appendChild(el('div', { class: 'verdict ' + (ok ? 'v-ok' : 'v-ng'), role: 'status' },
    el('span', { class: 'verdict-mark', 'aria-hidden': 'true', text: ok ? '○' : '×' }),
    el('span', { text: ok ? '正解' : (q.result === 'unknown' ? '「わからない」を選びました' : '不正解') })));

  // 正解と、選んだ誤答の対比
  box.appendChild(el('p', { class: 'explain-answer', text: '正解: ' + q.answer }));
  if (q.result === 'incorrect' && typeof q.selected === 'number') {
    box.appendChild(el('p', { class: 'your-answer', text: 'あなたの回答: ' + q.choices[q.selected] }));
  }

  const ttsStatus = el('p', { class: 'tts-status', 'aria-live': 'polite' });
  const head = el('div', { class: 'explain-head' },
    el('span', { class: 'explain-word', lang: 'en', text: w.word }));
  if (S.settings.showPronunciation && w.pronunciation) {
    head.appendChild(el('span', { class: 'ipa', text: w.pronunciation }));
  }
  if (speechAvailable()) {
    const btnWord = el('button', { class: 'btn small', 'aria-label': `${w.word} を発音`, text: '🔊 発音' });
    btnWord.addEventListener('click', () => playTts(w.word, btnWord, ttsStatus));
    head.appendChild(btnWord);
  }
  box.appendChild(head);
  if (q.type === 'context' && q.context) {
    box.appendChild(contextNode(q.context, w.word));
  }

  const senseList = el('div', { class: 'senses' });
  for (const s of w.senses) {
    senseList.appendChild(el('div', { class: 'sense' },
      el('span', { class: 'chip pos', text: s.pos }),
      el('span', { text: s.meanings.join('、') })));
  }
  box.appendChild(senseList);

  if (S.settings.showExample && w.senses[0].example) {
    const exRow = el('div', { class: 'example' },
      el('p', { lang: 'en', class: 'ex-en', text: w.senses[0].example }),
      el('p', { class: 'ex-ja muted', text: w.senses[0].exampleTranslation || '' }));
    if (speechAvailable()) {
      const btnEx = el('button', { class: 'btn small', 'aria-label': '例文を発音', text: '🔊 例文' });
      btnEx.addEventListener('click', () => playTts(w.senses[0].example, btnEx, ttsStatus));
      exRow.appendChild(btnEx);
    }
    box.appendChild(exRow);
  }

  if (w.inflections) {
    const parts = Object.entries(w.inflections)
      .filter(([k]) => INFL_LABEL[k])
      .map(([k, v]) => `${INFL_LABEL[k]}: ${v}`);
    if (parts.length) box.appendChild(el('p', { class: 'muted infl', text: parts.join(' / ') }));
  }

  const st = S.progress.get(w.id);
  if (st) {
    box.appendChild(el('p', { class: 'muted', text: `習熟度 Lv.${st.level} ・ 次回復習 ${st.nextReviewDate || '-'}` }));
  }
  box.appendChild(ttsStatus);
  box.appendChild(el('button', { class: 'btn primary big-btn', onclick: onNext, text: '次の問題' }));
  return box;
}

function buildResultScreen() {
  const sess = S.session;
  const c = sess.counts;
  const rate = c.answered ? Math.round((c.correct / c.answered) * 100) : 0;
  let timeText = null;
  if (sess.startedAt && sess.finishedAt) {
    const sec = Math.max(0, Math.round((new Date(sess.finishedAt) - new Date(sess.startedAt)) / 1000));
    timeText = `${Math.floor(sec / 60)}分${sec % 60}秒`;
  }
  const wrap = el('div', { class: 'stack' });
  const card = el('div', { class: 'card result-card' },
    el('h2', { text: '学習結果' }),
    el('div', { class: 'stats' },
      statTile('回答数', c.answered),
      statTile('正解', c.correct),
      statTile('不正解', c.incorrect),
      statTile('わからない', c.unknown),
      statTile('正答率', `${rate}%`)),
    el('div', { class: 'stats' },
      statTile('新出単語', c.newCount),
      statTile('復習した\n単語', c.reviewCount),
      ...(timeText ? [statTile('学習時間', timeText)] : [])));
  const btns = el('div', { class: 'btn-col' });
  if (sess.wrongIds.length) {
    const ids = sess.wrongIds.slice();
    btns.appendChild(el('button', {
      class: 'btn primary big-btn',
      onclick: () => startSession('retry', ids),
      text: `間違えた単語を復習する（${ids.length}語）`,
    }));
  }
  btns.appendChild(el('button', { class: 'btn big-btn', onclick: () => startSession(S.settings.mode), text: '学習を続ける' }));
  btns.appendChild(el('button', { class: 'btn ghost big-btn', onclick: endSessionToStart, text: '終了する' }));
  card.appendChild(btns);
  wrap.appendChild(card);
  return wrap;
}

// ---------- 設定ページ ----------
function renderSettingsView() {
  if (S.dataError) return;
  const set = activeSet();
  $('#set-name').textContent = set.meta.name;
  $('#opt-mode').value = S.settings.mode === 'retry' ? 'normal' : S.settings.mode;
  $('#opt-format').value = S.settings.format;
  $('#opt-size').value = String(S.settings.sessionSize);
  $('#opt-daily-new').value = String(S.settings.dailyNew);
  $('#opt-pron').checked = S.settings.showPronunciation;
  $('#opt-example').checked = S.settings.showExample;
  $('#opt-tts-auto').checked = S.settings.ttsAuto;
  $('#opt-tts-rate').value = String(S.settings.ttsRate);
  $('#app-version').textContent = APP_VERSION;
  $('#app-updated').textContent = APP_UPDATED_AT;
  $('#set-source').href = set.meta.source;
  refreshTtsUI();
}

function refreshTtsUI() {
  const row = $('#tts-settings');
  if (row) row.hidden = !speechAvailable();
}

function bindSettings() {
  $('#opt-mode').addEventListener('change', (e) => { S.settings.mode = e.target.value; persistSettings(); });
  $('#opt-format').addEventListener('change', (e) => { S.settings.format = e.target.value; persistSettings(); });
  $('#opt-size').addEventListener('change', (e) => { S.settings.sessionSize = Number(e.target.value); persistSettings(); });
  $('#opt-daily-new').addEventListener('change', (e) => { S.settings.dailyNew = Number(e.target.value); persistSettings(); });
  $('#opt-pron').addEventListener('change', (e) => { S.settings.showPronunciation = e.target.checked; persistSettings(); });
  $('#opt-example').addEventListener('change', (e) => { S.settings.showExample = e.target.checked; persistSettings(); });
  $('#opt-tts-auto').addEventListener('change', (e) => { S.settings.ttsAuto = e.target.checked; persistSettings(); });
  $('#opt-tts-rate').addEventListener('change', (e) => { S.settings.ttsRate = Number(e.target.value); persistSettings(); });

  $('#btn-export').addEventListener('click', doExport);
  $('#import-file').addEventListener('change', onImportFile);
  $('#btn-reset').addEventListener('click', showResetConfirm);
}

// ---------- エクスポート・インポート・リセット ----------
function knownSetsMap() {
  const m = new Map();
  for (const [id, s] of S.sets) m.set(id, { meta: s.meta, orderIndex: s.orderIndex });
  return m;
}

async function doExport() {
  // ファイル保存を使えない環境では通知のみ
  if (!S.downloads) {
    setStatus('#export-status', 'この環境ではファイル保存を利用できません。');
    return;
  }
  const today = localDate();
  const data = buildExport(S.store, S.settings, knownSetsMap(), nowIso(), today);
  delete data.filename;
  const json = JSON.stringify(data, null, 1);
  const name = exportFilename(today);
  try {
    await S.downloads.save({ filename: name, data: json });
    setStatus('#export-status', `${name} を保存しました。`);
  } catch (e) {
    // 保存の確認をキャンセルした場合(declined)はエラーではないので、何も表示しない
    if (e && e.code === 'declined') return;
    // それ以外のエラーは通知のみ
    const code = e && e.code;
    setStatus('#export-status', `ファイル保存に失敗しました${code ? `（${code}）` : ''}。`);
  }
}

function setStatus(sel, text) { $(sel).textContent = text; }

function onImportFile(e) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => startImport(String(reader.result));
  reader.onerror = () => setStatus('#import-status', 'ファイルを読み込めませんでした。');
  reader.readAsText(file);
  e.target.value = '';
}

let pendingImport = null;
function startImport(raw) {
  const res = validateImport(raw);
  const box = $('#import-preview');
  clear(box);
  if (!res.ok) {
    pendingImport = null;
    box.hidden = false;
    box.appendChild(el('p', { class: 'error-text', text: 'インポートできません。既存のデータは変更されていません。' }));
    const ul = el('ul');
    for (const err of res.errors.slice(0, 10)) ul.appendChild(el('li', { text: err }));
    box.appendChild(ul);
    return;
  }
  pendingImport = res.data;
  box.hidden = false;
  box.appendChild(el('p', { text: '以下の内容で復元します。対象セットの既存の学習履歴は置き換えられます。' }));
  const ul = el('ul');
  for (const s of res.summary) {
    ul.appendChild(el('li', {
      text: `${s.setId}: 単語の記録 ${s.words}件 / 日別統計 ${s.days}日分` + (s.hasSession ? ' / セッションあり' : ''),
    }));
  }
  box.appendChild(ul);
  box.appendChild(el('button', { class: 'btn primary', onclick: confirmImport, text: '復元する' }));
  box.appendChild(el('button', { class: 'btn ghost', onclick: () => { pendingImport = null; box.hidden = true; }, text: 'キャンセル' }));
}

async function confirmImport() {
  if (!pendingImport) return;
  const data = pendingImport;
  pendingImport = null;
  $('#import-preview').hidden = true;
  const importedSettings = await applyImport(S.store, data, knownSetsMap());
  if (importedSettings) {
    for (const k of Object.keys(DEFAULT_SETTINGS)) {
      if (importedSettings[k] !== undefined) S.settings[k] = importedSettings[k];
    }
    if (!S.sets.has(S.settings.activeWordSetId)) {
      S.settings.activeWordSetId = SET_REGISTRY[0].id; // 利用可能なセットを選択
    }
    persistSettings();
  }
  loadActiveSetState();
  renderAll();
  setStatus('#import-status', S.store.dirty.size
    ? '復元しましたが、一部の保存に失敗しています。上部の「再試行」で保存し直せます。'
    : '復元しました。');
}

function showResetConfirm() {
  const set = activeSet();
  const box = $('#reset-confirm');
  clear(box);
  box.hidden = false;
  box.appendChild(el('p', { text: `「${set.meta.name}」の学習履歴・統計・セッションをすべて削除します。他のセットと共通設定は変更されません。よろしいですか？` }));
  box.appendChild(el('button', {
    class: 'btn danger', text: '削除する',
    onclick: () => {
      const setId = S.settings.activeWordSetId;
      for (const [docId] of S.store.list(KEYS.progressPrefix(setId))) S.store.remove(docId);
      if (S.store.get(KEYS.stats(setId))) S.store.remove(KEYS.stats(setId));
      if (S.store.get(KEYS.session(setId))) S.store.remove(KEYS.session(setId));
      S.session = null;
      loadActiveSetState();
      box.hidden = true;
      setStatus('#reset-status', '学習履歴をリセットしました。');
      renderAll();
    },
  }));
  box.appendChild(el('button', { class: 'btn ghost', text: 'キャンセル', onclick: () => { box.hidden = true; } }));
}

// ---------- 起動 ----------
document.addEventListener('DOMContentLoaded', () => {
  $('#nav-study').addEventListener('click', () => switchView('study'));
  $('#nav-settings').addEventListener('click', () => switchView('settings'));
  bindSettings();
  init();
});
