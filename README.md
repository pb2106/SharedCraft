# SharedCraft

SharedCraft lets a small friend group share a single **Minecraft Java** world where **any permitted member can host** from their own PC—no paid 24/7 server required.

> **Current Status:** **Phase 1 (Coordinator API)**, **Phase 2 (Google Drive Storage)**, and **Phase 3 (Vanilla Server Runner & Electron UI)** are complete. Phases 4–7 (playit gate/forwarder, anti-crash/takeover, web dashboard, and modded loaders) will be added phase by phase and documented here as each lands.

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

## 6. Roadmap

- [x] **Phase 1**: Monorepo layout & atomic coordinator API
- [x] **Phase 2**: Google Drive storage (admin OAuth, short-lived tokens, resumable streaming zip sync, SHA-256 verification, backups, 5-version retention)
- [x] **Phase 3**: Vanilla Minecraft server runner, Java auto-detection/download, EULA UI, start/stop sync lifecycle
- [ ] **Phase 4**: Single-use join tickets, local forwarder (`127.0.0.1:25570`), host gate (`:25565`), offline UUID whitelist, playit.gg setup
- [ ] **Phase 5**: Heartbeat fail-stop (`90s`), live checkpoints (`save-off`/`save-all flush`/`save-on`), crash recovery, host handover & takeover
- [ ] **Phase 6**: Admin dashboard, live whitelist & settings, version restore, single-player world import wizard
- [ ] **Phase 7**: Fabric, Paper & Forge support, mod/plugin sync, cross-OS CI installers (Windows, Linux, macOS Intel & Apple Silicon), log redaction & export