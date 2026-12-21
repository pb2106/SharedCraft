import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, powerSaveBlocker, shell } from "electron";
import {
  DEFAULT_FORWARDER_PORT,
  DEFAULT_GATE_PORT,
  type ReleaseReason,
} from "@sharedcraft/shared";
import { LocalForwarderServer } from "../network/forwarder.js";
import { HostGateServer } from "../network/gate.js";
import { getPlayitSetupGuide } from "../network/playit.js";
import { TakeoverWatcher } from "../network/takeover.js";
import { LocalStateStore, reapOrphanedServer } from "../server/local-state.js";
import { getServerAdapter } from "../server/loaders.js";
import { createHttpCoordinatorClient, HostSessionManager } from "../server/session.js";
import { redactSecrets, SessionLogger } from "../server/session-logger.js";
import { importSinglePlayerWorld } from "../storage/import-world.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface DesktopUserConfig {
  coordinatorUrl: string;
  memberToken: string;
  hostAddress: string;
  mcVersion: string;
  canHost: boolean;
  eulaAccepted: boolean;
  eulaAcceptedAt?: string;
}

const DEFAULT_CONFIG: DesktopUserConfig = {
  coordinatorUrl: "http://localhost:3000",
  memberToken: "",
  hostAddress: "",
  mcVersion: "1.21.4",
  canHost: true,
  eulaAccepted: false,
};

let mainWindow: BrowserWindow | null = null;
let activeSession: HostSessionManager | null = null;
let activeGate: HostGateServer | null = null;
let activeForwarder: LocalForwarderServer | null = null;
let activeTakeoverWatcher: TakeoverWatcher | null = null;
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
  if (!fs.existsSync(cfgPath)) return { ...DEFAULT_CONFIG };
  try {
    const raw = await fsp.readFile(cfgPath, "utf8");
    return { ...DEFAULT_CONFIG, ...(JSON.parse(raw) as Partial<DesktopUserConfig>) };
  } catch {
    return { ...DEFAULT_CONFIG };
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

async function stopNetworking(): Promise<void> {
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

  // Fetch the latest Dashboard settings so every change in the web UI takes effect automatically
  const remoteSettings = await coordinator
    .getSettings()
    .then((r) => r.settings)
    .catch(() => null);

  const effectiveMcVersion = remoteSettings?.mcVersion || cfg.mcVersion || "1.21.4";
  const effectiveServerType = remoteSettings?.serverType ?? "vanilla";

  const session = new HostSessionManager({
    coordinator,
    adapter: getServerAdapter(effectiveServerType),
    mcVersion: effectiveMcVersion,
    hostAddress: cfg.hostAddress || `127.0.0.1:${DEFAULT_GATE_PORT}`,
    eulaAccepted: cfg.eulaAccepted,
    serverDir: path.join(dataRoot, "server"),
    cacheDir: path.join(dataRoot, "cache"),
    runtimesDir: path.join(dataRoot, "runtimes"),
    backupsDir: path.join(dataRoot, "backups"),
    tempDir: path.join(dataRoot, "tmp"),
    stateFilePath: path.join(dataRoot, "local-state.json"),
    customProperties: remoteSettings?.serverProperties,
    checkpointIntervalSec: remoteSettings?.checkpointIntervalSec,
    memoryMinMb: remoteSettings?.memoryMinMb,
    memoryMaxMb: remoteSettings?.memoryMaxMb,
    maxCrashRestarts: remoteSettings?.maxCrashRestarts,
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
  stopSleepPrevention();
}

function createWindow(): void {
  const iconPath = path.resolve(__dirname, "../../assets/icon.jpg");
  mainWindow = new BrowserWindow({
    width: 880,
    height: 780,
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
    if (typeof partial.mcVersion === "string" && partial.mcVersion.trim()) {
      clean.mcVersion = partial.mcVersion.trim();
    }
    if (typeof partial.canHost === "boolean") clean.canHost = partial.canHost;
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
    if (url === "https://aka.ms/MinecraftEULA" || url === "https://playit.gg/download") {
      await shell.openExternal(url);
    }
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
