# 打包與簽章（維護者）

```bash
pnpm package:macos                                  # 互動式 TUI 多選架構、版本與 --skip-build
pnpm package:macos -- --all                         # 非互動產出 arm64 / x64 × full / lite 共 4 個包
pnpm package:macos -- --arch arm64 --variant lite   # 只產出指定組合
```

產出位於 `release/`（含 `.sha256`、一鍵安裝用的 `get-playpilot.sh` 與 `LATEST`）。`get-playpilot.sh` 的預設來源是 `https://github.com/Ah-Zheng/playpilot/releases/latest/download`；打包時設定 `PLAYPILOT_DIST_URL=<發佈網址>` 可改寫為其他來源（內部網址只會寫進產出檔，不要提交到版控）。預設來源為 GitHub 時，若腳本旁有 `LATEST`（整個 `release/` 放在共用資料夾），會改用所在目錄。需要 Node 26+、pnpm，以及可連線至 `nodejs.org` 與 Playwright CDN 的網路。內附的 Node 預設為目前 `node` 的版本，可用 `PLAYPILOT_NODE_VERSION` 指定。

## 發版（GitHub Releases）

推送 `v<x.y.z>` tag 後，[`.github/workflows/release.yml`](../.github/workflows/release.yml) 會執行 `pnpm typecheck && pnpm build && pnpm test`、打包 arm64 / x64 × full / lite，並建立該版 Release，上傳 `get-playpilot.sh`、`LATEST`、各 `tar.gz` 與 `.sha256`。

1. 更新根目錄與 `packages/*/package.json` 的 `version`（tag 與版本不一致時 workflow 會失敗），合併進 `main`。
2. 在該 commit 打 tag 並推送：

   ```bash
   git tag v<x.y.z>
   git push origin v<x.y.z>
   ```

3. 在 Releases 頁面確認附件齊全，並以 README 的一行指令實際安裝一次。

tag 帶 `-`（例如 `v1.0.0-beta.1`）會標記為 pre-release，不會成為 `latest`。`releases/latest/download` 只在 repo 為公開時可匿名下載。

workflow 沒有 Apple 憑證，產出的是**未簽章、未公證**的包。以 `curl` 下載不會帶 `com.apple.quarantine`，可直接執行；用瀏覽器手動下載的包則需要 `--allow-unnotarized`。

## 短安裝網址（GitHub Pages）

`curl -fsSL https://ah-zheng.github.io/playpilot/install | bash` 由 [`pages/install`](../pages/install) 提供：它只下載最新版 Release 的 `get-playpilot.sh` 並原樣傳遞參數，因此發版不需要重新部署。`playpilot update` 的來源仍是 Releases 網址。

[`.github/workflows/pages.yml`](../.github/workflows/pages.yml) 只部署 `pages/` 目錄，在 `main` 上該目錄或 workflow 有變更時執行，也可手動觸發。首次啟用：repo 的 **Settings → Pages → Build and deployment → Source** 選 **GitHub Actions**。

## 簽章與公證

以下在本機執行；簽章與公證需加入 Apple Developer Program，並在鑰匙圈安裝 **Developer ID Application** 憑證：

```bash
# 只需設定一次：把公證帳號存進鑰匙圈（使用 App 專用密碼）
xcrun notarytool store-credentials playpilot-notary \
  --apple-id <Apple ID> --team-id <TEAMID> --password <App 專用密碼>

PLAYPILOT_SIGN_IDENTITY="Developer ID Application: <名稱> (<TEAMID>)" \
PLAYPILOT_NOTARY_PROFILE=playpilot-notary \
pnpm package:macos
```

腳本會由內而外簽署包內所有 Mach-O 檔案與 `.app` / `.framework`（hardened runtime、timestamp，保留原本的 entitlements），驗證後送 Apple 公證，並在 `BUILD_INFO` 記錄 `signed` / `notarized`。tar.gz 無法 staple 公證票證，Gatekeeper 首次執行時會連線向 Apple 確認。為避免在公司電腦觸發 EDR 告警，未公證的包預設不自動清除 `com.apple.quarantine`；若確認來源可信，安裝時可明確加上 `--allow-unnotarized`。
