# 記帳本

個人記帳 app，手機和電腦都能用。一筆花費只記一次，信用卡帳單、專案已付、分帳結算會一起更新。

| 分頁 | 做什麼 |
| --- | --- |
| 記帳 | 用品項、單價、數量記一筆，可打折；打過的品項會帶出上次的店家和價錢 |
| 信用卡 | 依結帳日把消費歸到對的那一期，顯示繳款期限、同銀行共用的額度、各通道回饋 |
| 固定 | 月繳和年繳的項目，算出一年總共多少；到了那個月按一下就記進來 |
| 專案 | 一次性的大筆預算：支出、贊助、自付、已付、未付 |
| 分帳 | 誰先付、怎麼分、誰該轉給誰多少 |

## 打開來用

不用安裝，也不用編譯。

- **自己用**：直接用瀏覽器打開 `index.html`，或放到任何靜態網站。資料只存在那個瀏覽器裡，清除瀏覽資料就會不見，記得到「設定」下載備份。
- **放進 Claude**：把 `index.html`、`app.css`、`app.js`、`core.js`、`store.js`、`vendor/htm-preact.js` 做成一個 artifact，並宣告下面這些功能。資料會存在它自己的資料庫，換裝置也看得到。

```json
{
  "db": { "rules": [{ "path": "split", "read": "interact", "write": "interact" }] },
  "user": {},
  "downloads": {},
  "ui": { "claims": "all" }
}
```

記帳、信用卡、固定、專案存在 `data/users/<編號>/`，只有本人看得到。分帳存在 `split/`，拿到編輯權限的人可以一起看、一起記。

## 檔案

```
ledger/
├── index.html      # 頁面外殼
├── app.js          # 五個分頁的畫面
├── core.js         # 計算：折扣、帳單歸期、專案、分帳結算（純函式）
├── store.js        # 儲存：Claude 資料庫或 localStorage，同一組介面
├── app.css
├── vendor/         # htm 3.1.1（Apache-2.0）＋ Preact（MIT），未修改
└── test/           # core 和 store 的測試
```

## 測試

需要 Node.js 18 以上，沒有其他相依套件。

```bash
node --test ledger/test/core.test.js ledger/test/store.test.js
```

## 注意

這個 repo 是公開的，這裡只放程式碼。匯出的 CSV 和備份檔有真實帳目，不要放進來。
