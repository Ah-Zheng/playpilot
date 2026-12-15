# 打包與簽章（維護者）

```bash
pnpm package:macos                                  # 互動式 TUI 多選架構、版本與 --skip-build
pnpm package:macos -- --all                         # 非互動產出 arm64 / x64 × full / lite 共 4 個包
pnpm package:macos -- --arch arm64 --variant lite   # 只產出指定組合
```

產出位於 `release/`（含 `.sha256`、一鍵安裝用的 `get-playpilot.sh` 與 `LATEST`）。打包時設定 `PLAYPILOT_DIST_URL=<發佈網址>`，就會把網址寫入 `get-playpilot.sh` 作為預設來源；網址只會寫進產出檔，不要提交到版控。需要 Node 26+、pnpm，以及可連線至 `nodejs.org` 與 Playwright CDN 的網路。內附的 Node 預設為目前 `node` 的版本，可用 `PLAYPILOT_NODE_VERSION` 指定。

簽章與公證需加入 Apple Developer Program，並在鑰匙圈安裝 **Developer ID Application** 憑證：

```bash
# 只需設定一次：把公證帳號存進鑰匙圈（使用 App 專用密碼）
xcrun notarytool store-credentials playpilot-notary \
  --apple-id <Apple ID> --team-id <TEAMID> --password <App 專用密碼>

PLAYPILOT_SIGN_IDENTITY="Developer ID Application: <名稱> (<TEAMID>)" \
PLAYPILOT_NOTARY_PROFILE=playpilot-notary \
pnpm package:macos
```

腳本會由內而外簽署包內所有 Mach-O 檔案與 `.app` / `.framework`（hardened runtime、timestamp，保留原本的 entitlements），驗證後送 Apple 公證，並在 `BUILD_INFO` 記錄 `signed` / `notarized`。tar.gz 無法 staple 公證票證，Gatekeeper 首次執行時會連線向 Apple 確認。為避免在公司電腦觸發 EDR 告警，未公證的包預設不自動清除 `com.apple.quarantine`；若確認來源可信，安裝時可明確加上 `--allow-unnotarized`。
