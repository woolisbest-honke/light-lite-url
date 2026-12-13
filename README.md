# lightning-woly（lite）

Ultraviolet v3 と Bare v3 だけで動く軽量ウェブプロキシです。Node.js 22 以降が必要です。

接続経路は **HTTP Bare だけ**です。Wisp、libcurl、bare-mux の SharedWorker は使いません。Service Worker が Bare サーバーへ直接問い合わせるため、転送用のワーカーを起動せず、プロキシ中のタブを閉じても接続が残ります。

デプロイの形は 2 つです。

- **Vercel（静的）**: `dist/` に焼いた Ultraviolet と Service Worker だけを配信します。Bare サーバーは同梱されないので、**自分で動かす Bare サーバーの URL を指定**してください（`BARE_URL`、`?bare=`、または設定 → 接続）。
- **セルフホスト（Node / Docker / Render / Railway）**: 同じプロセスがフロントを配信し、Bare サーバーを `/bare/` に常駐させます。設定なしでそのまま使えます。

## 接続のしくみ

Ultraviolet v3 は `uv.config.js` に接続先を持ちません。ページが選んだトランスポートが Service Worker から使われます。このビルドで使うのは 1 つだけです。

- **HTTP Bare**（`public/uv/direct-bare.js`）— Service Worker が Bare v3（`/bare/`）へ直接問い合わせます。ウィンドウを閉じても止まらず、Range 要求も流れます。

接続先は次の順で決まります（設定 → 接続 に結果が出ます）。

1. 設定パネル、または `?bare=` の共有リンクで指定した URL
2. この配信が持つサーバー（セルフホストの `/bare/`、静的ビルドの `BARE_URL`）

どれも使えない場合、検索ボックスは遷移しません。Vercel では `BARE_URL` を設定するか、ブラウザ側で Bare サーバーを指定してください。

> このビルドには Wisp がありません。WebSocket を使って通信するサイト（一部のゲーム・チャット）は動きません。HTTP の閲覧、動画（Range）、検索は Bare だけで動作します。

### 大きいメディアの直接取得

`Content-Length` が `PROXY_MAX_BYTES`（既定 10 MiB）以上の **動画・音声・画像** は、プロキシを通さず発生元 URL から直接取得させます。HTML、スクリプト、JSON、フォントはプロキシ経由のままなので、URL の書き換えと CORS は維持されます。`googlevideo.com` などのメディア CDN も、`<video>` / `<audio>` からの読み込みだけ直接埋め込みにします（YouTube の MSE/SABR は CORS の都合でプロキシ経由です）。`PROXY_MAX_BYTES=0` にするとすべてプロキシします。

## Vercel（静的 UV）

リポジトリを Vercel にインポートすると、`npm run build:static` が `dist/`（Ultraviolet v3 一式と Service Worker）を作り、Vercel はそれを静的ファイルとして配信します。**サーバーレス関数は一切デプロイされません。**

Bare サーバーは同梱されないため、次のいずれかで指定します。

1. **ビルド時に固定** — Vercel の環境変数に `BARE_URL=https://your-server.example/bare/`
2. **サイトで指定** — **設定 → 接続 → Bare サーバー URL**（localStorage に保存されるので再ビルド不要）
3. **共有リンク** — `https://your-app.vercel.app/?bare=https://your-server.example/bare/`

### 自前サーバーを Vercel の接続先にする

```sh
# サーバー側: Bare を公開する
npm ci --omit=dev
BARE_ENABLED=true PORT=8080 npm start
```

nginx や Caddy で TLS を終端し、`https://your-server.example/bare/` として公開します。Bare サーバーは `Access-Control-Allow-Origin: *` を返すので、Vercel 上の静的フロントから跨オリジンでそのまま使えます。

サーバー側をこのリポジトリではなく素の `@tomphttp/bare-server-node` で動かしても構いません

```sh
npx @tomphttp/bare-server-node --port 8080 --directory /bare/
```

## セルフホスト

```sh
npm ci
npm start
```

`http://localhost:8080` を開きます。開発時は `npm run dev`、テストは `npm test` です。Bare が同じオリジンで常駐しているので、接続パネルは何も入力しなくて構いません。

Docker:

```sh
docker build -t lightning-woly .
docker run -p 8080:8080 -e BARE_ENABLED=true lightning-woly
```

Render、Railway、その他の Node ホストではビルドに `npm ci --omit=dev`、起動に `npm start`、ヘルスチェックに `/healthz` を指定します。

## 設定

環境変数は任意です。`.env` を置けばサーバー起動時に読み込まれます（`npm run build:static` は読み込みません）。

| 変数                           | 既定値             | 内容                                                        |
| ------------------------------ | ------------------ | ----------------------------------------------------------- |
| `PORT` / `HOST`                | `8080` / `0.0.0.0` | 待ち受けアドレス                                            |
| `APP_NAME`                     | `Light-URL`        | 画面とログに出る名前                                        |
| `PUBLIC_DIR`                   | `./public`         | 配信するディレクトリ                                        |
| `BARE_ENABLED`                 | `true`             | Bare サーバーを有効にする（セルフホスト）                   |
| `BARE_PREFIX`                  | `/bare/`           | Bare のマウント先                                           |
| `BARE_BLOCK_LOCAL`             | `true`             | プライベートネットワーク宛の接続を拒否                      |
| `BARE_MAX_REQUESTS_PER_IP`     | `600`              | IP ごとの同時接続上限                                       |
| `BARE_URL`                     | (なし)             | 静的ビルドが使う Bare の `https://` URL                     |
| `CORS_ORIGIN`                  | `*`                | CORS を許可するオリジン                                     |
| `TRUST_PROXY`                  | `false`            | リバースプロキシ配下で `X-Forwarded-For` を信頼             |
| `COMPRESS`                     | `true`             | レスポンスを圧縮                                            |
| `STATIC_MAX_AGE`               | `3600`             | 静的ファイルのキャッシュ秒数                                |
| `LOG_LEVEL`                    | `info`             | `silent` / `error` / `warn` / `info` / `debug`              |
| `SHUTDOWN_TIMEOUT`             | `10`               | 終了を待つ秒数                                              |
| `PROXY_STUCK_TIMEOUT`          | `180`              | 応答が止まった要求を打ち切る秒数（`0` で無効）              |
| `PROXY_MAX_BYTES`              | `10485760`         | これ以上のメディアは直接取得（`0` ですべてプロキシ）        |
| `DEPLOY_TAG` / `DEPLOY_SECRET` | (なし)             | キャッシュ破棄用のタグ（未指定なら `public/uv` のハッシュ） |

## ファイル構成

- `index.js`: サーバー、設定、Bare、静的ビルド、キャッシュタグ
- `vercel.json`: Vercel のビルド設定（静的配信のみ）
- `public/index.html`: 画面とスタイル
- `public/app.js`: 画面の処理、設定、検索、Bare 接続の確認
- `public/uv/`: Ultraviolet v3.2.10 の配布ファイル（`LICENSE` 同梱）と Service Worker
  - `sw.js`: Service Worker の入口。プロキシ対象の判断と Bare の直接処理
  - `direct-bare.js`: Service Worker 内で動く Bare v3 クライアント（動画・Range 対応）
  - `uv.config.js`: プレフィックス、UV の各スクリプトの場所、WebSocket ハンドラの補正
- `test.js`: テスト一式

## ライセンス

本プロジェクトは **AGPL-3.0-or-later** です。ライセンス本文は [`LICENSE`](LICENSE) を参照してください。同梱の Ultraviolet（`public/uv/LICENSE`）、`@tomphttp/bare-server-node` など依存ライブラリにはそれぞれのライセンスが適用されます。

プロキシの利用時は、アクセス先の利用規約、ネットワークポリシー、適用法令を守ってください。
