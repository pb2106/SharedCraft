const api = window.sharedcraft;

const coordinatorUrlEl = document.getElementById("coordinatorUrl");
const memberTokenEl = document.getElementById("memberToken");
const hostAddressEl = document.getElementById("hostAddress");
const mcVersionEl = document.getElementById("mcVersion");
const saveBtn = document.getElementById("saveBtn");
const eulaCheck = document.getElementById("eulaCheck");
const eulaLink = document.getElementById("eulaLink");
const startBtn = document.getElementById("startBtn");
const stopBtn = document.getElementById("stopBtn");
const statusText = document.getElementById("statusText");
const logsEl = document.getElementById("logs");

let running = false;

function appendLog(text) {
  logsEl.textContent += `${text}\n`;
  logsEl.scrollTop = logsEl.scrollHeight;
}

function updateButtons() {
  startBtn.disabled = running || !eulaCheck.checked;
  stopBtn.disabled = !running;
}

async function init() {
  const cfg = await api.getConfig();
  coordinatorUrlEl.value = cfg.coordinatorUrl || "";
  hostAddressEl.value = cfg.hostAddress || "";
  mcVersionEl.value = cfg.mcVersion || "1.21.4";
  if (cfg.hasToken) {
    memberTokenEl.placeholder = "(token saved — leave blank to keep)";
  }
  eulaCheck.checked = Boolean(cfg.eulaAccepted);
  updateButtons();
}

eulaLink.addEventListener("click", (e) => {
  e.preventDefault();
  api.openEulaLink();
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
      running = true;
      statusText.textContent = `Hosting (epoch ${res.lock.epoch}, base v${res.baseVersion})`;
      appendLog(`[SharedCraft] Hosting started (epoch ${res.lock.epoch}).`);
    } else {
      running = false;
      statusText.textContent = res.lock
        ? `Guest — ${res.lock.hostName} is hosting (${res.lock.address})`
        : "Guest — no active host";
      appendLog(`[SharedCraft] Joined as guest.`);
    }
  } catch (err) {
    statusText.textContent = `Error: ${err.message}`;
    appendLog(`[Error] ${err.message}`);
  } finally {
    updateButtons();
  }
});

stopBtn.addEventListener("click", async () => {
  try {
    statusText.textContent = "Stopping server, zipping & uploading...";
    stopBtn.disabled = true;
    const res = await api.stopSession();
    running = false;
    statusText.textContent = `Synced version v${res.committedVersion}`;
    appendLog(`[SharedCraft] Stopped and committed v${res.committedVersion} (${res.size} bytes).`);
  } catch (err) {
    statusText.textContent = `Stop error: ${err.message}`;
    appendLog(`[Error] ${err.message}`);
  } finally {
    updateButtons();
  }
});

api.onLog((ev) => appendLog(`[${ev.stream}] ${ev.line}`));
api.onProgress(({ stage, progress }) => {
  statusText.textContent = `${stage}: ${progress.percent}%`;
});

void init();
