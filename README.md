<p align="center">
  <img src="apps/web/public/icon.jpg" alt="SharedCraft Logo" width="160" style="border-radius: 50%;" />
</p>

<h1 align="center">SharedCraft</h1>

<p align="center">
  Share one <strong>Minecraft Java</strong> world with your friend group—any permitted member can host from their own PC, with zero paid 24/7 server required.
</p>

> **Status:** **All 7 phases complete & security-audited.** Supports Vanilla, Fabric, Paper, and Forge worlds with atomic Redis locking, Google Drive streaming sync, playit.gg gated forwarding, 90s heartbeat fail-stop, live checkpoints, crash/takeover recovery, web admin dashboard, single-player import, and cross-OS Electron CI builds.

---

## Architecture

| Component | Location | Stack | Responsibility |
| --- | --- | --- | --- |
| **Coordinator API & Dashboard** | [`apps/web`](apps/web) | Next.js 15 (App Router) + TypeScript on Vercel | Distributed host lock, version history, member auth/revocation, rate limiting, Drive OAuth token broker, admin & member web dashboard |
| **Desktop App** | [`apps/desktop`](apps/desktop) | Electron + TypeScript (Windows, Linux, macOS Intel & Apple Silicon) | Runs Vanilla/Fabric/Paper/Forge server, streams world zips directly with Google Drive, runs local forwarder (`:25570`) & host gate (`:25565`), handles checkpoints & crash recovery |
| **Shared Protocol & Schemas** | [`packages/shared`](packages/shared) | TypeScript + Zod | Shared types, request/response validation, semver check, offline UUID v3 generator, protocol constants |
| **State Store** | Upstash Redis | `@upstash/redis` + `@upstash/ratelimit` | Atomic Lua lock (`120s` TTL), monotonic epochs, version history, hashed member tokens, settings, single-use join tickets, web sessions |
| **World Storage** | Google Drive (`drive.file` scope) | Direct resumable upload/download | World zip bytes travel directly between PCs and Drive—never through Vercel |
| **Tunnel** | playit.gg | One agent & tunnel per host | Exposes host gate (`:25565`) without port forwarding |

### Connection Path
```text
Minecraft Client
  -> 127.0.0.1:25570 (guest desktop forwarder)
  -> playit.gg tunnel address
  -> host desktop gate (:25565)
  -> Minecraft server (127.0.0.1:25566, online-mode=false, white-list=true)
```

### Core Invariants & Security
1. **At most one host** holds the lock at any time; monotonic epochs reject all stale writes.
2. **Verified uploads only**: a version is committed only after Google Drive confirms exact byte size and `sha256Checksum`.
3. **Linear history**: commits succeed only if `parent == latest.version` (compared strictly by integer, never timestamp).
4. **Safe fail-stop**: a host that cannot renew its lock for `90s` stops its server cleanly before the `120s` TTL expires and keeps changes locally.
5. **Defense-in-depth**: SHA-256 hashed tokens, `HttpOnly; SameSite=Lax` web sessions + Origin CSRF validation, `SCT1` single-use `30s` join tickets (long-term tokens never cross the tunnel), case-sensitive Minecraft Login Start verification, zip path-traversal & symlink blocking, NBT bounds & 32 MiB GZIP zip-bomb caps, and per-session secret-redacted logs.

---

## Prerequisites

- **Node.js** `>= 22` and **pnpm** `>= 9` (`npm i -g pnpm`)
- **Upstash Redis** database (free tier works great): [console.upstash.com](https://console.upstash.com)
- **Google Cloud project** with Google Drive API enabled & OAuth consent screen set to **In production** (`drive.file` scope)
- **playit.gg** agent on each host PC (free tier; official Windows/Linux/macOS `.pkg` or Docker)
- **Docker** *(optional)*: for running the real-Redis Lua integration test locally

---

## 1. Local Setup

### Install dependencies
```bash
pnpm install
```

### Configure environment variables
Copy `.env.example` to `apps/web/.env.local` (never commit `.env.local`—it is gitignored):

```bash
cp .env.example apps/web/.env.local
```

Edit `apps/web/.env.local`:
```env
# Required: from your Upstash Redis dashboard (REST API section)
UPSTASH_REDIS_REST_URL="https://your-endpoint.upstash.io"
UPSTASH_REDIS_REST_TOKEN="your-rest-token"

# Optional: minimum desktop client version allowed to call API (default: 0.1.0)
MIN_APP_VERSION="0.1.0"

# Optional: auto-creates the first admin if Redis currently has 0 members
BOOTSTRAP_ADMIN_NAME="YourMinecraftName"
BOOTSTRAP_ADMIN_TOKEN="sc_your_generated_secret_token"
```

### Start the Coordinator API locally
```bash
pnpm dev:web
```
The API will be available at `http://localhost:3000`.

---

## 2. Creating & Managing Accounts (Admin & Members)

All member tokens are stored in Redis as **SHA-256 hashes only** (`sharedcraft:members` + `sharedcraft:token_index`). Plaintext tokens are shown **once** at creation time and cannot be recovered—if lost, revoke the member and create a new token.

### Option A: Auto-bootstrap the first Admin
Set `BOOTSTRAP_ADMIN_NAME` and `BOOTSTRAP_ADMIN_TOKEN` in `apps/web/.env.local` (or Vercel Environment Variables). On the first authenticated API request, if Redis has zero members, SharedCraft automatically seeds that admin account. You can remove `BOOTSTRAP_ADMIN_TOKEN` from your env vars once seeded.

### Option B: Seed an Admin via CLI
```bash
pnpm seed:admin YourMinecraftName
```
This connects to Upstash Redis using `apps/web/.env.local`, creates an admin member with a fresh random `sc_...` token, and prints the credentials once to your terminal.

---

## 3. Using Every API Endpoint (Phase 1)

Every authenticated endpoint requires:
- `Authorization: Bearer <TOKEN>`
- `x-app-version: 0.1.0` (must be `>= MIN_APP_VERSION`, otherwise HTTP `426 Upgrade Required` is returned with an update prompt)

Replace `BASE_URL` with `http://localhost:3000` (local) or `https://your-app.vercel.app` (deployed).

### Health check (public)
```bash
curl -s "$BASE_URL/api/health"
```

### Check world & lock status
```bash
curl -s "$BASE_URL/api/status" \
  -H "Authorization: Bearer <MEMBER_TOKEN>" \
  -H "x-app-version: 0.1.0"
```

### Join a session (acquire host lock or join as guest)
- If unlocked and the member has `canHost: true`, you become `host` and receive an `epoch`.
- If another host already holds the lock—or if `canHost: false`—you receive `role: "guest"` with the active host's lock info.

```bash
curl -s -X POST "$BASE_URL/api/join" \
  -H "Authorization: Bearer <MEMBER_TOKEN>" \
  -H "x-app-version: 0.1.0" \
  -H "Content-Type: application/json" \
  -d '{"address": "your-tunnel.gl.joinmc.link"}'
```

### Send heartbeat (host only, every 30s)
Refreshes the `120s` lock TTL. Returns `409 LOCK_LOST` if your epoch is stale or expired.
```bash
curl -s -X POST "$BASE_URL/api/heartbeat" \
  -H "Authorization: Bearer <HOST_TOKEN>" \
  -H "x-app-version: 0.1.0" \
  -H "Content-Type: application/json" \
  -d '{"epoch": 1}'
```

### Commit a new world version (host only)
Succeeds only if you own `epoch` **and** `parent` equals the current latest version (`0` for the very first version).
```bash
curl -s -X POST "$BASE_URL/api/commit" \
  -H "Authorization: Bearer <HOST_TOKEN>" \
  -H "x-app-version: 0.1.0" \
  -H "Content-Type: application/json" \
  -d '{
    "epoch": 1,
    "parent": 0,
    "fileId": "google-drive-file-id",
    "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "size": 1048576
  }'
```

### Release the host lock (host only)
```bash
curl -s -X POST "$BASE_URL/api/release" \
  -H "Authorization: Bearer <HOST_TOKEN>" \
  -H "x-app-version: 0.1.0" \
  -H "Content-Type: application/json" \
  -d '{"epoch": 1}'
```

### Admin: Create a new member
Returns the member record and a one-time plaintext token to give to your friend.
```bash
curl -s -X POST "$BASE_URL/api/members" \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "x-app-version: 0.1.0" \
  -H "Content-Type: application/json" \
  -d '{"minecraftName": "FriendMC", "role": "member", "canHost": true}'
```

### Admin: List all members
Returns all members (`tokenHash` is never exposed).
```bash
curl -s "$BASE_URL/api/members" \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "x-app-version: 0.1.0"
```

### Admin: Revoke a member's token
Immediately invalidates their token (`401` on all future requests).
```bash
curl -s -X POST "$BASE_URL/api/members/<MEMBER_ID>/revoke" \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "x-app-version: 0.1.0"
```

### Common HTTP Error Codes
| Status | Code | Meaning |
| --- | --- | --- |
| `400` | `VALIDATION_ERROR` / `INVALID_JSON` | Request body failed Zod validation |
| `401` | `UNAUTHORIZED` | Missing, invalid, or revoked Bearer token |
| `403` | `FORBIDDEN` | Admin role required for this endpoint |
| `409` | `LOCK_LOST` | Lock expired, stolen, or wrong epoch |
| `409` | `PARENT_MISMATCH` | Commit `parent` does not match latest version |
| `426` | `APP_VERSION_OUTDATED` | `x-app-version` missing or below `MIN_APP_VERSION`—update your app |
| `429` | `RATE_LIMITED` | Sliding-window rate limit exceeded (see `Retry-After` header) |

---

## 4. Deploying the API to Vercel

1. Push this repository to GitHub/GitLab/Bitbucket.
2. Import the repository in [vercel.com](https://vercel.com):
   - Set **Root Directory** to `apps/web`.
   - Framework Preset: **Next.js** (auto-detected).
   - Install Command: `pnpm install` (auto-detected via `pnpm-lock.yaml`).
3. Add Environment Variables in Vercel Project Settings:
   - `UPSTASH_REDIS_REST_URL`
   - `UPSTASH_REDIS_REST_TOKEN`
   - `MIN_APP_VERSION` (`0.1.0`)
   - *(One-time, if not already seeded)* `BOOTSTRAP_ADMIN_NAME` and `BOOTSTRAP_ADMIN_TOKEN`
4. Deploy! Verify with:
   ```bash
   curl -s https://your-project.vercel.app/api/health
   ```

---

## 5. Running Tests, Typecheck & Build

```bash
# Build all workspace packages (shared, desktop, web)
pnpm build

# Typecheck all workspace packages
pnpm typecheck

# Run all unit tests (Vitest)
pnpm test
```

### Run the real-Redis Lua atomicity test (via Docker)
This executes the exact Lua scripts in [`apps/web/src/lib/lua.ts`](apps/web/src/lib/lua.ts) against a real Redis 7 engine, testing concurrent joins, stale epoch rejection, parent-version enforcement, and real `PX` TTL expiration:

```bash
docker run -d --rm --name sc-redis -p 16379:6379 redis:7-alpine
TEST_REDIS_URL=redis://127.0.0.1:16379 pnpm --filter @sharedcraft/web test
docker stop sc-redis
```

---

### Phase 2: Google Drive Storage Endpoints

#### 1. Admin: Start one-time Google Drive OAuth
Returns an `authUrl` to open in your browser. The refresh token is stored **only on the server** (encrypted with AES-256-GCM when `DRIVE_TOKEN_ENCRYPTION_KEY` is set) and is never sent to desktop clients.
```bash
curl -s -X POST "$BASE_URL/api/drive/oauth/start" \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "x-app-version: 0.1.0"
```
Open the returned `authUrl` in your browser and approve `drive.file` access. Google redirects to `/api/drive/oauth/callback`, which validates the single-use `state`, saves the refresh token, and creates the `SharedCraft Worlds` folder in Drive.

#### 2. Check Drive connection status
```bash
curl -s "$BASE_URL/api/drive/status" \
  -H "Authorization: Bearer <MEMBER_TOKEN>" \
  -H "x-app-version: 0.1.0"
```

#### 3. Request a short-lived Drive access token
- `"purpose": "download"` — available to any authenticated member.
- `"purpose": "upload"` — requires `"epoch"` and is granted **only** to the active host holding the lock.
```bash
# Download token (any member)
curl -s -X POST "$BASE_URL/api/drive/token" \
  -H "Authorization: Bearer <MEMBER_TOKEN>" \
  -H "x-app-version: 0.1.0" \
  -H "Content-Type: application/json" \
  -d '{"purpose": "download"}'

# Upload token (active host only)
curl -s -X POST "$BASE_URL/api/drive/token" \
  -H "Authorization: Bearer <HOST_TOKEN>" \
  -H "x-app-version: 0.1.0" \
  -H "Content-Type: application/json" \
  -d '{"purpose": "upload", "epoch": 1}'
```

#### Google Cloud OAuth Setup (One-time, Admin)
1. Go to [Google Cloud Console](https://console.cloud.google.com/) and create a project.
2. Enable the **Google Drive API**.
3. Configure the **OAuth consent screen**:
   - Add scope `https://www.googleapis.com/auth/drive.file` only.
   - Set **Publishing status** to **In production** (critical! Apps left in "Testing" expire refresh tokens after 7 days).
4. Create an **OAuth 2.0 Client ID** (Application type: **Web application**).
   - Add Authorized redirect URIs:
     - `http://localhost:3000/api/drive/oauth/callback` (local dev)
     - `https://your-project.vercel.app/api/drive/oauth/callback` (production)
5. Add `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, and a 32-byte `DRIVE_TOKEN_ENCRYPTION_KEY` (generate via `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`) to `apps/web/.env.local` and Vercel env vars.

---

### Phase 3: Desktop App & Vanilla Server Runner

#### Running the Desktop App locally
```bash
pnpm start:desktop
```

#### First-time setup in the Desktop UI (per member)
1. Enter your **Coordinator URL** (e.g. `https://your-project.vercel.app` or `http://localhost:3000`).
2. Paste your **Member Token** (`sc_...`) and click **Save Settings** (stored locally with `0600` permissions in Electron's `userData/config.json`, never logged or bundled).
3. Enter your **playit.gg address** (hosts only; automated setup steps arrive in Phase 4) and desired **Minecraft Version** (e.g. `1.21.4`).
4. Read and check **I have read and accept the Mojang Minecraft EULA (`aka.ms/MinecraftEULA`)**. The **Start Session** button stays disabled until you explicitly accept the EULA.

#### What happens automatically when you click Start / Stop
- **Start Session**:
  1. Calls `POST /api/join`. If someone else is already hosting (or `canHost=false`), you join as a **guest**.
  2. If you win the host lock: pulls the latest world zip from Google Drive to a temp folder, verifies SHA-256, backs up your old local world into `backups/`, and swaps all world folders (`world/`, `DIM-1`, `DIM1`, `playerdata/`, plus `world_nether`/`world_the_end` if present).
  3. Resolves the Vanilla `server.jar` from Mojang's official `version_manifest_v2.json` and verifies its SHA-1 hash.
  4. Detects a compatible local Java installation, or automatically downloads & SHA-256-verifies the exact **Adoptium Temurin JRE** required by that Minecraft version for your OS & CPU (`windows/linux/mac`, `x64/arm64`).
  5. Writes `eula.txt` and enforces `server.properties` invariants (`server-ip=127.0.0.1`, `server-port=25566`, `online-mode=false`, `white-list=true`, `enforce-whitelist=true`).
  6. Launches the server, streams logs to the UI, and waits for `Done (...)! For help, type "help"`.
- **Stop & Sync**:
  1. Sends `stop` via stdin and waits for clean process exit.
  2. Streams all world folders into a zip (excluding `session.lock` at every nesting depth).
  3. Requests a short-lived upload token bound to your active lock epoch, performs a resumable upload to Google Drive, commits the new version (`POST /api/commit`), and releases the host lock (`POST /api/release`).

---

### Phase 4: Gate, Forwarder, Tickets & playit.gg Setup

#### How players connect (Host & Guests)
1. Click **Start / Join Session** in the SharedCraft Desktop app.
2. Open Minecraft Java Edition -> **Multiplayer** -> **Add Server** -> Server Address: **`127.0.0.1:25570`**.
3. For every connection to `127.0.0.1:25570`, the local forwarder requests a fresh **single-use 30-second join ticket** (`POST /api/tickets`) bound to your member identity and the active lock epoch, prepends the `SCT1` ticket preamble, and connects to:
   - `127.0.0.1:25565` directly if you are the host, or
   - the active host's playit.gg address if you are a guest.
4. The host's Gate (`:25565`) redeems the ticket atomically (`POST /api/tickets/redeem`), parses the Minecraft Handshake & Login Start packets, verifies the **case-sensitive username** matches your member account, strips the `SCT1` preamble, and forwards clean Minecraft traffic to `127.0.0.1:25566`.
5. Direct connections to the playit.gg address (missing `SCT1` ticket), wrong usernames/casing, slow connections, and oversized handshakes are immediately dropped. Long-term member tokens **never** cross the tunnel.

#### Manual playit.gg Setup (Required once per potential host)
Point your playit.gg Minecraft Java TCP tunnel to **local port `25565`** (SharedCraft's Gate—**never** `25566`). The Desktop UI also displays these steps automatically for your OS:

- **macOS (Apple Silicon & Intel)**:
  1. **Official macOS Universal `.pkg` installer** *(recommended)*: Download from [playit.gg/download](https://playit.gg/download) to install `playit.app` + `playitd` background LaunchAgent (or use the portable `playit-macos-universal.tar.gz`). Create a Minecraft Java TCP tunnel pointing to `127.0.0.1:25565`.
  2. **Official Docker container**:
     ```bash
     docker run -d --name playit --restart unless-stopped \
       -e SECRET_KEY=YOUR_PLAYIT_AGENT_SECRET \
       ghcr.io/playit-cloud/playit-agent:latest
     ```
     Point the tunnel's local target in your playit.gg dashboard to `host.docker.internal:25565`.
  3. **Manual address**: Paste any existing `*.gl.joinmc.link` (or custom TCP tunnel) forwarding to `:25565` into SharedCraft and click **Save Settings**.
- **Windows**: Download the official Windows installer/binary from [playit.gg/download](https://playit.gg/download), claim the agent, add a Minecraft Java TCP tunnel to `127.0.0.1:25565`, and save the assigned address in SharedCraft.
- **Linux**: Install the official `.deb` / apt package / binary from [playit.gg/download](https://playit.gg/download), or run Docker with `--network host` (`ghcr.io/playit-cloud/playit-agent:latest`), pointing to `127.0.0.1:25565`.

#### New API Endpoints (Phase 4)
- `POST /api/tickets` — Authenticated member requests a single-use 30s join ticket for the active lock epoch.
- `POST /api/tickets/redeem` — Active host gate atomically redeems `{ "ticket": "tkt_...", "epoch": 1 }`.

---

### Phase 5: Heartbeat, Checkpoints, Anti-Crash & Host Takeover

#### Automatic resilience built into the Desktop App
- **90-second heartbeat fail-stop**: While hosting, the main process renews the lock every `30s`. If renewal fails for `90s` (30s before the `120s` lock TTL expires) or the API returns `409 LOCK_LOST`, the app stops the Minecraft server cleanly and keeps all world changes locally (`unsyncedChanges: true`) so nothing is lost.
- **Live checkpoints** (every `5 min` by default): Sends `save-off` -> `save-all flush` -> waits for `Saved the game` -> copies world folders -> **always** sends `save-on` (even if copy fails) -> zips & uploads the copy outside the paused window.
- **Crash recovery**:
  - **Server crash**: Automatically restarts from local files up to **3 attempts**; if it still crashes, preserves local files without overwriting.
  - **App crash**: Persists `local-state.json` (`baseVersion`, `unsyncedChanges`, `activePid`). On relaunch, automatically detects and stops any orphaned Minecraft server process.
  - **Old host returning late**: On next start, unsynced local changes are uploaded **only** if `localBaseVersion === remoteLatestVersion`. If another friend already took over and committed a newer version, your local unsynced changes are safely copied into `backups/unsynced-conflict-...` before pulling the newer world.
- **Two Stop Choices**:
  - **Hand Over**: Stops the server, uploads & commits the latest world, and releases with `reason: "handover"`. Any online friend with `canHost: true` automatically races to acquire the lock, pulls the world, and starts hosting; players simply reconnect to `127.0.0.1:25570`.
  - **End Session for Everyone**: Stops, uploads, commits, and releases with `reason: "end_session"`. Friends' apps do not auto-takeover and disconnect cleanly.
- **Sleep & Shutdown Protection**: Uses Electron `powerSaveBlocker` (`prevent-app-suspension`) while hosting, and intercepts window close / OS `SIGTERM` / `SIGINT` to save, upload, commit, and hand over cleanly before exiting.

---

### Phase 6: Web Dashboard, Live Whitelist, Rollback & Import Wizard

#### Using the Web Dashboard (`/`)
1. Open your Coordinator URL (`http://localhost:3000` locally or `https://your-project.vercel.app` on Vercel).
2. Sign in with your **Admin** or **Member** token (`sc_...`). The server issues an `HttpOnly; SameSite=Lax` session cookie (`Secure` in production) stored by hash in Redis.
3. **Members (`role: "member"`)** see a **read-only** live view: active host, playit address, epoch, last heartbeat, latest checkpoint/version, host progress, and version history. All mutation endpoints return `403 Forbidden`.
4. **Admins (`role: "admin"`)** can additionally:
   - **Connect Google Drive** in one click from the status card.
   - **Manage Members & Tokens**: add members, copy one-time tokens, **Rotate Token** (immediately invalidates old token), or **Revoke**.
   - **Edit Settings & Live Whitelist**: update MC version, server type, checkpoint interval, and whitelist usernames. Running hosts write `whitelist.json` with offline UUIDs and send `whitelist reload` live via stdin.
   - **Restore an Old Version**: when no host holds the lock (unlocked), click **Restore as new** on any previous version. Atomically publishes it as `latest + 1` so every PC pulls the restored world automatically on next start.

#### Importing an Existing Single-Player World (Desktop App)
1. In the SharedCraft Desktop app, enter the **world owner's exact Minecraft username** (case-sensitive) in the **Import Single-Player World** card.
2. Click **Select World Folder & Import as v1** and choose your single-player save folder (the directory containing `level.dat` and `region/`).
3. SharedCraft automatically:
   - Validates `level.dat` (GZIP NBT) and `region/` and checks the world's MC version & dimensions.
   - Backs up your original single-player folder into `backups/` (never mutating your original save).
   - Extracts `Data.Player` from `level.dat` and writes it losslessly to `playerdata/<offlinePlayerUuid(ownerName)>.dat` (preserving inventory, ender chest, position, dimension, XP, and attributes), plus copies single-player `advancements/` and `stats/`.
   - Uploads and commits the world to Google Drive as **version 1** (only allowed when no versions exist yet).

#### New API Endpoints (Phase 6)
- `POST /api/dashboard/login` & `POST /api/dashboard/logout` — Secure HttpOnly cookie session login/logout.
- `GET /api/dashboard/overview` — Live status, history, settings, progress, Drive state.
- `GET /api/settings` & `PUT /api/settings` — Read settings (all) / update settings & whitelist (admin only).
- `POST /api/progress` — Active host reports live stage & percentage.
- `POST /api/members/[id]/rotate` — Admin rotates a member's token immediately.
- `POST /api/versions/restore` — Admin atomically restores an old version as `latest + 1` (only when unlocked; returns `409 WORLD_LOCKED` if locked).

---

### Phase 7: Fabric, Paper, Forge, Mod Sync, Redacted Logs & Cross-OS Releases

#### Supported Server Loaders
Switch between loaders from the Web Dashboard (**Settings -> Server Type**):
- **Vanilla**: Mojang `version_manifest_v2.json` with SHA-1 verification.
- **Fabric**: Fabric Meta API v2 (`meta.fabricmc.net/v2`) direct server launcher jar.
- **Paper**: PaperMC Fill API v3 (`fill.papermc.io/v3`) with custom `User-Agent` and SHA-256 verification (automatically syncs `world`, `world_nether`, and `world_the_end`).
- **Forge**: `promotions_slim.json` + Maven installer `.sha1` verification + headless `--installServer` (launched via `@libraries/.../unix_args.txt` or `win_args.txt`, safe for paths with spaces).

#### Mod / Plugin Sync & Version Safety
- **Mod & Plugin Hash Sync**: Mods (`Fabric`/`Forge` -> `mods/`) and plugins (`Paper` -> `plugins/`) listed in Dashboard Settings are downloaded, verified by SHA-256, and stale `.jar` files are removed automatically.
- **Downgrade Protection & Pre-Upgrade Backup**: Opening a world with an older Minecraft version than `level.dat` is blocked (`WORLD_DOWNGRADE_BLOCKED`). Upgrading to a newer Minecraft version automatically creates a full local backup in `backups/pre-upgrade-...` first.
- **Per-Session Redacted Logs**: Every session writes to `data/logs/desktop-<timestamp>.log` (`0600` permissions) with all SharedCraft tokens, join tickets, Google OAuth tokens, and Bearer headers automatically scrubbed. Click **Export Logs** in the Desktop UI to share logs safely for debugging.

---

## 6. Quick Setup Guide for Friends (Non-Admin Players)

1. Download the SharedCraft installer for your OS from **GitHub Releases / Actions** (see unsigned-app warnings below).
2. Ask your group admin for:
   - The **Coordinator URL** (e.g. `https://your-project.vercel.app`)
   - Your personal **Member Token** (`sc_...`)
3. Open SharedCraft Desktop -> paste the **Coordinator URL** and **Member Token** -> click **Save Settings**.
4. *(Only if your admin gave you `canHost: true`)*: Follow the built-in **playit.gg Host Tunnel Setup** card inside the app, point your playit tunnel to **`127.0.0.1:25565`**, and save your `*.gl.joinmc.link` address.
5. Check the **Mojang EULA** checkbox and click **Start / Join Session**.
6. Open Minecraft Java Edition -> **Multiplayer** -> **Add Server** -> **`127.0.0.1:25570`**. Make sure your offline Minecraft username matches the exact (case-sensitive) name your admin registered!

---

## 7. Building Installers & Unsigned-App Warnings

### Automated CI Builds (GitHub Actions)
Push a tag like `v0.1.0` (or trigger **Build & Release Desktop Installers** manually in GitHub Actions) to build:
- **Windows**: NSIS installer (`.exe`, x64)
- **Linux**: `.AppImage` and `.deb` (x64)
- **macOS**: `.dmg` for **both** Intel (`x64`) and Apple Silicon (`arm64`)

Or package locally for your current OS:
```bash
pnpm --filter @sharedcraft/desktop package
```

### Unsigned-App Warnings (Expected for Community Builds)
Because SharedCraft does not ship with paid Apple Developer or Microsoft Authenticode code-signing certificates by default, Windows and macOS will show a warning on first launch:
- **Windows (Microsoft Defender SmartScreen)**:
  - Click **More info** -> **Run anyway**.
- **macOS (Gatekeeper — "Apple could not verify..." or "App is damaged")**:
  - Open **System Settings -> Privacy & Security**, scroll down, and click **Open Anyway**, **OR** remove the quarantine attribute in Terminal:
    ```bash
    xattr -cr /Applications/SharedCraft.app
    ```

---

## 8. Troubleshooting & Restoring a Backup

### Restoring a Previous Version (Web Dashboard)
1. Ensure no friend is currently hosting (status shows **Unlocked**).
2. Sign into the Web Dashboard as **Admin**.
3. Under **Version History**, click **Restore as new** on the version you want. It publishes as `latest + 1` so every PC pulls it automatically next time anyone starts.

### Restoring a Local Backup Manually (e.g. after a late-return conflict or pre-upgrade backup)
Local backups are stored inside Electron's user data folder:
- **Linux**: `~/.config/SharedCraft/data/backups/`
- **macOS**: `~/Library/Application Support/SharedCraft/data/backups/`
- **Windows**: `%APPDATA%\SharedCraft\data\backups\`

To restore a local backup folder:
1. Ensure no session is running.
2. Replace `data/server/world` (and `world_nether`/`world_the_end` if Paper) with the contents of your chosen backup folder.
3. Or use the Desktop **Import Single-Player World** wizard if initializing a fresh coordinator history.

### Common Issues
- **`HTTP 426 APP_VERSION_OUTDATED`**: Your desktop app is older than `MIN_APP_VERSION`. Download the latest installer from your admin.
- **Can't connect to `127.0.0.1:25570`**: Check that SharedCraft Desktop shows an active session and that your Minecraft username matches your registered member name **exactly (case-sensitive)**.
- **Direct connection to playit.gg address fails**: That's by design! Direct connections bypass the single-use ticket gate and are immediately dropped. Always connect via `127.0.0.1:25570`.
- **Google Drive token expired after 7 days**: In Google Cloud Console, switch your OAuth consent screen Publishing status from **Testing** to **In production**, then re-run `POST /api/drive/oauth/start`.
- **Need to share logs**: Click **Export Logs** in the Desktop app—all secrets and tokens are automatically redacted.

---

## 9. Frequently Asked Questions (FAQ)

### How do I get my first Admin token?
You have two options (tokens are never committed to the repo):
1. **CLI seeder (easiest locally)**: Add `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` to `apps/web/.env.local`, then run:
   ```bash
   pnpm seed:admin YourMinecraftName
   ```
   It creates your Admin account in Redis and prints your one-time `sc_...` token in the terminal.
2. **Environment variable bootstrap (great for Vercel)**: Generate a random token:
   ```bash
   node -e "console.log('sc_' + require('crypto').randomBytes(32).toString('base64url'))"
   ```
   Add `BOOTSTRAP_ADMIN_NAME="YourMinecraftName"` and `BOOTSTRAP_ADMIN_TOKEN="sc_..."` to `apps/web/.env.local` or Vercel Environment Variables. Sign in at `/` with that token—if Redis has 0 members, SharedCraft creates your Admin account automatically (storing only its SHA-256 hash). Remove `BOOTSTRAP_ADMIN_TOKEN` afterward.

### How do my friends get their tokens?
Sign into the Web Dashboard (`/`) as Admin -> under **Members & Tokens (Admin)**, enter your friend's exact (case-sensitive) Minecraft username, choose `member` and whether they can host (`Can host`), and click **Add Member**. Copy the one-time `sc_...` token from the banner and send it to them privately.

### What if someone loses their token (or it gets leaked)?
Plaintext tokens are never stored and cannot be recovered. Sign into the Web Dashboard as Admin and click **Rotate Token** next to that member—this immediately invalidates the old token and gives you a brand-new `sc_...` token. To permanently remove someone, click **Revoke**.

### Do we need paid hosting or Microsoft/Mojang online accounts?
No. All players use offline accounts (`online-mode=false`), and player identity is enforced by SharedCraft's per-member token, single-use `30s` join tickets, case-sensitive Login Start verification, and offline-UUID `whitelist.json`. Upstash Redis, Vercel, Google Drive (`drive.file`), and playit.gg all work on their free tiers.

### Why can't I join by typing the playit.gg address directly into Minecraft?
Direct connections to the playit.gg address do not include SharedCraft's single-use `SCT1` join ticket preamble, so the host's Gate (`:25565`) drops them immediately. Always connect Minecraft to **`127.0.0.1:25570`** while the SharedCraft Desktop app is running.

### What happens if the host's PC crashes or internet cuts out?
- **Network cut**: If the host cannot renew its lock for `90s`, the app stops the Minecraft server cleanly before the `120s` lock expires and keeps all world changes locally.
- **Server crash**: Automatically restarts from local files up to 3 times.
- **App crash**: On relaunch, any orphaned Minecraft server process is found and stopped cleanly.
- **Takeover & late return**: Once the lock expires or is handed over, another friend with `canHost: true` automatically takes over from the latest 5-minute checkpoint. If the old host returns late with unsynced local changes, SharedCraft backs them up to `data/backups/unsynced-conflict-...` instead of overwriting the newer world.

### Can we use Fabric, Paper, or Forge mods/plugins—or upgrade Minecraft versions?
Yes! Admins can switch **Server Type** (`vanilla`, `fabric`, `paper`, `forge`), change **MC Version**, and manage mods/plugins with SHA-256 hashes from the Web Dashboard. SharedCraft automatically blocks accidental world downgrades and creates a full local backup before any version upgrade.

### Where are local backups and session logs stored?
Inside Electron's `userData/data/` folder (`~/.config/SharedCraft/data/` on Linux, `~/Library/Application Support/SharedCraft/data/` on macOS, `%APPDATA%\SharedCraft\data\` on Windows) under `backups/` and `logs/`. You can also click **Export Logs** in the Desktop app to save a secret-redacted session log anywhere.

---

## 10. Roadmap

- [x] **Phase 1**: Monorepo layout & atomic coordinator API
- [x] **Phase 2**: Google Drive storage (admin OAuth, short-lived tokens, resumable streaming zip sync, SHA-256 verification, backups, 5-version retention)
- [x] **Phase 3**: Vanilla Minecraft server runner, Java auto-detection/download, EULA UI, start/stop sync lifecycle
- [x] **Phase 4**: Single-use join tickets, local forwarder (`127.0.0.1:25570`), host gate (`:25565`), offline UUID whitelist, playit.gg setup
- [x] **Phase 5**: Heartbeat fail-stop (`90s`), live checkpoints (`save-off`/`save-all flush`/`save-on`), crash recovery, host handover & takeover
- [x] **Phase 6**: Admin dashboard, live whitelist & settings, version restore, single-player world import wizard
- [x] **Phase 7**: Fabric, Paper & Forge support, mod/plugin sync, cross-OS CI installers (Windows, Linux, macOS Intel & Apple Silicon), log redaction & export