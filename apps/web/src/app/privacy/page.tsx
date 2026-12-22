import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Privacy Policy — SharedCraft",
  description:
    "How SharedCraft handles account tokens, Minecraft usernames, Google Drive / cloud storage, and local desktop session data.",
};

export default function PrivacyPolicyPage() {
  return (
    <>
      <nav className="sc-nav">
        <div className="sc-nav-inner">
          <Link
            href="/"
            style={{
              display: "flex",
              alignItems: "center",
              gap: "0.75rem",
              textDecoration: "none",
              color: "var(--text)",
            }}
          >
            <img
              src="/icon.jpg"
              alt="SharedCraft"
              width={36}
              height={36}
              style={{ borderRadius: "50%", border: "1.5px solid var(--accent)" }}
            />
            <div>
              <strong style={{ fontSize: "1.02rem", letterSpacing: "-0.01em" }}>SharedCraft</strong>
              <div style={{ fontSize: "0.76rem", color: "var(--text-muted)" }}>Privacy Policy</div>
            </div>
          </Link>

          <Link href="/" className="sc-btn sc-btn-secondary sc-btn-sm" style={{ textDecoration: "none" }}>
            ← Back to Dashboard
          </Link>
        </div>
      </nav>

      <main className="sc-shell" style={{ maxWidth: 820 }}>
        <div className="sc-card" style={{ padding: "2rem 2.25rem" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "0.75rem", marginBottom: "1.25rem" }}>
            <div>
              <h1 style={{ margin: 0, fontSize: "1.65rem", letterSpacing: "-0.02em" }}>Privacy Policy</h1>
              <p style={{ margin: "0.35rem 0 0", color: "var(--text-muted)", fontSize: "0.88rem" }}>
                Effective date: December 22, 2026 · Applies to SharedCraft Web Coordinator &amp; Desktop App
              </p>
            </div>
            <span className="sc-badge sc-badge-green">Self-Hosted &amp; Private</span>
          </div>

          <div style={{ display: "grid", gap: "1.5rem", lineHeight: 1.65, fontSize: "0.93rem", color: "#d0d7de" }}>
            <section>
              <h2 style={{ margin: "0 0 0.5rem", fontSize: "1.08rem", color: "var(--text)" }}>
                1. Overview
              </h2>
              <p style={{ margin: 0 }}>
                SharedCraft is an open-source, self-hosted Minecraft Java world coordinator designed for private
                friend groups. Each group deploys its own Coordinator instance (e.g., on Vercel), state store
                (Upstash Redis), and world storage (Google Drive, Cloudflare R2, or S3-compatible bucket). The
                SharedCraft project authors do not operate a central server and do not collect, view, or sell your
                data.
              </p>
            </section>

            <section>
              <h2 style={{ margin: "0 0 0.5rem", fontSize: "1.08rem", color: "var(--text)" }}>
                2. Data Processed &amp; Stored
              </h2>
              <ul style={{ margin: 0, paddingLeft: "1.25rem", display: "grid", gap: "0.45rem" }}>
                <li>
                  <strong>Member Profiles:</strong> Case-sensitive Minecraft usernames, member role
                  (<code>admin</code> or <code>member</code>), hosting permission flag, and revocation status.
                </li>
                <li>
                  <strong>Authentication Credentials:</strong> Personal access tokens (<code>sc_...</code>) are
                  stored in Redis strictly as one-way <strong>SHA-256 hashes</strong>. Plaintext tokens are shown
                  once at creation/rotation and are never stored on the server.
                </li>
                <li>
                  <strong>Session &amp; Join Security:</strong> Short-lived <code>HttpOnly</code> cookies for Web
                  Dashboard sessions and single-use 30-second <code>SCT1</code> join tickets bound to a member and
                  active host epoch.
                </li>
                <li>
                  <strong>Coordination &amp; World Metadata:</strong> Active host lock state (host username,
                  <code>playit.gg</code> tunnel address, epoch, heartbeat timestamps), world archive version
                  history (version number, byte size, SHA-256 checksum, uploader name), and group whitelist.
                </li>
                <li>
                  <strong>Local Desktop Data:</strong> Your Desktop app stores your local settings
                  (<code>config.json</code>, mode <code>0600</code>), local Minecraft server files, world backups,
                  and secret-redacted session logs exclusively on your own device.
                </li>
              </ul>
            </section>

            <section>
              <h2 style={{ margin: "0 0 0.5rem", fontSize: "1.08rem", color: "var(--text)" }}>
                3. Google Drive API &amp; Limited Use Disclosure
              </h2>
              <p style={{ margin: "0 0 0.65rem" }}>
                When a group admin chooses Google Drive as their world storage provider, SharedCraft requests{" "}
                <strong>only</strong> the narrow{" "}
                <code>https://www.googleapis.com/auth/drive.file</code> OAuth scope:
              </p>
              <ul style={{ margin: 0, paddingLeft: "1.25rem", display: "grid", gap: "0.45rem" }}>
                <li>
                  SharedCraft can <strong>only</strong> create, read, and delete the Minecraft world zip archives
                  that SharedCraft itself creates inside its dedicated folder. It cannot see, list, or access any
                  other files in your Google Drive.
                </li>
                <li>
                  Your Google OAuth refresh token is encrypted at rest using <strong>AES-256-GCM</strong> on the
                  Coordinator server and is never sent to desktop clients. Desktop clients only receive
                  short-lived access tokens strictly to upload or download world archives directly between your PC
                  and Google Drive.
                </li>
                <li>
                  SharedCraft&apos;s use and transfer of information received from Google APIs adheres to the{" "}
                  <a
                    href="https://developers.google.com/terms/api-services-user-data-policy"
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ color: "var(--accent-bright)" }}
                  >
                    Google API Services User Data Policy
                  </a>
                  , including the Limited Use requirements. Data is never used for advertising, profiling, or AI/ML
                  model training.
                </li>
              </ul>
            </section>

            <section>
              <h2 style={{ margin: "0 0 0.5rem", fontSize: "1.08rem", color: "var(--text)" }}>
                4. Third-Party Infrastructure
              </h2>
              <p style={{ margin: 0 }}>
                Your self-hosted instance interacts only with the infrastructure configured by your group admin:
                Vercel (Coordinator hosting), Upstash Redis (locks, whitelist, hashed tokens), your chosen storage
                provider (Google Drive, Cloudflare R2, or S3), and <code>playit.gg</code> (optional TCP tunneling
                for hosts). World archive bytes stream directly between players&apos; PCs and your configured
                storage provider.
              </p>
            </section>

            <section>
              <h2 style={{ margin: "0 0 0.5rem", fontSize: "1.08rem", color: "var(--text)" }}>
                5. Data Retention &amp; Deletion
              </h2>
              <ul style={{ margin: 0, paddingLeft: "1.25rem", display: "grid", gap: "0.45rem" }}>
                <li>
                  <strong>World Archives:</strong> Only the latest 5 verified world snapshots are retained in cloud
                  storage; older snapshots are automatically deleted after a newer commit succeeds.
                </li>
                <li>
                  <strong>Revoking Access:</strong> Group admins can immediately revoke or rotate any member&apos;s
                  token from the Dashboard.
                </li>
                <li>
                  <strong>Full Deletion:</strong> Group admins can revoke Google Drive OAuth access at any time
                  from{" "}
                  <a
                    href="https://myaccount.google.com/permissions"
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ color: "var(--accent-bright)" }}
                  >
                    Google Account Permissions
                  </a>{" "}
                  and clear their Redis database or storage bucket to permanently erase all group data.
                </li>
              </ul>
            </section>

            <section style={{ paddingTop: "1rem", borderTop: "1px solid var(--border)", color: "var(--text-muted)", fontSize: "0.85rem" }}>
              Because SharedCraft is self-hosted by each friend group, please contact your group&apos;s server
              administrator for requests regarding your member account, whitelist status, or stored world backups.
            </section>
          </div>
        </div>
      </main>
    </>
  );
}
