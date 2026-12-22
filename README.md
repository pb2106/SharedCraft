<p align="center">
  <img src="apps/web/public/icon.jpg" alt="SharedCraft Logo" width="160" style="border-radius: 50%;" />
</p>

<h1 align="center">SharedCraft</h1>

<p align="center">
  Share one <strong>Minecraft Java</strong> world with your friend group—any permitted member can host from their own PC, with zero paid 24/7 server required.
</p>

<p align="center">
  Supports <strong>Vanilla</strong>, <strong>Fabric</strong>, <strong>Paper</strong>, and <strong>Forge</strong> · Windows, Linux, and macOS (Intel &amp; Apple Silicon)
</p>

---

## Table of Contents

### Getting Started & Everyday Use
1. [Quick Start for Friends (Players)](#1-quick-start-for-friends-players)
2. [Complete Admin Setup (One-Time, ~15 mins)](#2-complete-admin-setup-one-time-15-mins)
   - [Step 1: Create a Free Upstash Redis Database](#step-1-create-a-free-upstash-redis-database)
   - [Step 2: Choose & Set Up Your World Storage (Google Drive, Cloudflare R2, or S3-Compatible)](#step-2-choose--set-up-your-world-storage-google-drive-cloudflare-r2-or-s3-compatible)
   - [Step 3: Deploy the Coordinator & Dashboard to Vercel](#step-3-deploy-the-coordinator--dashboard-to-vercel)
   - [Step 4: Sign In, Link Storage & Add Friends](#step-4-sign-in-link-storage--add-friends)
   - [Step 5: Set Up playit.gg (For Each Potential Host)](#step-5-set-up-playitgg-for-each-potential-host)
   - [Step 6: (Optional) Import an Existing Single-Player World](#step-6-optional-import-an-existing-single-player-world)
3. [How to Use SharedCraft Day-to-Day](#3-how-to-use-sharedcraft-day-to-day)
4. [Unsigned-App Warnings (Windows & macOS)](#4-unsigned-app-warnings-windows--macos)
5. [Restoring a Version or Local Backup](#5-restoring-a-version-or-local-backup)
6. [FAQ & Troubleshooting](#6-faq--troubleshooting)

### Architecture, Deployment & Developer Reference
7. [Architecture, Connection Path & Security](#7-architecture-connection-path--security)
8. [Local Development & Building Installers](#8-local-development--building-installers)
9. [Running Tests & Chaos Engineering](#9-running-tests--chaos-engineering)
10. [Coordinator REST API Reference](#10-coordinator-rest-api-reference)
11. [Completed Roadmap](#11-completed-roadmap)

---

## 1. Quick Start for Friends (Players)

If your friend group's admin has already set up SharedCraft, here is everything you need to play:

1. **Install the SharedCraft Desktop App** for your OS from your repo's **GitHub Releases / Actions** (`.exe` on Windows, `.dmg` on macOS, `.AppImage`/`.deb` on Linux).
   - *First launch warning?* See [Unsigned-App Warnings](#4-unsigned-app-warnings-windows--macos).
2. **Ask your Admin for two things:**
   - The **Coordinator URL** (e.g. `https://your-group.vercel.app`)
   - Your personal **Member Token** (`sc_...`)
3. **Configure the Desktop App:**
   - Open SharedCraft -> paste the **Coordinator URL** and your **Member Token** -> click **Save Settings**.
   - *(Only if your admin gave you permission to host)*: Follow [Step 5: Set Up playit.gg](#step-5-set-up-playitgg-for-each-potential-host) and save your `*.gl.joinmc.link` address.
4. **Accept the EULA & Join:**
   - Check **I have read and accept the Mojang Minecraft EULA** and click **Start / Join Session**.
   - If nobody is hosting yet (and you have host permission), SharedCraft automatically pulls the latest world, downloads Java & the Minecraft server jar, and starts hosting.
   - If someone is already hosting, you join as a guest automatically.
5. **Connect in Minecraft Java Edition:**
   - Open Minecraft -> **Multiplayer** -> **Add Server** -> Server Address:
     ```text
     127.0.0.1:25570
     ```
   - Make sure your offline Minecraft username matches the **exact (case-sensitive)** name your admin registered for you.

---

## 2. Complete Admin Setup (One-Time, ~15 mins)

All cloud services used by SharedCraft (**Upstash Redis**, your chosen **World Storage**, **Vercel**, and **playit.gg**) work on their **free tiers**.

### Step 1: Create a Free Upstash Redis Database
1. Sign up at [console.upstash.com](https://console.upstash.com) and click **Create Database**.
2. Open your database and scroll to the **REST API** section.
3. Copy these two values (you'll paste them into Vercel in Step 3):
   - `UPSTASH_REDIS_REST_URL`
   - `UPSTASH_REDIS_REST_TOKEN`

### Step 2: Choose & Set Up Your World Storage (Google Drive, Cloudflare R2, or S3-Compatible)
World zips are uploaded and downloaded **directly** between players' PCs and your storage provider—file bytes never pass through Vercel. Pick **one** of the three options below:

| Provider | `STORAGE_PROVIDER` | Free Tier | Setup Difficulty | Best For |
| --- | --- | --- | --- | --- |
| **Cloudflare R2** | `r2` | 10 GB storage, **0 egress fees** | Fastest (2 mins, no OAuth) | Most groups *(needs card on file for free tier)* |
| **Google Drive** *(default)* | `gdrive` | 15 GB storage | ~5 mins (one-time OAuth) | Zero credit card required |
| **S3-Compatible** (Backblaze B2, Supabase S3, MinIO, AWS S3) | `s3` | Backblaze B2: 10 GB free (no card!) | ~3 mins (bucket + API key) | Self-hosting or free S3 without a card |

#### Option A: Google Drive (`STORAGE_PROVIDER=gdrive` — default)
1. Go to [Google Cloud Console](https://console.cloud.google.com/) and create a new project (e.g. `SharedCraft`).
2. Go to **APIs & Services -> Library**, search for **Google Drive API**, and click **Enable**.
3. Go to **APIs & Services -> OAuth consent screen**:
   - Choose **External** and fill in an app name + your email.
   - For **Privacy Policy URL**, you can use your built-in SharedCraft route: `https://YOUR-PROJECT.vercel.app/privacy`.
   - Under **Scopes**, add **only**: `https://www.googleapis.com/auth/drive.file`
   - **CRITICAL:** Set **Publishing status** to **In production** (click **Publish App**). *If you leave it in "Testing", Google expires refresh tokens every 7 days!*
4. Go to **APIs & Services -> Credentials -> Create Credentials -> OAuth client ID**:
   - Application type: **Web application**
   - Under **Authorized redirect URIs**, add:
     - `https://YOUR-PROJECT.vercel.app/api/drive/oauth/callback` *(your Vercel URL from Step 3)*
     - `http://localhost:3000/api/drive/oauth/callback` *(optional, for local dev)*
5. Copy your **Client ID** (`GOOGLE_CLIENT_ID`) and **Client Secret** (`GOOGLE_CLIENT_SECRET`).

#### Option B: Cloudflare R2 (`STORAGE_PROVIDER=r2`)
1. Open [Cloudflare Dashboard](https://dash.cloudflare.com/) -> **R2 Object Storage** -> **Create bucket** (e.g. `sharedcraft-worlds`).
2. Note your **Account ID** (shown on the R2 overview page).
3. Click **Manage R2 API Tokens** -> **Create API Token**:
   - Permissions: **Object Read & Write**
   - Specify bucket: `sharedcraft-worlds`
4. Copy `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY`. *(No OAuth flow or encryption key needed!)*

#### Option C: Backblaze B2 / Supabase S3 / MinIO / AWS S3 (`STORAGE_PROVIDER=s3`)
1. Create a private bucket (e.g. `sharedcraft-worlds`) in [Backblaze B2](https://www.backblaze.com/cloud-storage), Supabase Storage (S3 protocol), AWS S3, or your own MinIO server.
2. Create an S3-compatible application key / access key scoped to that bucket.
3. Copy these 5 values:
   - `S3_ENDPOINT` (e.g. `https://s3.us-west-004.backblazeb2.com` or `https://s3.us-east-1.amazonaws.com`)
   - `S3_REGION` (e.g. `us-west-004` or `us-east-1`)
   - `S3_BUCKET` (e.g. `sharedcraft-worlds`)
   - `S3_ACCESS_KEY_ID`
   - `S3_SECRET_ACCESS_KEY`

### Step 3: Deploy the Coordinator & Dashboard to Vercel
1. Fork or push this repository to GitHub.
2. Go to [vercel.com](https://vercel.com) -> **Add New Project** -> import your SharedCraft repo.
3. **Important:** Set **Root Directory** to `apps/web` (Framework Preset **Next.js** and `pnpm` are auto-detected).
4. Generate your initial Admin token (and encryption key if using Google Drive):
   ```bash
   # 1. Your initial Admin login token:
   node -e "console.log('sc_' + require('crypto').randomBytes(32).toString('base64url'))"

   # 2. (Google Drive only) 32-byte encryption key for storing the Drive refresh token at rest:
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
5. Add these **Environment Variables** in Vercel Project Settings:

   **Always required:**
   | Variable | Value |
   | --- | --- |
   | `UPSTASH_REDIS_REST_URL` | From Step 1 |
   | `UPSTASH_REDIS_REST_TOKEN` | From Step 1 |
   | `BOOTSTRAP_ADMIN_NAME` | Your exact Minecraft username (case-sensitive) |
   | `BOOTSTRAP_ADMIN_TOKEN` | The `sc_...` admin token you generated above |
   | `STORAGE_PROVIDER` | `gdrive` *(default)*, `r2`, or `s3` |
   | `MIN_APP_VERSION` | `0.1.0` *(optional)* |

   **Plus the variables for your chosen storage option:**
   - **If `STORAGE_PROVIDER=gdrive`:** `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and *(recommended)* `DRIVE_TOKEN_ENCRYPTION_KEY`. *(The OAuth callback URL is auto-detected from your Vercel domain—`GOOGLE_REDIRECT_URI` is optional and only needed if you want to override it manually.)*
   - **If `STORAGE_PROVIDER=r2`:** `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`
   - **If `STORAGE_PROVIDER=s3`:** `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`

6. Click **Deploy**. *(Whenever you change Environment Variables in Vercel later, remember to trigger a **Redeploy** so the live server picks them up.)*

### Step 4: Sign In, Link Storage & Add Friends
1. Open your deployed Vercel URL (`https://your-project.vercel.app`) in your browser.
2. Paste your `BOOTSTRAP_ADMIN_TOKEN` (`sc_...`) and click **Sign In to Dashboard**.
   - On your very first sign-in, SharedCraft automatically creates your Admin account in Redis (storing only its SHA-256 hash). You can remove `BOOTSTRAP_ADMIN_TOKEN` from Vercel env vars afterward.
3. Check the **Storage** card on the **Overview** tab:
   - **Google Drive:** Click **Connect** and approve `drive.file` access in Google (one-time flow; refresh token is stored encrypted on the server only).
   - **Cloudflare R2 / S3-Compatible:** Shows **Connected** automatically as soon as your env vars are deployed!
4. Open the **Members** tab -> add each friend's exact (case-sensitive) Minecraft username, choose whether they can host (`Can host`), and copy their one-time `sc_...` token to send to them.
5. Open the **Whitelist & Sync** tab -> add everyone's usernames to the **Whitelist**, adjust the auto-checkpoint interval if needed, and click **Save**.
   - *(Server engine, Minecraft version, RAM, `server.properties`, and auto-detected `mods/` or `plugins/` are configured per-host in each member's SharedCraft Desktop app under **Server Setup**.)*

### Step 5: Set Up playit.gg (For Each Potential Host)
Only members with `Can host` enabled need playit.gg. **Always point your playit.gg Minecraft Java TCP tunnel to local port `25565`** (SharedCraft's Gate—**never** `25566`).

- **Windows:**
  1. Download and run the official Windows installer from [playit.gg/download](https://playit.gg/download).
  2. Open the claim link to connect the agent to your playit.gg account.
  3. Add a **Minecraft Java** TCP tunnel pointing to `127.0.0.1:25565`.
  4. Copy your assigned `*.gl.joinmc.link` address into SharedCraft Desktop -> **Save Settings**.
- **macOS (Apple Silicon & Intel):**
  1. **Official Universal `.pkg` installer** *(recommended)*: Download from [playit.gg/download](https://playit.gg/download) (`playit.app` + `playitd` LaunchAgent, or portable `playit-macos-universal.tar.gz`). Create a Minecraft Java TCP tunnel pointing to `127.0.0.1:25565`.
  2. **Official Docker option:**
     ```bash
     docker run -d --name playit --restart unless-stopped \
       -e SECRET_KEY=YOUR_PLAYIT_AGENT_SECRET \
       ghcr.io/playit-cloud/playit-agent:latest
     ```
     In your playit.gg dashboard, point the tunnel's local target to `host.docker.internal:25565`.
  3. **Manual address:** Paste any existing `*.gl.joinmc.link` or custom TCP tunnel pointing to `:25565` into SharedCraft.
- **Linux:**
  1. Install the official `.deb` / apt package / binary from [playit.gg/download](https://playit.gg/download), or run Docker with `--network host` (`ghcr.io/playit-cloud/playit-agent:latest`), targeting `127.0.0.1:25565`.
  2. Save your assigned `*.gl.joinmc.link` address in SharedCraft Desktop.

### Step 6: (Optional) Import an Existing Single-Player World
Want to move an existing single-player Minecraft world into SharedCraft as **Version 1**?
1. Open the SharedCraft Desktop app (with your Coordinator URL & Token saved).
2. In the **Import Single-Player World** card, enter the world owner's **exact (case-sensitive) Minecraft username**.
3. Click **Select World Folder & Import as v1** and pick your save folder (e.g. `.minecraft/saves/My World`).
4. SharedCraft automatically:
   - Validates `level.dat` and supports **both** classic (`<=1.21.x`: `region/`, `playerdata/`) and modern (`26.x`: `dimensions/`, `players/data/`) world layouts.
   - Backs up your original save into `backups/` (never modifying your original single-player folder).
   - Maps your single-player inventory, ender chest, position, XP, advancements, and stats to your offline-mode UUID.
   - Uploads and commits the world to Google Drive as **Version 1**.

---

## 3. How to Use SharedCraft Day-to-Day

- **Pre-Flight Readiness & Compatibility Checker:** Both the **Web Dashboard** and **Desktop App** show a live checklist telling you if anything is missing before you join—your whitelist status, required Minecraft version & client loader (`Vanilla`/`Fabric`/`Paper`/`Forge`), required mod count, cloud storage status, and local world sync status.
- **Zero-Hassle playit.gg Hosting:** After installing `playit` once, SharedCraft Desktop automatically detects, starts, and stops the `playit` agent when you host (and auto-fills your `*.gl.joinmc.link` address).
- **Background Local World Sync (Guest -> Local):** While you play as a guest on a friend's hosted server, SharedCraft automatically syncs the host's verified checkpoints to your local world folder in the background (with local backup first)—so both PCs stay up to date and host takeover is near-instant.
- **Starting / Joining:** Open SharedCraft Desktop and click **Start / Join Session**. Connect Minecraft to **`127.0.0.1:25570`**.
- **Automatic Live Checkpoints:** While hosting, SharedCraft saves a verified snapshot to cloud storage every **5 minutes** (configurable in Dashboard Settings) using `save-off` -> `save-all flush` -> copy -> `save-on` -> upload.
- **Stopping as Host — Two Choices:**
  - **Hand Over:** Stops the server, uploads the latest world, and releases the lock for handover. Any online friend with `Can host` automatically races to take over, pulls the world, and starts hosting—players just reconnect to `127.0.0.1:25570`.
  - **End Session for Everyone:** Stops, uploads, and ends the session cleanly so no friend auto-starts a new server.
- **Live Whitelist:** Admins can add/remove players in the Web Dashboard (**Settings & Whitelist**); running hosts update `whitelist.json` with offline UUIDs and reload live without restarting.
- **Crash & Network Protection:**
  - If the host's internet drops for **90 seconds**, the server stops cleanly before the 120s lock expires and keeps changes locally.
  - If Minecraft crashes, it auto-restarts from local files up to 3 times.
  - If the old host returns late after someone else took over, local unsynced changes are backed up to `backups/unsynced-conflict-...` instead of overwriting the newer world.
  - Accidental Minecraft version downgrades are blocked automatically, and version upgrades always create a local backup first.

---

## 4. Unsigned-App Warnings (Windows & macOS)

Because community builds do not include paid Apple Developer or Microsoft Authenticode code-signing certificates, your OS will show a one-time warning on first launch:
- **Windows (Microsoft Defender SmartScreen):** Click **More info** -> **Run anyway**.
- **macOS (Gatekeeper — "Apple could not verify..." or "App is damaged"):**
  - Go to **System Settings -> Privacy & Security**, scroll down, and click **Open Anyway**, **OR** run in Terminal:
    ```bash
    xattr -cr /Applications/SharedCraft.app
    ```

---

## 5. Restoring a Version or Local Backup

### Rollback from the Web Dashboard (Recommended)
1. Make sure no friend is currently hosting (navbar badge shows **UNLOCKED**).
2. Sign into the Web Dashboard as **Admin** -> open the **Versions** tab.
3. Click **Restore** -> **Confirm** on any previous version. It publishes that snapshot as a brand-new `latest + 1` version so every PC pulls it automatically next time anyone starts.

### Restoring a Local Backup Manually
Local backups are stored inside Electron's `userData` folder:
- **Windows:** `%APPDATA%\SharedCraft\data\backups\`
- **macOS:** `~/Library/Application Support/SharedCraft/data/backups/`
- **Linux:** `~/.config/SharedCraft/data/backups/`

To restore manually: ensure no session is running, replace `data/server/world` (plus `world_nether` / `world_the_end` if using Paper) with the backup contents, or re-import it as Version 1 on a fresh history.

---

## 6. FAQ & Troubleshooting

### How do I get my first Admin token?
- **On Vercel:** Generate one with `node -e "console.log('sc_' + require('crypto').randomBytes(32).toString('base64url'))"`, set `BOOTSTRAP_ADMIN_NAME` + `BOOTSTRAP_ADMIN_TOKEN` in Vercel env vars, and sign in at `/`.
- **Locally via CLI:** With `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` in `apps/web/.env.local`, run `pnpm seed:admin YourMinecraftName`.

### What if someone loses their token (or it leaks)?
Tokens are stored only as SHA-256 hashes and cannot be recovered. Sign into the Web Dashboard as Admin -> **Members** -> click **Rotate Token** (immediately invalidates the old token and shows a new one) or **Revoke**.

### Do we need paid hosting or Microsoft/Mojang accounts?
No. All players use offline accounts (`online-mode=false`), and identity is strictly enforced by SharedCraft's member tokens, single-use `30s` join tickets, case-sensitive Login Start verification, and offline-UUID `whitelist.json`.

### If my friend owns/imported the world, how do I host the same world later?
You don't need their world files or cloud storage login. As long as your admin enabled **`Can host`** for your account and you have `playit.gg` set up (targeting port `25565`):
- If your friend already stopped hosting (**UNLOCKED**), open SharedCraft Desktop and click **Start / Join Session**—SharedCraft automatically pulls the latest world version and starts hosting on your PC.
- If your friend is still hosting and clicks **Hand Over** while you're connected as a guest, your Desktop app automatically takes over hosting.

### Why can't I connect directly to the playit.gg address in Minecraft?
By design! Direct connections bypass SharedCraft's single-use `SCT1` join ticket gate and are immediately dropped. Always connect Minecraft to **`127.0.0.1:25570`** while SharedCraft Desktop is running.

### Common Errors & Fixes
- **`Cannot reach Coordinator at http://localhost:3000`**: Paste your deployed Vercel URL (`https://...vercel.app`) into **Coordinator URL** under **Connection & Tunnel** in the Desktop app and click **Save Connection Settings** (or start `pnpm dev:web` if running locally).
- **`Google Drive OAuth is not configured` even after adding env vars on Vercel**:
  1. Make sure `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are added with **Production** checked (`GOOGLE_REDIRECT_URI` is auto-detected from your Vercel domain and is optional).
  2. **Trigger a Redeploy** in Vercel (**Deployments -> `...` -> Redeploy**)—Vercel does not load new env vars into an already-live deployment.
  3. Confirm `https://YOUR-PROJECT.vercel.app/api/drive/oauth/callback` is listed under **Authorized redirect URIs** in Google Cloud Console, and use `https://YOUR-PROJECT.vercel.app/privacy` for the OAuth consent screen Privacy Policy URL.
- **Google Drive token expired after 7 days**: Switch your Google Cloud OAuth consent screen from **Testing** to **In production**, then reconnect Drive from the Dashboard.
- **`Cannot find module '@sharedcraft/shared'` when running from source**: On a fresh clone, run `pnpm --filter @sharedcraft/shared build && pnpm start:desktop` (the latest `pnpm start:desktop` script runs this automatically).
- **`Cannot import as version 1: coordinator already has version v1`**: Your world is already uploaded in cloud storage—skip Import and click **Start / Join Session** directly.
- **`Minecraft server exited before becoming ready (code=0)` (`Failed to load datapacks` / `Unknown registry key`)**: You are booting a modded world with Vanilla or the wrong Minecraft version. Open **Server Setup** in SharedCraft Desktop, select the matching engine (`Forge` / `Fabric` / `Paper`), set the exact Minecraft version, raise **Max RAM** (`4096`–`6144` MB for modpacks), and add the server `.jar` files in **Auto-Detected Mods (`mods/`)**.
- **`Minecraft server exited before becoming ready (code=1)` (`MixinApplicatorStandard.apply` / `MixinApplyError`)**:
  1. **Client-only mods in server `mods/`:** Remove client-only rendering/FPS/audio mods (such as `oculus`, `embeddium`, `iris`, `sodium`, `dynamic_fps`, `entityculling`, `immediatelyfast`, `simplytooltips`, `sound_physics_remastered`, `superior_ambience`) from the **server's** `mods/` folder in **Server Setup -> Auto-Detected Mods**. Players still keep those mods on their own Minecraft clients.
  2. **Library mod vs. Forge version mismatch (e.g. `moonlight.mixins.json:FireBlockMixin`):** Update the affected library mod (like **Moonlight Lib**) in the server's `mods/` folder to its latest release for your Minecraft version so it matches Forge's recommended build.
- **`playit` warning `local timestamp is over 10 seconds off`**: Sync your system clock (on Windows: **Settings -> Time & Language -> Date & time -> Sync now**) so `playit` authenticates without delay.
- **`HTTP 426 APP_VERSION_OUTDATED`**: Your desktop app is older than `MIN_APP_VERSION`. Download the latest installer from your repo's **GitHub Releases**.
- **Need to share logs for debugging?** Open **World & Logs** -> click **Export Logs** in the Desktop app—all tokens, tickets, and secrets are automatically redacted.

---

---

# Developer, Architecture & API Reference

## 7. Architecture, Connection Path & Security

| Component | Location | Stack | Responsibility |
| --- | --- | --- | --- |
| **Coordinator API & Dashboard** | [`apps/web`](apps/web) | Next.js 15 (App Router) + TypeScript on Vercel | Distributed host lock, version history, member auth/revocation, rate limiting, Drive OAuth token broker, admin & member web dashboard |
| **Desktop App** | [`apps/desktop`](apps/desktop) | Electron + TypeScript (Windows, Linux, macOS Intel & Apple Silicon) | Runs Vanilla/Fabric/Paper/Forge server, streams world zips directly with Google Drive, runs local forwarder (`:25570`) & host gate (`:25565`), handles checkpoints & crash recovery |
| **Shared Protocol & Schemas** | [`packages/shared`](packages/shared) | TypeScript + Zod | Shared types, request/response validation, semver check, offline UUID v3 generator, protocol constants |
| **State Store** | Upstash Redis | `@upstash/redis` + `@upstash/ratelimit` | Atomic Lua lock (`120s` TTL), monotonic epochs, version history, hashed member tokens, settings, single-use join tickets, web sessions |
| **World Storage** | Google Drive (`gdrive`), Cloudflare R2 (`r2`), or S3-Compatible (`s3`) | Direct resumable upload/download (OAuth short-lived token or AWS SigV4 presigned URLs) | World zip bytes travel directly between PCs and your bucket/Drive—never through Vercel. Supports both classic (`<=1.21.x`: `region/`, `DIM-1/`, `DIM1/`, `playerdata/`) and modern (`26.x`: `dimensions/`, `players/data/`) Minecraft world folder layouts |
| **Tunnel** | playit.gg | One agent & tunnel per host | Exposes host gate (`:25565`) without port forwarding |

### Connection Path
```text
Minecraft Client
  -> 127.0.0.1:25570 (guest desktop forwarder; local host connects straight to 127.0.0.1:25565)
  -> playit.gg tunnel address
  -> host desktop gate (:25565)
  -> Minecraft server (127.0.0.1:25566, online-mode=false, white-list=true)
```

### Core Invariants & Security Controls
1. **Single-host lock & monotonic epochs**: Redis Lua scripts guarantee at most one host holds the lock; stale epochs cannot heartbeat, commit, release, or redeem tickets.
2. **Verified linear history**: `POST /api/commit` verifies exact byte size (and checksum) directly against Google Drive / Cloudflare R2 / S3 before atomically advancing `parent == latest.version` (integer comparison only). Older files beyond 5 versions are permanently deleted only *after* a new commit succeeds.
3. **Auth & Web Hardening**: SHA-256 hashed tokens with constant-time comparison; `HttpOnly; SameSite=Lax` (`Secure` in prod) web sessions + Origin CSRF validation; `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and CSP on OAuth callbacks; sliding-window `@upstash/ratelimit` per IP and per member.
4. **Network & File Hardening**: `SCT1` single-use `30s` join tickets (long-term tokens never cross playit.gg); case-sensitive Minecraft Handshake + Login Start verification; slowloris & oversized connection dropping; zip path-traversal & symlink blocking; NBT bounds & 32 MiB GZIP zip-bomb caps; Electron `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, navigation lockdown; `0600` secret-redacted per-session logs.

---

## 8. Local Development & Building Installers

### Prerequisites
- **Node.js** `>= 22` and **pnpm** `>= 9` (`npm i -g pnpm`)
- **Docker** *(optional)*: for running the real-Redis Lua integration test locally

### Local Commands
```bash
# Install dependencies
pnpm install

# Copy env template and fill in Upstash + your chosen storage credentials (Drive, R2, or S3)
cp .env.example apps/web/.env.local

# Start the Next.js Coordinator & Dashboard locally (http://localhost:3000)
pnpm dev:web

# Seed an admin account directly into Upstash Redis
pnpm seed:admin YourMinecraftName

# Launch the Electron Desktop app locally
pnpm start:desktop

# Build and typecheck all 3 workspace packages
pnpm build && pnpm typecheck
```

### Packaging Desktop Installers & CI
- **Local build for current OS:**
  ```bash
  pnpm --filter @sharedcraft/desktop package
  ```
- **Automated Cross-OS CI (`.github/workflows/release.yml`):** Push a version tag (e.g. `git tag v0.1.0 && git push origin v0.1.0`) or trigger the workflow manually to build:
  - Windows NSIS installer (`.exe`, x64)
  - Linux `.AppImage` and `.deb` (x64)
  - macOS `.dmg` for **both** Intel (`x64`) and Apple Silicon (`arm64`)

---

## 9. Running Tests & Chaos Engineering

```bash
# Run all unit, integration, security, multi-storage, and chaos engineering tests
pnpm test

# Run the real-Redis 7 Lua atomicity + TTL expiry integration test via Docker
docker run -d --rm --name sc-redis -p 16379:6379 redis:7-alpine
TEST_REDIS_URL=redis://127.0.0.1:16379 pnpm --filter @sharedcraft/web test
docker stop sc-redis
```

**Chaos & resilience coverage includes:**
- 10-way simultaneous thundering-herd `join` storm (strictly 1 host, 9 guests)
- Split-brain stale-epoch commit/heartbeat/release rejection
- 10-way simultaneous single-use ticket replay storm (strictly 1 redemption)
- Mid-session host revocation + TTL expiry takeover
- `SIGKILL` server crash 4× (3 auto-restarts from local files + crash limit) & orphaned server PID reaping on app relaunch
- 90s network-cut fail-stop, mid-upload `503` recovery (`308`/`Range` & R2/S3 retry), mid-download cutoff (`206`), corrupted SHA-256 download protection, checkpoint `save-on` guarantee on copy failure, late-returning host conflict backup, classic (`<=1.21.x`) + modern (`26.x`) world folder round-trips, and `Windows -> Linux -> macOS -> Windows` cross-OS world transfer.

---

## 10. Coordinator REST API Reference

Desktop API endpoints require `Authorization: Bearer <TOKEN>` and `x-app-version: 0.1.0` (`>= MIN_APP_VERSION`, else HTTP `426`). Web Dashboard endpoints accept the `HttpOnly` `sharedcraft_session` cookie.

| Method & Path | Auth | Purpose |
| --- | --- | --- |
| `GET /api/health` | Public | Health check & `minAppVersion` |
| `GET /api/status` | Member | Current `lock`, `latest` version, `sessionState`, `serverTime` |
| `POST /api/join` | Member | Atomic lock acquisition (`{ address }`) or guest join |
| `POST /api/heartbeat` | Host | Renew lock TTL (`{ epoch }`) |
| `POST /api/commit` | Host | Verify cloud upload & commit new version (`{ epoch, parent, fileId, sha256, size }`) |
| `POST /api/release` | Host | Release lock (`{ epoch, reason: "handover" \| "end_session" }`) |
| `POST /api/tickets` | Member | Issue single-use 30s join ticket bound to member & active epoch |
| `POST /api/tickets/redeem` | Host | Atomically redeem join ticket (`{ ticket, epoch }`) |
| `POST /api/storage/transfer` | Member | Unified transfer broker: returns Google Drive token **or** Cloudflare R2 / S3 presigned URL (`upload` active host epoch only; `download` any member) |
| `POST /api/drive/oauth/start` | Admin | Start one-time Google Drive OAuth flow |
| `GET /api/drive/oauth/callback` | OAuth | Complete OAuth & store encrypted refresh token on server |
| `GET /api/drive/status` | Member | Check Drive connection & folder ID |
| `POST /api/drive/token` | Member | Legacy Google Drive token endpoint |
| `POST /api/dashboard/login` | Public | Exchange member/admin token for `HttpOnly` web session cookie |
| `POST /api/dashboard/logout` | Session | Destroy web session & clear cookie |
| `GET /api/dashboard/overview` | Member | Live dashboard overview (host, heartbeat, history, settings, progress, Drive) |
| `GET /api/settings` | Member | Read server type, MC version, mods, whitelist, checkpoint interval |
| `PUT /api/settings` | Admin | Update settings & live whitelist |
| `POST /api/progress` | Host | Report live pull/start/checkpoint/upload progress |
| `GET /api/members` | Admin | List members (never returns `tokenHash`) |
| `POST /api/members` | Admin | Create member & return one-time plaintext token |
| `POST /api/members/[id]/rotate` | Admin | Rotate member token immediately |
| `POST /api/members/[id]/revoke` | Admin | Revoke member access immediately |
| `POST /api/versions/restore` | Admin | Atomically restore an old version as `latest + 1` (unlocked only; `409 WORLD_LOCKED` if locked) |

### Common HTTP Error Codes
`400` Validation error · `401` Invalid/revoked token or expired ticket · `403` Admin or active host required · `409` `LOCK_LOST` / `PARENT_MISMATCH` / `WORLD_LOCKED` · `422` `UPLOAD_VERIFICATION_FAILED` · `426` `APP_VERSION_OUTDATED` · `429` `RATE_LIMITED`

---

## 11. Completed Roadmap

- [x] **Phase 1**: Monorepo layout & atomic coordinator API
- [x] **Phase 2**: Google Drive storage (admin OAuth, short-lived tokens, resumable streaming zip sync, SHA-256 verification, backups, 5-version retention)
- [x] **Phase 3**: Vanilla Minecraft server runner, Java auto-detection/download, EULA UI, start/stop sync lifecycle
- [x] **Phase 4**: Single-use join tickets, local forwarder (`127.0.0.1:25570`), host gate (`:25565`), offline UUID whitelist, playit.gg setup
- [x] **Phase 5**: Heartbeat fail-stop (`90s`), live checkpoints (`save-off`/`save-all flush`/`save-on`), crash recovery, host handover & takeover
- [x] **Phase 6**: Admin dashboard, live whitelist & settings, version restore, single-player world import wizard (classic `<=1.21.x` & modern `26.x` layouts)
- [x] **Phase 7**: Fabric, Paper (Fill v3) & Forge support, mod/plugin hash sync, downgrade guard, cross-OS CI installers, redacted log export & chaos engineering suite