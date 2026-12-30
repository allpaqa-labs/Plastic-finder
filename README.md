# Plastic Finder (Beta)

> [!NOTE]
> **Beta Release (`v0.1.0-beta.1`)** — 本ツールは現在ベータ版です。今後のアップデートで CLI オプション、設定形式、レポート形式などが変更される場合があります。

バグを探し、隔離した仮想マシン(VM)の中で再現し、再現できたものだけを「確定(Confirmed)」として報告する CLI ツールです(by Allpaqa Labs)。TypeScript / JavaScript、Python、Rust、Go のバグを再現して確定できます。ほかの言語のコードも静的に読んで候補を出しますが、実行による確定はできません。

## 準備

- Node.js 22.18 以降
- Apple Silicon 搭載の Mac(ほかの環境では未確認)
- 対応プロバイダー(DeepSeek / OpenAI / Anthropic / Google Gemini / OpenAI 互換サーバー)の API キー

```bash
npm ci --ignore-scripts
```

### プロバイダーと API キーの設定

端末で初めて `npm run plastic` を起動すると、プロバイダーと API キーの設定画面が開きます。後から変えるには、画面で `/setting` と打ち「Provider and API key」を選びます。

環境変数で指定することもできます。

| 環境変数 | 内容 |
|---|---|
| `DEEPSEEK_API_KEY` | DeepSeek またはカスタム接続先の API キー(設定時は `credentials.json` より優先) |
| `OPENAI_API_KEY` | OpenAI の API キー |
| `ANTHROPIC_API_KEY` | Anthropic の API キー |
| `GEMINI_API_KEY` | Google Gemini の API キー(`GOOGLE_GENERATIVE_AI_API_KEY` も可) |
| `PLASTIC_HOME` | 調査結果の保存先(既定は `runs/`) |

既定の接続先やモデルをファイルで指定したい場合は、カレントフォルダまたはリポジトリ直下に `plastic.config.json` を置けます。

| キー | 内容 |
|---|---|
| `provider` | `deepseek` / `openai` / `anthropic` / `google` / `openai-compatible` |
| `baseUrl` | 接続先 URL(`https` のみ。ローカルホストは `http` 可) |
| `model` | モデル ID |
| `prices` | 100 万トークンあたりの料金(ドル)。順にキャッシュ済み入力、入力、出力 |
| `effort` | 思考の強さ(`low` / `medium` / `high`) |
| `contextTokens` | モデルが扱えるコンテキスト長 |
| `stream` | `false` で応答を一括受信。既定はストリーミング |
| `roles` | `chief` / `mapper` / `hunter` / `verifier` ごとのモデル上書き設定 |

- キーは `runs/credentials.json`(`PLASTIC_HOME` を変えていればその中)に `0600` 権限で保存します。画面やログには伏せ字と文字数だけを出します。
- キーは入力したときの接続先(オリジン)にだけ送ります。`plastic.config.json` にはキーを書けません。
- 優先順は、コマンドライン引数、画面で選んだプロバイダー、`plastic.config.json`、既定(DeepSeek `deepseek-flash`)です。
- `--plain` やパイプでは対話設定を出さないため、事前に端末で設定するか環境変数を使ってください。

初回の調査では VM イメージ(約 2.5 GB)を取得します。Rust や Go を含むプロジェクトを初めて調べるときは、その言語のイメージ(各約 300 MB)も取得します。

## 使い方

```bash
npm run plastic
```

開始画面が開きます。対象フォルダ(手入力またはドラッグ&ドロップ)や公開 GitHub リポジトリの URL、スキャン深度(`Quick` / `Standard` / `Deep`)、費用の上限を選んで調査を始められます。過去の調査もここから開けます。

コマンドで直接実行することもできます。

```bash
npm run plastic -- scan ../my-app --budget 1
npm run plastic -- scan ../my-app --mode deep --budget 5
npm run plastic -- scan https://github.com/owner/repo --budget 1
npm run plastic -- resume
npm run plastic -- verify --budget 0.5
npm run plastic -- report
npm run plastic -- report --format sarif
npm run plastic -- runs
npm run plastic -- rm <run-id>
```

### 主な機能とオプション

- **スキャン深度 (`--mode quick|standard|deep`):** 既定は `standard` です。除外上限・読了率要件・思考の強さ・ターン上限が変わります(`--scan-mode` も同じ)。
- **並列数 (`--parallel N`):** バグを探す担当者(hunter)と検証する担当者(verifier)の同時実行上限をそれぞれ 1〜16(既定 6)で指定します。費用の上限は人数に関係なく厳守します。
- **再開 (`resume`):** 途中で止めた調査や強制終了で中断した調査を、完了済みの作業単位と候補を引き継いで続きから再開します。
- **後から検証 (`verify`):** 予算不足や環境不足で未検証のまま残った候補を深刻度順に検証し、元の報告書へ反映します。`--id` や `--severity` で対象を絞れます。調査後にファイルが変わっていれば知らせたうえで現在のコードに対して検証します。
- **出力形式 (`report --format md|json|sarif|html`):** 報告書は `runs/<run-id>/` に HTML / Markdown / JSON で保存されます。`--plain` を付けるかパイプに渡すと端末 UI を開かずテキスト出力します。すべてのオプションと終了コードは `--help` で確認できます。

### GitHub URL での調査

- `git` で最新コミットを 1 つだけ浅く取得し、`runs/<run-id>/source/` に保存します。
- ブランチ、タグ、サブフォルダ(`/tree/...`)、コミット(`/commit/...`)の URL に対応しています(プルリクエストや単一ファイルの URL は対象外)。
- 公開リポジトリのみ対応します。非公開リポジトリはローカルにクローンしてからフォルダを指定してください。
- 取得時はローカルの Git 設定や認証情報を遮断し、サブモジュールと Git LFS は取得しません。1 GiB または 20 万ファイルを超えるリポジトリは拒否します。

### 端末 UI の操作

- **画面構成:** 通常時は最大 100 桁の中央 1 列で、進行状況・稼働中の担当者・Findings 一覧を表示します。候補・稼働中の担当者・上部の読了率(`40% read`)を選ぶと、幅 100 桁以上では右側に詳細パネル、100 桁未満ではモーダルダイアログが開きます。
- **主なコマンド (`/` で補完、`?` でキー一覧):** `/stop`(一時停止)、`/resume`(再開)、`/verify`(追加検証)、`/filter`、`/group`、`/triage`、`/copy`、`/mouse`、`/setting`、`/runs`、`/new`、`/quit`
- **一時停止と終了:** 調査中に `/stop` を打つと実行中の 1 手だけ終わらせて一時停止し、待機中は課金されません。予算を使い切ったときも「予算を足して続ける」「候補の検証だけする」「ここで終える」から選べます。何も選んでいない状態で `Esc` を 2 回押すと結果を残して停止、`Ctrl+C` を 2 回押すと停止して終了します。
- **途中保存と復旧:** 調査中も途中結果を定期的に保存します。強制終了や電源断で止まった調査は次回起動時に `interrupted` として回収され、`resume` や `verify` で続きを実行できます。

## 知っておくこと

- **コードは設定したプロバイダーのサーバーに送信されます。** 接続先ごとに初回送信前の同意を求めます。機密コードに使う前に提供元の規約を確認してください。
- `.env` や秘密鍵などのファイルはコピー時に除外しますが、ソースコード中に直接書かれた秘密情報は除外できません。
- 「確定(Confirmed)」は、新しい VM で再現コードが 3 回連続して同じ失敗になり、正常入力の対照コードが成功し、かつ両方が同じ対象コードを実行したことをプログラムが確認したという意味です。仕様解釈の妥当性は報告書の根拠で確認してください。
- 確定が 0 件でも、バグがないことの保証にはなりません。
- Rust と Go は通信のない Linux VM 内で事前コンパイルします。OS 固有コードや追加システムライブラリが必要な領域などコンパイルできない範囲は確定できず、報告書に理由付きで記載します。
- 自分が調査する権限のあるコードに対してのみ使用してください。

## テスト

```bash
npm test
npm run test:vm
```

`npm run test:live` は設定した接続先へ実際にリクエストを送ります(上限 0.05 ドル)。

## 検出精度の評価

正解の分かっている評価用プロジェクトを調査し、結果を採点できます。

```sh
npm run plastic -- scan evals/humaneval/mixed/python --budget 0.5
npm run plastic -- scan evals/humaneval/mixed/js --budget 0.5
npm run eval:score
```

- `evals/humaneval/mixed/` には言語ごとに 20 個の関数があり、半分にバグがあります([HumanEvalPack](https://huggingface.co/datasets/bigcode/humanevalpack)、MIT ライセンスより作成)。
- `evals/samples/` は自作の小さなサンプルです。
- 問題を選び直すときは `node evals/humaneval/build.ts` を実行します。

## UI デザインについて

画面の構成・見た目・設定・ダイアログ・コマンド補完 UI は [OpenCode](https://github.com/anomalyco/opencode) (MIT) をベースにしています。本ツールは開発元とは無関係です。

## ライセンス

[Apache License 2.0](LICENSE) — Copyright 2026 Allpaqa Labs
