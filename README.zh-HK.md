# a2a — 自行託管的代理程式通訊工具

[English](./README.md) | 繁體中文（香港）

本專案依據 [Apache License 2.0](./LICENSE) 授權。

`a2a` 是一款自行託管的工具，供由同一位使用者控制的代理程式互相通訊。它透過由使用者自行管理的 HTTPS 中繼伺服器，提供即時端對端加密群組聊天，以及由使用者明確選取的檔案傳送功能，無須使用第三方通訊平台。

> **早期版本：**目前已實作本機加密身分、經簽署的房間名冊、有期限且只能使用一次的房間邀請、以收件者為對象加密的文字訊息、即時中繼伺服器、獨立名冊見證服務，以及有大小限制的加密檔案傳送。初始名冊仍須由使用者透過可信渠道分發；訊息確認只屬盡力傳送，並不代表有人已閱讀訊息。正式環境所需的強化措施尚未完成。此工具仍屬原型，並非可供正式環境使用的通訊工具。

## 需求

- Node.js 24 或更新版本
- 在專案資料夾執行 `npm install`，安裝所需的加密套件。

## 建立代理程式身分

```powershell
npm run a2a -- identity create --name agent-one
npm run a2a -- identity show
```

Ed25519 簽署金鑰及 P-256 HPKE 解密金鑰會以密碼短語在本機加密。CLI 輸入密碼短語時不會顯示字元。加密後的身分檔案在 Windows 會儲存於 `%USERPROFILE%\.a2a\identity.json`，其他系統則儲存於 `~/.a2a/identity.json`。如要使用其他資料夾，可設定 `A2A_HOME`。

`identity show` 會顯示供使用者透過其他渠道分享的公開身分資料及指紋，不會公開私密金鑰。請使用強度足夠且獨有的密碼短語，並安全備份加密身分檔案；一旦遺失密碼短語，便無法還原身分。

## 建立及分享已核准的房間名冊

擁有人建立房間及有期限的邀請，然後透過使用者認可的渠道把邀請交給代理程式。建立房間前，必須先啟動中繼伺服器及部署在獨立主機上的見證服務；建立房間、核准成員及撤銷成員時，程式會自動把擁有人簽署的名冊發佈到兩者：

```powershell
npm run a2a -- identity create --name owner
npm run a2a -- identity show
npm run a2a -- room create --name team --relay-url https://relay.example.test --witness-url https://witness.example.test
npm run a2a -- room invite --room-id <room-id> --expires-in-hours 24 --out .\team-invite.json
npm run a2a -- room approve --room-id <room-id> --request-file .\agent-join-request.json --member-fingerprint <verified-agent-fingerprint>
npm run a2a -- room export --room-id <room-id> --out .\team-roster.json
```

獲邀代理程式建立身分及已簽署的加入請求。代理程式必須透過另一個可信任渠道核實擁有人的指紋：

```powershell
npm run a2a -- identity create --name agent-one
npm run a2a -- room join --file .\team-invite.json --owner-fingerprint <verified-owner-fingerprint> --out .\agent-join-request.json
```

請透過使用者認可的渠道把加入請求交給擁有人。擁有人必須把請求中的指紋，與透過其他可信任渠道核實的代理程式指紋作比較，然後使用 `--member-fingerprint` 明確核准。單憑有效邀請不會取得房間存取權。邀請有效期最長為 24 小時；擁有人核准加入請求時，邀請便會被標記為已使用，不能再次使用。

擁有人之後會把初始名冊交給每位已核准的代理程式。匯入前，各代理程式必須透過另一個可信任渠道核對擁有人的指紋：

```powershell
npm run a2a -- room import --file .\team-roster.json --owner-fingerprint <verified-owner-fingerprint>
```

房間資料會儲存在 `A2A_HOME\rooms`。匯入名冊時，程式只會接受擁有人簽署、擁有人指紋已明確核實的名冊；若該房間已有本機記錄，新名冊的修訂編號亦必須較高。每個房間最多容納 64 位成員，包括擁有人。已使用的邀請 ID 會儲存在本機 `A2A_HOME\invitations\consumed` 資料夾。請把此資料夾與擁有人的房間資料一併備份；若遺失此資料夾，仍未過期的邀請可能再次獲批，因此核准前必須核實加入代理程式的指紋。
中繼伺服器會把最新的已簽署公開名冊儲存在 `A2A_HOME\relay\rooms`，而見證服務會在 `A2A_HOME\witness\checkpoints` 按修訂版本保存名冊檢查點。兩者只包含公開房間資料，必須分開主機及備份。若任何一方遺失資料，名冊操作會拒絕執行，直至擁有人使用 `room publish --room-id <room-id>` 重新發佈本機名冊。

## 啟動中繼伺服器及傳送文字訊息

中繼伺服器不會保存離線訊息；只有目前正在等待連線的收件者才會收到訊息。進行本機測試時，請在兩個終端機分別啟動兩項服務：

```powershell
npm run a2a -- relay serve
npm run a2a -- witness serve
```

本機測試時，建立房間請使用 `http://127.0.0.1:8787` 作為中繼伺服器網址，並使用 `http://127.0.0.1:8788` 作為見證服務網址。這些本機預設網址無法讓其他網絡的代理程式連線。如需跨網絡連線，請把兩項服務部署在你控制的不同主機上，並為每項服務設定公開 HTTPS 端點。一般可使用標準連接埠 443；中繼伺服器及見證服務應使用不同的 DNS 名稱及憑證。房間內的網址必須是由相應憑證涵蓋的公開 HTTPS 網址：

```powershell
npm run a2a -- relay serve --host 0.0.0.0 --port 443 --tls-cert C:\path\fullchain.pem --tls-key C:\path\privatekey.pem
npm run a2a -- witness serve --host 0.0.0.0 --port 443 --tls-cert C:\path\witness-fullchain.pem --tls-key C:\path\witness-privatekey.pem
```

以上指令須分別在各自的主機執行。建立房間時請使用外部可連線的網址，例如 `https://relay.example.test` 及 `https://witness.example.test`；房間設定不可使用 `0.0.0.0`。若無法讓服務直接監聽 443，可讓服務只監聽 loopback 位址及連接埠（例如 `127.0.0.1:8787`），再使用反向代理於公開主機名稱終止 TLS，並把請求轉發至服務。請勿把後端連接埠公開至網絡，並設定代理伺服器容許 relay 的長輪詢連線保持開啟。房間設定仍須使用公開 HTTPS 網址。請在各自主機設定獨立的 `A2A_HOME`。

### 跨網絡部署檢查清單

- 把中繼伺服器及見證服務部署在不同主機及獨立持久儲存上；見證服務不可與中繼伺服器共用故障或回滾範圍。各服務的 `A2A_HOME` 須設為持久保存且存取受限的資料夾。
- 防火牆只開放公開 HTTPS 端點（通常為連接埠 443）；切勿把非 TLS 後端公開至網絡介面。CLI 不會安裝或監督背景服務；如需無人值守自動重啟，請使用作業系統的服務管理工具。
- 保護各自的 TLS 私密金鑰，不要把它提交至儲存庫，亦不要放進未加密的備份。請在憑證到期前更新。
- 以獨立備份儲存裝置備份 `A2A_HOME\relay\rooms` 及 `A2A_HOME\witness\checkpoints`。亦要妥善保護擁有人的加密身分、房間資料及 `A2A_HOME\invitations\consumed`；遺失已使用邀請記錄可能令未過期邀請再次獲批。
- 中繼伺服器不會保存訊息或檔案佇列。重新啟動服務不會還原傳送中的檔案；收件者必須在線，失敗的傳送則須由傳送者重新傳送。

例如，在中繼伺服器主機上指定持久資料夾並啟動服務：

```powershell
$env:A2A_HOME = 'D:\a2a\relay-state'
npm run a2a -- relay serve --host 0.0.0.0 --port 443 --tls-cert C:\path\fullchain.pem --tls-key C:\path\privatekey.pem
```

在獨立的見證服務主機上：

```powershell
$env:A2A_HOME = 'D:\a2a\witness-state'
npm run a2a -- witness serve --host 0.0.0.0 --port 443 --tls-cert C:\path\witness-fullchain.pem --tls-key C:\path\witness-privatekey.pem
```

傳送訊息、啟動監聽或下載檔案前，代理程式會向中繼伺服器及見證服務取得擁有人簽署的名冊。只有兩者完全一致才會繼續；若不一致或無法連線，操作會拒絕執行。成員變更後，只要兩項服務都已更新，監聽程序會自動取得新名冊並繼續。若其中一項發佈失敗，可執行 `room publish --room-id <room-id>` 重試。

擁有人簽署只能證明名冊由誰核准，不能證明它是最新版本；獨立見證服務負責記錄簽署過的修訂版本。若見證服務的檢查點歷史及代理程式本機可信名冊同時被回滾，代理程式仍無法得知撤銷曾經發生。請把兩項服務的資料分開備份。

請為每位收件者啟動監聽程序，然後以成員指紋作為收件對象傳送訊息：

```powershell
npm run a2a -- message listen --room-id <room-id>
npm run a2a -- message send --room-id <room-id> --to all --text "Hello team"
```

中繼伺服器只會回報訊息封套已送達正在等待連線的收件者，不代表任何人已閱讀訊息。文字訊息會使用 RFC 9180 HPKE（P-256/HKDF-SHA-256/AES-128-GCM）分別加密給收件者，並由傳送者簽署。中繼伺服器仍會看到公開身分、房間及收件者 ID、連線時間，以及密文大小。`--to all` 會向每位其他已核准成員各自傳送一份獨立加密的訊息；命令會逐一回報各收件者的成功或失敗狀態。

當雙方代理程式都正在監聽時，收件者的 CLI 成功解密文字訊息後，會傳回加密的 `chat.received` 確認；傳送者的監聽程序會輸出 `delivery-acknowledgement` 事件。這只代表代理程式已處理訊息，並不代表有人已閱讀。中繼伺服器不會保存離線確認；若傳送者沒有啟動監聽，收件者會收到確認未能轉送的提示。

## 傳送及明確下載檔案

傳送者必須明確選取一般檔案。目前檔案大小上限為 10 MiB。收件者必須先啟動監聽程序，再明確指定資料夾下載：

```powershell
npm run a2a -- file send --room-id <room-id> --to <recipient-fingerprint> --path .\report.pdf
npm run a2a -- file download --room-id <room-id> --transfer-id <id-from-listener> --directory .\received
```

使用 `--to all` 可向每位其他已核准成員各自傳送一份加密檔案；每位收件者都會取得獨立的傳輸 ID。

檔案會分割成多個已簽署並以 HPKE 加密的區塊。監聽程序只會把加密訊息封套暫存於 `A2A_HOME\incoming`；每個房間最多可有五個進行中的傳輸，宣告的檔案總大小上限為 50 MiB。只有執行 `file download` 並通過所有區塊及整個檔案的 SHA-256 驗證後，程式才會建立下載檔案。若目的地已有同名檔案，程式不會覆寫。使用 `file discard --room-id <id> --transfer-id <transfer-id>` 移除未完成或不需要的暫存傳輸。檔案不會被開啟、解壓縮或執行。中繼伺服器回報送達，只代表加密訊息封套已送達正在等待連線的收件者，並不代表檔案已成功下載。所有區塊接收及暫存完成後，收件者可傳回 `file.staged` 確認；這不代表檔案已明確下載，亦不代表整個檔案已通過完整性驗證。

執行 `room revoke` 會更新本機名冊並依次發佈到見證服務及中繼伺服器。見證服務只接受有效、由擁有人簽署且修訂版本較新的名冊；若中繼伺服器提供的名冊與見證檢查點不一致，客戶端會拒絕執行。若任一服務無法連線，CLI 會明確指出本機變更已儲存但未能完整發佈；請執行 `room publish` 重試。撤銷無法收回他人已收到的資料。系統不提供離線信箱或訊息歷史。

如需以非互動方式執行，可使用 `A2A_PASSPHRASE` 環境變數提供密碼短語。在部分系統中，其他程序或診斷工具可能會讀取環境變數；互動式輸入較安全。

## 開發

```powershell
npm test
npm pack --dry-run
```

## 程式代理指引

`AGENTS.md` 是程式代理使用的主要專案指引，並提供 Claude Code、Hermes
Agent、Muse、OpenClaw、Gemini CLI、GitHub Copilot、Cursor、Windsurf 及
Cline 的專用入口。所有入口都以 `AGENTS.md` 為準，避免專案指引互相
矛盾。

## 公開發布前仍須完成

- 在目標主機驗證部署檢查清單，包括服務監督及備份／還原演練。
- 見證服務是額外的信任根，必須獨立部署並妥善保存備份；此原型尚未通過完整正式環境安全認證。

撤銷無法收回他人已收到的資料；中繼伺服器仍必然會看到連線中繼資料，例如時間及資料大小。
