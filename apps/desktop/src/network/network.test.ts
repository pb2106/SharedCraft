import crypto from "node:crypto";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { offlinePlayerUuid, type IssueTicketResponse, type RedeemTicketResponse } from "@sharedcraft/shared";
import { writeWhitelistFile } from "../server/whitelist.js";
import { LocalForwarderServer } from "./forwarder.js";
import { HostGateServer } from "./gate.js";
import {
  buildHandshakePacket,
  buildLoginStartPacket,
  encodeTicketPreamble,
  parseMinecraftHandshake,
  parseMinecraftLoginStart,
  tryReadPacketFrame,
} from "./mc-protocol.js";
import { getPlayitSetupGuide, parseHostPort } from "./playit.js";

/**
 * Fake local Minecraft server on 127.0.0.1:<ephemeral> that echoes back
 * "MC_OK:<username>" once it receives a valid Handshake + Login Start packet.
 */
async function startFakeMinecraftServer() {
  const receivedConnections: Array<{ rawBytes: Buffer; username?: string; nextState?: number }> = [];

  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const hsFrame = tryReadPacketFrame(buf, 0, 1024);
      if (hsFrame.status !== "ok") return;
      const hs = parseMinecraftHandshake(hsFrame.payload);
      if ("error" in hs) return;

      if (hs.nextState === 1) {
        receivedConnections.push({ rawBytes: buf, nextState: 1 });
        socket.write("MC_STATUS_OK");
        socket.end();
        return;
      }

      const loginFrame = tryReadPacketFrame(buf, hsFrame.totalBytes, 256);
      if (loginFrame.status !== "ok") return;
      const login = parseMinecraftLoginStart(loginFrame.payload);
      if ("error" in login) return;

      receivedConnections.push({ rawBytes: buf, username: login.username, nextState: hs.nextState });
      socket.write(`MC_OK:${login.username}`);
      socket.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as net.AddressInfo;
  return {
    port: addr.port,
    receivedConnections,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function sendAndRead(port: number, payload: Buffer, timeoutMs = 1500): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(payload);
    });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(Buffer.concat(chunks).toString("utf8"));
    }, timeoutMs);

    socket.on("data", (c) => chunks.push(c));
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe("Phase 4 Gate, Forwarder, Whitelist, and Playit", () => {
  let fakeMc: Awaited<ReturnType<typeof startFakeMinecraftServer>>;
  let gate: HostGateServer;
  let forwarder: LocalForwarderServer;
  let gatePort: number;
  let forwarderPort: number;

  const activeTickets = new Map<string, { memberId: string; minecraftName: string; epoch: number }>();
  const rejections: string[] = [];

  beforeEach(async () => {
    activeTickets.clear();
    rejections.length = 0;

    fakeMc = await startFakeMinecraftServer();

    gate = new HostGateServer({
      listenHost: "127.0.0.1",
      listenPort: 0,
      serverHost: "127.0.0.1",
      serverPort: fakeMc.port,
      preambleTimeoutMs: 300,
      maxPreambleBufferBytes: 1024,
      getActiveEpoch: () => 7,
      redeemTicket: async (ticket, epoch): Promise<RedeemTicketResponse> => {
        const entry = activeTickets.get(ticket);
        if (!entry || entry.epoch !== epoch) {
          throw new Error("Invalid or already-used ticket");
        }
        activeTickets.delete(ticket); // single-use
        return { ok: true, ...entry };
      },
      onReject: (reason) => rejections.push(reason),
    });
    const gateAddr = await gate.start();
    gatePort = gateAddr.port;

    forwarder = new LocalForwarderServer({
      listenPort: 0,
      localGatePort: gatePort,
      isLocalHost: () => false, // Simulate guest connecting to host's playit address
      issueTicket: async (): Promise<IssueTicketResponse> => {
        const ticket = `tkt_${crypto.randomBytes(16).toString("base64url")}`;
        activeTickets.set(ticket, {
          memberId: "member-bob",
          minecraftName: "GuestBob",
          epoch: 7,
        });
        return {
          ticket,
          epoch: 7,
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          hostAddress: `127.0.0.1:${gatePort}`,
          hostId: "host-alice",
        };
      },
    });
    const fwdAddr = await forwarder.start();
    forwarderPort = fwdAddr.port;
  });

  afterEach(async () => {
    await forwarder.stop();
    await gate.stop();
    await fakeMc.stop();
  });

  it("allows a friend joining via forwarder with matching username (case-sensitive) and strips ticket before MC server", async () => {
    const mcLoginBytes = Buffer.concat([
      buildHandshakePacket({ nextState: 2 }),
      buildLoginStartPacket("GuestBob"),
    ]);

    const reply = await sendAndRead(forwarderPort, mcLoginBytes);
    expect(reply).toBe("MC_OK:GuestBob");
    expect(fakeMc.receivedConnections.length).toBe(1);
    expect(fakeMc.receivedConnections[0]?.username).toBe("GuestBob");
    // Ensure SCT1 ticket preamble was stripped and never forwarded to MC server
    expect(fakeMc.receivedConnections[0]?.rawBytes.includes(Buffer.from("SCT1"))).toBe(false);
  });

  it("rejects a direct connection to the playit/gate address (missing ticket preamble)", async () => {
    const rawMcBytes = Buffer.concat([
      buildHandshakePacket({ nextState: 2 }),
      buildLoginStartPacket("GuestBob"),
    ]);

    const reply = await sendAndRead(gatePort, rawMcBytes);
    expect(reply).toBe("");
    expect(fakeMc.receivedConnections.length).toBe(0);
    expect(rejections.some((r) => r.includes("direct connection rejected"))).toBe(true);
  });

  it("rejects wrong username and wrong-case username (case-sensitive)", async () => {
    // Wrong username entirely
    const wrongUser = Buffer.concat([
      buildHandshakePacket({ nextState: 2 }),
      buildLoginStartPacket("Imposter"),
    ]);
    const r1 = await sendAndRead(forwarderPort, wrongUser);
    expect(r1).toBe("");
    expect(fakeMc.receivedConnections.length).toBe(0);

    // Wrong case ("guestbob" instead of "GuestBob")
    const wrongCase = Buffer.concat([
      buildHandshakePacket({ nextState: 2 }),
      buildLoginStartPacket("guestbob"),
    ]);
    const r2 = await sendAndRead(forwarderPort, wrongCase);
    expect(r2).toBe("");
    expect(fakeMc.receivedConnections.length).toBe(0);
    expect(rejections.some((r) => r.includes('expected "GuestBob", got "guestbob"'))).toBe(true);
  });

  it("drops slow connections and oversized handshake payloads", async () => {
    // Oversized payload (> 1024 bytes) -> dropped immediately
    const giant = Buffer.concat([encodeTicketPreamble("tkt_12345678901234567890"), Buffer.alloc(1500, 0x41)]);
    const r1 = await sendAndRead(gatePort, giant);
    expect(r1).toBe("");
    expect(rejections.some((r) => r.includes("Oversized"))).toBe(true);

    // Slow connection (connects, sends 2 bytes, stalls past 300ms timeout) -> dropped
    const r2 = await sendAndRead(gatePort, Buffer.from("SC"), 800);
    expect(r2).toBe("");
    expect(rejections.some((r) => r.includes("Slow connection"))).toBe(true);
  });

  it("generates whitelist.json with exact Minecraft offline-mode UUIDs", async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "sharedcraft-wl-"));
    try {
      const { filePath, entries } = await writeWhitelistFile(tmp, ["Notch", "GuestBob", "Notch"]);
      expect(entries).toEqual([
        { uuid: offlinePlayerUuid("Notch"), name: "Notch" },
        { uuid: offlinePlayerUuid("GuestBob"), name: "GuestBob" },
      ]);
      const disk = JSON.parse(await fsp.readFile(filePath, "utf8"));
      expect(disk[0].uuid).toBe("b50ad385-829d-3141-a216-7e7d7539ba7f");
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it("provides per-OS playit setup guides including macOS official .pkg, Docker, and manual options", () => {
    const mac = getPlayitSetupGuide("darwin");
    expect(mac.methods.map((m) => m.id)).toEqual(["official", "docker", "manual"]);
    expect(mac.targetLocalPort).toBe(25565);

    const win = getPlayitSetupGuide("win32");
    expect(win.methods.map((m) => m.id)).toContain("official");
    expect(win.methods.map((m) => m.id)).toContain("manual");

    const linux = getPlayitSetupGuide("linux");
    expect(linux.methods.map((m) => m.id)).toEqual(["official", "docker", "manual"]);

    expect(parseHostPort("abc.gl.joinmc.link")).toEqual({ host: "abc.gl.joinmc.link", port: 25565 });
    expect(parseHostPort("abc.gl.joinmc.link:31234")).toEqual({ host: "abc.gl.joinmc.link", port: 31234 });
  });
});
