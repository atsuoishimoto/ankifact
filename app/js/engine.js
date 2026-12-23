// srsEngine / quizEngine: 習熟度更新・復習期限計算・出題キュー・選択肢の選出

export const INTERVALS = [0, 1, 3, 7, 14, 30, 60, 120, 180]; // Lv.0〜8 の日数
export const MASTERED_LEVEL = 5; // 習得済みの基準(暫定)
export const RECENT_DECAY = 0.7; // 先取り復習: 過去24時間の出題1回ごとの重み減衰率

export function localDate(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d + n);
  return localDate(dt);
}

function newState(now) {
  return {
    level: 0, attempts: 0, correct: 0, incorrect: 0, unknown: 0, streak: 0,
    firstReviewedAt: now, lastReviewedAt: now, nextReviewDate: null,
  };
}

// 回答を学習状態に反映する(仕様 5.2)。
// result: 'correct' | 'incorrect' | 'unknown'
// 戻り値: { state, reask, isNew, levelUp }
export function applyAnswer(prev, result, today, nowIso) {
  const isNew = prev == null;
  const st = isNew ? newState(nowIso) : structuredClone(prev);
  st.attempts += 1;
  st.lastReviewedAt = nowIso;
  let reask = false;
  let levelUp = false;
  if (result === 'correct') {
    st.correct += 1;
    st.streak += 1;
    if (isNew) {
      st.level = 1;
      st.nextReviewDate = addDays(today, 1);
      levelUp = true;
    } else if (st.nextReviewDate != null && st.nextReviewDate <= today) {
      st.level = Math.min(8, st.level + 1);
      st.nextReviewDate = addDays(today, INTERVALS[st.level]);
      levelUp = true;
    }
    // 期限前の正解は変更なし(次回復習日を維持)
  } else {
    if (result === 'unknown') st.unknown += 1; else st.incorrect += 1;
    st.streak = 0;
    st.level = isNew ? 0 : Math.max(0, st.level - 1);
    st.nextReviewDate = addDays(today, 1);
    reask = true;
  }
  return { state: st, reask, isNew, levelUp };
}

// 文字列シードの乱数(mulberry32)
export function makeRng(seed) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let a = h >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffled(items, rng) {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// 日付文字列(YYYY-MM-DD)の差(to - from)を日数で返す
export function dayDiff(from, to) {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86400000);
}

// 重み付き非復元抽選(Efraimidis-Spirakis): 重みに比例した確率で count 件を選ぶ
export function weightedSample(items, count, weightOf, rng) {
  return items
    .map((it) => ({ it, key: Math.pow(rng(), 1 / Math.max(weightOf(it), 1e-12)) }))
    .sort((a, b) => b.key - a.key)
    .slice(0, count)
    .map((e) => e.it);
}

// 出題対象のキューを作る(仕様 4.1)。
// words: ランク順の単語配列(ランク不明は末尾)
// states: Map<wordId, state>
// newBudget: 今日まだ学習を開始できる新出単語数
// recentCounts: Map<wordId, 過去24時間の出題回数>(省略可)
// rng: 乱数関数(省略時は毎回変わるシードで生成)
export function buildQueue(mode, words, states, today, newBudget, size, recentCounts, rng) {
  const learned = [];
  const unlearned = [];
  for (const w of words) {
    if (states.has(w.id)) learned.push(w); else unlearned.push(w);
  }
  const due = learned
    .filter((w) => {
      const st = states.get(w.id);
      return st.nextReviewDate != null && st.nextReviewDate <= today;
    })
    .sort((a, b) => {
      const sa = states.get(a.id), sb = states.get(b.id);
      if (sa.nextReviewDate !== sb.nextReviewDate) {
        return sa.nextReviewDate < sb.nextReviewDate ? -1 : 1;
      }
      return rankOrder(a) - rankOrder(b);
    });

  let ids = [];
  if (mode === 'normal') {
    ids = [...due.map((w) => w.id), ...unlearned.slice(0, Math.max(0, newBudget)).map((w) => w.id)];
    // 設定問題数に満たない場合は先取り復習で埋める:
    // 学習済みの単語から重み付き抽選で選ぶ。重みは復習期限が近いほど大きく
    // (1/(1+期限までの日数))、過去24時間の出題1回ごとに RECENT_DECAY 倍に減衰する。
    // 期限前の正解は習熟度を変えないため、復習間隔には影響しない。
    if (ids.length < size) {
      const inQueue = new Set(ids);
      const candidates = learned.filter((w) => !inQueue.has(w.id));
      const r = rng || makeRng('ahead:' + Date.now() + ':' + Math.random());
      const picked = weightedSample(candidates, size - ids.length, (w) => {
        const st = states.get(w.id);
        const daysUntil = st.nextReviewDate == null
          ? 365 : Math.max(0, dayDiff(today, st.nextReviewDate));
        const asked = (recentCounts && recentCounts.get(w.id)) || 0;
        return Math.pow(RECENT_DECAY, asked) / (1 + daysUntil);
      }, r);
      ids = [...ids, ...picked.map((w) => w.id)];
    }
  } else if (mode === 'new') {
    ids = unlearned.slice(0, Math.max(0, newBudget)).map((w) => w.id);
  } else if (mode === 'review') {
    ids = due.map((w) => w.id);
  } else if (mode === 'weak') {
    ids = learned
      .slice()
      .sort((a, b) => {
        const sa = states.get(a.id), sb = states.get(b.id);
        if (sa.level !== sb.level) return sa.level - sb.level;
        return rankOrder(a) - rankOrder(b);
      })
      .map((w) => w.id);
  } else if (mode === 'random') {
    const rng = makeRng('random:' + today + ':' + Date.now());
    let budget = Math.max(0, newBudget);
    for (const w of shuffled(words, rng)) {
      if (!states.has(w.id)) {
        if (budget <= 0) continue;
        budget -= 1;
      }
      ids.push(w.id);
      if (ids.length >= size) break;
    }
  }
  return ids.slice(0, size);
}

function rankOrder(w) { return w.rank == null ? Infinity : w.rank; }

// 選択肢を選出する(仕様 4.3)。誤答候補から3つを選び、再出題時は組み合わせを変える。
export function makeChoices(quizItem, variant) {
  const rng = makeRng(`${quizItem.wordId}:${quizItem.format}:${variant}`);
  const ds = shuffled(quizItem.distractors, rng).slice(0, 3);
  const choices = shuffled([quizItem.answer, ...ds], rng);
  return { choices, correctIndex: choices.indexOf(quizItem.answer) };
}

// 学習統計の要約(仕様 6.2)
export function summarize(words, states, today) {
  let learning = 0, mastered = 0, dueToday = 0;
  for (const w of words) {
    const st = states.get(w.id);
    if (!st) continue;
    if (st.level >= MASTERED_LEVEL) mastered += 1; else learning += 1;
    if (st.nextReviewDate != null && st.nextReviewDate <= today) dueToday += 1;
  }
  const total = words.length;
  const learnedCount = learning + mastered;
  return {
    total, learned: learnedCount, learning, mastered, dueToday,
    unlearned: total - learnedCount,
    masteredRate: total ? mastered / total : 0,
  };
}

// 連続学習日数(日別統計から算出)
export function streakDays(days, today) {
  let n = 0;
  let d = today;
  if (!days[d]) d = addDays(d, -1); // 今日まだ学習していなくても昨日まで続いていれば継続
  while (days[d] && (days[d].answered || 0) > 0) {
    n += 1;
    d = addDays(d, -1);
  }
  return n;
}
