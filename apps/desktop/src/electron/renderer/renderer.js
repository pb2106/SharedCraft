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
const autoStartPlayitCheck = document.getElementById("autoStartPlayitCheck");
const bgMirrorSyncCheck = document.getElementById("bgMirrorSyncCheck");
const checkReadyBtn = document.getElementById("checkReadyBtn");
const syncMirrorBtn = document.getElementById("syncMirrorBtn");
const readinessListEl = document.getElementById("readinessList");
const readinessSummaryEl = document.getElementById("readinessSummary");
const playitAgentStatusEl = document.getElementById("playitAgentStatus");
const playitToggleBtn = document.getElementById("playitToggleBtn");
const playitClaimWrap = document.getElementById("playitClaimWrap");
const playitClaimLink = document.getElementById("playitClaimLink");

let sessionRole = null; // null | "host" | "guest"
let latestPlayitStatus = null;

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

function renderPlayitStatus(st) {
  latestPlayitStatus = st;
  if (!st) return;
  if (!st.installed) {
    playitAgentStatusEl.textContent = "Not installed on this PC — install from playit.gg/download or paste a manual address.";
    playitAgentStatusEl.style.color = "#fcd34d";
    playitToggleBtn.disabled = true;
    playitToggleBtn.textContent = "playit Not Found";
  } else if (st.running) {
    playitAgentStatusEl.textContent = `Running (PID ${st.pid})${st.detectedAddress ? ` · ${st.detectedAddress}` : ""}`;
    playitAgentStatusEl.style.color = "#4ade80";
    playitToggleBtn.disabled = false;
    playitToggleBtn.textContent = "Stop playit Agent";
  } else {
    playitAgentStatusEl.textContent = `Installed (${st.binaryPath}) — stopped (auto-starts when hosting)`;
    playitAgentStatusEl.style.color = "#9ba6b2";
    playitToggleBtn.disabled = false;
    playitToggleBtn.textContent = "Start playit Agent";
  }
  if (st.detectedAddress && !hostAddressEl.value) {
    hostAddressEl.value = st.detectedAddress;
  }
  if (st.claimUrl) {
    playitClaimWrap.style.display = "block";
    playitClaimLink.dataset.url = st.claimUrl;
    playitClaimLink.textContent = st.claimUrl;
  }
}

function renderReadiness(report) {
  readinessListEl.innerHTML = "";
  let errors = 0;
  let warns = 0;
  for (const item of report.checks || []) {
    if (item.status === "error") errors++;
    if (item.status === "warn") warns++;
    const row = document.createElement("div");
    row.style.display = "flex";
    row.style.justifyContent = "space-between";
    row.style.gap = "0.75rem";
    row.style.padding = "0.45rem 0.65rem";
    row.style.borderRadius = "8px";
    row.style.background = "#0b1116";
    row.style.border =
      item.status === "error"
        ? "1px solid rgba(239,68,68,0.45)"
        : item.status === "warn"
          ? "1px solid rgba(245,158,11,0.45)"
          : "1px solid rgba(34,197,94,0.35)";

    const left = document.createElement("strong");
    left.textContent = `${item.status === "ok" ? "✓" : item.status === "warn" ? "!" : "✕"} ${item.label}`;
    left.style.color = item.status === "ok" ? "#4ade80" : item.status === "warn" ? "#fcd34d" : "#f87171";

    const right = document.createElement("span");
    right.textContent = item.detail;
    right.style.color = "#c9d1d9";
    right.style.textAlign = "right";

    row.appendChild(left);
    row.appendChild(right);
    readinessListEl.appendChild(row);
  }
  if (errors > 0) {
    readinessSummaryEl.textContent = `${errors} action(s) needed`;
    readinessSummaryEl.style.color = "#f87171";
  } else if (warns > 0) {
    readinessSummaryEl.textContent = `Ready (${warns} notice)`;
    readinessSummaryEl.style.color = "#fcd34d";
  } else {
    readinessSummaryEl.textContent = "All checks passed — ready to play!";
    readinessSummaryEl.style.color = "#4ade80";
  }
  if (report.playitStatus) {
    renderPlayitStatus(report.playitStatus);
  }
  if (report.overview?.settings?.mcVersion) {
    mcVersionEl.value = report.overview.settings.mcVersion;
  }
}

async function runReadinessCheck() {
  readinessSummaryEl.textContent = "Checking...";
  try {
    const report = await api.checkReadiness();
    renderReadiness(report);
  } catch (err) {
    readinessSummaryEl.textContent = `Check failed: ${err.message}`;
  }
}

function renderPlayitGuide(guide) {
  osLabel.textContent = guide.platform;
  playitGuideEl.innerHTML = "";
  for (const method of guide.methods) {
    const details = document.createElement("details");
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
  autoStartPlayitCheck.checked = cfg.autoStartPlayit !== false;
  bgMirrorSyncCheck.checked = cfg.backgroundMirrorSync !== false;
  renderPlayitGuide(guide);
  updateButtons();
  await runReadinessCheck();
}

eulaLink.addEventListener("click", (e) => {
  e.preventDefault();
  api.openExternalLink("https://aka.ms/MinecraftEULA");
});

playitDownloadLink.addEventListener("click", (e) => {
  e.preventDefault();
  api.openExternalLink("https://playit.gg/download");
});

playitClaimLink.addEventListener("click", (e) => {
  e.preventDefault();
  if (playitClaimLink.dataset.url) {
    api.openExternalLink(playitClaimLink.dataset.url);
  }
});

playitToggleBtn.addEventListener("click", async () => {
  try {
    playitToggleBtn.disabled = true;
    const st = latestPlayitStatus?.running ? await api.stopPlayit() : await api.startPlayit();
    renderPlayitStatus(st);
  } catch (err) {
    appendLog(`[playit Error] ${err.message}`);
  } finally {
    await runReadinessCheck();
  }
});

checkReadyBtn.addEventListener("click", () => void runReadinessCheck());

syncMirrorBtn.addEventListener("click", async () => {
  try {
    syncMirrorBtn.disabled = true;
    statusText.textContent = "Syncing latest world to local files...";
    const res = await api.syncMirrorNow();
    if (res.synced) {
      statusText.textContent = `Local world synced to v${res.version}`;
    } else {
      statusText.textContent = `Local sync skipped (${res.reason || "up to date"})`;
    }
    await runReadinessCheck();
  } catch (err) {
    statusText.textContent = `Sync error: ${err.message}`;
    appendLog(`[MirrorSync Error] ${err.message}`);
  } finally {
    syncMirrorBtn.disabled = false;
  }
});

api.onPlayitStatus((st) => renderPlayitStatus(st));

eulaCheck.addEventListener("change", async () => {
  await api.acceptEula(eulaCheck.checked);
  updateButtons();
  await runReadinessCheck();
});

saveBtn.addEventListener("click", async () => {
  await api.saveConfig({
    coordinatorUrl: coordinatorUrlEl.value,
    memberToken: memberTokenEl.value,
    hostAddress: hostAddressEl.value,
    mcVersion: mcVersionEl.value,
    autoStartPlayit: autoStartPlayitCheck.checked,
    backgroundMirrorSync: bgMirrorSyncCheck.checked,
  });
  memberTokenEl.value = "";
  memberTokenEl.placeholder = "(token saved — leave blank to keep)";
  statusText.textContent = "Settings saved";
  await runReadinessCheck();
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
