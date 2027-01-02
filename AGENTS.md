# AGENTS.md — 雲端書閣（NAS Novel Reader）

## 1. 專案範圍與目錄邊界
- **專案類型**：Node.js / Express 5 全端小說閱讀平台（支援 TXT/EPUB/PDF/CBZ 串流閱讀、OpenCC 簡轉繁、跨裝置進度同步；前端亦可靜態部署至 GitHub Pages Demo）
- **核心目錄／檔案**：
  - `server/index.js`：Express 伺服器、`/api/health`、`/api/books`、章節串流與進度同步
  - `server/parsers.js`、`server/webdavClient.js`：電子書解析與 WebDAV 客戶端
  - `public/`：`index.html`、`app.js`、`styles.css`、`sw.js`、`demo-books.json`、`vendor/`
  - `novels/`：內建範例小說（供本機與 Smoke 驗證）
  - `tests/security.test.js`：安全性回歸測試
- **單一真相來源（SSOT）**：`package.json`、`server/index.js`、`public/index.html`、`.github/workflows/deploy-pages.yml`
- **嚴禁提交檔案**：`node_modules/`、`data/*.json`、`_site/`、`smoke-evidence/`、`.env`、`cookies.txt`

## 2. 架構約定
- 嚴格保留 `resolveSafeChildPath` 等路徑穿越（Path Traversal）防護，任何檔案存取端點變更須通過 `npm test`。
- `server/index.js` 支援 `PORT`、`NOVELS_DIR` 與 `DATA_DIR` 環境變數；自動化驗證須將 `DATA_DIR` 指向暫存目錄，勿污染工作區 `data/`。
- 介面結構或關鍵 ID 異動須同步更新 [docs/feature-map/reader.md](docs/feature-map/reader.md)。

## 3. 跨平台一鍵驗收指令
- **JS 語法檢查**：
  `node --check server/index.js && node --check server/parsers.js && node --check server/webdavClient.js && node --check public/app.js && node --check public/sw.js`
- **安全與單元測試**：
  `npm test`
- **Playwright 無頭瀏覽器實機 Smoke 驗證**：
  `python3 scripts/smoke_e2e.py --mode server --out-dir smoke-evidence`
  （靜態前端打包驗證可另用 `--mode static --dir _site`；通過門檻為 `consoleErrors == []`、`pageErrors == []`、`localHttpErrors == []`，截圖與 `report.json` 寫入磁碟。）

## 4. 已知踩坑與回歸清單
- `server/index.js` 啟動時會建立 `DATA_DIR` 並寫入索引快取；測試環境務必隔離 `DATA_DIR`。
- `.github/workflows/deploy-pages.yml` 使用 `esbuild@0.28.2` 壓縮 `_site/app.js`、`sw.js`、`styles.css`，CI 會同步驗證壓縮建置。

## 5. 人機權責邊界
- **Agent 可自主執行**：語法檢查、`npm test`、靜態壓縮驗證、Playwright 實機 Smoke 驗證、於 feature 分支修復與本機 commit、產出證據卡。
- **必須由老闆決策**：合併進 `main`、變更 Synology/Docker 掛載設定或正式部署、變更 GitHub Pages 設定。
