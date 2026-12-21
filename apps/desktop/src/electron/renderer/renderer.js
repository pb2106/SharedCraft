const api = window.sharedcraft;

const coordinatorUrlEl = document.getElementById("coordinatorUrl");
const memberTokenEl = document.getElementById("memberToken");
const hostAddressEl = document.getElementById("hostAddress");
const mcVersionEl = document.getElementById("mcVersion");
const saveBtn = document.getElementById("saveBtn");
const eulaCheck = document.getElementById("eulaCheck");
const eulaLink = document.getElementById("eulaLink");
const startBtn = document.getElementById("startBtn");
const handoverBtn = document.getElementById("handoverBtn");
const endBtn = document.getElementById("endBtn");
const statusText = document.getElementById("statusText");
const logsEl = document.getElementById("logs");
const osLabel = document.getElementById("osLabel");
const playitGuideEl = document.getElementById("playitGuide");
const playitDownloadLink = document.getElementById("playitDownloadLink");

let sessionRole = null; // null | "host" | "guest"

function appendLog(text) {
  logsEl.textContent += `${text}\n`;
  logsEl.scrollTop = logsEl.scrollHeight;
}

function updateButtons() {
  startBtn.disabled = sessionRole !== null || !eulaCheck.checked;
  handoverBtn.disabled = sessionRole !== "host";
  endBtn.disabled = sessionRole === null;
  endBtn.textContent = sessionRole === "guest" ? "Disconnect" : "End Session for Everyone";
}

function renderPlayitGuide(guide) {
  osLabel.textContent = guide.platform;
  playitGuideEl.innerHTML = "";
  for (const method of guide.methods) {
    const details = document.createElement("details");
    if (method.id === "official") details.open = true;
    const summary = document.createElement("summary");
    summary.style.cursor = "pointer";
    summary.style.fontWeight = "600";
    summary.style.marginTop = "0.35rem";
    summary.textContent = method.title;
    details.appendChild(summary);

    const ol = document.createElement("ol");
    ol.style.margin = "0.35rem 0 0.5rem 1.25rem";
    for (const step of method.steps) {
      const li = document.createElement("li");
      li.textContent = step;
      ol.appendChild(li);
    }
    details.appendChild(ol);

    if (method.command) {
      const pre = document.createElement("pre");
      pre.style.background = "#05080b";
      pre.style.padding = "0.5rem";
      pre.style.borderRadius = "6px";
      pre.style.overflowX = "auto";
      pre.textContent = method.command;
      details.appendChild(pre);
    }
    playitGuideEl.appendChild(details);
  }
}

async function init() {
  const [cfg, guide] = await Promise.all([api.getConfig(), api.getPlayitGuide()]);
  coordinatorUrlEl.value = cfg.coordinatorUrl || "";
  hostAddressEl.value = cfg.hostAddress || "";
  mcVersionEl.value = cfg.mcVersion || "1.21.4";
  if (cfg.hasToken) {
    memberTokenEl.placeholder = "(token saved — leave blank to keep)";
  }
  eulaCheck.checked = Boolean(cfg.eulaAccepted);
  renderPlayitGuide(guide);
  updateButtons();
}

eulaLink.addEventListener("click", (e) => {
  e.preventDefault();
  api.openExternalLink("https://aka.ms/MinecraftEULA");
});

playitDownloadLink.addEventListener("click", (e) => {
  e.preventDefault();
  api.openExternalLink("https://playit.gg/download");
});

eulaCheck.addEventListener("change", async () => {
  await api.acceptEula(eulaCheck.checked);
  updateButtons();
});

saveBtn.addEventListener("click", async () => {
  await api.saveConfig({
    coordinatorUrl: coordinatorUrlEl.value,
    memberToken: memberTokenEl.value,
    hostAddress: hostAddressEl.value,
    mcVersion: mcVersionEl.value,
  });
  memberTokenEl.value = "";
  memberTokenEl.placeholder = "(token saved — leave blank to keep)";
  statusText.textContent = "Settings saved";
});

startBtn.addEventListener("click", async () => {
  try {
    statusText.textContent = "Starting session...";
    startBtn.disabled = true;
    const res = await api.startSession();
    if (res.role === "host") {
      sessionRole = "host";
      statusText.textContent = `Hosting (epoch ${res.lock.epoch}, base v${res.baseVersion})`;
      appendLog(`[SharedCraft] Hosting started (epoch ${res.lock.epoch}).`);
    } else if (res.lock) {
      sessionRole = "guest";
      statusText.textContent = `Guest — ${res.lock.hostName} is hosting (${res.lock.address})`;
      appendLog(`[SharedCraft] Joined as guest. Connect Minecraft to 127.0.0.1:25570.`);
    } else {
      sessionRole = null;
      statusText.textContent = "Guest — no active host";
      appendLog(`[SharedCraft] No active host session right now.`);
    }
  } catch (err) {
    statusText.textContent = `Error: ${err.message}`;
    appendLog(`[Error] ${err.message}`);
  } finally {
    updateButtons();
  }
});

async function handleStop(reason) {
  try {
    statusText.textContent =
      sessionRole === "guest"
        ? "Disconnecting..."
        : reason === "handover"
          ? "Handing over: stopping server, zipping & uploading..."
          : "Ending session: stopping server, zipping & uploading...";
    handoverBtn.disabled = true;
    endBtn.disabled = true;
    const res = await api.stopSession(reason);
    sessionRole = null;
    if (res && res.committedVersion) {
      statusText.textContent =
        reason === "handover"
          ? `Handed over at v${res.committedVersion}`
          : `Session ended at v${res.committedVersion}`;
      appendLog(`[SharedCraft] Stopped (${reason}) and committed v${res.committedVersion} (${res.size} bytes).`);
    } else {
      statusText.textContent = "Disconnected";
    }
  } catch (err) {
    statusText.textContent = `Stop error: ${err.message}`;
    appendLog(`[Error] ${err.message}`);
  } finally {
    updateButtons();
  }
}

handoverBtn.addEventListener("click", () => void handleStop("handover"));
endBtn.addEventListener("click", () => void handleStop("end_session"));

const importOwnerEl = document.getElementById("importOwnerName");
const importBtn = document.getElementById("importBtn");
importBtn.addEventListener("click", async () => {
  try {
    importBtn.disabled = true;
    statusText.textContent = "Validating, backing up & importing world as v1...";
    const res = await api.importWorld(importOwnerEl.value);
    if (res && !res.canceled) {
      statusText.textContent = `Imported as v${res.committedVersion} (MC ${res.mcVersion || "unknown"})`;
      appendLog(`[Import] Success! Uploaded v${res.committedVersion}. Backup saved at ${res.backupPath}`);
    } else {
      statusText.textContent = "Import canceled";
    }
  } catch (err) {
    statusText.textContent = `Import error: ${err.message}`;
    appendLog(`[Import Error] ${err.message}`);
  } finally {
    importBtn.disabled = false;
  }
});

const exportLogsBtn = document.getElementById("exportLogsBtn");
exportLogsBtn.addEventListener("click", async () => {
  try {
    const res = await api.exportLogs();
    if (res && !res.canceled) {
      appendLog(`[Logs] Exported redacted session log to ${res.exportedPath}`);
    }
  } catch (err) {
    appendLog(`[Logs Error] ${err.message}`);
  }
});

api.onLog((ev) => appendLog(`[${ev.stream}] ${ev.line}`));
api.onProgress(({ stage, progress }) => {
  statusText.textContent = `${stage}: ${progress.percent}%`;
});

void init();
