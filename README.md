# geeksalon-obog
GeekSalon OBOG イベントポータル（https://jdhfjcd.github.io/geeksalon-obog/）

- 画面：GitHub Pages（`main` に反映すると公開される）
- ログインとデータ：Firebase プロジェクト `geeksalon-obog`（無料の Spark プラン、データは東京リージョン）
- イベントの連絡：主催者が作った LINE グループの招待リンクを、「参加」「未定」の人だけに表示する

## ファイル
| ファイル | 役割 |
|---|---|
| `index.html` | 画面 |
| `src/fb.js` | データの読み書き。直したら `npm install && npm run build` で `fb.js` を作り直す |
| `firebase-config.js` | Firebase の接続先（公開して問題ない値） |
| `firestore.rules` | 誰が何を見られるか・変えられるか。直したら Firebase コンソールの「Firestore → ルール」に貼り付けて公開する |

卒業年度・FY・イベントの色の選択肢は `src/fb.js` の先頭にあります。FY を増やすときは `firestore.rules` の FY の一覧も直してください。

## 管理（Firebase コンソール）
- イベントを消す：Firestore の `events` で、対象のドキュメントを削除（ID は画面の URL の `event=` の部分）
- 登録情報の削除を頼まれたとき：Authentication でメールアドレスからユーザー UID を調べ、Firestore の `users/UID`、各イベントの `att` と `members/comments`・`members/flags` にある UID の項目、Authentication のユーザーを削除
