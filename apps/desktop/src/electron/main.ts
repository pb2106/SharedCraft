import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, ipcMain, shell } from "electron";
import { DEFAULT_FORWARDER_PORT, DEFAULT_GATE_PORT } from "@sharedcraft/shared";
import { LocalForwarderServer } from "../network/forwarder";
import { HostGateServer } from "../network/gate";
import { getPlayitSetupGuide } from "../network/playit";
import { createHttpCoordinatorClient, HostSessionManager } from "../server/session";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface DesktopUserConfig {
  coordinatorUrl: string;
  memberToken: string;
  hostAddress: string;
  mcVersion: string;
  eulaAccepted: boolean;
  eulaAcceptedAt?: string;
}

const DEFAULT_CONFIG: DesktopUserConfig = {
  coordinatorUrl: "http://localhost:3000",
  memberToken: "",
  hostAddress: "",
  mcVersion: "1.21.4",
  eulaAccepted: false,
};

let mainWindow: BrowserWindow | null = null;
let activeSession: HostSessionManager | null = null;
let activeGate: HostGateServer | null = null;
let activeForwarder: LocalForwarderServer | null = null;

function getConfigPath(): string {
  return path.join(app.getPath("userData"), "config.json");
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
  mainWindow?.webContents.send("sharedcraft:log", { stream: "stdout", type: "log", line });
}

async function stopNetworking(): Promise<void> {
  if (activeForwarder) {
    await activeForwarder.stop().catch(() => {});
    activeForwarder = null;
  }
  if (activeGate) {
    await activeGate.stop().catch(() => {});
    activeGate = null;
  }
}

function createWindow(): void {
  const iconPath = path.resolve(__dirname, "../../assets/icon.jpg");
  mainWindow = new BrowserWindow({
    width: 880,
    height: 760,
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

  ipcMain.handle("sharedcraft:get-playit-guide", async () => {
    return getPlayitSetupGuide(process.platform);
  });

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

  ipcMain.handle("sharedcraft:start-session", async () => {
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

    const dataRoot = path.join(app.getPath("userData"), "data");
    const coordinator = createHttpCoordinatorClient({
      baseUrl: cfg.coordinatorUrl,
      token: cfg.memberToken,
    });

    const session = new HostSessionManager({
      coordinator,
      mcVersion: cfg.mcVersion || "1.21.4",
      hostAddress: cfg.hostAddress || `127.0.0.1:${DEFAULT_GATE_PORT}`,
      eulaAccepted: cfg.eulaAccepted,
      serverDir: path.join(dataRoot, "server"),
      cacheDir: path.join(dataRoot, "cache"),
      runtimesDir: path.join(dataRoot, "runtimes"),
      backupsDir: path.join(dataRoot, "backups"),
      tempDir: path.join(dataRoot, "tmp"),
      onLog: (ev) => {
        mainWindow?.webContents.send("sharedcraft:log", ev);
      },
      onProgress: (stage, progress) => {
        mainWindow?.webContents.send("sharedcraft:progress", { stage, progress });
      },
    });

    try {
      const res = await session.startSession();
      const isHost = res.role === "host";

      if (isHost) {
        activeSession = session;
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

      return res;
    } catch (err) {
      await stopNetworking();
      activeSession = null;
      throw err;
    }
  });

  ipcMain.handle("sharedcraft:stop-session", async () => {
    await stopNetworking();
    if (!activeSession) {
      return { stoppedGuest: true };
    }
    const session = activeSession;
    try {
      return await session.stopSession();
    } finally {
      activeSession = null;
    }
  });
}

app.whenReady().then(() => {
  registerIpcHandlers();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  void stopNetworking();
  if (process.platform !== "darwin") {
    app.quit();
  }
});
