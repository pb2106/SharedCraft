import { MIN_APP_VERSION } from "@sharedcraft/shared";

export default function HomePage() {
  return (
    <main
      style={{
        minHeight: "100vh",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: "1rem",
        padding: "2rem",
        textAlign: "center",
      }}
    >
      <img
        src="/icon.jpg"
        alt="SharedCraft"
        width={128}
        height={128}
        style={{ borderRadius: "50%", border: "2px solid #4ade80" }}
      />
      <h1 style={{ margin: 0 }}>SharedCraft Coordinator</h1>
      <p style={{ margin: 0, color: "#9ba6b2", maxWidth: "480px" }}>
        API is active. Minimum desktop app version: <code>{MIN_APP_VERSION}</code>.
        Admin dashboard will be added in Phase 6.
      </p>
    </main>
  );
}
