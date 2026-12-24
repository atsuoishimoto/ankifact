#!/usr/bin/env python3
"""辞書・問題データのビルドスクリプト。

data/authored/ の原稿ファイルから、アプリ同梱用の静的データを生成する。
  - app/data/set-ngsl-spoken-1.2.json   単語セット(辞書)
  - app/data/quiz-ngsl-spoken-1.2.json  問題データ(誤答候補つき)

仕様 2.4 の配布前検査を実施し、不合格ならビルドを失敗させる。
"""
import csv
import hashlib
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
AUTHORED = ROOT / "data" / "authored"
OUT = ROOT / "app" / "data"

SET_ID = "ngsl-spoken-1.2"
DICT_VERSION = "1.2.1"

POS_MAP = {
    "動": "動詞", "名": "名詞", "形": "形容詞", "副": "副詞",
    "代": "代名詞", "前": "前置詞", "接": "接続詞", "助": "助動詞",
    "冠": "冠詞", "限": "限定詞", "感": "感動詞", "数": "数詞",
}

INFL_KEYS = {"past", "pp", "ing", "3rd", "pl", "comp", "sup"}

# 意味の文字列一致では検出できない同義・類義の組(目視検品の結果)。
# 同じグループの単語同士は誤答候補にしない。
EXCLUDE_GROUPS = [
    {"make", "create", "produce"},
    {"learn", "study", "teach"},
    {"finish", "end", "stop"},
    {"street", "road", "way"},
    {"center", "middle"},
    {"price", "cost", "charge"},
    {"bring", "carry", "take"},
    {"watch", "look", "see"},
    {"true", "real"},
    {"see", "understand"},
    {"see", "know"},
    {"should", "ought"},
    {"if", "whether"},
    {"all", "every", "each"},
    {"may", "can"},
    {"for", "to"},
    {"to", "toward"},
    {"through", "across"},
    {"through", "during"},
    {"but", "though", "although"},
    {"good", "nice", "lovely", "great", "wonderful", "fine", "okay", "alright"},
    {"very", "so", "much", "quite", "pretty", "fairly", "rather", "really", "absolutely", "totally", "completely"},
    {"no", "not", "never"},
    {"just", "exactly"},
    {"course", "class"},
    {"law", "rule"},
    {"think", "suppose", "guess", "expect"},
    {"be", "become"},
    {"have", "hold", "keep", "carry"},
    {"want", "like"},
    {"speak", "say", "talk", "tell", "mention"},
    {"important", "main", "major"},
    {"different", "other"},
    {"some", "any", "several"},
]


def load_lemmas():
    rows = []
    for line in (AUTHORED / "lemmas.txt").read_text().splitlines():
        rank, lemma = line.split("\t")
        rows.append((None if rank == "null" else int(rank), lemma))
    return rows


def parse_senses(raw):
    senses = []
    for part in raw.split(";"):
        pos_code, meanings = part.split(":", 1)
        senses.append({
            "pos": POS_MAP[pos_code],
            "meanings": meanings.split(","),
        })
    return senses


def parse_infl(raw):
    if not raw:
        return None
    out = {}
    for pair in raw.split(","):
        k, v = pair.split("=", 1)
        if k not in INFL_KEYS:
            raise ValueError(f"unknown inflection key: {k}")
        if v:
            out[k] = v
    return out or None


def load_authored():
    entries = {}
    for path in sorted(AUTHORED.glob("batch-*.txt")):
        for ln, line in enumerate(path.read_text().splitlines(), 1):
            if not line.strip():
                continue
            fields = (line.split("|") + [""] * 8)[:8]
            word, ipa, senses_raw, example, example_ja, infl_raw, ctx, hint = fields
            if word in entries:
                raise ValueError(f"{path.name}:{ln} duplicate word {word}")
            senses = parse_senses(senses_raw)
            if example:
                senses[0]["example"] = example
                senses[0]["exampleTranslation"] = example_ja
            entries[word] = {
                "ipa": ipa or None,
                "senses": senses,
                "inflections": parse_infl(infl_raw),
                "ctx": ctx or None,
                "hint": hint or None,
                "src": f"{path.name}:{ln}",
            }
    return entries


def norm_meaning(m):
    m = re.sub(r"[（(].*?[）)]", "", m)
    m = m.replace("〜", "").replace("…", "").replace(" ", "").replace("・", "")
    return m


def all_meanings(entry):
    out = set()
    for s in entry["senses"]:
        for m in s["meanings"]:
            out.add(norm_meaning(m))
    return out


def overlaps(ms_a, ms_b):
    """意味の重なり判定: 完全一致、または一方が他方を含む(2文字以上)。"""
    for a in ms_a:
        for b in ms_b:
            if not a or not b:
                continue
            if a == b:
                return True
            if len(a) >= 2 and len(b) >= 2 and (a in b or b in a):
                return True
    return False


def seeded_shuffle(items, seed):
    s = int.from_bytes(hashlib.sha256(seed.encode()).digest()[:8], "big")
    items = list(items)
    for i in range(len(items) - 1, 0, -1):
        s = (s * 6364136223846793005 + 1442695040888963407) % (1 << 64)
        j = s % (i + 1)
        items[i], items[j] = items[j], items[i]
    return items


def build():
    lemmas = load_lemmas()
    entries = load_authored()

    lemma_set = {w for _, w in lemmas}
    missing = lemma_set - set(entries)
    extra = set(entries) - lemma_set
    if missing or extra:
        print("missing:", sorted(missing)[:20])
        print("extra:", sorted(extra)[:20])
        sys.exit(1)

    words = []
    for rank, lemma in lemmas:
        e = entries[lemma]
        senses = []
        for s in e["senses"]:
            senses.append({
                "pos": s["pos"],
                "meanings": s["meanings"],
                "example": s.get("example"),
                "exampleTranslation": s.get("exampleTranslation"),
            })
        words.append({
            "id": lemma,
            "rank": rank,
            "word": lemma,
            "pronunciation": e["ipa"],
            "senses": senses,
            "inflections": e["inflections"],
        })

    # ---- 問題データ生成 ----
    meanings_by_word = {w: all_meanings(entries[w]) for w in entries}
    excluded_pairs = set()
    for group in EXCLUDE_GROUPS:
        for a in group:
            for b in group:
                if a != b:
                    excluded_pairs.add((a, b))
    primary = {w: entries[w]["senses"][0]["meanings"][0] for w in entries}
    pos_groups = {}
    for w in entries:
        pos_groups.setdefault(entries[w]["senses"][0]["pos"], []).append(w)

    def pick_distractors(word, kind):
        """kind: 'ja' = 日本語訳の誤答 / 'en' = 英単語の誤答"""
        pos = entries[word]["senses"][0]["pos"]
        pool = [w for w in pos_groups.get(pos, []) if w != word]
        fallback = [w for w in entries if w != word and w not in pool]
        picked, seen = [], {norm_meaning(primary[word])} if kind == "ja" else {word.lower()}
        for cand in seeded_shuffle(pool, f"{word}:{kind}:p") + \
                seeded_shuffle(fallback, f"{word}:{kind}:f"):
            if overlaps(meanings_by_word[word], meanings_by_word[cand]):
                continue
            if (word, cand) in excluded_pairs:
                continue
            if kind == "ja":
                text, key = primary[cand], norm_meaning(primary[cand])
            else:
                text, key = cand, cand.lower()
            if key in seen:
                continue
            seen.add(key)
            picked.append(text)
            if len(picked) == 6:
                break
        return picked

    items = []
    for rank, lemma in lemmas:
        e = entries[lemma]
        qtype = "context" if e["ctx"] else "normal"
        items.append({
            "wordId": lemma, "format": "en-ja", "type": qtype,
            "context": e["ctx"], "hint": e["hint"],
            "answer": primary[lemma],
            "distractors": pick_distractors(lemma, "ja"),
        })
        items.append({
            "wordId": lemma, "format": "ja-en", "type": qtype,
            "context": e["ctx"], "hint": e["hint"],
            "answer": lemma,
            "distractors": pick_distractors(lemma, "en"),
        })

    # ---- 配布前検査 (仕様 2.4 / T21) ----
    errors = []
    by_key = {(i["wordId"], i["format"]): i for i in items}
    for rank, lemma in lemmas:
        for fmt in ("en-ja", "ja-en"):
            it = by_key.get((lemma, fmt))
            if it is None:
                errors.append(f"missing quiz: {lemma} {fmt}")
                continue
            expected = primary[lemma] if fmt == "en-ja" else lemma
            if it["answer"] != expected:
                errors.append(f"answer mismatch: {lemma} {fmt}")
            if len(it["distractors"]) < 3:
                errors.append(f"too few distractors: {lemma} {fmt} ({len(it['distractors'])})")
            choices = [it["answer"]] + it["distractors"]
            if len(set(choices)) != len(choices):
                errors.append(f"duplicate choices: {lemma} {fmt}")
    if errors:
        print("\n".join(errors[:50]))
        print(f"{len(errors)} errors")
        sys.exit(1)

    OUT.mkdir(parents=True, exist_ok=True)
    word_set = {
        "id": SET_ID,
        "name": "NGSL-Spoken 1.2",
        "version": DICT_VERSION,
        "source": "https://www.newgeneralservicelist.com/ngsl-spoken",
        "license": "CC BY-SA 4.0 (New General Service List Project: Browne, C., Culligan, B. & Phillips, J.)",
        "progressChunkSize": 200,
        "notes": "配布CSVで見出し語trueのランクが欠損(#N/A)。公式ランク337の欠番に対応するものとして337を補完した。",
        "words": words,
    }
    quiz_set = {
        "wordSetId": SET_ID,
        "dictVersion": DICT_VERSION,
        "items": items,
    }

    def dump(path, obj, list_key):
        rows = obj[list_key]
        head = {k: v for k, v in obj.items() if k != list_key}
        head_json = json.dumps(head, ensure_ascii=False)[1:-1]
        lines = ",\n".join(json.dumps(r, ensure_ascii=False) for r in rows)
        path.write_text("{" + head_json + f',"{list_key}":[\n' + lines + "\n]}\n")

    dump(OUT / f"set-{SET_ID}.json", word_set, "words")
    dump(OUT / f"quiz-{SET_ID}.json", quiz_set, "items")
    for p in (OUT / f"set-{SET_ID}.json", OUT / f"quiz-{SET_ID}.json"):
        json.loads(p.read_text())
        print(p.name, f"{p.stat().st_size/1024:.0f} KB")
    print(f"words: {len(words)}, quiz items: {len(items)}  検査合格")


if __name__ == "__main__":
    build()
