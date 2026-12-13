# あんきfact

あんきfact (ankifact) は、英語入門者のための英単語暗記Webアプリです。4択クイズに答えるだけで間隔反復 (SRS) が復習のタイミングを自動で管理し、話し言葉の頻出単語リスト NGSL-Spoken 1.2 の721語を効率よく記憶できます。Claude Artifacts 上で動作し、Artifactを複製するだけで自分専用の学習環境になります。

## アプリの特徴

出題は英単語の意味を選ぶ形式を基本に、日本語から英単語を選ぶ形式と両方のミックスを選べます。回答するとすぐに正誤と解説 (意味、発音記号、例文、活用形) が表示され、発音ボタンで読み上げも聞けます。

学習の進み具合は習熟度 Lv.0〜8 で管理します。正解すると復習間隔が1日、3日、7日と延びていき、間違えた単語は短い間隔に戻って繰り返し出題されるため、覚えるまで自然に反復できます。1日の新出単語数には上限があり、もっと進めたい日は「単語を追加」ボタンで当日の枠を増やせます。

学習履歴はArtifactの個人用永続ストレージに保存され、他のユーザーからは見えません。JSON形式のエクスポート・インポートに対応しているので、バックアップや別環境への移行もできます。

## 動作環境

本アプリは Claude Artifacts 上で動作するため、利用には Claude (claude.ai) のアカウントが必要です。スマートフォン・PCのブラウザおよびClaudeアプリで利用できます。

⚠️ このアプリは、Artifactのデータ保存機能を利用しています。[Claudeの公式資料](https://support.claude.com/en/articles/17153992-what-are-artifacts-and-how-do-i-use-them) でこの機能はFreeプランでは使えないとされていますが、2026/12/14現在では使えているようです。今後使えなくなる可能性もありますので、Freeプランで使用する場合は注意して下さい。

##  インストール方法

Claudeで、「https://github.com/atsuoishimoto/ankifact のアーティファクトを作成してください」 と頼んでください。

## リポジトリ構成

- `app/` - 公開するファイル一式 (index.html、css、js、データJSON、画像)
- `app/data/` - ビルドで生成される辞書・問題データ (手動では編集しません)
- `data/authored/` - 辞書の原稿 (単語リストと訳・例文などのバッチファイル)
- `tools/build_data.py` - 原稿からデータを生成し、配布前検査を行うスクリプト
- `memo/ankifact-spec.md` - アプリケーション仕様書 (正式な仕様はこちらです)
- `memo/NGSL-Spoken_1.2_stats.csv` - 単語リストの元データ (公式配布CSV)

## データのビルド

```
python3 tools/build_data.py
```

`data/authored/` の原稿を読み込み、`app/data/` に辞書 (`set-*.json`) と問題データ (`quiz-*.json`) を出力します。全単語・全出題形式の問題の存在、正解と辞書の一致、誤答候補数、選択肢の重複を機械検査し、不合格の場合は出力しません。

## 公開

Claude Code の Artifact ツール (publish_files) で `app/` 以下のファイルを公開し、機能宣言 (declare_capabilities) で `db`、`user`、`tts`、`downloads` を宣言します。再公開するときは `app/js/app.js` の `APP_VERSION` と `APP_UPDATED_AT` を更新し、同じ内容を本リポジトリに commit / push して変更履歴を残します。

複製されたArtifactの更新は、複製の所有者が自分のClaudeに指示して、本リポジトリの `app/` 配下のファイルで置き換える方式です。AI向けの更新手順は `app/index.html` 冒頭のコメントに記載しています。

## ライセンス

アプリ本体のプログラムは GNU General Public License v3 以降 (GPL-3.0-or-later) で公開しています。ライセンス全文は `app/LICENSE.txt` に同梱し、アプリ内のアプリ情報からも参照できます。

単語リストには [NGSL-Spoken](https://www.newgeneralservicelist.com/ngsl-spoken) (New General Service List Project: Browne, C., Culligan, B. & Phillips, J.、CC BY-SA 4.0) を使用しています。日本語訳・例文・問題データは本リポジトリで独自に作成したものです。
