# REMED desktop: REMED Serveur and REMED (client)

One code base builds two Electron applications:

| | **REMED Serveur** (`REMED_FLAVOR=server`, default) | **REMED** (`REMED_FLAVOR=client`) |
|---|---|---|
| Role | Hosts REMED: backend, its own PostgreSQL, the web interface | Workstation: finds the server on the LAN and shows its interface |
| Icon | classic blue logo (`assets/logo.*`) | turquoise logo (`assets/client/logo.*`) |
| Bundle id | `dz.devlog.remed.server` | `dz.devlog.remed.client` |
| Data (macOS) | `~/Library/Application Support/Remed/` | `~/Library/Application Support/REMED Client/` |
| Installers | macOS DMG 391 MB, Windows setup 264 MB | macOS DMG 106 MB, Windows setup 112 MB |

Both apps print silently (`window.electronPrinter`) and give the REMED page microphone and camera access. Users need neither Node nor Bun.

## Build

Install dependencies with `bun install` in `remed_web/frontend`, `remed_web/backend` and this directory. Build on the target OS and architecture.

```sh
bun run typecheck:ts7
bun test tests
bun run make:mac            # REMED Serveur: DMG + ZIP in out/make
bun run make:client:mac     # REMED: DMG + ZIP in out/client/make
bun run smoke:mac           # packaged server: PostgreSQL, persistence, pages, Socket.IO
bun scripts/e2e-lan.mjs     # both packaged apps on this machine's LAN address
```

Forge's DMG maker loads a native module (`macos-alias`) that must be compiled for the running Node version, which needs the Xcode command line tools. Without them, package the app and run `bun run dmg:server` / `bun run dmg:client`: they build the DMG and ZIP with `hdiutil` and `ditto`, which ship with macOS.

`bun run package` / `bun run package:client` create only the app bundles. `bun scripts/forge-flavor.mjs <server|client> <forge command>` runs any Forge command for one flavor (cross-platform). `bun run icons` regenerates the turquoise icon set and the tray icons from `assets/logo.png`.

The server build stages the current `../remed_web` sources in ignored `.web-build/` (`bun run build:web`). Useful overrides:

- `REMED_SKIP_WEB_BUILD=1`: reuse `.web-build/` as it is (never after changing web sources).
- `REMED_FRONTEND_EXPORT_DIR=../remed_web/frontend/out6`: stage an existing Next static export instead of running `next build`.
- `REMED_REUSE_FRONTEND_BUILD=1`: rebuild only the backend, keep the staged frontend.
- `REMED_ELECTRON_ZIP_DIR=~/Library/Caches/electron/<hash>`: package offline from a cached Electron zip (Forge otherwise downloads checksums from GitHub).

### Signing (macOS)

Signing is opt-in, so local builds keep working without a certificate:

```sh
REMED_SIGN=adhoc bun run package          # ad-hoc signature + hardened runtime: tests the entitlements
REMED_SIGN=1 bun run package              # Developer ID: APPLE_IDENTITY must be in the login keychain
REMED_SIGN=1 REMED_NOTARIZE=1 bun run package   # also notarizes (APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID)
REMED_SIGN=1 bun run dmg:server           # signs the DMG as well
```

Entitlements are in `build/entitlements.mac.plist`: JIT for V8, library validation off for the native modules and PostgreSQL, microphone and camera. On 19 Nov 2026 both apps passed the smoke test and the LAN scenario with an ad-hoc signature and the hardened runtime. The Developer ID certificate named in `.env` (`APPLE_IDENTITY`) is not in this Mac's keychain: import its .p12 (certificate and private key) from the machine that holds it. Notarization uses `notarytool`, which needs a current Xcode or Command Line Tools: the Xcode 13.3.1 installed here has no `xcrun`.

Builds are unsigned and unnotarized by default. Distribution needs signing (Apple Developer ID; a Windows code-signing certificate avoids SmartScreen warnings) configured in `forge.config.ts`. Without signing, macOS asks again for microphone and incoming-connection permissions after each update. Windows and Linux packages must be built and checked on matching runners; the Mac tests do not cover them.

Automatic updates use update.electronjs.org: the server publishes to `abdoufma/remed-app-vite` (`REMED_SERVER_UPDATE_REPO`); the client updates only when `REMED_CLIENT_UPDATE_REPO` names its own public repository at build time.

## Windows build and test (EC2)

`scripts/windows-ec2/` builds and tests both apps on a temporary Windows Server 2022 instance in your AWS account. The instance has no inbound port and gets no IAM identity. Its agent (`agent.ps1`, started at the auto-logon of Administrator, so Electron runs in an interactive session) reads numbered command scripts and writes their output through pre-signed S3 URLs. It shuts itself down, and terminates, after `--hours` (6 by default).

```sh
node scripts/windows-ec2/ec2.mjs up --type t3.large --hours 6
node scripts/windows-ec2/ec2.mjs upload <archive> source.tgz   # code, without node_modules or .env
node scripts/windows-ec2/ec2.mjs run scripts/windows-ec2/steps/01-toolchain.ps1
# 02-fetch, 03-install, 04-build, 05-test, 06-install-test, 07-upload-installers
node scripts/windows-ec2/ec2.mjs get results/REMED-Setup.exe out/client/make/REMED-Setup.exe
node scripts/windows-ec2/ec2.mjs down                          # terminate, delete security group and bucket
```

The Windows build reuses the JavaScript bundles staged on the Mac (`.web-build`) and installs the backend's native modules for win32-x64 (step 03). Windows specifics found while testing:

- Bun does not run the install scripts of `electron` and `electron-winstaller` (7z.exe), so step 03 runs them by hand.
- rcedit cannot open accented paths, so Windows folder names are ASCII.
- Squirrel, built on .NET, fails on paths longer than 260 characters. That is one reason runtime data (`.remed-theme-assets`, `dicom-test-data`) stays out of the build.
- PostgreSQL runs through `pg_ctl`, which drops administrator rights (`postgres.exe` refuses to run as an administrator) and stops the server cleanly.
- Windows has no SIGTERM: `remed-serveur --quit` asks the running server to stop cleanly.

## REMED Serveur

- Starts its private PostgreSQL (`src/server/postgres.ts`, `embedded-postgres`, loopback port `5433`, `POSTGRES_PORT` overrides) in `postgresql/cluster` with credentials in `postgresql/credentials.json`, then the backend. Since 30 Sept 2026 the backend only connects to an existing server; set `POSTGRES_HOST` (and user, password, database) to use an external server instead, or `DB_TYPE=sqlite` for the SQLite fallback (needs `data/` and `bin/`).
- The backend listens on every interface, port `3137` (`REMED_PORT`; `REMED_LISTEN_HOST=127.0.0.1` keeps it local). Its own window uses `http://127.0.0.1:3137`.
- Identity for discovery: unauthenticated `GET /api/desktop/identity` (`remed_web/backend/desktop/desktopIdentity.ts`) returns the product, a stable `serverId` (`desktop-server.json`), the display name (`REMED_SERVER_NAME`, default host name), the host name and the version. The server is also announced over mDNS as `_remed._tcp`.
- Closing the window hides it; the server keeps running with a tray icon (LAN address, connected workstations, start with the computer, quit). Quitting asks for confirmation when workstations are connected; SIGTERM/SIGINT stop it cleanly. Packaged builds start with the user session (once, then the tray toggle), hidden in the tray.
- Windows: on first launch the app offers to add firewall rules (TCP 3137, UDP 5353, private and domain networks) through an administrator prompt.

Other data: `data/patch.db`, `backups/`, `uploads/`, `logs/` (`server.log`, `postgres.log`, `app.log`). `REMED_USER_DATA_DIR` gives an isolated directory. Existing SQLite data is never imported silently; see `../remed_web/backend/scripts/postgresql/README.md`.

## REMED (client)

1. On launch it probes the last server (`client.json`, 2 × 1.5 s). If it answers with the same `serverId`, REMED opens directly.
2. Otherwise, or on first launch, the radar (`client-ui/connect.html`) scans every address of the local /24 networks in parallel (64 probes, 900 ms each, port 3137) and listens for mDNS. It shows each server as a card with its name, host name and IP. The scan repeats every 8 s, and a server missing for two rounds is removed.
3. The usual server is reconnected automatically when it reappears, including under a new IP, except after an explicit "Changer de serveur" (menu, `Cmd/Ctrl+Shift+K`, or `window.remedDesktop.changeServer()`).
4. "Entrer une adresse IP manuellement" accepts `IP`, `IP:port` or a host name, and also older servers without the identity route.
5. While connected, a health check runs every 4 s. After two failures a reconnection overlay appears; after 15 s it offers "Réessayer" and "Chercher un autre serveur".

Microphone on a plain-http LAN address: Chromium only allows `getUserMedia` in a secure context. The client grants the secure-context exception (`unsafely-treat-insecure-origin-as-secure`) to the known server origins only. Chromium reads it once at startup, so connecting to a new server origin relaunches the app once (about 1 s). Permissions (microphone, camera, clipboard, notifications) and the printing bridge are granted only to the connected server's origin. Other sites open in the system browser.

The last server is stored in `client.json` rather than `localStorage`, because the main process needs it before Chromium starts.

## Printing

`window.electronPrinter` (`src/shared/nativeBridge.ts`, `src/app-preload.ts`):

- `print(options)`: prints the current page silently, on `printerName` or the default printer.
- `printHtml({ printerName, html, options })`: renders a serialized document in a hidden window and prints it on the named printer. It takes the QZ Tray options the web app already stores: copies, orientation, colour, duplex, margins and page size.
- `getPrinters()`: lists the printers.

In Electron, the web app's `getQzPrinters` and `printHtmlWithQzTray` (`remed_web/frontend/src/utils/qzTray.ts`) use this bridge, so a cabinet does not need QZ Tray. Plain browsers still use QZ Tray.
