"use client";

import { useCallback, useEffect, useState } from "react";
import type {
  DashboardOverviewResponse,
  PublicMember,
  Settings,
} from "@sharedcraft/shared";

export default function DashboardClient() {
  const [tokenInput, setTokenInput] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [overview, setOverview] = useState<DashboardOverviewResponse | null>(null);
  const [members, setMembers] = useState<PublicMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [newTokenBanner, setNewTokenBanner] = useState<string | null>(null);

  // Admin form states
  const [newMcName, setNewMcName] = useState("");
  const [newRole, setNewRole] = useState<"member" | "admin">("member");
  const [newCanHost, setNewCanHost] = useState(true);
  const [settingsDraft, setSettingsDraft] = useState<Settings | null>(null);
  const [whitelistText, setWhitelistText] = useState("");

  const fetchOverview = useCallback(async () => {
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
      setWhitelistText((prev) => (prev ? prev : data.settings.whitelist.join("\n")));

      if (data.me.role === "admin") {
        const mRes = await fetch("/api/members", { cache: "no-store" });
        if (mRes.ok) {
          const mData = (await mRes.json()) as { members: PublicMember[] };
          setMembers(mData.members);
        }
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchOverview();
    const id = setInterval(() => void fetchOverview(), 10_000);
    return () => clearInterval(id);
  }, [fetchOverview]);

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setAuthError(null);
    const res = await fetch("/api/dashboard/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: tokenInput.trim() }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      setAuthError(data.error ?? "Login failed");
      return;
    }
    setTokenInput("");
    setLoading(true);
    await fetchOverview();
  }

  async function handleLogout() {
    await fetch("/api/dashboard/logout", { method: "POST" });
    setOverview(null);
    setMembers([]);
    setSettingsDraft(null);
    setNewTokenBanner(null);
  }

  async function handleCreateMember(e: React.FormEvent) {
    e.preventDefault();
    setNotice(null);
    setNewTokenBanner(null);
    const res = await fetch("/api/members", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        minecraftName: newMcName.trim(),
        role: newRole,
        canHost: newCanHost,
      }),
    });
    const data = (await res.json()) as { error?: string; token?: string; member?: PublicMember };
    if (!res.ok) {
      setNotice(data.error ?? "Failed to add member");
      return;
    }
    setNewMcName("");
    setNewTokenBanner(`One-time token for ${data.member?.minecraftName}: ${data.token}`);
    await fetchOverview();
  }

  async function handleRotate(id: string, name: string) {
    setNotice(null);
    const res = await fetch(`/api/members/${encodeURIComponent(id)}/rotate`, { method: "POST" });
    const data = (await res.json()) as { error?: string; token?: string };
    if (!res.ok) {
      setNotice(data.error ?? "Failed to rotate token");
      return;
    }
    setNewTokenBanner(`Rotated one-time token for ${name}: ${data.token}`);
    await fetchOverview();
  }

  async function handleRevoke(id: string) {
    setNotice(null);
    const res = await fetch(`/api/members/${encodeURIComponent(id)}/revoke`, { method: "POST" });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      setNotice(data.error ?? "Failed to revoke member");
      return;
    }
    setNotice("Member revoked.");
    await fetchOverview();
  }

  async function handleSaveSettings(e: React.FormEvent) {
    e.preventDefault();
    if (!settingsDraft) return;
    setNotice(null);
    const whitelist = whitelistText
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const payload: Settings = { ...settingsDraft, whitelist };
    const res = await fetch("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string; settings?: Settings };
    if (!res.ok) {
      setNotice(data.error ?? "Failed to save settings");
      return;
    }
    if (data.settings) setSettingsDraft(data.settings);
    setNotice("Settings & whitelist saved (running host reloads whitelist live).");
    await fetchOverview();
  }

  async function handleRestore(version: number) {
    setNotice(null);
    const res = await fetch("/api/versions/restore", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetVersion: version }),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string; version?: number };
    if (!res.ok) {
      setNotice(data.error ?? "Restore failed");
      return;
    }
    setNotice(`Restored v${version} as new latest version v${data.version}.`);
    await fetchOverview();
  }

  async function handleConnectDrive() {
    const res = await fetch("/api/drive/oauth/start", { method: "POST" });
    const data = (await res.json().catch(() => ({}))) as { authUrl?: string; error?: string };
    if (!res.ok || !data.authUrl) {
      setNotice(data.error ?? "Could not start Google Drive OAuth");
      return;
    }
    window.open(data.authUrl, "_blank", "noopener,noreferrer");
  }

  if (loading) {
    return <main style={styles.container}>Loading SharedCraft Dashboard...</main>;
  }

  if (!overview) {
    return (
      <main style={{ ...styles.container, maxWidth: 440, marginTop: "6rem" }}>
        <div style={styles.card}>
          <div style={{ textAlign: "center", marginBottom: "1rem" }}>
            <img
              src="/icon.jpg"
              alt="SharedCraft"
              width={88}
              height={88}
              style={{ borderRadius: "50%", border: "2px solid #4ade80" }}
            />
            <h1 style={{ margin: "0.75rem 0 0.25rem" }}>SharedCraft Dashboard</h1>
            <p style={{ margin: 0, color: "#9ba6b2", fontSize: "0.9rem" }}>
              Sign in with your Admin or Member token
            </p>
          </div>
          <form onSubmit={handleLogin}>
            <input
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="sc_..."
              style={styles.input}
              required
            />
            {authError && <p style={{ color: "#f87171", fontSize: "0.85rem" }}>{authError}</p>}
            <button type="submit" style={{ ...styles.btnPrimary, width: "100%", marginTop: "0.75rem" }}>
              Sign In
            </button>
          </form>
        </div>
      </main>
    );
  }

  const isAdmin = overview.me.role === "admin";

  return (
    <main style={styles.container}>
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1.25rem" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "0.75rem" }}>
          <img src="/icon.jpg" alt="SharedCraft" width={44} height={44} style={{ borderRadius: "50%", border: "2px solid #4ade80" }} />
          <div>
            <h1 style={{ margin: 0, fontSize: "1.35rem" }}>SharedCraft</h1>
            <span style={{ color: "#9ba6b2", fontSize: "0.85rem" }}>
              Signed in as <strong>{overview.me.minecraftName}</strong> ({overview.me.role})
              {!isAdmin && " — Read-only"}
            </span>
          </div>
        </div>
        <button onClick={handleLogout} style={styles.btnSecondary}>Sign Out</button>
      </header>

      {notice && <div style={{ ...styles.card, borderColor: "#4ade80" }}>{notice}</div>}
      {newTokenBanner && (
        <div style={{ ...styles.card, borderColor: "#facc15", fontFamily: "monospace", wordBreak: "break-all" }}>
          <strong>Save this token (shown once):</strong> {newTokenBanner}
        </div>
      )}

      {/* Live Status Card (visible to both Members and Admins) */}
      <section style={styles.card}>
        <h2 style={styles.h2}>Live World Status</h2>
        <div style={styles.grid}>
          <div><strong>Host:</strong> {overview.lock ? `${overview.lock.hostName} (epoch ${overview.lock.epoch})` : "Unlocked (offline)"}</div>
          <div><strong>Address:</strong> {overview.lock?.address ?? "—"}</div>
          <div><strong>Last Heartbeat:</strong> {overview.lock?.lastHeartbeat ?? "—"}</div>
          <div><strong>Latest Version / Checkpoint:</strong> {overview.latest ? `v${overview.latest.version} (${overview.latest.time})` : "None yet"}</div>
          <div><strong>Progress:</strong> {overview.progress ? `${overview.progress.stage}${overview.progress.percent !== undefined ? ` (${overview.progress.percent}%)` : ""}` : "Idle"}</div>
          <div>
            <strong>Google Drive:</strong> {overview.driveConnected ? "Connected" : "Not connected"}
            {isAdmin && !overview.driveConnected && (
              <button onClick={handleConnectDrive} style={{ ...styles.btnSecondary, marginLeft: "0.5rem", padding: "0.2rem 0.6rem" }}>
                Connect Drive
              </button>
            )}
          </div>
        </div>
      </section>

      {/* Version History & Restore */}
      <section style={styles.card}>
        <h2 style={styles.h2}>Version History {overview.lock && "(unlock to restore)"}</h2>
        {overview.history.length === 0 ? (
          <p style={{ color: "#9ba6b2", margin: 0 }}>No world versions committed yet.</p>
        ) : (
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.9rem" }}>
            <thead>
              <tr style={{ textAlign: "left", color: "#9ba6b2", borderBottom: "1px solid #24303c" }}>
                <th>Version</th><th>Host</th><th>Size</th><th>Time</th>{isAdmin && <th>Action</th>}
              </tr>
            </thead>
            <tbody>
              {overview.history.map((h) => (
                <tr key={h.version} style={{ borderBottom: "1px solid #1b242d" }}>
                  <td>v{h.version}</td>
                  <td>{h.hostName}</td>
                  <td>{(h.size / (1024 * 1024)).toFixed(2)} MB</td>
                  <td>{h.time}</td>
                  {isAdmin && (
                    <td>
                      <button
                        disabled={Boolean(overview.lock)}
                        onClick={() => handleRestore(h.version)}
                        style={styles.btnSecondary}
                      >
                        Restore as new
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {/* Admin-only Settings & Live Whitelist */}
      {isAdmin && settingsDraft && (
        <section style={styles.card}>
          <h2 style={styles.h2}>Settings &amp; Live Whitelist (Admin)</h2>
          <form onSubmit={handleSaveSettings}>
            <div style={styles.grid}>
              <label>
                MC Version
                <input
                  style={styles.input}
                  value={settingsDraft.mcVersion}
                  onChange={(e) => setSettingsDraft({ ...settingsDraft, mcVersion: e.target.value })}
                />
              </label>
              <label>
                Server Type
                <select
                  style={styles.input}
                  value={settingsDraft.serverType}
                  onChange={(e) =>
                    setSettingsDraft({
                      ...settingsDraft,
                      serverType: e.target.value as Settings["serverType"],
                    })
                  }
                >
                  <option value="vanilla">vanilla</option>
                  <option value="fabric">fabric</option>
                  <option value="paper">paper</option>
                  <option value="forge">forge</option>
                </select>
              </label>
              <label>
                Checkpoint Interval (sec)
                <input
                  type="number"
                  min={60}
                  max={3600}
                  style={styles.input}
                  value={settingsDraft.checkpointIntervalSec}
                  onChange={(e) =>
                    setSettingsDraft({
                      ...settingsDraft,
                      checkpointIntervalSec: Number(e.target.value),
                    })
                  }
                />
              </label>
            </div>
            <label style={{ display: "block", marginTop: "0.75rem" }}>
              Whitelist (one Minecraft username per line — applied live)
              <textarea
                rows={4}
                style={{ ...styles.input, fontFamily: "monospace" }}
                value={whitelistText}
                onChange={(e) => setWhitelistText(e.target.value)}
              />
            </label>
            <button type="submit" style={{ ...styles.btnPrimary, marginTop: "0.75rem" }}>
              Save Settings &amp; Whitelist
            </button>
          </form>
        </section>
      )}

      {/* Admin-only Member Management */}
      {isAdmin && (
        <section style={styles.card}>
          <h2 style={styles.h2}>Members &amp; Tokens (Admin)</h2>
          <form onSubmit={handleCreateMember} style={{ display: "flex", gap: "0.5rem", marginBottom: "1rem", flexWrap: "wrap" }}>
            <input
              placeholder="MinecraftName"
              value={newMcName}
              onChange={(e) => setNewMcName(e.target.value)}
              style={{ ...styles.input, width: 180 }}
              required
            />
            <select
              value={newRole}
              onChange={(e) => setNewRole(e.target.value as "member" | "admin")}
              style={{ ...styles.input, width: 110 }}
            >
              <option value="member">member</option>
              <option value="admin">admin</option>
            </select>
            <label style={{ display: "flex", alignItems: "center", gap: "0.35rem" }}>
              <input type="checkbox" checked={newCanHost} onChange={(e) => setNewCanHost(e.target.checked)} />
              Can host
            </label>
            <button type="submit" style={styles.btnPrimary}>Add Member</button>
          </form>

          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.9rem" }}>
            <thead>
              <tr style={{ textAlign: "left", color: "#9ba6b2", borderBottom: "1px solid #24303c" }}>
                <th>Name</th><th>Role</th><th>Can Host</th><th>Status</th><th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {members.map((m) => (
                <tr key={m.id} style={{ borderBottom: "1px solid #1b242d" }}>
                  <td>{m.minecraftName}</td>
                  <td>{m.role}</td>
                  <td>{m.canHost ? "Yes" : "No"}</td>
                  <td>{m.revoked ? "Revoked" : "Active"}</td>
                  <td style={{ display: "flex", gap: "0.4rem", padding: "0.3rem 0" }}>
                    <button onClick={() => handleRotate(m.id, m.minecraftName)} style={styles.btnSecondary}>Rotate Token</button>
                    {!m.revoked && (
                      <button onClick={() => handleRevoke(m.id)} style={styles.btnDanger}>Revoke</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </main>
  );
}

const styles: Record<string, React.CSSProperties> = {
  container: { maxWidth: 920, margin: "2rem auto", padding: "0 1rem" },
  card: {
    background: "#131b23",
    border: "1px solid #24303c",
    borderRadius: 12,
    padding: "1rem 1.25rem",
    marginBottom: "1rem",
  },
  h2: { margin: "0 0 0.75rem", fontSize: "1.05rem" },
  grid: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "0.65rem" },
  input: {
    width: "100%",
    boxSizing: "border-box",
    padding: "0.45rem 0.6rem",
    borderRadius: 6,
    border: "1px solid #303d4a",
    background: "#0b1116",
    color: "#e6edf3",
    marginTop: "0.25rem",
  },
  btnPrimary: {
    background: "#22c55e",
    color: "#052e16",
    border: "none",
    borderRadius: 8,
    padding: "0.5rem 0.95rem",
    fontWeight: 600,
    cursor: "pointer",
  },
  btnSecondary: {
    background: "#24303c",
    color: "#e6edf3",
    border: "none",
    borderRadius: 8,
    padding: "0.4rem 0.75rem",
    fontWeight: 500,
    cursor: "pointer",
  },
  btnDanger: {
    background: "#ef4444",
    color: "#fff",
    border: "none",
    borderRadius: 8,
    padding: "0.4rem 0.75rem",
    fontWeight: 500,
    cursor: "pointer",
  },
};
