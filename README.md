# AstraDrop

Send files and text between browser tabs on your network. Vanilla HTML/CSS/JS, Node.js 20+, one runtime dependency (`ws`), no build step or account.

## Run

```powershell
cd C:\Users\Francesco\Downloads\Project\astradrop
npm ci
npm start
```

Open `http://192.168.1.9:3000` on devices on this Wi-Fi, or `http://localhost:3000` on the PC. Your PC's LAN address can change; **Add device** lists current addresses. iPad Safari, Xiaomi Chrome/Mi Browser, and desktop browsers use the same app.

Only connected, current-version devices appear. Offline sessions retain their identities internally for 90 seconds so interrupted transfers can resume. All directly connected private LAN addresses share a room; public visitors are grouped by their public IP.

## Permanent hosting independent of this PC

`render.yaml` prepares a single-instance Node web service in Frankfurt from the private `fraa33/astradrop` repository. It runs `npm ci --omit=dev`, starts the existing WebSocket server, and checks `/healthz`. No extra runtime dependencies or database are needed.

The configured **Starter plan costs $7/month for compute** and stays running without this PC. Creating that paid service requires approval and a connected Render account with access to the private GitHub repository. The configuration is prepared; it does not itself create or pay for a service. Render assigns the permanent HTTPS `onrender.com` address when deployment succeeds. Install the PWA from that address on every device; no local `npm start` or tunnel is needed afterward. Provider outages and maintenance can still interrupt service—no host guarantees literal 100% uptime.

Render's free plan can provide a persistent address but sleeps after 15 minutes without incoming traffic and has a cold start on the next visit. It does not meet a strict always-running requirement. See [Render service hosting](https://render.com/docs/web-services), [always-on pricing](https://render.com/articles/render-vs-railway), and [free-plan limits](https://render.com/docs/free).

Keep the instance count at one: discovery rooms and reconnect sessions live in process memory. Horizontal scaling needs a shared signaling backend first. `TRUST_PROXY=render` is honored only when Render's own `RENDER=true` environment marker is present; it reads Render's forwarded client IP for room isolation. The existing loopback-only tunnel mode remains `TRUST_PROXY=1`.

The icon is included for browser tabs and installed apps. If iPadOS retains a previous home-screen icon, remove that home-screen entry and add the current HTTPS app again after saving any received files.

## HTTPS and installation

Install as a PWA using a trusted HTTPS address. The service worker caches the app interface; sharing still requires the server and both devices online.

The current Windows setup has Cloudflare's official `cloudflared.exe` in `%LOCALAPPDATA%\AstraDrop`. Start the server with proxy support in one terminal:

```powershell
$env:TRUST_PROXY = '1'
npm start
```

Start a free HTTPS tunnel in another:

```powershell
& "$env:LOCALAPPDATA\AstraDrop\cloudflared.exe" tunnel --url http://127.0.0.1:3000 --no-autoupdate
```

Open the printed HTTPS address on **every device, including the PC**. Do not mix the LAN address with the tunnel address: they use separate discovery rooms. Keep both processes running. Quick Tunnel addresses are temporary and change when the tunnel restarts; a permanent installation needs a stable HTTPS hostname/host. See [Cloudflare Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/).

- **Xiaomi:** open the HTTPS address in Chrome, tap **Install**, or use the browser menu → Install app / Add to Home screen. Mi Browser can share files even if it does not offer app installation.
- **iPad/iPhone:** open the HTTPS address in Safari → Share → Add to Home Screen → Open as Web App if offered → Add. See [Apple's instructions](https://support.apple.com/guide/ipad/ipad8f1f7a29/ipados).
- **Desktop:** use Install or the browser's install icon.

For local HTTPS without a tunnel, install [mkcert](https://github.com/FiloSottile/mkcert) and run:

```powershell
mkcert -install
mkcert -cert-file local-cert.pem -key-file local-key.pem localhost 127.0.0.1 192.168.1.9
$env:TLS_CERT = 'local-cert.pem'
$env:TLS_KEY = 'local-key.pem'
npm start
```

Use your current LAN address in the certificate command. Each phone/tablet must install and trust mkcert's root CA certificate before local HTTPS will be trusted; on iOS this includes enabling full trust in Certificate Trust Settings. Copy only `rootCA.pem`, never the private `rootCA-key.pem`. Certificates and keys are gitignored. iPad root trust setup is why the tunnel is easier for testing.

`PORT` defaults to 3000. `TLS_CERT` and `TLS_KEY` enable native HTTPS. `TRUST_PROXY=1` trusts proxy address headers only from loopback: `CF-Connecting-IP` is preferred for cloudflared, with `X-Forwarded-For` as a fallback. Direct LAN clients cannot supply these trusted headers.

## Sharing

Tap a device, select files or enter text, and send. The recipient sees a large accept/decline popup with the sender, filename, and size. Supported images up to 8 MB may include a small JPEG thumbnail sent with the offer; complete files are sent only after acceptance.

Files use ordered WebRTC DataChannels with frames up to 16 KB and buffered-amount backpressure. If negotiation stalls or a binary frame is incompatible, WebSocket relay retries from the last acknowledged chunk. Duplicate chunks are acknowledged without being appended twice. Both devices reconnect and synchronize after short signaling interruptions.

Files are limited to 256 MB each, with a 256 MB receiver memory budget and four active transfers. Received files stay in browser memory until dismissed or the page closes. The server relays chunks without saving files. Use **Save file** or, on supported HTTPS browsers, **Share / Save to Files**. iOS requires this user action; it cannot automatically save downloads.

Keep the app open and screens awake. Safari file selections are retained until their batch finishes. If a file cannot be read, save it locally from its cloud provider and select it again. A stale page is blocked before transfer; close old tabs and reopen the latest link. VPNs, Safari Private Relay, and mobile data can put devices in different public-IP rooms when using the tunnel.

## Verification

Syntax checks and browser checks cover bidirectional text, byte-for-byte 50 MB direct and relay transfers, stalled negotiation, invalid frame fallback, reconnect/resume, four-device discovery, receive popups, thumbnail decoding, and offline app-shell loading. These checks use desktop Chromium; actual iPad/Xiaomi installation and physical-device transfer testing must be verified on those devices.

Room codes/QR across networks and Android share targets are intentionally deferred.
