# a2a — 自行託管的代理程式通訊工具

[English](./README.md) | 繁體中文（香港）

本專案依據 [Apache License 2.0](./LICENSE) 授權。

`a2a` 是一款自行託管的工具，供由同一位使用者控制的代理程式互相通訊。它透過由使用者自行管理的 HTTPS 中繼伺服器，提供即時端對端加密群組聊天，以及由使用者明確選取的檔案傳送功能，無須使用第三方通訊平台。

> **早期版本：**目前已實作本機加密身分、經簽署的房間名冊、有期限且只能使用一次的房間邀請、以收件者為對象加密的文字訊息、支援經認證名冊發佈／更新及撤銷管制的即時中繼伺服器，以及有大小限制的加密檔案傳送。初次分發及成員變更後的名冊更新，均須由使用者透過可信渠道分發及匯入；訊息確認只屬盡力傳送，並不代表有人已閱讀訊息。正式環境所需的強化措施尚未完成。此工具仍屬原型，並非可供正式環境使用的通訊工具。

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

擁有人建立房間及有期限的邀請，然後透過使用者認可的渠道把邀請交給代理程式。建立房間前必須先啟動中繼伺服器；建立房間、核准成員及撤銷成員時，程式會自動把擁有人簽署的名冊發佈到中繼伺服器：

```powershell
npm run a2a -- identity create --name owner
npm run a2a -- identity show
npm run a2a -- room create --name team --relay-url https://relay.example.test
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
中繼伺服器會把最新的已簽署公開名冊儲存在 `A2A_HOME\relay\rooms`，並拒絕較舊的修訂版本；只有房間擁有人簽署的名冊更新才會獲接受。此資料夾只包含公開房間資料；若資料遺失，所有名冊操作會拒絕執行，直至擁有人重新發佈本機名冊。如自動發佈失敗，可執行 `room publish --room-id <room-id>` 重試。

## 啟動中繼伺服器及傳送文字訊息

中繼伺服器不會保存離線訊息；只有目前正在等待連線的收件者才會收到訊息。進行本機測試時，請啟動：

```powershell
npm run a2a -- relay serve
```

如需跨網絡連線，請使用有效的 TLS 憑證，並將伺服器繫結至公開網絡介面。房間的中繼伺服器網址必須是該憑證涵蓋的公開 HTTPS 網址：

```powershell
npm run a2a -- relay serve --host 0.0.0.0 --port 8787 --tls-cert C:\path\fullchain.pem --tls-key C:\path\privatekey.pem
```

即使中繼伺服器繫結至 `0.0.0.0`，建立房間時仍須使用外部可連線的中繼伺服器網址，例如 `https://relay.example.test:8787`。

### 跨網絡部署檢查清單

- 把中繼伺服器部署在你控制的主機上。將 `A2A_HOME` 設定為持久保存且存取受限的資料夾；各代理程式的身分資料應與中繼伺服器資料分開。
- 防火牆只開放 HTTPS 中繼伺服器連接埠；切勿把非 TLS 中繼伺服器公開至網絡介面。CLI 不會安裝或監督背景服務；如需無人值守自動重啟，請使用作業系統的服務管理工具。
- 保護 TLS 私密金鑰，不要把它提交至儲存庫，亦不要放進未加密的備份。請在憑證到期前更新。
- 備份中繼伺服器的 `A2A_HOME\relay\rooms` 資料夾。亦要妥善保護擁有人的加密身分、房間資料及 `A2A_HOME\invitations\consumed`；遺失中繼伺服器資料後須重新發佈名冊，遺失已使用邀請記錄則可能令未過期邀請再次獲批。
- 每次更改成員後，匯出最新的擁有人簽署名冊，透過另一個可信渠道分發給所有成員，並要求各成員匯入後才繼續。只有這樣，代理程式才能偵測中繼伺服器回滾至其可信修訂版本之前。
- 中繼伺服器不會保存訊息或檔案佇列。重新啟動不會還原傳送中的檔案；收件者必須在線，失敗的傳送則須由傳送者重新傳送。

例如，在 PowerShell 啟動伺服器前，先指定持久保存的中繼伺服器資料夾：

```powershell
$env:A2A_HOME = 'D:\a2a\relay-state'
npm run a2a -- relay serve --host 0.0.0.0 --port 8787 --tls-cert C:\path\fullchain.pem --tls-key C:\path\privatekey.pem
```

傳送訊息、啟動監聽或下載檔案前，代理程式會透過已認證的請求，向中繼伺服器取得擁有人簽署的名冊。本機儲存的名冊是可信修訂版本檢查點：若中繼伺服器提供較新的修訂版本，相關操作會拒絕執行，直至使用者透過可信渠道驗證擁有人分發的名冊，並執行 `room import`。監聽程序會暫停輪詢，匯入後自動恢復。中繼伺服器會根據其儲存的名冊執行成員管制。

擁有人簽署只能證明名冊由誰核准，不能證明它是最新版本。每次更改成員後，擁有人都應透過另一個可信渠道，向所有成員分發重新匯出的名冊，並要求他們匯入後才繼續。這樣代理程式才可偵測中繼伺服器回滾至已匯入檢查點之前的名冊。若代理程式尚未取得新版檢查點，而遭入侵或回滾的中繼伺服器仍提供舊名冊，該代理程式無法得知成員已被撤銷。請備份中繼伺服器的名冊資料。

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

執行 `room revoke` 會更新本機名冊並發佈到中繼伺服器。成功發佈後，中繼伺服器會按其儲存的名冊拒絕已撤銷成員；其他成員須匯入擁有人分發的新名冊。監聽程序會暫停輪詢，並在匯入後自動恢復。若中繼伺服器無法連線，CLI 會明確指出本機變更已儲存但尚未發佈；請執行 `room publish` 重試。撤銷無法收回他人已收到的資料。系統不提供離線信箱或訊息歷史。

如需以非互動方式執行，可使用 `A2A_PASSPHRASE` 環境變數提供密碼短語。在部分系統中，其他程序或診斷工具可能會讀取環境變數；互動式輸入較安全。

## 開發

```powershell
npm test
npm pack --dry-run
```

## 公開發布前仍須完成

- 在目標主機驗證部署檢查清單，包括服務監督及備份／還原演練。
- 最新的名冊檢查點改動已完成獨立原始碼審查，沒有發現新問題；這不代表工具已達正式環境安全標準。

若代理程式尚未收到撤銷資訊，中繼伺服器無法代它得知成員已被撤銷。要自動防止此情況，須另外加入獨立的名冊新鮮度見證服務。撤銷無法收回他人已收到的資料；中繼伺服器亦必然會看到連線中繼資料，例如時間及資料大小。
