"use client";

import { useCallback, useEffect, useState } from "react";
import type {
  DashboardOverviewResponse,
  PublicMember,
  ServerType,
  Settings,
} from "@sharedcraft/shared";

type TabId = "overview" | "versions" | "settings" | "members";

function formatRelativeTime(iso: string | null | undefined, nowMs: number): string {
  if (!iso) return "—";
  const diffSec = Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 1000));
  if (diffSec < 5) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const LOADER_META: Array<{ id: ServerType; label: string; desc: string }> = [
  { id: "vanilla", label: "Vanilla", desc: "Official Mojang server" },
  { id: "fabric", label: "Fabric", desc: "Lightweight mod loader" },
  { id: "paper", label: "Paper", desc: "High-perf plugins" },
  { id: "forge", label: "Forge", desc: "Classic modpacks" },
];

export default function DashboardClient() {
  const [tokenInput, setTokenInput] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);

  const [overview, setOverview] = useState<DashboardOverviewResponse | null>(null);
  const [members, setMembers] = useState<PublicMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [activeTab, setActiveTab] = useState<TabId>("overview");
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [toast, setToast] = useState<{ text: string; tone: "ok" | "err" } | null>(null);
  const [revealedToken, setRevealedToken] = useState<{ name: string; token: string } | null>(null);
  const [confirmRestoreVer, setConfirmRestoreVer] = useState<number | null>(null);

  // Admin form states
  const [newMcName, setNewMcName] = useState("");
  const [newRole, setNewRole] = useState<"member" | "admin">("member");
  const [newCanHost, setNewCanHost] = useState(true);
  const [settingsDraft, setSettingsDraft] = useState<Settings | null>(null);
  const [whitelistInput, setWhitelistInput] = useState("");
  const [customPropKey, setCustomPropKey] = useState("");
  const [customPropVal, setCustomPropVal] = useState("");
  const [modName, setModName] = useState("");
  const [modSha256, setModSha256] = useState("");
  const [modUrl, setModUrl] = useState("");

  const LOCKED_PROPS = new Set([
    "server-ip",
    "server-port",
    "online-mode",
    "white-list",
    "enforce-whitelist",
  ]);
  const STANDARD_PROPS = new Set([
    "motd",
    "difficulty",
    "gamemode",
    "max-players",
    "view-distance",
    "simulation-distance",
    "level-seed",
    "spawn-protection",
    "pvp",
    "hardcore",
    "allow-nether",
    "allow-flight",
    "enable-command-block",
    "force-gamemode",
    "spawn-monsters",
    "spawn-animals",
    "spawn-npcs",
    "generate-structures",
  ]);

  function getProp(key: string, fallback: string): string {
    return settingsDraft?.serverProperties?.[key] ?? fallback;
  }

  function setProp(key: string, value: string) {
    if (!settingsDraft) return;
    const next = { ...(settingsDraft.serverProperties ?? {}) };
    if (value === "") {
      delete next[key];
    } else {
      next[key] = value;
    }
    setSettingsDraft({ ...settingsDraft, serverProperties: next });
  }

  function addCustomProp() {
    if (!settingsDraft) return;
    const key = customPropKey.trim();
    const val = customPropVal.trim();
    if (!key) return;
    if (LOCKED_PROPS.has(key.toLowerCase())) {
      showToast(`"${key}" is security-enforced by SharedCraft and cannot be overridden`, "err");
      return;
    }
    setProp(key, val);
    setCustomPropKey("");
    setCustomPropVal("");
  }

  function addModEntry() {
    if (!settingsDraft) return;
    const name = modName.trim();
    const sha256 = modSha256.trim().toLowerCase();
    const url = modUrl.trim();
    if (!name || !/^[a-f0-9]{64}$/.test(sha256)) {
      showToast("Mod/plugin needs a filename and valid 64-char SHA-256 hash", "err");
      return;
    }
    const filename = name.endsWith(".jar") ? name : `${name}.jar`;
    setSettingsDraft({
      ...settingsDraft,
      mods: [
        ...(settingsDraft.mods ?? []),
        { name, filename, sha256, ...(url ? { url } : {}) },
      ],
    });
    setModName("");
    setModSha256("");
    setModUrl("");
  }

  function removeModEntry(index: number) {
    if (!settingsDraft) return;
    setSettingsDraft({
      ...settingsDraft,
      mods: settingsDraft.mods.filter((_, idx) => idx !== index),
    });
  }

  const showToast = useCallback((text: string, tone: "ok" | "err" = "ok") => {
    setToast({ text, tone });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(id);
  }, [toast]);

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const fetchOverview = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      const res = await fetch("/api/dashboard/overview", { cache: "no-store" });
      if (res.status === 401) {
        setOverview(null);
        setLoading(false);
        return;
      }
      if (!res.ok) return;
      const data = (await res.json()) as DashboardOverviewResponse;
      setOverview(data);
      setSettingsDraft((prev) => prev ?? data.settings);

      if (data.me.role === "admin") {
        const mRes = await fetch("/api/members", { cache: "no-store" });
        if (mRes.ok) {
          const mData = (await mRes.json()) as { members: PublicMember[] };
          setMembers(mData.members);
        }
      }
    } finally {
      setLoading(false);
      if (manual) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void fetchOverview();
    const id = setInterval(() => void fetchOverview(), 10_000);
    return () => clearInterval(id);
  }, [fetchOverview]);

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(`${label} copied to clipboard`);
    } catch {
      showToast("Clipboard permission denied", "err");
    }
  }

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setAuthError(null);
    setSigningIn(true);
    try {
      const res = await fetch("/api/dashboard/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: tokenInput.trim() }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setAuthError(data.error ?? "Invalid or revoked token");
        return;
      }
      setTokenInput("");
      setLoading(true);
      await fetchOverview();
    } finally {
      setSigningIn(false);
    }
  }

  async function handleLogout() {
    await fetch("/api/dashboard/logout", { method: "POST" });
    setOverview(null);
    setMembers([]);
    setSettingsDraft(null);
    setRevealedToken(null);
    setActiveTab("overview");
  }

  async function handleCreateMember(e: React.FormEvent) {
    e.preventDefault();
    const res = await fetch("/api/members", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        minecraftName: newMcName.trim(),
        role: newRole,
        canHost: newCanHost,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      token?: string;
      member?: PublicMember;
    };
    if (!res.ok || !data.token || !data.member) {
      showToast(data.error ?? "Failed to add member", "err");
      return;
    }
    setNewMcName("");
    setRevealedToken({ name: data.member.minecraftName, token: data.token });
    showToast(`Created ${data.member.minecraftName}`);
    await fetchOverview();
  }

  async function handleRotate(id: string, name: string) {
    const res = await fetch(`/api/members/${encodeURIComponent(id)}/rotate`, { method: "POST" });
    const data = (await res.json().catch(() => ({}))) as { error?: string; token?: string };
    if (!res.ok || !data.token) {
      showToast(data.error ?? "Failed to rotate token", "err");
      return;
    }
    setRevealedToken({ name, token: data.token });
    showToast(`Rotated token for ${name} — old token invalidated`);
    await fetchOverview();
  }

  async function handleRevoke(id: string, name: string) {
    const res = await fetch(`/api/members/${encodeURIComponent(id)}/revoke`, { method: "POST" });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      showToast(data.error ?? "Failed to revoke member", "err");
      return;
    }
    showToast(`Revoked access for ${name}`);
    await fetchOverview();
  }

  function addWhitelistChip() {
    if (!settingsDraft) return;
    const trimmed = whitelistInput.trim();
    if (!trimmed) return;
    if (!/^[A-Za-z0-9_]{3,16}$/.test(trimmed)) {
      showToast("Minecraft usernames must be 3–16 letters, numbers, or underscores", "err");
      return;
    }
    if (!settingsDraft.whitelist.includes(trimmed)) {
      setSettingsDraft({ ...settingsDraft, whitelist: [...settingsDraft.whitelist, trimmed] });
    }
    setWhitelistInput("");
  }

  function removeWhitelistChip(name: string) {
    if (!settingsDraft) return;
    setSettingsDraft({
      ...settingsDraft,
      whitelist: settingsDraft.whitelist.filter((w) => w !== name),
    });
  }

  async function handleSaveSettings(e: React.FormEvent) {
    e.preventDefault();
    if (!settingsDraft) return;
    const res = await fetch("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(settingsDraft),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string; settings?: Settings };
    if (!res.ok) {
      showToast(data.error ?? "Failed to save settings", "err");
      return;
    }
    if (data.settings) setSettingsDraft(data.settings);
    showToast("Settings & whitelist saved — running host reloads live");
    await fetchOverview();
  }

  async function handleRestore(version: number) {
    const res = await fetch("/api/versions/restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetVersion: version }),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string; version?: number };
    setConfirmRestoreVer(null);
    if (!res.ok) {
      showToast(data.error ?? "Restore failed", "err");
      return;
    }
    showToast(`Restored v${version} as new latest version v${data.version}`);
    await fetchOverview();
  }

  async function handleConnectDrive() {
    const res = await fetch("/api/drive/oauth/start", { method: "POST" });
    const data = (await res.json().catch(() => ({}))) as { authUrl?: string; error?: string };
    if (!res.ok || !data.authUrl) {
      showToast(data.error ?? "Google Drive OAuth env vars are not configured on server", "err");
      return;
    }
    window.open(data.authUrl, "_blank", "noopener,noreferrer");
    showToast("Opened Google Drive authorization in a new tab");
  }

  // --- Loading Skeleton ---
  if (loading) {
    return (
      <main style={{ minHeight: "100vh", display: "grid", placeItems: "center" }}>
        <div style={{ textAlign: "center", color: "var(--text-muted)" }}>
          <img
            src="/icon.jpg"
            alt="SharedCraft"
            width={64}
            height={64}
            style={{ borderRadius: "50%", border: "2px solid var(--accent)", marginBottom: "0.85rem" }}
          />
          <div style={{ fontSize: "0.95rem" }}>Connecting to SharedCraft Coordinator...</div>
        </div>
      </main>
    );
  }

  // --- Luxury Sign-In Screen ---
  if (!overview) {
    return (
      <main
        style={{
          minHeight: "100vh",
          display: "grid",
          placeItems: "center",
          padding: "1.5rem",
        }}
      >
        <div className="sc-card" style={{ width: "100%", maxWidth: 430, padding: "2rem" }}>
          <div style={{ textAlign: "center", marginBottom: "1.6rem" }}>
            <div
              style={{
                display: "inline-block",
                padding: 4,
                borderRadius: "50%",
                background: "linear-gradient(135deg, rgba(16,185,129,0.7), rgba(56,189,248,0.25))",
                boxShadow: "0 0 36px rgba(16, 185, 129, 0.28)",
              }}
            >
              <img
                src="/icon.jpg"
                alt="SharedCraft"
                width={84}
                height={84}
                style={{ display: "block", borderRadius: "50%" }}
              />
            </div>
            <h1 style={{ margin: "1rem 0 0.35rem", fontSize: "1.55rem", letterSpacing: "-0.02em" }}>
              SharedCraft
            </h1>
            <p style={{ margin: 0, color: "var(--text-muted)", fontSize: "0.9rem" }}>
              Sign in with your Admin or Member token
            </p>
          </div>

          <form onSubmit={handleLogin}>
            <label
              htmlFor="sc-token"
              style={{ display: "block", fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "0.4rem" }}
            >
              Access Token
            </label>
            <div style={{ position: "relative" }}>
              <input
                id="sc-token"
                className="sc-input mono"
                type={showToken ? "text" : "password"}
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="sc_..."
                autoFocus
                required
                style={{ paddingRight: "4.2rem" }}
              />
              <button
                type="button"
                onClick={() => setShowToken((s) => !s)}
                style={{
                  position: "absolute",
                  right: 8,
                  top: "50%",
                  transform: "translateY(-50%)",
                  background: "transparent",
                  border: "none",
                  color: "var(--text-muted)",
                  fontSize: "0.78rem",
                  cursor: "pointer",
                }}
              >
                {showToken ? "Hide" : "Show"}
              </button>
            </div>

            {authError && (
              <div
                style={{
                  marginTop: "0.75rem",
                  padding: "0.55rem 0.75rem",
                  borderRadius: 8,
                  background: "var(--danger-dim)",
                  border: "1px solid rgba(239,68,68,0.3)",
                  color: "#fca5a5",
                  fontSize: "0.84rem",
                }}
              >
                {authError}
              </div>
            )}

            <button
              type="submit"
              disabled={signingIn}
              className="sc-btn sc-btn-primary"
              style={{ width: "100%", marginTop: "1rem", padding: "0.68rem" }}
            >
              {signingIn ? "Verifying token..." : "Sign In to Dashboard"}
            </button>
          </form>

          <div
            style={{
              marginTop: "1.4rem",
              paddingTop: "1rem",
              borderTop: "1px solid var(--border)",
              display: "flex",
              justifyContent: "center",
              gap: "0.5rem",
              flexWrap: "wrap",
            }}
          >
            <span className="sc-badge sc-badge-neutral">HttpOnly Session</span>
            <span className="sc-badge sc-badge-neutral">SHA-256 Auth</span>
            <span className="sc-badge sc-badge-neutral">CSRF Protected</span>
          </div>
        </div>
      </main>
    );
  }

  const isAdmin = overview.me.role === "admin";
  const isOnline = Boolean(overview.lock);

  return (
    <>
      {/* Sticky Top Bar */}
      <nav className="sc-nav">
        <div className="sc-nav-inner">
          <div style={{ display: "flex", alignItems: "center", gap: "0.8rem" }}>
            <img
              src="/icon.jpg"
              alt="SharedCraft"
              width={38}
              height={38}
              style={{ borderRadius: "50%", border: "1.5px solid var(--accent)" }}
            />
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: "0.55rem" }}>
                <strong style={{ fontSize: "1.05rem", letterSpacing: "-0.01em" }}>SharedCraft</strong>
                {isOnline ? (
                  <span className="sc-badge sc-badge-green">
                    <span className="sc-pulse" />
                    LIVE · {overview.lock?.hostName}
                  </span>
                ) : (
                  <span className="sc-badge sc-badge-neutral">UNLOCKED</span>
                )}
              </div>
              <div style={{ fontSize: "0.78rem", color: "var(--text-muted)" }}>
                {overview.settings.serverType.toUpperCase()} {overview.settings.mcVersion}
              </div>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "0.6rem" }}>
            <span className={`sc-badge ${isAdmin ? "sc-badge-green" : "sc-badge-neutral"}`}>
              {overview.me.minecraftName} · {isAdmin ? "Admin" : "Read-only"}
            </span>
            <button
              onClick={() => void fetchOverview(true)}
              className="sc-btn sc-btn-secondary sc-btn-sm"
              disabled={refreshing}
            >
              {refreshing ? "Syncing..." : "Refresh"}
            </button>
            <button onClick={handleLogout} className="sc-btn sc-btn-secondary sc-btn-sm">
              Sign Out
            </button>
          </div>
        </div>
      </nav>

      <main className="sc-shell">
        {/* One-Time Revealed Token Banner */}
        {revealedToken && (
          <div
            className="sc-card"
            style={{
              marginBottom: "1.25rem",
              borderColor: "rgba(245, 158, 11, 0.45)",
              background: "linear-gradient(180deg, rgba(245,158,11,0.12), rgba(12,17,23,0.95))",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "1rem", flexWrap: "wrap" }}>
              <div>
                <div style={{ fontSize: "0.82rem", color: "#fcd34d", fontWeight: 600, marginBottom: "0.25rem" }}>
                  One-Time Access Token for {revealedToken.name} (shown once — copy now)
                </div>
                <code style={{ fontSize: "0.92rem", wordBreak: "break-all" }}>{revealedToken.token}</code>
              </div>
              <div style={{ display: "flex", gap: "0.5rem" }}>
                <button
                  className="sc-btn sc-btn-primary sc-btn-sm"
                  onClick={() => void copyText(revealedToken.token, `${revealedToken.name}'s token`)}
                >
                  Copy Token
                </button>
                <button
                  className="sc-btn sc-btn-secondary sc-btn-sm"
                  onClick={() => setRevealedToken(null)}
                >
                  Dismiss
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Navigation Tabs */}
        <div className="sc-tabs" role="tablist">
          <button
            className={`sc-tab ${activeTab === "overview" ? "sc-tab-active" : ""}`}
            onClick={() => setActiveTab("overview")}
          >
            Overview
          </button>
          <button
            className={`sc-tab ${activeTab === "versions" ? "sc-tab-active" : ""}`}
            onClick={() => setActiveTab("versions")}
          >
            Versions ({overview.history.length})
          </button>
          {isAdmin && (
            <>
              <button
                className={`sc-tab ${activeTab === "settings" ? "sc-tab-active" : ""}`}
                onClick={() => setActiveTab("settings")}
              >
                Settings &amp; Whitelist
              </button>
              <button
                className={`sc-tab ${activeTab === "members" ? "sc-tab-active" : ""}`}
                onClick={() => setActiveTab("members")}
              >
                Members ({members.length})
              </button>
            </>
          )}
        </div>

        {/* TAB 1: OVERVIEW */}
        {activeTab === "overview" && (
          <>
            <div className="sc-bento">
              <div className="sc-card sc-card-hover">
                <div style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginBottom: "0.45rem" }}>
                  ACTIVE HOST
                </div>
                <div style={{ fontSize: "1.35rem", fontWeight: 700 }}>
                  {overview.lock ? overview.lock.hostName : "No active host"}
                </div>
                <div style={{ fontSize: "0.82rem", color: "var(--text-muted)", marginTop: "0.35rem" }}>
                  {overview.lock
                    ? `Epoch #${overview.lock.epoch} · Acquired ${formatRelativeTime(overview.lock.acquiredAt, nowMs)}`
                    : overview.sessionState?.mode === "handover"
                      ? "Handover open — waiting for next host"
                      : "Start from Desktop app to host"}
                </div>
              </div>

              <div className="sc-card sc-card-hover">
                <div style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginBottom: "0.45rem" }}>
                  LATEST CHECKPOINT
                </div>
                <div style={{ fontSize: "1.35rem", fontWeight: 700 }}>
                  {overview.latest ? `v${overview.latest.version}` : "No world yet"}
                </div>
                <div style={{ fontSize: "0.82rem", color: "var(--text-muted)", marginTop: "0.35rem" }}>
                  {overview.latest
                    ? `${formatBytes(overview.latest.size)} · ${formatRelativeTime(overview.latest.time, nowMs)} by ${overview.latest.hostName}`
                    : "Import or start a world to create v1"}
                </div>
              </div>

              <div className="sc-card sc-card-hover">
                <div style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginBottom: "0.45rem" }}>
                  HEARTBEAT HEALTH
                </div>
                <div style={{ fontSize: "1.35rem", fontWeight: 700 }}>
                  {overview.lock ? formatRelativeTime(overview.lock.lastHeartbeat, nowMs) : "Idle"}
                </div>
                <div style={{ fontSize: "0.82rem", color: "var(--text-muted)", marginTop: "0.35rem" }}>
                  {overview.lock ? "Renewed every 30s · 120s TTL" : "Lock expires automatically on disconnect"}
                </div>
              </div>

              <div className="sc-card sc-card-hover">
                <div style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginBottom: "0.45rem" }}>
                  {overview.storageProvider === "r2"
                    ? "CLOUDFLARE R2 STORAGE"
                    : overview.storageProvider === "s3"
                      ? "S3-COMPATIBLE STORAGE"
                      : "GOOGLE DRIVE STORAGE"}
                </div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.5rem" }}>
                  <div style={{ fontSize: "1.2rem", fontWeight: 700, color: overview.storageReady ? "var(--accent-bright)" : "#fcd34d" }}>
                    {overview.storageReady
                      ? "Connected"
                      : overview.storageProvider === "gdrive"
                        ? "Not linked"
                        : "Not configured"}
                  </div>
                  {isAdmin && overview.storageProvider === "gdrive" && !overview.driveConnected && (
                    <button onClick={handleConnectDrive} className="sc-btn sc-btn-primary sc-btn-sm">
                      Connect
                    </button>
                  )}
                </div>
                <div style={{ fontSize: "0.82rem", color: "var(--text-muted)", marginTop: "0.35rem" }}>
                  {overview.storageProvider === "r2"
                    ? "Zero-egress presigned URLs · 5-version retention"
                    : overview.storageProvider === "s3"
                      ? "Direct S3 presigned URLs · 5-version retention"
                      : "drive.file scope · 5-version retention"}
                </div>
              </div>
            </div>

            {/* Connection & Live Progress Card */}
            <div className="sc-card" style={{ marginBottom: "1.25rem" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "1rem" }}>
                <div>
                  <div style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginBottom: "0.3rem" }}>
                    MINECRAFT SERVER ADDRESS (VIA DESKTOP FORWARDER)
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: "0.65rem", flexWrap: "wrap" }}>
                    <code style={{ fontSize: "1.15rem", fontWeight: 700, color: "var(--accent-bright)" }}>
                      127.0.0.1:25570
                    </code>
                    <button
                      className="sc-btn sc-btn-secondary sc-btn-sm"
                      onClick={() => void copyText("127.0.0.1:25570", "Server address")}
                    >
                      Copy
                    </button>
                  </div>
                  <div style={{ fontSize: "0.82rem", color: "var(--text-muted)", marginTop: "0.4rem" }}>
                    {overview.lock
                      ? `Routing through ${overview.lock.hostName}'s playit tunnel (${overview.lock.address})`
                      : "Start the SharedCraft Desktop app, then connect Minecraft to 127.0.0.1:25570."}
                  </div>
                </div>

                {overview.progress && (
                  <div style={{ minWidth: 220 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.8rem", marginBottom: "0.35rem" }}>
                      <span style={{ textTransform: "capitalize" }}>{overview.progress.stage}</span>
                      <span>{overview.progress.percent !== undefined ? `${overview.progress.percent}%` : ""}</span>
                    </div>
                    <div style={{ height: 7, borderRadius: 99, background: "var(--surface-3)", overflow: "hidden" }}>
                      <div
                        style={{
                          height: "100%",
                          width: `${overview.progress.percent ?? 100}%`,
                          background: "linear-gradient(90deg, #10b981, #34d399)",
                          transition: "width 0.3s ease",
                        }}
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Join & Host Compatibility Checklist */}
            <div className="sc-card">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.85rem", flexWrap: "wrap", gap: "0.5rem" }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: "1.02rem" }}>Join &amp; Host Compatibility Checklist</h2>
                  <p style={{ margin: "0.2rem 0 0", fontSize: "0.83rem", color: "var(--text-muted)" }}>
                    Everything required for <strong>{overview.me.minecraftName}</strong> to join or host this server without errors.
                  </p>
                </div>
                {(() => {
                  const whitelisted = overview.settings.whitelist.includes(overview.me.minecraftName);
                  const allGood = whitelisted && overview.storageReady;
                  return (
                    <span className={`sc-badge ${allGood ? "sc-badge-green" : "sc-badge-amber"}`}>
                      {allGood ? "Ready to Join" : "Setup Action Needed"}
                    </span>
                  );
                })()}
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: "0.65rem" }}>
                {/* 1. Whitelist */}
                {(() => {
                  const whitelisted = overview.settings.whitelist.includes(overview.me.minecraftName);
                  return (
                    <div
                      style={{
                        padding: "0.7rem 0.85rem",
                        borderRadius: 10,
                        background: "var(--surface-2)",
                        border: whitelisted ? "1px solid rgba(16,185,129,0.35)" : "1px solid rgba(239,68,68,0.45)",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "0.5rem" }}>
                        <strong style={{ fontSize: "0.86rem", color: whitelisted ? "var(--accent-bright)" : "#fca5a5" }}>
                          {whitelisted ? "✓ Whitelisted" : "✕ Not Whitelisted"}
                        </strong>
                        {!whitelisted && isAdmin && (
                          <button
                            type="button"
                            className="sc-btn sc-btn-primary sc-btn-sm"
                            onClick={async () => {
                              const updated = {
                                ...overview.settings,
                                whitelist: [...overview.settings.whitelist, overview.me.minecraftName],
                              };
                              const res = await fetch("/api/settings", {
                                method: "PUT",
                                headers: { "content-type": "application/json" },
                                body: JSON.stringify(updated),
                              });
                              if (res.ok) {
                                setSettingsDraft(updated);
                                showToast(`Added ${overview.me.minecraftName} to whitelist`);
                                await fetchOverview();
                              }
                            }}
                          >
                            Add Me
                          </button>
                        )}
                      </div>
                      <div style={{ fontSize: "0.8rem", color: "var(--text-muted)", marginTop: "0.25rem" }}>
                        {whitelisted
                          ? `Use exact case-sensitive name "${overview.me.minecraftName}" in Minecraft.`
                          : `Ask an admin to add "${overview.me.minecraftName}" under Settings -> Whitelist.`}
                      </div>
                    </div>
                  );
                })()}

                {/* 2. Client Version & Loader Compatibility */}
                <div
                  style={{
                    padding: "0.7rem 0.85rem",
                    borderRadius: 10,
                    background: "var(--surface-2)",
                    border: "1px solid var(--border)",
                  }}
                >
                  <strong style={{ fontSize: "0.86rem", color: "var(--accent-bright)" }}>
                    ✓ Minecraft {overview.settings.mcVersion} ({overview.settings.serverType})
                  </strong>
                  <div style={{ fontSize: "0.8rem", color: "var(--text-muted)", marginTop: "0.25rem" }}>
                    {overview.settings.serverType === "fabric" || overview.settings.serverType === "forge"
                      ? `Client must run ${overview.settings.serverType.toUpperCase()} ${overview.settings.mcVersion} with ${overview.settings.mods.length} matching mod(s).`
                      : `Standard Vanilla Minecraft ${overview.settings.mcVersion} client works (${overview.settings.serverType} server).`}
                  </div>
                </div>

                {/* 3. Cloud World Storage */}
                <div
                  style={{
                    padding: "0.7rem 0.85rem",
                    borderRadius: 10,
                    background: "var(--surface-2)",
                    border: overview.storageReady ? "1px solid rgba(16,185,129,0.35)" : "1px solid rgba(245,158,11,0.45)",
                  }}
                >
                  <strong style={{ fontSize: "0.86rem", color: overview.storageReady ? "var(--accent-bright)" : "#fcd34d" }}>
                    {overview.storageReady ? "✓ World Storage Ready" : "! Storage Not Linked"}
                  </strong>
                  <div style={{ fontSize: "0.8rem", color: "var(--text-muted)", marginTop: "0.25rem" }}>
                    {overview.storageReady
                      ? `${overview.storageProvider.toUpperCase()} active · ${overview.latest ? `World at v${overview.latest.version}` : "Ready for v1 import or new world"}.`
                      : "Admin must link Google Drive or configure R2/S3 env vars in Vercel."}
                  </div>
                </div>

                {/* 4. Host / Guest Capabilities */}
                <div
                  style={{
                    padding: "0.7rem 0.85rem",
                    borderRadius: 10,
                    background: "var(--surface-2)",
                    border: "1px solid var(--border)",
                  }}
                >
                  <strong style={{ fontSize: "0.86rem", color: "var(--text)" }}>
                    {overview.me.canHost ? "✓ Host & Guest Enabled" : "✓ Guest Access Only"}
                  </strong>
                  <div style={{ fontSize: "0.8rem", color: "var(--text-muted)", marginTop: "0.25rem" }}>
                    {overview.me.canHost
                      ? "Install playit.gg once — SharedCraft Desktop auto-runs it when you host and syncs local world files in the background."
                      : "Run SharedCraft Desktop and connect Minecraft to 127.0.0.1:25570 whenever a host is online."}
                  </div>
                </div>
              </div>
            </div>
          </>
        )}

        {/* TAB 2: VERSIONS & ROLLBACK */}
        {activeTab === "versions" && (
          <div className="sc-card">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1rem", flexWrap: "wrap", gap: "0.5rem" }}>
              <div>
                <h2 style={{ margin: 0, fontSize: "1.05rem" }}>World Version History</h2>
                <p style={{ margin: "0.2rem 0 0", fontSize: "0.84rem", color: "var(--text-muted)" }}>
                  Last 5 verified world snapshots are retained in cloud storage. Restore publishes an older snapshot as a new latest version.
                </p>
              </div>
              {isOnline && (
                <span className="sc-badge sc-badge-amber">Unlock session to restore</span>
              )}
            </div>

            {overview.history.length === 0 ? (
              <div style={{ padding: "2rem 0", textAlign: "center", color: "var(--text-muted)" }}>
                No world versions committed yet.
              </div>
            ) : (
              <div className="sc-table-wrap">
                <table className="sc-table">
                  <thead>
                    <tr>
                      <th>Version</th>
                      <th>Host</th>
                      <th>Size</th>
                      <th>SHA-256</th>
                      <th>Committed</th>
                      {isAdmin && <th>Rollback</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {overview.history.map((h, idx) => (
                      <tr key={h.version}>
                        <td>
                          <strong>v{h.version}</strong>{" "}
                          {idx === 0 && <span className="sc-badge sc-badge-green">LATEST</span>}
                        </td>
                        <td>{h.hostName}</td>
                        <td>{formatBytes(h.size)}</td>
                        <td>
                          <code
                            style={{ cursor: "pointer", color: "var(--text-muted)" }}
                            title="Click to copy SHA-256"
                            onClick={() => void copyText(h.sha256, `v${h.version} SHA-256`)}
                          >
                            {h.sha256.slice(0, 12)}…
                          </code>
                        </td>
                        <td title={h.time}>{formatRelativeTime(h.time, nowMs)}</td>
                        {isAdmin && (
                          <td>
                            {confirmRestoreVer === h.version ? (
                              <div style={{ display: "flex", gap: "0.4rem" }}>
                                <button
                                  className="sc-btn sc-btn-primary sc-btn-sm"
                                  disabled={isOnline}
                                  onClick={() => void handleRestore(h.version)}
                                >
                                  Confirm v{h.version}
                                </button>
                                <button
                                  className="sc-btn sc-btn-secondary sc-btn-sm"
                                  onClick={() => setConfirmRestoreVer(null)}
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <button
                                className="sc-btn sc-btn-secondary sc-btn-sm"
                                disabled={isOnline || idx === 0}
                                onClick={() => setConfirmRestoreVer(h.version)}
                              >
                                Restore
                              </button>
                            )}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* TAB 3: SETTINGS & LIVE WHITELIST (ADMIN) */}
        {activeTab === "settings" && isAdmin && settingsDraft && (
          <form onSubmit={handleSaveSettings} style={{ display: "grid", gap: "1.25rem" }}>
            <div className="sc-card">
              <h2 style={{ margin: "0 0 0.85rem", fontSize: "1.05rem" }}>Server Engine &amp; Version</h2>
              <div className="sc-loader-grid" style={{ marginBottom: "1rem" }}>
                {LOADER_META.map((loader) => (
                  <button
                    key={loader.id}
                    type="button"
                    className={`sc-loader-card ${settingsDraft.serverType === loader.id ? "sc-loader-card-active" : ""}`}
                    onClick={() => setSettingsDraft({ ...settingsDraft, serverType: loader.id })}
                  >
                    <div style={{ fontWeight: 700, fontSize: "0.95rem" }}>{loader.label}</div>
                    <div style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginTop: "0.2rem" }}>
                      {loader.desc}
                    </div>
                  </button>
                ))}
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: "0.9rem" }}>
                <div>
                  <label style={{ display: "block", fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "0.35rem" }}>
                    Minecraft Version
                  </label>
                  <input
                    className="sc-input mono"
                    value={settingsDraft.mcVersion}
                    onChange={(e) => setSettingsDraft({ ...settingsDraft, mcVersion: e.target.value })}
                    placeholder="e.g. 1.21.4"
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "0.35rem" }}>
                    Checkpoint Interval (60–3600s)
                  </label>
                  <input
                    className="sc-input mono"
                    type="number"
                    min={60}
                    max={3600}
                    value={settingsDraft.checkpointIntervalSec}
                    onChange={(e) =>
                      setSettingsDraft({
                        ...settingsDraft,
                        checkpointIntervalSec: Number(e.target.value),
                      })
                    }
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "0.35rem" }}>
                    Min RAM (-Xms, MB)
                  </label>
                  <input
                    className="sc-input mono"
                    type="number"
                    min={512}
                    max={32768}
                    step={256}
                    value={settingsDraft.memoryMinMb ?? 1024}
                    onChange={(e) =>
                      setSettingsDraft({
                        ...settingsDraft,
                        memoryMinMb: Number(e.target.value),
                      })
                    }
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "0.35rem" }}>
                    Max RAM (-Xmx, MB)
                  </label>
                  <input
                    className="sc-input mono"
                    type="number"
                    min={512}
                    max={65536}
                    step={256}
                    value={settingsDraft.memoryMaxMb ?? 2048}
                    onChange={(e) =>
                      setSettingsDraft({
                        ...settingsDraft,
                        memoryMaxMb: Number(e.target.value),
                      })
                    }
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "0.35rem" }}>
                    Crash Auto-Restart Limit (0–5)
                  </label>
                  <input
                    className="sc-input mono"
                    type="number"
                    min={0}
                    max={5}
                    value={settingsDraft.maxCrashRestarts ?? 3}
                    onChange={(e) =>
                      setSettingsDraft({
                        ...settingsDraft,
                        maxCrashRestarts: Number(e.target.value),
                      })
                    }
                  />
                </div>
              </div>
            </div>

            {/* World & Gameplay (server.properties) */}
            <div className="sc-card" style={{ marginBottom: "1.25rem" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.85rem", flexWrap: "wrap", gap: "0.5rem" }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: "1.05rem" }}>World &amp; Gameplay (server.properties)</h2>
                  <p style={{ margin: "0.2rem 0 0", fontSize: "0.84rem", color: "var(--text-muted)" }}>
                    Applied automatically whenever any host starts the server. Security keys (<code>online-mode</code>, <code>white-list</code>, <code>server-ip</code>, <code>server-port</code>) remain locked by SharedCraft.
                  </p>
                </div>
                <span className="sc-badge sc-badge-neutral">Auto-synced to hosts</span>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "0.9rem", marginBottom: "1.1rem" }}>
                <div style={{ gridColumn: "span 2" }}>
                  <label style={{ display: "block", fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "0.35rem" }}>
                    Server MOTD (shown in Minecraft Multiplayer list)
                  </label>
                  <input
                    className="sc-input"
                    value={getProp("motd", "SharedCraft World")}
                    onChange={(e) => setProp("motd", e.target.value)}
                    placeholder="SharedCraft World"
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "0.35rem" }}>
                    Difficulty
                  </label>
                  <select
                    className="sc-select"
                    value={getProp("difficulty", "normal")}
                    onChange={(e) => setProp("difficulty", e.target.value)}
                  >
                    <option value="peaceful">Peaceful</option>
                    <option value="easy">Easy</option>
                    <option value="normal">Normal</option>
                    <option value="hard">Hard</option>
                  </select>
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "0.35rem" }}>
                    Default Gamemode
                  </label>
                  <select
                    className="sc-select"
                    value={getProp("gamemode", "survival")}
                    onChange={(e) => setProp("gamemode", e.target.value)}
                  >
                    <option value="survival">Survival</option>
                    <option value="creative">Creative</option>
                    <option value="adventure">Adventure</option>
                    <option value="spectator">Spectator</option>
                  </select>
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "0.35rem" }}>
                    Max Players
                  </label>
                  <input
                    className="sc-input mono"
                    type="number"
                    min={1}
                    max={100}
                    value={getProp("max-players", "10")}
                    onChange={(e) => setProp("max-players", e.target.value)}
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "0.35rem" }}>
                    View Distance (chunks, 4–32)
                  </label>
                  <input
                    className="sc-input mono"
                    type="number"
                    min={4}
                    max={32}
                    value={getProp("view-distance", "10")}
                    onChange={(e) => setProp("view-distance", e.target.value)}
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "0.35rem" }}>
                    Simulation Distance (chunks, 4–32)
                  </label>
                  <input
                    className="sc-input mono"
                    type="number"
                    min={4}
                    max={32}
                    value={getProp("simulation-distance", "10")}
                    onChange={(e) => setProp("simulation-distance", e.target.value)}
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "0.35rem" }}>
                    Spawn Protection Radius (blocks)
                  </label>
                  <input
                    className="sc-input mono"
                    type="number"
                    min={0}
                    max={64}
                    value={getProp("spawn-protection", "0")}
                    onChange={(e) => setProp("spawn-protection", e.target.value)}
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "0.35rem" }}>
                    Level Seed (for new worlds)
                  </label>
                  <input
                    className="sc-input mono"
                    value={getProp("level-seed", "")}
                    onChange={(e) => setProp("level-seed", e.target.value)}
                    placeholder="Random if blank"
                  />
                </div>
              </div>

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
                  gap: "0.6rem",
                  marginBottom: "1.15rem",
                }}
              >
                {[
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
                ].map((toggle) => {
                  const checked = getProp(toggle.key, toggle.def) === "true";
                  return (
                    <label
                      key={toggle.key}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        padding: "0.6rem 0.75rem",
                        borderRadius: 10,
                        border: checked ? "1px solid rgba(16,185,129,0.45)" : "1px solid var(--border)",
                        background: checked ? "rgba(16,185,129,0.08)" : "var(--surface-2)",
                        cursor: "pointer",
                        fontSize: "0.86rem",
                      }}
                    >
                      <span>{toggle.label}</span>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => setProp(toggle.key, e.target.checked ? "true" : "false")}
                      />
                    </label>
                  );
                })}
              </div>

              {/* Advanced Custom server.properties */}
              <div style={{ borderTop: "1px solid var(--border)", paddingTop: "1rem" }}>
                <div style={{ fontSize: "0.82rem", fontWeight: 600, marginBottom: "0.5rem" }}>
                  Custom <code>server.properties</code> Overrides
                </div>
                <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", marginBottom: "0.75rem" }}>
                  <input
                    className="sc-input mono"
                    style={{ flex: "1 1 180px" }}
                    placeholder="Property key (e.g. entity-broadcast-range-percentage)"
                    value={customPropKey}
                    onChange={(e) => setCustomPropKey(e.target.value)}
                  />
                  <input
                    className="sc-input mono"
                    style={{ flex: "1 1 140px" }}
                    placeholder="Value (e.g. 100)"
                    value={customPropVal}
                    onChange={(e) => setCustomPropVal(e.target.value)}
                  />
                  <button type="button" className="sc-btn sc-btn-secondary" onClick={addCustomProp}>
                    + Add Property
                  </button>
                </div>
                <div style={{ display: "flex", gap: "0.45rem", flexWrap: "wrap" }}>
                  {Object.entries(settingsDraft.serverProperties ?? {})
                    .filter(([k]) => !STANDARD_PROPS.has(k))
                    .map(([k, v]) => (
                      <span key={k} className="sc-chip mono" style={{ fontSize: "0.8rem" }}>
                        <span>{k}={v}</span>
                        <button type="button" onClick={() => setProp(k, "")} aria-label={`Remove ${k}`}>
                          ×
                        </button>
                      </span>
                    ))}
                </div>
              </div>
            </div>

            {/* Mods & Plugins Sync Manager */}
            <div className="sc-card" style={{ marginBottom: "1.25rem" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.75rem", flexWrap: "wrap", gap: "0.5rem" }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: "1.05rem" }}>Mods &amp; Plugins Sync List</h2>
                  <p style={{ margin: "0.2rem 0 0", fontSize: "0.84rem", color: "var(--text-muted)" }}>
                    Hash-verified mods/plugins synced automatically to every host ({settingsDraft.serverType === "paper" ? "plugins/" : "mods/"}).
                  </p>
                </div>
                <span className="sc-badge sc-badge-neutral">{settingsDraft.mods.length} items</span>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "0.5rem", marginBottom: "0.85rem" }}>
                <input
                  className="sc-input mono"
                  placeholder="Filename (e.g. lithium.jar)"
                  value={modName}
                  onChange={(e) => setModName(e.target.value)}
                />
                <input
                  className="sc-input mono"
                  placeholder="64-char SHA-256 hash"
                  value={modSha256}
                  onChange={(e) => setModSha256(e.target.value)}
                />
                <input
                  className="sc-input"
                  placeholder="Direct download URL (optional)"
                  value={modUrl}
                  onChange={(e) => setModUrl(e.target.value)}
                />
                <button type="button" className="sc-btn sc-btn-secondary" onClick={addModEntry}>
                  + Add Mod / Plugin
                </button>
              </div>

              {settingsDraft.mods.length === 0 ? (
                <div style={{ fontSize: "0.84rem", color: "var(--text-muted)" }}>
                  No mods or plugins configured.
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: "0.45rem" }}>
                  {settingsDraft.mods.map((mod, idx) => (
                    <div
                      key={`${mod.name}-${idx}`}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "0.75rem",
                        padding: "0.55rem 0.75rem",
                        borderRadius: 10,
                        border: "1px solid var(--border)",
                        background: "var(--surface-2)",
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div className="mono" style={{ fontWeight: 600, fontSize: "0.86rem" }}>
                          {mod.name}
                        </div>
                        <div className="mono" style={{ fontSize: "0.74rem", color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis" }}>
                          sha256:{mod.sha256.slice(0, 16)}… {mod.url ? `· ${mod.url}` : ""}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="sc-btn sc-btn-danger sc-btn-sm"
                        onClick={() => removeModEntry(idx)}
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Live Offline-UUID Whitelist */}
            <div className="sc-card">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.75rem", flexWrap: "wrap", gap: "0.5rem" }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: "1.05rem" }}>Live Offline-UUID Whitelist</h2>
                  <p style={{ margin: "0.2rem 0 0", fontSize: "0.84rem", color: "var(--text-muted)" }}>
                    Case-sensitive Minecraft usernames. Running hosts apply changes live with <code>whitelist reload</code>.
                  </p>
                </div>
                <span className="sc-badge sc-badge-green">{settingsDraft.whitelist.length} players</span>
              </div>

              <div style={{ display: "flex", gap: "0.5rem", marginBottom: "0.9rem" }}>
                <input
                  className="sc-input"
                  placeholder="Add Minecraft username (press Enter)"
                  value={whitelistInput}
                  onChange={(e) => setWhitelistInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addWhitelistChip();
                    }
                  }}
                />
                <button type="button" className="sc-btn sc-btn-secondary" onClick={addWhitelistChip}>
                  Add
                </button>
              </div>

              <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", minHeight: 36 }}>
                {settingsDraft.whitelist.length === 0 ? (
                  <span style={{ fontSize: "0.85rem", color: "var(--text-muted)" }}>
                    No whitelisted players yet.
                  </span>
                ) : (
                  settingsDraft.whitelist.map((name) => (
                    <span key={name} className="sc-chip">
                      <span>{name}</span>
                      <button
                        type="button"
                        aria-label={`Remove ${name}`}
                        onClick={() => removeWhitelistChip(name)}
                      >
                        ×
                      </button>
                    </span>
                  ))
                )}
              </div>

              <div style={{ marginTop: "1.25rem", display: "flex", justifyContent: "flex-end", gap: "0.6rem", flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="sc-btn sc-btn-secondary"
                  onClick={() => {
                    setSettingsDraft(overview.settings);
                    showToast("Reverted unsaved settings changes");
                  }}
                >
                  Reset Changes
                </button>
                <button type="submit" className="sc-btn sc-btn-primary">
                  Save All Settings &amp; Apply Whitelist
                </button>
              </div>
            </div>
          </form>
        )}

        {/* TAB 4: MEMBERS & ACCESS (ADMIN) */}
        {activeTab === "members" && isAdmin && (
          <div className="sc-card">
            <h2 style={{ margin: "0 0 0.85rem", fontSize: "1.05rem" }}>Members &amp; Access Tokens</h2>

            <form
              onSubmit={handleCreateMember}
              style={{
                display: "flex",
                gap: "0.6rem",
                marginBottom: "1.25rem",
                flexWrap: "wrap",
                alignItems: "center",
              }}
            >
              <input
                className="sc-input"
                style={{ maxWidth: 220 }}
                placeholder="Exact Minecraft Name"
                value={newMcName}
                onChange={(e) => setNewMcName(e.target.value)}
                required
              />
              <select
                className="sc-select"
                style={{ maxWidth: 130 }}
                value={newRole}
                onChange={(e) => setNewRole(e.target.value as "member" | "admin")}
              >
                <option value="member">Member</option>
                <option value="admin">Admin</option>
              </select>
              <label style={{ display: "inline-flex", alignItems: "center", gap: "0.4rem", fontSize: "0.88rem", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={newCanHost}
                  onChange={(e) => setNewCanHost(e.target.checked)}
                />
                Can host
              </label>
              <button type="submit" className="sc-btn sc-btn-primary">
                + Add Member
              </button>
            </form>

            <div className="sc-table-wrap">
              <table className="sc-table">
                <thead>
                  <tr>
                    <th>Player</th>
                    <th>Role</th>
                    <th>Hosting</th>
                    <th>Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {members.map((m) => (
                    <tr key={m.id}>
                      <td>
                        <div style={{ display: "flex", alignItems: "center", gap: "0.6rem" }}>
                          <span
                            style={{
                              width: 30,
                              height: 30,
                              borderRadius: 8,
                              display: "inline-grid",
                              placeItems: "center",
                              background: "var(--surface-3)",
                              fontWeight: 700,
                              fontSize: "0.8rem",
                              color: "var(--accent-bright)",
                            }}
                          >
                            {m.minecraftName.slice(0, 2).toUpperCase()}
                          </span>
                          <strong>{m.minecraftName}</strong>
                        </div>
                      </td>
                      <td>
                        <span className={`sc-badge ${m.role === "admin" ? "sc-badge-green" : "sc-badge-neutral"}`}>
                          {m.role}
                        </span>
                      </td>
                      <td>{m.canHost ? "Allowed" : "Guest only"}</td>
                      <td>
                        <span className={`sc-badge ${m.revoked ? "sc-badge-red" : "sc-badge-green"}`}>
                          {m.revoked ? "Revoked" : "Active"}
                        </span>
                      </td>
                      <td>
                        <div style={{ display: "flex", gap: "0.45rem" }}>
                          <button
                            className="sc-btn sc-btn-secondary sc-btn-sm"
                            onClick={() => void handleRotate(m.id, m.minecraftName)}
                          >
                            Rotate Token
                          </button>
                          {!m.revoked && (
                            <button
                              className="sc-btn sc-btn-danger sc-btn-sm"
                              onClick={() => void handleRevoke(m.id, m.minecraftName)}
                            >
                              Revoke
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </main>

      {/* Floating Toast */}
      {toast && (
        <div
          className="sc-toast"
          style={{
            borderColor: toast.tone === "err" ? "rgba(239,68,68,0.45)" : "rgba(16,185,129,0.45)",
          }}
        >
          <span
            style={{
              width: 8,
              height: 8,
              borderRadius: "50%",
              background: toast.tone === "err" ? "var(--danger)" : "var(--accent-bright)",
            }}
          />
          <span>{toast.text}</span>
        </div>
      )}
    </>
  );
}
