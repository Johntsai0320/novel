# Feature Map: 雲端書閣（Novel Reader）

## 1. 功能定義（User Perspective）
- 私人 NAS 線上小說閱讀平台，包含兩個主視圖：
  1. **書庫視圖**（`#library-view`：連線狀態、關鍵字搜尋、資料夾／作品狀態／閱讀狀態篩選、簡轉繁切換、墨水屏切換、書籍卡片網格）
  2. **閱讀器視圖**（`#reader-view.active`：章節標題與內文串流顯示、字數徽章、上下章導覽、返回書庫按鈕）
- 對應程式碼：`server/index.js`、`server/parsers.js`、`public/index.html`、`public/app.js`、`public/styles.css`

## 2. 環境前提（Preconditions）
- 啟動命令：先安裝依賴（`npm ci`），再透過 `PORT=<port> NOVELS_DIR=./novels DATA_DIR=<tmp> node server/index.js` 啟動。
- 健康檢查：`GET /api/health` 回傳 HTTP 200 JSON；`GET /api/books` 回傳書目陣列。
- 自動化 Smoke：`python3 scripts/smoke_e2e.py --mode server --out-dir smoke-evidence`（自動起停 Express、隔離 `DATA_DIR` 並輪詢 `/api/health`）。

## 3. 進入路徑與穩定選取器（Selectors）

| 功能區域 | 穩定選取器 | 主要操作與預期狀態 |
| :--- | :--- | :--- |
| 書庫視圖與連線狀態 | `#library-view`、`#conn-status-text` | 連線完成後不再顯示 `正在連線至 NAS 書庫...` |
| 書籍卡片網格 | `#books-grid .book-card[data-book-id]` | 預設載入 `novels/` 範例書（數量 ≥ 1） |
| 搜尋與清除 | `#search-input`、`#search-clear-btn` | 輸入關鍵字縮小顯示數量，點擊清除後恢復 |
| 全域簡轉繁切換 | `#global-convert-btn`、`#global-convert-label` | 點擊切換顯示標籤 |
| 閱讀器視圖 | `#reader-view.active`、`#reader-book-title`、`#chapter-main-title`、`#chapter-body` | 點擊書卡內的 `.book-title` 或 `.book-read-action`（避開 `分類`/`下載` 按鈕）開啟閱讀器，內文長度 > 50 字 |
| 返回書庫 | `#reader-back-btn` | 點擊移除 `#reader-view.active` 返回書庫 |

## 4. 完成判準與診斷訊號（Observability）
- **完成訊號（Poll until）**：`/api/health` 回傳 HTTP 200、`#books-grid .book-card[data-book-id]` ≥ 1、開啟書籍後 `#chapter-body` 載入完成，點擊 `#next-chapter-btn` 後章節標題更新且內文長度 > 50。
- **錯誤監控**：`consoleErrors == []`、`pageErrors == []`、`localHttpErrors == []`（僅依解析後網域將 Google Fonts 離線憑證錯誤記於 `externalWarnings`，含完整 URL）。
- **留存證據**：`desktop-library.png`、`desktop-reader.png`、`mobile-library.png` 與 `report.json`（失敗時亦於 `finally` 強制寫出，且 `git status` 無殘留暫存檔）。
