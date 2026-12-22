import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, powerSaveBlocker, shell } from "electron";
import {
  APP_VERSION_HEADER,
  DEFAULT_FORWARDER_PORT,
  DEFAULT_GATE_PORT,
  MIN_APP_VERSION,
  type DashboardOverviewResponse,
  type ReleaseReason,
  type ServerType,
} from "@sharedcraft/shared";
import { LocalForwarderServer } from "../network/forwarder.js";
import { HostGateServer } from "../network/gate.js";
import { getPlayitSetupGuide } from "../network/playit.js";
import { PlayitProcessManager } from "../network/playit-runner.js";
import { TakeoverWatcher } from "../network/takeover.js";
import { LocalStateStore, reapOrphanedServer } from "../server/local-state.js";
import { getServerAdapter } from "../server/loaders.js";
import { getModsTargetFolderName, scanLocalModsAndPlugins } from "../server/mods-sync.js";
import { createHttpCoordinatorClient, HostSessionManager } from "../server/session.js";
import { redactSecrets, SessionLogger } from "../server/session-logger.js";
import { importSinglePlayerWorld } from "../storage/import-world.js";
import { GuestWorldMirrorSyncer } from "../storage/mirror-sync.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const VALID_SERVER_TYPES = new Set<ServerType>(["vanilla", "fabric", "paper", "forge"]);
const LOCKED_SERVER_PROPS = new Set([
  "server-ip",
  "server-port",
  "online-mode",
  "white-list",
  "enforce-whitelist",
]);

export const DEFAULT_SERVER_PROPERTIES: Record<string, string> = {
  motd: "SharedCraft World",
  difficulty: "normal",
  gamemode: "survival",
  "max-players": "10",
  "view-distance": "10",
  "simulation-distance": "10",
  "spawn-protection": "0",
  pvp: "true",
  hardcore: "false",
  "allow-nether": "true",
  "allow-flight": "false",
  "enable-command-block": "false",
  "force-gamemode": "false",
  "spawn-monsters": "true",
  "spawn-animals": "true",
  "spawn-npcs": "true",
  "generate-structures": "true",
};

interface DesktopUserConfig {
  coordinatorUrl: string;
  memberToken: string;
  hostAddress: string;
  serverType: ServerType;
  mcVersion: string;
  loaderVersion: string;
  memoryMinMb: number;
  memoryMaxMb: number;
  maxCrashRestarts: number;
  serverProperties: Record<string, string>;
  canHost: boolean;
  autoStartPlayit: boolean;
  backgroundMirrorSync: boolean;
  eulaAccepted: boolean;
  eulaAcceptedAt?: string;
}

const DEFAULT_CONFIG: DesktopUserConfig = {
  coordinatorUrl: "http://localhost:3000",
  memberToken: "",
  hostAddress: "",
  serverType: "vanilla",
  mcVersion: "1.21.4",
  loaderVersion: "",
  memoryMinMb: 1024,
  memoryMaxMb: 2048,
  maxCrashRestarts: 3,
  serverProperties: { ...DEFAULT_SERVER_PROPERTIES },
  canHost: true,
  autoStartPlayit: true,
  backgroundMirrorSync: true,
  eulaAccepted: false,
};

let mainWindow: BrowserWindow | null = null;
let activeSession: HostSessionManager | null = null;
let activeGate: HostGateServer | null = null;
let activeForwarder: LocalForwarderServer | null = null;
let activeTakeoverWatcher: TakeoverWatcher | null = null;
let activeMirrorSyncer: GuestWorldMirrorSyncer | null = null;
let sleepBlockerId: number | null = null;
let shuttingDown = false;
let sessionLogger: SessionLogger | null = null;

function getDataRoot(): string {
  return path.join(app.getPath("userData"), "data");
}

function getSessionLogger(): SessionLogger {
  if (!sessionLogger) {
    sessionLogger = new SessionLogger(path.join(getDataRoot(), "logs"), "desktop");
  }
  return sessionLogger;
}

function getConfigPath(): string {
  return path.join(app.getPath("userData"), "config.json");
}

function getStateStore(): LocalStateStore {
  return new LocalStateStore(path.join(getDataRoot(), "local-state.json"));
}

async function loadConfig(): Promise<DesktopUserConfig> {
  const cfgPath = getConfigPath();
  if (!fs.existsSync(cfgPath)) {
    return { ...DEFAULT_CONFIG, serverProperties: { ...DEFAULT_SERVER_PROPERTIES } };
  }
  try {
    const raw = await fsp.readFile(cfgPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<DesktopUserConfig>;
    return {
      ...DEFAULT_CONFIG,
      ...parsed,
      serverProperties: {
        ...DEFAULT_SERVER_PROPERTIES,
        ...(parsed.serverProperties ?? {}),
      },
    };
  } catch {
    return { ...DEFAULT_CONFIG, serverProperties: { ...DEFAULT_SERVER_PROPERTIES } };
  }
}

async function saveConfig(partial: Partial<DesktopUserConfig>): Promise<DesktopUserConfig> {
  const current = await loadConfig();
  const next: DesktopUserConfig = { ...current, ...partial };
  const cfgPath = getConfigPath();
  await fsp.mkdir(path.dirname(cfgPath), { recursive: true });
  await fsp.writeFile(cfgPath, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
  return next;
}

function sendLog(line: string): void {
  const safeLine = redactSecrets(line);
  void getSessionLogger().log(safeLine).catch(() => {});
  mainWindow?.webContents.send("sharedcraft:log", { stream: "stdout", type: "log", line: safeLine });
}

function startSleepPrevention(): void {
  if (sleepBlockerId === null) {
    sleepBlockerId = powerSaveBlocker.start("prevent-app-suspension");
  }
}

function stopSleepPrevention(): void {
  if (sleepBlockerId !== null) {
    if (powerSaveBlocker.isStarted(sleepBlockerId)) {
      powerSaveBlocker.stop(sleepBlockerId);
    }
    sleepBlockerId = null;
  }
}

let playitManager: PlayitProcessManager | null = null;

function getPlayitManager(): PlayitProcessManager {
  if (!playitManager) {
    playitManager = new PlayitProcessManager({
      onLog: (line) => sendLog(`[playit] ${line}`),
      onAddressDetected: async (address) => {
        sendLog(`[playit] Detected tunnel address: ${address}`);
        const cfg = await loadConfig();
        if (!cfg.hostAddress) {
          await saveConfig({ hostAddress: address });
          sendLog(`[playit] Auto-saved host address: ${address}`);
        }
        mainWindow?.webContents.send("sharedcraft:playit-status", playitManager?.getStatus());
      },
      onClaimUrlDetected: (url) => {
        sendLog(`[playit] Claim your agent in browser: ${url}`);
        mainWindow?.webContents.send("sharedcraft:playit-status", playitManager?.getStatus());
      },
      onExit: (code) => {
        sendLog(`[playit] Agent exited (code ${code ?? "null"})`);
        mainWindow?.webContents.send("sharedcraft:playit-status", playitManager?.getStatus());
      },
    });
  }
  return playitManager;
}

async function stopNetworking(): Promise<void> {
  if (activeMirrorSyncer) {
    activeMirrorSyncer.stop();
    activeMirrorSyncer = null;
  }
  if (activeTakeoverWatcher) {
    activeTakeoverWatcher.stop();
    activeTakeoverWatcher = null;
  }
  if (activeForwarder) {
    await activeForwarder.stop().catch(() => {});
    activeForwarder = null;
  }
  if (activeGate) {
    await activeGate.stop().catch(() => {});
    activeGate = null;
  }
}

async function startSessionFlow(): Promise<unknown> {
  const cfg = await loadConfig();
  if (!cfg.eulaAccepted) {
    throw new Error("You must accept the Mojang Minecraft EULA before starting.");
  }
  if (!cfg.coordinatorUrl || !cfg.memberToken) {
    throw new Error("Configure Coordinator URL and Member Token first.");
  }
  if (activeSession || activeForwarder) {
    throw new Error("A session is already active.");
  }

  const dataRoot = getDataRoot();
  const coordinator = createHttpCoordinatorClient({
    baseUrl: cfg.coordinatorUrl,
    token: cfg.memberToken,
  });

  // Auto-launch local playit agent immediately when Start/Join Session is clicked
  // so tunnel address is ready before joining and hosts don't wait for server startup.
  let autoStartedPlayit = false;
  let effectiveHostAddress = cfg.hostAddress;
  if (cfg.autoStartPlayit !== false) {
    const pm = getPlayitManager();
    const st = pm.getStatus();
    if (st.installed && !st.running) {
      try {
        await pm.start();
        autoStartedPlayit = true;
        sendLog("[playit] Auto-started playit agent.");
        mainWindow?.webContents.send("sharedcraft:playit-status", pm.getStatus());

        // If no tunnel address is saved yet, wait briefly for playit to print its *.gl.joinmc.link address
        if (!effectiveHostAddress) {
          for (let i = 0; i < 15; i++) {
            await new Promise((r) => setTimeout(r, 250));
            const detected = pm.getStatus().detectedAddress;
            if (detected) {
              effectiveHostAddress = detected;
              break;
            }
          }
        }
      } catch (err) {
        sendLog(`[playit] Could not auto-start: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (st.running && !effectiveHostAddress && st.detectedAddress) {
      effectiveHostAddress = st.detectedAddress;
    }
  }

  // Fetch Coordinator sync settings (checkpoint interval) while using per-host local engine, version & server.properties
  const remoteSettings = await coordinator
    .getSettings()
    .then((r) => r.settings)
    .catch(() => null);

  const effectiveMcVersion = cfg.mcVersion || "1.21.4";
  const effectiveServerType: ServerType = VALID_SERVER_TYPES.has(cfg.serverType) ? cfg.serverType : "vanilla";

  const session = new HostSessionManager({
    coordinator,
    adapter: getServerAdapter(effectiveServerType, {
      loaderVersion: cfg.loaderVersion?.trim() || undefined,
    }),
    mcVersion: effectiveMcVersion,
    hostAddress: effectiveHostAddress || `127.0.0.1:${DEFAULT_GATE_PORT}`,
    eulaAccepted: cfg.eulaAccepted,
    serverDir: path.join(dataRoot, "server"),
    cacheDir: path.join(dataRoot, "cache"),
    runtimesDir: path.join(dataRoot, "runtimes"),
    backupsDir: path.join(dataRoot, "backups"),
    tempDir: path.join(dataRoot, "tmp"),
    stateFilePath: path.join(dataRoot, "local-state.json"),
    customProperties: cfg.serverProperties,
    checkpointIntervalSec: remoteSettings?.checkpointIntervalSec,
    memoryMinMb: cfg.memoryMinMb,
    memoryMaxMb: cfg.memoryMaxMb,
    maxCrashRestarts: cfg.maxCrashRestarts,
    onLog: (ev) => {
      const safeLine = redactSecrets(ev.line);
      void getSessionLogger().log(`[mc:${ev.stream}] ${safeLine}`).catch(() => {});
      mainWindow?.webContents.send("sharedcraft:log", { ...ev, line: safeLine });
    },
    onProgress: (stage, progress) =>
      mainWindow?.webContents.send("sharedcraft:progress", { stage, progress }),
    onLockLost: async (reason, detail) => {
      sendLog(`[Heartbeat] Lock lost (${reason}): ${detail}. Server stopped; changes kept locally.`);
      stopSleepPrevention();
      if (activeGate) {
        await activeGate.stop().catch(() => {});
        activeGate = null;
      }
      activeSession = null;
    },
    onCheckpoint: (res) =>
      sendLog(`[Checkpoint] Synced v${res.committedVersion} (${res.size} bytes)`),
    onServerRestarted: (attempt) =>
      sendLog(`[Recovery] Server crashed; restarted from local files (attempt ${attempt}/3)`),
    onCrashLimitReached: (attempts) =>
      sendLog(`[Recovery] Server crashed ${attempts} times; auto-restart paused. Local files preserved.`),
    onRecovery: (outcome) => {
      if (outcome.action === "uploaded") {
        sendLog(`[Recovery] Uploaded local unsynced changes as v${outcome.committedVersion}`);
      } else if (outcome.action === "backed_up_conflict") {
        sendLog(`[Recovery] Newer world found on Drive; local changes backed up to ${outcome.backupPath}`);
      }
    },
  });

  try {
    const res = await session.startSession();
    const isHost = res.role === "host";

    if (!isHost && autoStartedPlayit && playitManager) {
      await playitManager.stop().catch(() => {});
      mainWindow?.webContents.send("sharedcraft:playit-status", playitManager.getStatus());
    }

    if (isHost) {
      activeSession = session;
      startSleepPrevention();

      activeGate = new HostGateServer({
        listenPort: DEFAULT_GATE_PORT,
        getActiveEpoch: () => session.getActiveEpoch(),
        redeemTicket: (ticket, epoch) => coordinator.redeemTicket(ticket, epoch),
        onAccept: ({ minecraftName, nextState }) =>
          sendLog(`[Gate] Accepted ${minecraftName} (state=${nextState})`),
        onReject: (reason) => sendLog(`[Gate] Rejected connection: ${reason}`),
      });
      await activeGate.start();
      sendLog(`[Gate] Listening on :${DEFAULT_GATE_PORT}`);
    }

    if (isHost || res.lock) {
      activeForwarder = new LocalForwarderServer({
        listenPort: DEFAULT_FORWARDER_PORT,
        localGatePort: DEFAULT_GATE_PORT,
        isLocalHost: () => activeSession !== null,
        issueTicket: () => coordinator.issueTicket(),
        onError: (err) => sendLog(`[Forwarder] ${err.message}`),
      });
      await activeForwarder.start();
      sendLog(`[Forwarder] Connect Minecraft to 127.0.0.1:${DEFAULT_FORWARDER_PORT}`);
    }

    if (!isHost && activeForwarder) {
      // Keep local world files synchronized with the hosted server in the background!
      if (cfg.backgroundMirrorSync !== false) {
        activeMirrorSyncer = new GuestWorldMirrorSyncer({
          coordinator,
          stateStore: getStateStore(),
          serverDir: path.join(dataRoot, "server"),
          backupsDir: path.join(dataRoot, "backups"),
          tempDir: path.join(dataRoot, "tmp"),
          pollIntervalMs: 30_000,
          isHosting: () => activeSession !== null,
          onSyncStart: (v) => sendLog(`[MirrorSync] Background syncing world v${v} to local files...`),
          onSyncComplete: (v) => sendLog(`[MirrorSync] Local files are now synced to v${v} (instant takeover ready).`),
          onProgress: (progress) =>
            mainWindow?.webContents.send("sharedcraft:progress", { stage: "download", progress }),
          onError: (err) => sendLog(`[MirrorSync] ${err.message}`),
        });
        activeMirrorSyncer.start();
      }

      activeTakeoverWatcher = new TakeoverWatcher({
        canHost: cfg.canHost,
        getStatus: () => coordinator.status(),
        forwarder: activeForwarder,
        onHostChanged: (newLock) =>
          sendLog(`[Takeover] New host: ${newLock.hostName} (epoch ${newLock.epoch}). Reconnect Minecraft to 127.0.0.1:${DEFAULT_FORWARDER_PORT}.`),
        onSessionEnded: () => {
          sendLog("[Session] Host ended the session for everyone.");
          void stopNetworking();
        },
        onAttemptTakeover: async () => {
          sendLog("[Takeover] Host lock opened — racing to take over...");
          await stopNetworking();
          try {
            const nextRes = (await startSessionFlow()) as { role?: string };
            return nextRes.role === "host" ? "won" : "lost";
          } catch (err) {
            sendLog(`[Takeover] Failed: ${err instanceof Error ? err.message : String(err)}`);
            return "lost";
          }
        },
        onError: (err) => sendLog(`[Takeover] Status poll error: ${err.message}`),
      });
      activeTakeoverWatcher.start(res.lock?.epoch ?? null);
    }

    return res;
  } catch (err) {
    stopSleepPrevention();
    await stopNetworking();
    activeSession = null;
    throw err;
  }
}

async function stopSessionFlow(reason: ReleaseReason = "end_session"): Promise<unknown> {
  stopSleepPrevention();
  await stopNetworking();
  if (!activeSession) {
    return { stoppedGuest: true };
  }
  const session = activeSession;
  try {
    return await session.stopSession(reason);
  } finally {
    activeSession = null;
  }
}

async function gracefulShutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  if (activeSession) {
    sendLog("[Shutdown] Saving and uploading world before exit...");
    await stopSessionFlow("handover").catch(() => {});
  } else {
    await stopNetworking();
  }
  if (playitManager) {
    await playitManager.stop().catch(() => {});
  }
  stopSleepPrevention();
}

function createWindow(): void {
  const iconPath = path.resolve(__dirname, "../../assets/icon.jpg");
  mainWindow = new BrowserWindow({
    width: 980,
    height: 760,
    minWidth: 760,
    minHeight: 620,
    backgroundColor: "#06090d",
    title: "SharedCraft",
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  void mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));

  // Electron security hardening: prevent arbitrary navigation or popup windows
  mainWindow.webContents.on("will-navigate", (event) => {
    event.preventDefault();
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

  mainWindow.on("close", (event) => {
    if (activeSession && !shuttingDown) {
      event.preventDefault();
      void gracefulShutdown().finally(() => {
        mainWindow?.destroy();
      });
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function registerIpcHandlers(): void {
  ipcMain.handle("sharedcraft:get-config", async () => {
    const cfg = await loadConfig();
    return {
      ...cfg,
      hasToken: Boolean(cfg.memberToken),
      memberToken: "",
    };
  });

  ipcMain.handle("sharedcraft:get-playit-guide", async () => getPlayitSetupGuide(process.platform));

  ipcMain.handle("sharedcraft:save-config", async (_event, partial: Partial<DesktopUserConfig>) => {
    const clean: Partial<DesktopUserConfig> = {};
    if (typeof partial.coordinatorUrl === "string") clean.coordinatorUrl = partial.coordinatorUrl.trim();
    if (typeof partial.memberToken === "string" && partial.memberToken.trim()) {
      clean.memberToken = partial.memberToken.trim();
    }
    if (typeof partial.hostAddress === "string") clean.hostAddress = partial.hostAddress.trim();
    if (typeof partial.serverType === "string" && VALID_SERVER_TYPES.has(partial.serverType as ServerType)) {
      clean.serverType = partial.serverType as ServerType;
    }
    if (typeof partial.mcVersion === "string" && partial.mcVersion.trim()) {
      clean.mcVersion = partial.mcVersion.trim();
    }
    if (typeof partial.loaderVersion === "string") {
      clean.loaderVersion = partial.loaderVersion.trim();
    }
    if (typeof partial.memoryMinMb === "number" && Number.isFinite(partial.memoryMinMb)) {
      clean.memoryMinMb = Math.min(32768, Math.max(512, Math.round(partial.memoryMinMb)));
    }
    if (typeof partial.memoryMaxMb === "number" && Number.isFinite(partial.memoryMaxMb)) {
      clean.memoryMaxMb = Math.min(65536, Math.max(512, Math.round(partial.memoryMaxMb)));
    }
    if (typeof partial.maxCrashRestarts === "number" && Number.isFinite(partial.maxCrashRestarts)) {
      clean.maxCrashRestarts = Math.min(5, Math.max(0, Math.round(partial.maxCrashRestarts)));
    }
    if (partial.serverProperties && typeof partial.serverProperties === "object" && !Array.isArray(partial.serverProperties)) {
      const sanitized: Record<string, string> = {};
      for (const [k, v] of Object.entries(partial.serverProperties)) {
        const key = String(k).trim();
        if (!key || LOCKED_SERVER_PROPS.has(key.toLowerCase())) continue;
        const val = String(v ?? "").trim();
        if (val !== "") {
          sanitized[key] = val;
        }
      }
      clean.serverProperties = sanitized;
    }
    if (typeof partial.canHost === "boolean") clean.canHost = partial.canHost;
    if (typeof partial.autoStartPlayit === "boolean") clean.autoStartPlayit = partial.autoStartPlayit;
    if (typeof partial.backgroundMirrorSync === "boolean") {
      clean.backgroundMirrorSync = partial.backgroundMirrorSync;
    }
    const saved = await saveConfig(clean);
    return { ok: true, hasToken: Boolean(saved.memberToken), eulaAccepted: saved.eulaAccepted };
  });

  ipcMain.handle("sharedcraft:accept-eula", async (_event, accepted: boolean) => {
    const saved = await saveConfig({
      eulaAccepted: Boolean(accepted),
      eulaAcceptedAt: accepted ? new Date().toISOString() : undefined,
    });
    return { eulaAccepted: saved.eulaAccepted, eulaAcceptedAt: saved.eulaAcceptedAt };
  });

  ipcMain.handle("sharedcraft:open-external", async (_event, url: string) => {
    if (
      url === "https://aka.ms/MinecraftEULA" ||
      url === "https://playit.gg/download" ||
      /^https:\/\/playit\.gg\/claim\/[a-zA-Z0-9_-]+$/.test(url)
    ) {
      await shell.openExternal(url);
    }
  });

  ipcMain.handle("sharedcraft:playit-status", async () => getPlayitManager().getStatus());
  ipcMain.handle("sharedcraft:playit-start", async () => {
    const status = await getPlayitManager().start();
    mainWindow?.webContents.send("sharedcraft:playit-status", status);
    return status;
  });
  ipcMain.handle("sharedcraft:playit-stop", async () => {
    await getPlayitManager().stop();
    const status = getPlayitManager().getStatus();
    mainWindow?.webContents.send("sharedcraft:playit-status", status);
    return status;
  });

  ipcMain.handle("sharedcraft:sync-mirror-now", async () => {
    const cfg = await loadConfig();
    if (!cfg.coordinatorUrl || !cfg.memberToken) {
      throw new Error("Configure Coordinator URL and Member Token first.");
    }
    const dataRoot = getDataRoot();
    const coordinator = createHttpCoordinatorClient({
      baseUrl: cfg.coordinatorUrl,
      token: cfg.memberToken,
    });
    const syncer = new GuestWorldMirrorSyncer({
      coordinator,
      stateStore: getStateStore(),
      serverDir: path.join(dataRoot, "server"),
      backupsDir: path.join(dataRoot, "backups"),
      tempDir: path.join(dataRoot, "tmp"),
      isHosting: () => activeSession !== null,
      onSyncStart: (v) => sendLog(`[MirrorSync] Downloading world v${v} to local files...`),
      onSyncComplete: (v) => sendLog(`[MirrorSync] Synced local world to v${v}.`),
      onProgress: (progress) =>
        mainWindow?.webContents.send("sharedcraft:progress", { stage: "download", progress }),
    });
    return syncer.syncOnce();
  });

  ipcMain.handle("sharedcraft:check-readiness", async () => {
    const cfg = await loadConfig();
    const playitStatus = getPlayitManager().getStatus();
    const localState = await getStateStore().read();

    const checks: Array<{
      id: string;
      label: string;
      status: "ok" | "warn" | "error";
      detail: string;
    }> = [];

    checks.push({
      id: "eula",
      label: "Mojang EULA",
      status: cfg.eulaAccepted ? "ok" : "error",
      detail: cfg.eulaAccepted ? "Accepted" : "Check the EULA box below before starting",
    });

    if (!cfg.coordinatorUrl || !cfg.memberToken) {
      checks.push({
        id: "coordinator",
        label: "Coordinator Connection",
        status: "error",
        detail: "Enter your Coordinator URL and Member Token and click Save Settings",
      });
      return { checks, playitStatus, localState, overview: null };
    }

    let overview: DashboardOverviewResponse | null = null;
    try {
      const base = cfg.coordinatorUrl.replace(/\/+$/, "");
      const res = await fetch(`${base}/api/dashboard/overview`, {
        headers: {
          authorization: `Bearer ${cfg.memberToken}`,
          [APP_VERSION_HEADER]: MIN_APP_VERSION,
        },
      });
      if (res.status === 426) {
        checks.push({
          id: "coordinator",
          label: "App Version",
          status: "error",
          detail: "Desktop app is outdated (HTTP 426). Download the latest installer from your admin.",
        });
      } else if (res.status === 401) {
        checks.push({
          id: "coordinator",
          label: "Member Token",
          status: "error",
          detail: "Token is invalid or revoked. Ask your admin for a new token.",
        });
      } else if (!res.ok) {
        checks.push({
          id: "coordinator",
          label: "Coordinator Connection",
          status: "error",
          detail: `Coordinator returned HTTP ${res.status}`,
        });
      } else {
        overview = (await res.json()) as DashboardOverviewResponse;
        checks.push({
          id: "coordinator",
          label: "Coordinator & Account",
          status: "ok",
          detail: `Signed in as ${overview.me.minecraftName} (${overview.me.role}, ${overview.me.canHost ? "can host" : "guest only"})`,
        });

        // Whitelist check
        const whitelisted = overview.settings.whitelist.includes(overview.me.minecraftName);
        checks.push({
          id: "whitelist",
          label: "Server Whitelist",
          status: whitelisted ? "ok" : "error",
          detail: whitelisted
            ? `Whitelisted as "${overview.me.minecraftName}" (use this exact case-sensitive name in Minecraft)`
            : `Not on whitelist! Ask your admin to add "${overview.me.minecraftName}" in Dashboard -> Settings.`,
        });

        // Local host server engine check (per-host Desktop config)
        const loader = VALID_SERVER_TYPES.has(cfg.serverType) ? cfg.serverType : "vanilla";
        const hostVersion = cfg.mcVersion || "1.21.4";
        checks.push({
          id: "compat",
          label: "Local Host Engine",
          status: "ok",
          detail: `${loader.toUpperCase()} ${hostVersion} (${cfg.memoryMinMb}–${cfg.memoryMaxMb} MB RAM · per-host Desktop config)`,
        });

        // Storage check
        checks.push({
          id: "storage",
          label: "Cloud World Storage",
          status: overview.storageReady ? "ok" : "error",
          detail: overview.storageReady
            ? `${overview.storageProvider.toUpperCase()} connected`
            : `${overview.storageProvider.toUpperCase()} is not linked yet (admin must configure it in Dashboard/Vercel)`,
        });

        // Local world mirror sync check
        const remoteVer = overview.latest?.version ?? 0;
        const localVer = localState.baseVersion;
        if (remoteVer === 0) {
          checks.push({
            id: "world",
            label: "Local World Sync",
            status: "warn",
            detail: "No world uploaded yet — import a world or start hosting to create v1",
          });
        } else if (localVer === remoteVer && !localState.unsyncedChanges) {
          checks.push({
            id: "world",
            label: "Local World Sync",
            status: "ok",
            detail: `Up to date (local v${localVer} == server v${remoteVer})`,
          });
        } else {
          checks.push({
            id: "world",
            label: "Local World Sync",
            status: "warn",
            detail: `Local v${localVer} behind server v${remoteVer} — click "Sync Local World Now" or it will auto-sync`,
          });
        }
      }
    } catch (err) {
      checks.push({
        id: "coordinator",
        label: "Coordinator Connection",
        status: "error",
        detail: `Cannot reach ${cfg.coordinatorUrl} (${err instanceof Error ? err.message : String(err)})`,
      });
    }

    // Auto-scan local mods/ or plugins/ folder directly on disk
    const localLoader: ServerType = VALID_SERVER_TYPES.has(cfg.serverType) ? cfg.serverType : "vanilla";
    const serverDir = path.join(getDataRoot(), "server");
    const modsScan = await scanLocalModsAndPlugins(serverDir, localLoader);
    if (modsScan.folderName) {
      const noun = modsScan.folderName === "plugins" ? "plugin(s)" : "mod(s)";
      if (modsScan.warnings.length > 0) {
        checks.push({
          id: "mods",
          label: modsScan.folderName === "plugins" ? "Local Plugins" : "Local Mods",
          status: "warn",
          detail: `${modsScan.items.length} ${noun} in ${modsScan.folderName}/ — ${modsScan.warnings.length} invalid .jar warning(s)`,
        });
      } else {
        checks.push({
          id: "mods",
          label: modsScan.folderName === "plugins" ? "Local Plugins" : "Local Mods",
          status: "ok",
          detail:
            modsScan.items.length > 0
              ? `${modsScan.items.length} verified ${noun} auto-detected in ${modsScan.folderName}/`
              : `No ${noun} in ${modsScan.folderName}/ yet (drop .jar files in Server Setup)`,
        });
      }
    }

    // Playit check (relevant for hosts)
    if (!overview || overview.me.canHost) {
      if (!playitStatus.installed && !cfg.hostAddress) {
        checks.push({
          id: "playit",
          label: "playit.gg Host Tunnel",
          status: "warn",
          detail: "playit agent not installed & no tunnel address saved (required to host for remote friends)",
        });
      } else if (playitStatus.installed && !playitStatus.running) {
        checks.push({
          id: "playit",
          label: "playit.gg Host Tunnel",
          status: "ok",
          detail: `Installed (${path.basename(playitStatus.binaryPath!)}) — will auto-start when you host`,
        });
      } else if (playitStatus.running) {
        checks.push({
          id: "playit",
          label: "playit.gg Host Tunnel",
          status: "ok",
          detail: `Running (PID ${playitStatus.pid})${cfg.hostAddress ? ` · ${cfg.hostAddress}` : ""}`,
        });
      } else {
        checks.push({
          id: "playit",
          label: "playit.gg Host Tunnel",
          status: "ok",
          detail: `Manual tunnel address configured (${cfg.hostAddress})`,
        });
      }
    }

    return { checks, playitStatus, localState, overview, modsScan };
  });

  async function resolveModsTarget(requestedType?: string): Promise<{
    serverType: ServerType;
    folderName: "mods" | "plugins" | null;
    serverDir: string;
    targetDir: string | null;
  }> {
    const cfg = await loadConfig();
    const candidate = (requestedType || cfg.serverType || "vanilla") as ServerType;
    const serverType: ServerType = VALID_SERVER_TYPES.has(candidate) ? candidate : "vanilla";
    const serverDir = path.join(getDataRoot(), "server");
    const folderName = getModsTargetFolderName(serverType);
    const targetDir = folderName ? path.join(serverDir, folderName) : null;
    return { serverType, folderName, serverDir, targetDir };
  }

  ipcMain.handle("sharedcraft:scan-mods", async (_event, serverType?: string) => {
    const { serverType: st, serverDir } = await resolveModsTarget(serverType);
    return scanLocalModsAndPlugins(serverDir, st);
  });

  ipcMain.handle("sharedcraft:open-mods-folder", async (_event, serverType?: string) => {
    const { targetDir } = await resolveModsTarget(serverType);
    if (!targetDir) {
      throw new Error("Vanilla servers do not use a mods or plugins folder. Select Fabric, Paper, or Forge first.");
    }
    await fsp.mkdir(targetDir, { recursive: true });
    await shell.openPath(targetDir);
    return { ok: true, targetDir };
  });

  ipcMain.handle("sharedcraft:add-mods", async (_event, serverType?: string) => {
    const { serverType: st, folderName, serverDir, targetDir } = await resolveModsTarget(serverType);
    if (!targetDir || !folderName) {
      throw new Error("Vanilla servers do not use a mods or plugins folder. Select Fabric, Paper, or Forge first.");
    }
    const picked = await dialog.showOpenDialog({
      title: `Select Minecraft ${folderName === "plugins" ? "Plugin" : "Mod"} .jar File(s)`,
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "Minecraft JAR Files", extensions: ["jar"] }],
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { canceled: true, scan: await scanLocalModsAndPlugins(serverDir, st) };
    }
    await fsp.mkdir(targetDir, { recursive: true });
    const added: string[] = [];
    for (const srcPath of picked.filePaths) {
      const base = path.basename(srcPath);
      if (!base.toLowerCase().endsWith(".jar")) continue;
      await fsp.copyFile(srcPath, path.join(targetDir, base));
      added.push(base);
    }
    sendLog(`[Mods] Added ${added.length} file(s) to ${folderName}/: ${added.join(", ")}`);
    return { canceled: false, added, scan: await scanLocalModsAndPlugins(serverDir, st) };
  });

  ipcMain.handle("sharedcraft:remove-mod", async (_event, filename: string, serverType?: string) => {
    const { serverType: st, folderName, serverDir, targetDir } = await resolveModsTarget(serverType);
    if (!targetDir || !folderName) {
      throw new Error("No mods or plugins folder for Vanilla.");
    }
    const cleanName = String(filename || "");
    if (
      !cleanName ||
      cleanName.includes("/") ||
      cleanName.includes("\\") ||
      cleanName.includes("..") ||
      !cleanName.toLowerCase().endsWith(".jar")
    ) {
      throw new Error("Invalid .jar filename.");
    }
    await fsp.rm(path.join(targetDir, cleanName), { force: true });
    sendLog(`[Mods] Removed ${cleanName} from ${folderName}/`);
    return scanLocalModsAndPlugins(serverDir, st);
  });

  ipcMain.handle("sharedcraft:start-session", () => startSessionFlow());
  ipcMain.handle("sharedcraft:stop-session", (_event, reason: ReleaseReason = "end_session") =>
    stopSessionFlow(reason)
  );
  ipcMain.handle("sharedcraft:import-world", async (_event, ownerMinecraftName: string) => {
    const cfg = await loadConfig();
    if (!cfg.coordinatorUrl || !cfg.memberToken) {
      throw new Error("Configure Coordinator URL and Member Token first.");
    }
    const trimmedOwner = String(ownerMinecraftName || "").trim();
    if (!trimmedOwner) {
      throw new Error("Enter the world owner's Minecraft username (case-sensitive) to map their inventory.");
    }
    const picked = await dialog.showOpenDialog({
      title: "Select Single-Player Minecraft World Folder (contains level.dat)",
      properties: ["openDirectory"],
    });
    if (picked.canceled || !picked.filePaths[0]) {
      return { canceled: true };
    }
    const dataRoot = getDataRoot();
    const coordinator = createHttpCoordinatorClient({
      baseUrl: cfg.coordinatorUrl,
      token: cfg.memberToken,
    });
    const res = await importSinglePlayerWorld({
      sourceWorldDir: picked.filePaths[0],
      ownerMinecraftName: trimmedOwner,
      coordinator,
      hostAddress: cfg.hostAddress || `127.0.0.1:${DEFAULT_GATE_PORT}`,
      backupsDir: path.join(dataRoot, "backups"),
      tempDir: path.join(dataRoot, "tmp"),
      onProgress: (progress) =>
        mainWindow?.webContents.send("sharedcraft:progress", { stage: "upload", progress }),
    });
    sendLog(`[Import] Imported single-player world as v${res.committedVersion} (offline UUID ${res.offlineUuid}).`);
    return { canceled: false, ...res };
  });

  ipcMain.handle("sharedcraft:export-logs", async () => {
    const picked = await dialog.showSaveDialog({
      title: "Export Redacted SharedCraft Session Log",
      defaultPath: `sharedcraft-session-${new Date().toISOString().slice(0, 10)}.log`,
      filters: [{ name: "Log Files", extensions: ["log", "txt"] }],
    });
    if (picked.canceled || !picked.filePath) {
      return { canceled: true };
    }
    const exportedPath = await getSessionLogger().exportTo(picked.filePath);
    return { canceled: false, exportedPath };
  });
}

app.whenReady().then(async () => {
  // App-crash recovery: reap any orphaned Minecraft server left behind on previous crash
  await reapOrphanedServer(getStateStore()).catch(() => {});

  registerIpcHandlers();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("before-quit", (event) => {
  if (activeSession && !shuttingDown) {
    event.preventDefault();
    void gracefulShutdown().finally(() => app.exit(0));
  }
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    void gracefulShutdown().finally(() => process.exit(0));
  });
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
