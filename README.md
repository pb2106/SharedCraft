# SharedCraft

SharedCraft lets a small friend group share a single **Minecraft Java** world where **any permitted member can host** from their own PC—no paid 24/7 server required.

> **Current Status:** **Phases 1–6** are complete (Coordinator API, Google Drive Storage, Vanilla Server Runner, Gate/Forwarder/playit, Heartbeat/Anti-Crash/Takeover, and Web Dashboard/Import/Rollback). **Phase 7** (Fabric, Paper, Forge, mod sync, CI installers, and log redaction/export) is next.

---

## Architecture

| Component | Location | Stack | Responsibility |
| --- | --- | --- | --- |
| **Coordinator API & Dashboard** | [`apps/web`](apps/web) | Next.js 15 (App Router) + TypeScript on Vercel | Distributed host lock, version history, member auth/revocation, rate limiting, OAuth token broker (Phase 2), admin dashboard (Phase 6) |
| **Desktop App** | [`apps/desktop`](apps/desktop) | Electron + TypeScript (Windows, Linux, macOS) | Runs the MC server, zips/syncs worlds directly with Google Drive, runs local forwarder & gate (Phases 2–5) |
| **Shared Protocol & Schemas** | [`packages/shared`](packages/shared) | TypeScript + Zod | Shared types, request/response validation, semver check, protocol constants |
| **State Store** | Upstash Redis | `@upstash/redis` + `@upstash/ratelimit` | Atomic Lua lock (`120s` TTL), monotonic epochs, version history, hashed member tokens, settings |
| **World Storage** *(Phase 2)* | Google Drive (`drive.file` scope) | Direct resumable upload/download | World zip bytes travel directly between PCs and Drive—never through Vercel |
| **Tunnel** *(Phase 4)* | playit.gg | One agent & tunnel per host | Exposes host gate (`:25565`) without port forwarding |

### Connection Path *(Phase 4)*
```text
Minecraft Client
  -> 127.0.0.1:25570 (guest desktop forwarder)
  -> playit.gg tunnel address
  -> host desktop gate (:25565)
  -> Minecraft server (127.0.0.1:25566, online-mode=false, white-list=true)
```

### Core Invariants
1. **At most one host** holds the lock at any time.
2. **Monotonic epochs**: every lock acquisition increments an integer epoch; stale epochs can never heartbeat, commit, or release.
3. **Verified uploads only**: a version is committed only after upload verification (checksum + size).
4. **Linear history**: a commit succeeds only if `parent == latest.version` (compared strictly by integer, never timestamp).
5. **Safe expiry**: a host that cannot renew its lock stops its server before the `120s` TTL expires (`90s` cutoff in Phase 5).

---

## Prerequisites

- **Node.js** `>= 22`
- **pnpm** `>= 9` (`npm i -g pnpm`)
- **Upstash Redis** database (free tier works great): [console.upstash.com](https://console.upstash.com)
- **Docker** *(optional)*: only needed if you want to run the real-Redis Lua integration test locally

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

## 6. Roadmap

- [x] **Phase 1**: Monorepo layout & atomic coordinator API
- [x] **Phase 2**: Google Drive storage (admin OAuth, short-lived tokens, resumable streaming zip sync, SHA-256 verification, backups, 5-version retention)
- [x] **Phase 3**: Vanilla Minecraft server runner, Java auto-detection/download, EULA UI, start/stop sync lifecycle
- [x] **Phase 4**: Single-use join tickets, local forwarder (`127.0.0.1:25570`), host gate (`:25565`), offline UUID whitelist, playit.gg setup
- [x] **Phase 5**: Heartbeat fail-stop (`90s`), live checkpoints (`save-off`/`save-all flush`/`save-on`), crash recovery, host handover & takeover
- [x] **Phase 6**: Admin dashboard, live whitelist & settings, version restore, single-player world import wizard
- [ ] **Phase 7**: Fabric, Paper & Forge support, mod/plugin sync, cross-OS CI installers (Windows, Linux, macOS Intel & Apple Silicon), log redaction & export