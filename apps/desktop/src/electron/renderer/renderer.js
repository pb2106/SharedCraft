const api = window.sharedcraft;

// Navigation & header
const navStatusBadge = document.getElementById("navStatusBadge");
const navSubtitle = document.getElementById("navSubtitle");
const navAccountBadge = document.getElementById("navAccountBadge");
const checkReadyBtn = document.getElementById("checkReadyBtn");

// Bento summary tiles
const bentoEngine = document.getElementById("bentoEngine");
const bentoEngineMeta = document.getElementById("bentoEngineMeta");
const bentoWorld = document.getElementById("bentoWorld");
const bentoWorldMeta = document.getElementById("bentoWorldMeta");
const bentoPlayit = document.getElementById("bentoPlayit");
const bentoPlayitMeta = document.getElementById("bentoPlayitMeta");

// Session controls
const eulaCheck = document.getElementById("eulaCheck");
const eulaLink = document.getElementById("eulaLink");
const startBtn = document.getElementById("startBtn");
const handoverBtn = document.getElementById("handoverBtn");
const endBtn = document.getElementById("endBtn");
const copyAddrBtn = document.getElementById("copyAddrBtn");
const statusText = document.getElementById("statusText");
const progressWrap = document.getElementById("progressWrap");
const progressStage = document.getElementById("progressStage");
const progressPct = document.getElementById("progressPct");
const progressFill = document.getElementById("progressFill");
const readinessListEl = document.getElementById("readinessList");
const readinessSummaryEl = document.getElementById("readinessSummary");

// Server setup (per-host local config)
const loaderGrid = document.getElementById("loaderGrid");
const mcVersionEl = document.getElementById("mcVersion");
const loaderVersionEl = document.getElementById("loaderVersion");
const memoryMinMbEl = document.getElementById("memoryMinMb");
const memoryMaxMbEl = document.getElementById("memoryMaxMb");
const maxCrashRestartsEl = document.getElementById("maxCrashRestarts");
const propTogglesEl = document.getElementById("propToggles");
const customPropKeyEl = document.getElementById("customPropKey");
const customPropValEl = document.getElementById("customPropVal");
const addCustomPropBtn = document.getElementById("addCustomPropBtn");
const customPropsListEl = document.getElementById("customPropsList");
const resetServerBtn = document.getElementById("resetServerBtn");
const saveServerBtn = document.getElementById("saveServerBtn");
const modsCardTitle = document.getElementById("modsCardTitle");
const modsCardSub = document.getElementById("modsCardSub");
const modsCountBadge = document.getElementById("modsCountBadge");
const addModsBtn = document.getElementById("addModsBtn");
const openModsFolderBtn = document.getElementById("openModsFolderBtn");
const rescanModsBtn = document.getElementById("rescanModsBtn");
const modsListEl = document.getElementById("modsList");

// Connection & tunnel
const coordinatorUrlEl = document.getElementById("coordinatorUrl");
const memberTokenEl = document.getElementById("memberToken");
const toggleTokenBtn = document.getElementById("toggleTokenBtn");
const hostAddressEl = document.getElementById("hostAddress");
const autoStartPlayitCheck = document.getElementById("autoStartPlayitCheck");
const bgMirrorSyncCheck = document.getElementById("bgMirrorSyncCheck");
const autoStartPlayitLabel = document.getElementById("autoStartPlayitLabel");
const bgMirrorSyncLabel = document.getElementById("bgMirrorSyncLabel");
const saveBtn = document.getElementById("saveBtn");
const osLabel = document.getElementById("osLabel");
const playitAgentStatusEl = document.getElementById("playitAgentStatus");
const playitToggleBtn = document.getElementById("playitToggleBtn");
const playitDownloadLink = document.getElementById("playitDownloadLink");
const playitClaimWrap = document.getElementById("playitClaimWrap");
const playitClaimLink = document.getElementById("playitClaimLink");
const playitGuideEl = document.getElementById("playitGuide");

// World & logs
const syncMirrorBtn = document.getElementById("syncMirrorBtn");
const importOwnerEl = document.getElementById("importOwnerName");
const importBtn = document.getElementById("importBtn");
const logsEl = document.getElementById("logs");
const clearLogsBtn = document.getElementById("clearLogsBtn");
const exportLogsBtn = document.getElementById("exportLogsBtn");

// Toast
const toastEl = document.getElementById("toast");
const toastDot = document.getElementById("toastDot");
const toastText = document.getElementById("toastText");

const LOCKED_PROPS = new Set([
  "server-ip",
  "server-port",
  "online-mode",
  "white-list",
  "enforce-whitelist",
]);

const STANDARD_INPUT_PROPS = [
  "motd",
  "difficulty",
  "gamemode",
  "max-players",
  "view-distance",
  "simulation-distance",
  "spawn-protection",
  "level-seed",
];

const TOGGLE_PROPS = [
  { key: "pvp", label: "PvP Combat", def: "true" },
  { key: "hardcore", label: "Hardcore Mode", def: "false" },
  { key: "allow-nether", label: "Allow Nether", def: "true" },
  { key: "allow-flight", label: "Allow Flight", def: "false" },
  { key: "enable-command-block", label: "Command Blocks", def: "false" },
  { key: "force-gamemode", label: "Force Gamemode", def: "false" },
  { key: "spawn-monsters", label: "Spawn Monsters", def: "true" },
  { key: "spawn-animals", label: "Spawn Animals", def: "true" },
  { key: "spawn-npcs", label: "Spawn Villagers / NPCs", def: "true" },
  { key: "generate-structures", label: "Generate Structures", def: "true" },
];

const DEFAULT_SERVER_PROPS = {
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

const ALL_STANDARD_KEYS = new Set([
  ...STANDARD_INPUT_PROPS,
  ...TOGGLE_PROPS.map((t) => t.key),
]);

let sessionRole = null; // null | "host" | "guest"
let latestPlayitStatus = null;
let selectedServerType = "vanilla";
let localServerProps = { ...DEFAULT_SERVER_PROPS };
let toastTimer = null;

function showToast(message, tone = "ok") {
  toastText.textContent = message;
  toastDot.style.background = tone === "err" ? "var(--danger)" : "var(--accent-bright)";
  toastEl.style.borderColor =
    tone === "err" ? "rgba(239, 68, 68, 0.45)" : "rgba(16, 185, 129, 0.45)";
  toastEl.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), 3600);
}

function appendLog(text) {
  logsEl.textContent += `${text}\n`;
  logsEl.scrollTop = logsEl.scrollHeight;
}

// --- Tabs ---
for (const btn of document.querySelectorAll(".sc-tab")) {
  btn.addEventListener("click", () => {
    const target = btn.dataset.tab;
    for (const b of document.querySelectorAll(".sc-tab")) {
      b.classList.toggle("sc-tab-active", b === btn);
    }
    for (const panel of document.querySelectorAll(".sc-panel")) {
      panel.classList.toggle("sc-panel-active", panel.id === `tab-${target}`);
    }
  });
}

// --- Header & Session UI ---
function updateSessionBadge() {
  if (sessionRole === "host") {
    navStatusBadge.className = "sc-badge sc-badge-green";
    navStatusBadge.innerHTML = `<span class="sc-pulse"></span>HOSTING`;
  } else if (sessionRole === "guest") {
    navStatusBadge.className = "sc-badge sc-badge-green";
    navStatusBadge.innerHTML = `<span class="sc-pulse"></span>CONNECTED (GUEST)`;
  } else {
    navStatusBadge.className = "sc-badge sc-badge-neutral";
    navStatusBadge.textContent = "IDLE";
  }
}

function updateBentoEngine() {
  const ver = (mcVersionEl.value || "1.21.4").trim();
  const minRam = Number(memoryMinMbEl.value) || 1024;
  const maxRam = Number(memoryMaxMbEl.value) || 2048;
  bentoEngine.textContent = `${selectedServerType.toUpperCase()} ${ver}`;
  bentoEngineMeta.textContent = `${minRam}–${maxRam} MB RAM · Per-host config`;
  navSubtitle.textContent = `${selectedServerType.toUpperCase()} ${ver} · Local Host Config`;
}

function updateButtons() {
  startBtn.disabled = sessionRole !== null || !eulaCheck.checked;
  handoverBtn.disabled = sessionRole !== "host";
  endBtn.disabled = sessionRole === null;
  endBtn.textContent = sessionRole === "guest" ? "Disconnect" : "End Session for Everyone";
  updateSessionBadge();
}

// --- Server Setup Editor ---
function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function renderModsScan(scan) {
  modsListEl.innerHTML = "";
  if (!scan || !scan.folderName) {
    modsCardTitle.textContent = "Auto-Detected Mods & Plugins";
    modsCardSub.innerHTML =
      "Vanilla servers do not load mods or plugins. Select <strong>Fabric</strong>, <strong>Paper</strong>, or <strong>Forge</strong> above to auto-manage <code>mods/</code> or <code>plugins/</code>.";
    modsCountBadge.className = "sc-badge sc-badge-neutral";
    modsCountBadge.textContent = "Vanilla";
    addModsBtn.disabled = true;
    openModsFolderBtn.disabled = true;
    return;
  }

  const isPlugins = scan.folderName === "plugins";
  modsCardTitle.textContent = isPlugins ? "Auto-Detected Plugins (plugins/)" : "Auto-Detected Mods (mods/)";
  modsCardSub.textContent = `Scanning ${scan.targetDir} — drop .jar files in or click + Add .jar`;
  addModsBtn.disabled = false;
  openModsFolderBtn.disabled = false;

  const items = scan.items || [];
  const hasWarn = (scan.warnings || []).length > 0;
  modsCountBadge.className = `sc-badge ${hasWarn ? "sc-badge-amber" : items.length > 0 ? "sc-badge-green" : "sc-badge-neutral"}`;
  modsCountBadge.textContent = `${items.length} ${isPlugins ? "plugin" : "mod"}${items.length === 1 ? "" : "s"}`;

  if (items.length === 0) {
    const empty = document.createElement("div");
    empty.style.fontSize = "0.83rem";
    empty.style.color = "var(--text-muted)";
    empty.style.padding = "0.4rem 0";
    empty.textContent = `No .jar files found in ${scan.folderName}/ yet.`;
    modsListEl.appendChild(empty);
    return;
  }

  for (const item of items) {
    const row = document.createElement("div");
    row.className = `sc-check-row ${item.validJar ? "sc-check-ok" : "sc-check-warn"}`;

    const left = document.createElement("div");
    left.style.minWidth = "0";

    const nameRow = document.createElement("div");
    nameRow.style.display = "flex";
    nameRow.style.alignItems = "center";
    nameRow.style.gap = "0.45rem";
    nameRow.style.flexWrap = "wrap";

    const nameEl = document.createElement("strong");
    nameEl.className = "mono";
    nameEl.textContent = item.filename;

    const statusBadge = document.createElement("span");
    statusBadge.className = `sc-badge ${item.validJar ? "sc-badge-green" : "sc-badge-red"}`;
    statusBadge.textContent = item.validJar ? "Verified JAR" : "Invalid JAR";

    nameRow.appendChild(nameEl);
    nameRow.appendChild(statusBadge);

    const meta = document.createElement("div");
    meta.className = "mono";
    meta.style.fontSize = "0.74rem";
    meta.style.color = "var(--text-muted)";
    meta.style.marginTop = "0.18rem";
    meta.textContent = `${formatBytes(item.size)} · sha256:${item.sha256.slice(0, 14)}…`;

    left.appendChild(nameRow);
    left.appendChild(meta);

    const rmBtn = document.createElement("button");
    rmBtn.type = "button";
    rmBtn.className = "sc-btn sc-btn-danger sc-btn-sm";
    rmBtn.textContent = "Remove";
    rmBtn.addEventListener("click", async () => {
      try {
        const nextScan = await api.removeMod(item.filename, selectedServerType);
        renderModsScan(nextScan);
        showToast(`Removed ${item.filename}`);
        await runReadinessCheck();
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    row.appendChild(left);
    row.appendChild(rmBtn);
    modsListEl.appendChild(row);
  }
}

async function refreshModsScan() {
  try {
    const scan = await api.scanMods(selectedServerType);
    renderModsScan(scan);
  } catch (err) {
    appendLog(`[Mods Scan Error] ${err.message}`);
  }
}

addModsBtn.addEventListener("click", async () => {
  try {
    const res = await api.addMods(selectedServerType);
    if (res?.scan) renderModsScan(res.scan);
    if (res && !res.canceled && res.added?.length) {
      showToast(`Added ${res.added.length} .jar file(s)`);
      await runReadinessCheck();
    }
  } catch (err) {
    showToast(err.message, "err");
  }
});

openModsFolderBtn.addEventListener("click", async () => {
  try {
    await api.openModsFolder(selectedServerType);
  } catch (err) {
    showToast(err.message, "err");
  }
});

rescanModsBtn.addEventListener("click", async () => {
  await refreshModsScan();
  showToast("Rescanned local folder");
});

function setSelectedLoader(loader, skipScan = false) {
  selectedServerType = loader;
  for (const card of loaderGrid.querySelectorAll(".sc-loader-card")) {
    card.classList.toggle("sc-loader-card-active", card.dataset.loader === loader);
  }
  updateBentoEngine();
  if (!skipScan) {
    void refreshModsScan();
  }
}

for (const card of loaderGrid.querySelectorAll(".sc-loader-card")) {
  card.addEventListener("click", () => setSelectedLoader(card.dataset.loader));
}

function renderPropToggles() {
  propTogglesEl.innerHTML = "";
  for (const item of TOGGLE_PROPS) {
    const isOn = (localServerProps[item.key] ?? item.def) === "true";
    const label = document.createElement("label");
    label.className = `sc-toggle-card ${isOn ? "is-on" : ""}`;

    const span = document.createElement("span");
    span.textContent = item.label;

    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = isOn;
    input.addEventListener("change", () => {
      localServerProps[item.key] = input.checked ? "true" : "false";
      label.classList.toggle("is-on", input.checked);
    });

    label.appendChild(span);
    label.appendChild(input);
    propTogglesEl.appendChild(label);
  }
}

function renderCustomProps() {
  customPropsListEl.innerHTML = "";
  for (const [k, v] of Object.entries(localServerProps)) {
    if (ALL_STANDARD_KEYS.has(k)) continue;
    const chip = document.createElement("span");
    chip.className = "sc-chip mono";

    const text = document.createElement("span");
    text.textContent = `${k}=${v}`;

    const rm = document.createElement("button");
    rm.type = "button";
    rm.textContent = "×";
    rm.setAttribute("aria-label", `Remove ${k}`);
    rm.addEventListener("click", () => {
      delete localServerProps[k];
      renderCustomProps();
    });

    chip.appendChild(text);
    chip.appendChild(rm);
    customPropsListEl.appendChild(chip);
  }
}

function populateServerPropertiesUI(props) {
  localServerProps = { ...DEFAULT_SERVER_PROPS, ...(props || {}) };
  for (const key of STANDARD_INPUT_PROPS) {
    const el = document.getElementById(`prop-${key}`);
    if (el) {
      el.value = localServerProps[key] ?? "";
    }
  }
  renderPropToggles();
  renderCustomProps();
}

function collectServerPropertiesFromUI() {
  const next = { ...localServerProps };
  for (const key of STANDARD_INPUT_PROPS) {
    const el = document.getElementById(`prop-${key}`);
    if (!el) continue;
    const val = el.value.trim();
    if (val === "") {
      delete next[key];
    } else {
      next[key] = val;
    }
  }
  return next;
}

addCustomPropBtn.addEventListener("click", () => {
  const key = customPropKeyEl.value.trim();
  const val = customPropValEl.value.trim();
  if (!key) return;
  if (LOCKED_PROPS.has(key.toLowerCase())) {
    showToast(`"${key}" is security-enforced by SharedCraft and cannot be overridden`, "err");
    return;
  }
  localServerProps[key] = val;
  customPropKeyEl.value = "";
  customPropValEl.value = "";
  renderCustomProps();
});

resetServerBtn.addEventListener("click", () => {
  setSelectedLoader("vanilla");
  mcVersionEl.value = "1.21.4";
  loaderVersionEl.value = "";
  memoryMinMbEl.value = "1024";
  memoryMaxMbEl.value = "2048";
  maxCrashRestartsEl.value = "3";
  populateServerPropertiesUI({ ...DEFAULT_SERVER_PROPS });
  updateBentoEngine();
  showToast("Reset local server setup to defaults (click Save to persist)");
});

saveServerBtn.addEventListener("click", async () => {
  const serverProperties = collectServerPropertiesFromUI();
  await api.saveConfig({
    serverType: selectedServerType,
    mcVersion: mcVersionEl.value.trim() || "1.21.4",
    loaderVersion: loaderVersionEl.value.trim(),
    memoryMinMb: Number(memoryMinMbEl.value) || 1024,
    memoryMaxMb: Number(memoryMaxMbEl.value) || 2048,
    maxCrashRestarts: Number(maxCrashRestartsEl.value) || 3,
    serverProperties,
  });
  updateBentoEngine();
  showToast("Local server setup saved");
  await runReadinessCheck();
});

// --- Playit & Readiness ---
function renderPlayitStatus(st) {
  latestPlayitStatus = st;
  if (!st) return;
  if (!st.installed) {
    playitAgentStatusEl.textContent = "Not installed — install from playit.gg/download or enter a manual address.";
    playitAgentStatusEl.style.color = "#fcd34d";
    playitToggleBtn.disabled = true;
    playitToggleBtn.textContent = "playit Not Found";
    bentoPlayit.textContent = hostAddressEl.value ? "Manual Tunnel" : "Not Installed";
    bentoPlayit.style.color = hostAddressEl.value ? "var(--text)" : "#fcd34d";
    bentoPlayitMeta.textContent = hostAddressEl.value || "Install playit.gg to host remotely";
  } else if (st.running) {
    playitAgentStatusEl.textContent = `Running (PID ${st.pid})${st.detectedAddress ? ` · ${st.detectedAddress}` : ""}`;
    playitAgentStatusEl.style.color = "var(--accent-bright)";
    playitToggleBtn.disabled = false;
    playitToggleBtn.textContent = "Stop playit Agent";
    bentoPlayit.textContent = "Running";
    bentoPlayit.style.color = "var(--accent-bright)";
    bentoPlayitMeta.textContent = st.detectedAddress || hostAddressEl.value || `PID ${st.pid} · Port 25565`;
  } else {
    playitAgentStatusEl.textContent = `Installed (${st.binaryPath}) — stopped (auto-starts when hosting)`;
    playitAgentStatusEl.style.color = "var(--text-muted)";
    playitToggleBtn.disabled = false;
    playitToggleBtn.textContent = "Start playit Agent";
    bentoPlayit.textContent = "Ready";
    bentoPlayit.style.color = "var(--text)";
    bentoPlayitMeta.textContent = hostAddressEl.value || "Auto-starts when you host";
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
    row.className = `sc-check-row sc-check-${item.status}`;

    const left = document.createElement("strong");
    left.textContent = `${item.status === "ok" ? "✓" : item.status === "warn" ? "!" : "✕"} ${item.label}`;
    left.style.color =
      item.status === "ok"
        ? "var(--accent-bright)"
        : item.status === "warn"
          ? "#fcd34d"
          : "#fca5a5";

    const right = document.createElement("span");
    right.textContent = item.detail;
    right.style.color = "#c9d1d9";
    right.style.textAlign = "right";

    row.appendChild(left);
    row.appendChild(right);
    readinessListEl.appendChild(row);
  }

  if (errors > 0) {
    readinessSummaryEl.className = "sc-badge sc-badge-red";
    readinessSummaryEl.textContent = `${errors} action(s) needed`;
  } else if (warns > 0) {
    readinessSummaryEl.className = "sc-badge sc-badge-amber";
    readinessSummaryEl.textContent = `Ready (${warns} notice)`;
  } else {
    readinessSummaryEl.className = "sc-badge sc-badge-green";
    readinessSummaryEl.textContent = "All checks passed";
  }

  if (report.overview?.me) {
    navAccountBadge.style.display = "inline-flex";
    navAccountBadge.className = `sc-badge ${report.overview.me.role === "admin" ? "sc-badge-green" : "sc-badge-neutral"}`;
    navAccountBadge.textContent = `${report.overview.me.minecraftName} · ${report.overview.me.canHost ? "Host" : "Guest"}`;
  }

  // Update Bento World tile
  const remoteVer = report.overview?.latest?.version ?? 0;
  const localVer = report.localState?.baseVersion ?? 0;
  if (remoteVer === 0) {
    bentoWorld.textContent = "No World Yet";
    bentoWorld.style.color = "#fcd34d";
    bentoWorldMeta.textContent = "Import or host to create v1";
  } else if (localVer === remoteVer && !report.localState?.unsyncedChanges) {
    bentoWorld.textContent = `v${localVer} Synced`;
    bentoWorld.style.color = "var(--accent-bright)";
    bentoWorldMeta.textContent = "Local files match cloud";
  } else {
    bentoWorld.textContent = `Local v${localVer} / Cloud v${remoteVer}`;
    bentoWorld.style.color = "#fcd34d";
    bentoWorldMeta.textContent = "Will auto-sync on start";
  }

  if (report.playitStatus) {
    renderPlayitStatus(report.playitStatus);
  }
}

async function runReadinessCheck() {
  readinessSummaryEl.className = "sc-badge sc-badge-neutral";
  readinessSummaryEl.textContent = "Checking...";
  try {
    const report = await api.checkReadiness();
    renderReadiness(report);
  } catch (err) {
    readinessSummaryEl.className = "sc-badge sc-badge-red";
    readinessSummaryEl.textContent = `Check failed`;
    appendLog(`[Readiness Error] ${err.message}`);
  }
}

function renderPlayitGuide(guide) {
  osLabel.textContent = guide.platform;
  playitGuideEl.innerHTML = "";
  for (const method of guide.methods) {
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = method.title;
    details.appendChild(summary);

    const ol = document.createElement("ol");
    for (const step of method.steps) {
      const li = document.createElement("li");
      li.textContent = step;
      ol.appendChild(li);
    }
    details.appendChild(ol);

    if (method.command) {
      const pre = document.createElement("pre");
      pre.textContent = method.command;
      details.appendChild(pre);
    }
    playitGuideEl.appendChild(details);
  }
}

// --- Connection Toggle Styling ---
function syncCheckboxCard(checkbox, label) {
  label.classList.toggle("is-on", checkbox.checked);
}
autoStartPlayitCheck.addEventListener("change", () =>
  syncCheckboxCard(autoStartPlayitCheck, autoStartPlayitLabel)
);
bgMirrorSyncCheck.addEventListener("change", () =>
  syncCheckboxCard(bgMirrorSyncCheck, bgMirrorSyncLabel)
);

toggleTokenBtn.addEventListener("click", () => {
  const isPass = memberTokenEl.type === "password";
  memberTokenEl.type = isPass ? "text" : "password";
  toggleTokenBtn.textContent = isPass ? "Hide" : "Show";
});

copyAddrBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText("127.0.0.1:25570");
    showToast("Copied 127.0.0.1:25570 to clipboard");
  } catch {
    showToast("Could not access clipboard", "err");
  }
});

// --- External Links ---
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

// --- Actions ---
playitToggleBtn.addEventListener("click", async () => {
  try {
    playitToggleBtn.disabled = true;
    const st = latestPlayitStatus?.running ? await api.stopPlayit() : await api.startPlayit();
    renderPlayitStatus(st);
    showToast(st.running ? "playit agent started" : "playit agent stopped");
  } catch (err) {
    appendLog(`[playit Error] ${err.message}`);
    showToast(err.message, "err");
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
      showToast(`Local world synced to v${res.version}`);
    } else {
      statusText.textContent = `Local sync skipped (${res.reason || "up to date"})`;
      showToast(`Already up to date`);
    }
    await runReadinessCheck();
  } catch (err) {
    statusText.textContent = `Sync error: ${err.message}`;
    appendLog(`[MirrorSync Error] ${err.message}`);
    showToast(err.message, "err");
  } finally {
    syncMirrorBtn.disabled = false;
    progressWrap.style.display = "none";
  }
});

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
    autoStartPlayit: autoStartPlayitCheck.checked,
    backgroundMirrorSync: bgMirrorSyncCheck.checked,
  });
  memberTokenEl.value = "";
  memberTokenEl.placeholder = "(token saved — leave blank to keep)";
  showToast("Connection settings saved");
  await runReadinessCheck();
});

startBtn.addEventListener("click", async () => {
  try {
    statusText.textContent = "Starting session...";
    startBtn.disabled = true;
    const res = await api.startSession();
    progressWrap.style.display = "none";
    if (res.role === "host") {
      sessionRole = "host";
      statusText.textContent = `Hosting ${selectedServerType.toUpperCase()} ${mcVersionEl.value} (epoch #${res.lock.epoch}, base v${res.baseVersion})`;
      appendLog(`[SharedCraft] Hosting started (epoch ${res.lock.epoch}).`);
      showToast("Hosting started — connect Minecraft to 127.0.0.1:25570");
    } else if (res.lock) {
      sessionRole = "guest";
      statusText.textContent = `Joined as guest — ${res.lock.hostName} is hosting (${res.lock.address})`;
      appendLog(`[SharedCraft] Joined as guest. Connect Minecraft to 127.0.0.1:25570.`);
      showToast(`Joined ${res.lock.hostName}'s session`);
    } else {
      sessionRole = null;
      statusText.textContent = "Guest — no active host right now";
      appendLog(`[SharedCraft] No active host session right now.`);
      showToast("No active host session right now", "err");
    }
  } catch (err) {
    progressWrap.style.display = "none";
    statusText.textContent = `Error: ${err.message}`;
    appendLog(`[Error] ${err.message}`);
    showToast(err.message, "err");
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
    progressWrap.style.display = "none";
    sessionRole = null;
    if (res && res.committedVersion) {
      statusText.textContent =
        reason === "handover"
          ? `Handed over at v${res.committedVersion}`
          : `Session ended cleanly at v${res.committedVersion}`;
      appendLog(`[SharedCraft] Stopped (${reason}) and committed v${res.committedVersion} (${res.size} bytes).`);
      showToast(`Saved & committed world v${res.committedVersion}`);
    } else {
      statusText.textContent = "Disconnected";
      showToast("Disconnected from session");
    }
    await runReadinessCheck();
  } catch (err) {
    progressWrap.style.display = "none";
    statusText.textContent = `Stop error: ${err.message}`;
    appendLog(`[Error] ${err.message}`);
    showToast(err.message, "err");
  } finally {
    updateButtons();
  }
}

handoverBtn.addEventListener("click", () => void handleStop("handover"));
endBtn.addEventListener("click", () => void handleStop("end_session"));

importBtn.addEventListener("click", async () => {
  try {
    importBtn.disabled = true;
    statusText.textContent = "Validating, backing up & importing world as v1...";
    const res = await api.importWorld(importOwnerEl.value);
    progressWrap.style.display = "none";
    if (res && !res.canceled) {
      statusText.textContent = `Imported as v${res.committedVersion} (MC ${res.mcVersion || "unknown"})`;
      appendLog(`[Import] Success! Uploaded v${res.committedVersion}. Backup saved at ${res.backupPath}`);
      showToast(`World imported as v${res.committedVersion}!`);
      await runReadinessCheck();
    } else {
      statusText.textContent = "Import canceled";
    }
  } catch (err) {
    progressWrap.style.display = "none";
    statusText.textContent = `Import error: ${err.message}`;
    appendLog(`[Import Error] ${err.message}`);
    showToast(err.message, "err");
  } finally {
    importBtn.disabled = false;
  }
});

clearLogsBtn.addEventListener("click", () => {
  logsEl.textContent = "";
  showToast("Console cleared");
});

exportLogsBtn.addEventListener("click", async () => {
  try {
    const res = await api.exportLogs();
    if (res && !res.canceled) {
      appendLog(`[Logs] Exported redacted session log to ${res.exportedPath}`);
      showToast("Exported redacted session logs");
    }
  } catch (err) {
    appendLog(`[Logs Error] ${err.message}`);
    showToast(err.message, "err");
  }
});

// --- Events from Main Process ---
api.onPlayitStatus((st) => renderPlayitStatus(st));
api.onLog((ev) => appendLog(`[${ev.stream}] ${ev.line}`));
api.onProgress(({ stage, progress }) => {
  const pct = Math.max(0, Math.min(100, Number(progress.percent) || 0));
  progressWrap.style.display = "block";
  progressStage.textContent = stage === "upload" ? "Uploading world archive" : "Downloading world archive";
  progressPct.textContent = `${pct}%`;
  progressFill.style.width = `${pct}%`;
  statusText.textContent = `${stage}: ${pct}%`;
});

// --- Init ---
async function init() {
  const [cfg, guide] = await Promise.all([api.getConfig(), api.getPlayitGuide()]);
  coordinatorUrlEl.value = cfg.coordinatorUrl || "";
  hostAddressEl.value = cfg.hostAddress || "";
  setSelectedLoader(cfg.serverType || "vanilla");
  mcVersionEl.value = cfg.mcVersion || "1.21.4";
  loaderVersionEl.value = cfg.loaderVersion || "";
  memoryMinMbEl.value = String(cfg.memoryMinMb ?? 1024);
  memoryMaxMbEl.value = String(cfg.memoryMaxMb ?? 2048);
  maxCrashRestartsEl.value = String(cfg.maxCrashRestarts ?? 3);
  populateServerPropertiesUI(cfg.serverProperties);

  if (cfg.hasToken) {
    memberTokenEl.placeholder = "(token saved — leave blank to keep)";
  }
  eulaCheck.checked = Boolean(cfg.eulaAccepted);
  autoStartPlayitCheck.checked = cfg.autoStartPlayit !== false;
  bgMirrorSyncCheck.checked = cfg.backgroundMirrorSync !== false;
  syncCheckboxCard(autoStartPlayitCheck, autoStartPlayitLabel);
  syncCheckboxCard(bgMirrorSyncCheck, bgMirrorSyncLabel);

  renderPlayitGuide(guide);
  updateBentoEngine();
  updateButtons();
  await runReadinessCheck();
}

void init();
