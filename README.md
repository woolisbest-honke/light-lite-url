# lightning-woly

Ultraviolet v3 と bare-mux を使ったウェブプロキシです。Node.js 22 以降が必要です。

デプロイの形は 2 つだけです。

- **Vercel（静的）**: `dist/` に焼いた静的 UV だけを配信します。Node を動かさないので Bare サーバーは同梱されませんが、**公開 Wisp リレーに自動でつながる**ため、何も設定しなくてもそのまま使えます。自前サーバーがあればそれを優先します。
- **セルフホスト（Node / Docker / Render / Railway）**: 同じプロセスがフロントを配信し、Bare サーバーを常駐させ、任意で Wisp もホストします。

## 接続のしくみ

Ultraviolet v3 は `uv.config.js` に接続先を持ちません。ページが選んだトランスポートが Service Worker から使われます。

- **HTTP Bare**（`public/uv/direct-bare.js`）— Service Worker が Bare v3（`/bare/`）へ直接問い合わせます。ウィンドウを閉じても止まらず、動画の Range 要求も流れます。
- **Wisp + libcurl**（`public/app.js` の既定エクスポート）— **bare-mux**（SharedWorker）経由で、WebSocket 1 本で HTTP も WebSocket も運びます。

大きなファイルはプロキシを通しません。`Content-Length` が `PROXY_MAX_BYTES`（既定 10 MiB）以上のレスポンスは、ブラウザへ発生元 URL へのリダイレクトを返して**直接取得**させます（HTML は対象外）。`googlevideo.com` などのメディア CDN は `<video>` / `<audio>` からの読み込みを直接埋め込みにします（YouTube の MSE/SABR は CORS の都合でプロキシ経由のままです）。`PROXY_MAX_BYTES=0` にするとすべてプロキシします。

接続先は次の順に試され、**最初に応答したところ**が使われます（設定 → 接続 に結果が出ます）。

1. 自分で指定した URL（設定パネル、または `?wisp=` / `?bare=` の共有リンク）
2. この配信が持つサーバー（セルフホストの `/wisp/`・`/bare/`、静的ビルドの `WISP_URL`・`BARE_URL`）
3. **公開 Wisp リレー**（既定オン）

公開リレーは第三者が動かす Wisp サーバーです。自前サーバーなしで静的配信を使える代わりに、**通信はそのサーバーを経由します**。使いたくない場合は設定 → 接続で「自前でつながらないときは公開リレーを使う」をオフにしてください（ビルド時は `WISP_RELAYS_ENABLED=false`、一覧の差し替えは `WISP_RELAYS`）。

> Wisp の bare-mux は SharedWorker がトランスポートを保持しています。ブラウザを再起動してプロキシ中のタブだけが残った場合などは保持が消えるため、ページは起動時・タブ復帰時・検索実行前に接続を確かめ直します。HTTP Bare は Service Worker が直接扱うため、この制約はありません。

## Vercel（静的 UV）

リポジトリを Vercel にインポートすると、`npm run build:static` が `dist/`（Ultraviolet v3 一式・bare-mux・libcurl・Wisp クライアント・Bare クライアント）を作り、Vercel はそれを静的ファイルとして配信するだけです。**サーバーレス関数は一切デプロイされません。**

そのままでも公開リレー経由で動きますが、自分のサーバーがあるなら指定するのが確実です。

1. **ビルド時に固定** — Vercel の環境変数に `BARE_URL=https://your-server.example/bare/`（または `WISP_URL=wss://your-server.example/wisp/`）
2. **サイトで指定** — **設定 → 接続 → Wisp / Bare サーバー URL**（localStorage に保存されるので再ビルド不要、次回以降も有効）
3. **共有リンク** — `https://your-app.vercel.app/?wisp=wss://your-server.example/wisp/`（`?bare=` も可）

自前サーバーも公開リレーもつながらない場合、ビルドログに警告が出て、サイト側は「接続先が見つかりません」と案内します（接続先が決まるまで検索ボックスは遷移しません）。

### 自前サーバーを Vercel の接続先にする

```sh
# サーバー側: Bare（と任意で Wisp）を公開する
npm ci --omit=dev
BARE_ENABLED=true WISP_ENABLED=true PORT=8080 npm start
```

nginx や Caddy で TLS を終端し、`https://your-server.example/bare/`（Wisp なら `wss://your-server.example/wisp/`）として公開します。Bare サーバーは `Access-Control-Allow-Origin: *` を返すので、Vercel 上の静的フロントから跨オリジンでそのまま使えます。追加の CORS 設定は要りません。

サーバー側をこのリポジトリではなく素の `@tomphttp/bare-server-node` で動かしても構いません（`npx @tomphttp/bare-server-node --port 8080 --directory /bare/`）。Wisp は `@mercuryworkshop/wisp-js` など任意の Wisp v2 サーバーで構いません。

## セルフホスト

```sh
npm ci
npm start
```

`http://localhost:8080` を開きます。開発時は `npm run dev`、テストは `npm test` です。この場合は Bare が同じオリジンで常駐しているので、接続パネルは何も入力しなくて構いません。Wisp も使うなら `WISP_ENABLED=true` を付けて起動してください。

Docker:

```sh
docker build -t lightning-woly .
docker run -p 8080:8080 -e BARE_ENABLED=true -e WISP_ENABLED=true lightning-woly
```

Render、Railway、その他の Node ホストではビルドに `npm ci --omit=dev`、起動に `npm start`、ヘルスチェックに `/healthz` を指定します。

## 設定

環境変数は任意です。`.env` を置けばサーバー起動時に読み込まれます（`npm run build:static` は読み込みません）。

| 変数                              | 既定値             | 内容                                                        |
| --------------------------------- | ------------------ | ----------------------------------------------------------- |
| `PORT` / `HOST`                   | `8080` / `0.0.0.0` | 待ち受けアドレス                                            |
| `APP_NAME`                        | `Light-URL`        | 画面とログに出る名前                                        |
| `PUBLIC_DIR`                      | `./public`         | 配信するディレクトリ                                        |
| `BARE_ENABLED`                    | `true`             | Bare サーバーを有効にする（セルフホスト）                   |
| `BARE_PREFIX`                     | `/bare/`           | Bare のマウント先                                           |
| `BARE_BLOCK_LOCAL`                | `true`             | プライベートネットワーク宛の接続を拒否                      |
| `BARE_MAX_REQUESTS_PER_IP`        | `600`              | IP ごとの同時接続上限                                       |
| `WISP_ENABLED`                    | `false`            | Wisp サーバーを有効にする（セルフホストのみ）               |
| `WISP_PREFIX`                     | `/wisp/`           | Wisp のマウント先                                           |
| `WISP_URL`                        | (なし)             | 外部 Wisp リレーを使う場合の `wss://` URL（静的ビルド）     |
| `WISP_RELAYS_ENABLED`             | `true`             | 公開 Wisp リレーへの切り替えを許可する                      |
| `WISP_RELAYS`                     | (内置の一覧)       | カンマ区切りの `wss://` 一覧。指定すると内置の一覧を置換    |
| `WISP_MAX_CONNECTIONS`            | `32`               | Wisp の同時接続上限                                         |
| `WISP_MAX_STREAMS_PER_CONNECTION` | `32`               | 接続あたりのストリーム上限                                  |
| `WISP_MAX_STREAMS_PER_HOST`       | `8`                | ホストあたりのストリーム上限                                |
| `CORS_ORIGIN`                     | `*`                | CORS を許可するオリジン                                     |
| `TRUST_PROXY`                     | `false`            | リバースプロキシ配下で `X-Forwarded-For` を信頼             |
| `COMPRESS`                        | `true`             | レスポンスを圧縮                                            |
| `STATIC_MAX_AGE`                  | `3600`             | 静的ファイルのキャッシュ秒数                                |
| `LOG_LEVEL`                       | `info`             | `silent` / `error` / `warn` / `info` / `debug`              |
| `SHUTDOWN_TIMEOUT`                | `10`               | 終了を待つ秒数                                              |
| `PROXY_STUCK_TIMEOUT`             | `180`              | 応答が止まった要求を打ち切る秒数（`0` で無効）              |
| `PROXY_MAX_BYTES`                 | `10485760`         | これ以上のレスポンスは直接取得（`0` ですべてプロキシ）      |
| `DEPLOY_TAG` / `DEPLOY_SECRET`    | (なし)             | キャッシュ破棄用のタグ（未指定なら `public/uv` のハッシュ） |
| `BARE_URL`                        | (なし)             | 静的ビルドが使う Bare の `https://` URL                     |

リレーの一覧そのものは `public/app.js` の `DEFAULT_WISP_RELAYS` が正本で、`/api/config.json` の `wispRelays` としてブラウザに渡ります。

## ファイル構成

- `index.js`: サーバー、設定、プロキシ、静的ビルド、リレー一覧の解決
- `vercel.json`: Vercel のビルド設定（静的配信のみ）
- `public/index.html`: 画面とスタイル
- `public/app.js`: 画面の処理、接続先の選定（トランスポート計画）、Wisp トランスポート
- `public/bare-transport.js`: HTTP Bare サーバーを bare-mux につなぐトランスポート（Wisp と併用する場合の互換経路）
- `public/uv/`: Ultraviolet v3.2.10 の配布ファイル（`LICENSE` 同梱）と Service Worker
  - `sw.js`: Service Worker の入口。プロキシ対象の判断と、HTTP Bare の直接処理
  - `direct-bare.js`: Service Worker 内で動く Bare v3 クライアント（動画・Range 対応）
  - `uv.config.js`: プレフィックス、UV の各スクリプトの場所、WebSocket ハンドラの補正
- `test.js`: テスト一式

## ライセンス

本プロジェクトは **AGPL-3.0-or-later** です。ライセンス本文は [`LICENSE`](LICENSE) を参照してください。同梱の Ultraviolet（`public/uv/LICENSE`）、bare-mux、libcurl.js、`@tomphttp/bare-client` など依存ライブラリにはそれぞれのライセンスが適用されます。

プロキシの利用時は、アクセス先の利用規約、ネットワークポリシー、適用法令を守ってください。公開リレーを使う場合、通信が第三者のサーバーを経由する点を理解したうえでご利用ください。
