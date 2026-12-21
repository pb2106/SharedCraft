import net from "node:net";
import { DEFAULT_GATE_PORT, DEFAULT_SERVER_PORT, type RedeemTicketResponse } from "@sharedcraft/shared";
import {
  MAX_HANDSHAKE_PACKET_BYTES,
  MAX_LOGIN_START_PACKET_BYTES,
  parseMinecraftHandshake,
  parseMinecraftLoginStart,
  tryDecodeTicketPreamble,
  tryReadPacketFrame,
} from "./mc-protocol.js";

export interface GateOptions {
  listenHost?: string;
  listenPort?: number;
  serverHost?: string;
  serverPort?: number;
  preambleTimeoutMs?: number;
  maxPreambleBufferBytes?: number;
  maxConcurrentPending?: number;
  getActiveEpoch: () => number | null;
  redeemTicket: (ticket: string, epoch: number) => Promise<RedeemTicketResponse>;
  onReject?: (reason: string, remoteAddress?: string) => void;
  onAccept?: (info: { minecraftName: string; nextState: number }) => void;
}

/**
 * Host Gate TCP server (default :25565).
 * Every incoming connection MUST:
 * 1. Present a valid SCT1 single-use join ticket preamble within `preambleTimeoutMs` (drops direct MC connections).
 * 2. Redeem the ticket with the Coordinator API against the current active epoch.
 * 3. Send a valid Minecraft Handshake; if nextState is Login (2) or Transfer (3), send a Login Start
 *    whose username matches the ticket's `minecraftName` (strictly case-sensitive).
 * 4. Stay within `maxPreambleBufferBytes` and `maxConcurrentPending` limits.
 */
export class HostGateServer {
  private server: net.Server | null = null;
  private pendingCount = 0;
  private readonly activeSockets = new Set<net.Socket>();

  constructor(private readonly options: GateOptions) {}

  async start(): Promise<{ host: string; port: number }> {
    if (this.server) {
      const addr = this.server.address();
      if (addr && typeof addr === "object") {
        return { host: addr.address, port: addr.port };
      }
    }

    const listenHost = this.options.listenHost ?? "0.0.0.0";
    const listenPort = this.options.listenPort ?? DEFAULT_GATE_PORT;

    const server = net.createServer((socket) => this.handleConnection(socket));
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(listenPort, listenHost, () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr !== "object") {
      throw new Error("HostGateServer failed to bind address");
    }
    return { host: addr.address, port: addr.port };
  }

  async stop(): Promise<void> {
    for (const sock of this.activeSockets) {
      sock.destroy();
    }
    this.activeSockets.clear();
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private handleConnection(clientSocket: net.Socket): void {
    this.activeSockets.add(clientSocket);
    clientSocket.on("close", () => this.activeSockets.delete(clientSocket));
    const maxPending = this.options.maxConcurrentPending ?? 32;
    const maxBufBytes = this.options.maxPreambleBufferBytes ?? 2048;
    const timeoutMs = this.options.preambleTimeoutMs ?? 5000;
    const serverHost = this.options.serverHost ?? "127.0.0.1";
    const serverPort = this.options.serverPort ?? DEFAULT_SERVER_PORT;

    if (this.pendingCount >= maxPending) {
      this.options.onReject?.("Too many pending connections", clientSocket.remoteAddress);
      clientSocket.destroy();
      return;
    }

    this.pendingCount++;
    let settled = false;
    let buffer: Buffer = Buffer.alloc(0);
    let redeemedMember: RedeemTicketResponse | null = null;
    let ticketConsumedBytes = 0;
    let redeeming = false;

    const cleanupPending = () => {
      if (!settled) {
        settled = true;
        this.pendingCount = Math.max(0, this.pendingCount - 1);
        clearTimeout(timer);
      }
    };

    const rejectConn = (reason: string) => {
      cleanupPending();
      this.options.onReject?.(reason, clientSocket.remoteAddress);
      clientSocket.destroy();
    };

    const timer = setTimeout(() => {
      rejectConn("Slow connection timed out during handshake");
    }, timeoutMs);

    clientSocket.on("error", () => cleanupPending());
    clientSocket.on("close", () => cleanupPending());

    const tryAdvance = async () => {
      if (settled || redeeming) return;

      // Step 1: Parse and redeem SCT1 ticket preamble
      if (!redeemedMember) {
        const preamble = tryDecodeTicketPreamble(buffer);
        if (preamble.status === "incomplete") return;
        if (preamble.status === "invalid") {
          rejectConn(preamble.reason);
          return;
        }

        const epoch = this.options.getActiveEpoch();
        if (epoch === null) {
          rejectConn("No active host epoch");
          return;
        }

        redeeming = true;
        clientSocket.pause();
        try {
          redeemedMember = await this.options.redeemTicket(preamble.ticket, epoch);
          ticketConsumedBytes = preamble.bytesConsumed;
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Ticket redemption failed";
          rejectConn(msg);
          return;
        } finally {
          redeeming = false;
        }

        if (settled || clientSocket.destroyed) return;
        clientSocket.resume();
      }

      // Step 2: Parse Minecraft Handshake packet (after the SCT1 preamble)
      const mcBuf = buffer.subarray(ticketConsumedBytes);
      const hsFrame = tryReadPacketFrame(mcBuf, 0, MAX_HANDSHAKE_PACKET_BYTES);
      if (hsFrame.status === "incomplete") return;
      if (hsFrame.status === "invalid") {
        rejectConn(`Invalid Handshake frame: ${hsFrame.reason}`);
        return;
      }

      const handshake = parseMinecraftHandshake(hsFrame.payload);
      if ("error" in handshake) {
        rejectConn(handshake.error);
        return;
      }

      // Step 3: For Login (2) or Transfer (3), parse Login Start and enforce case-sensitive username match
      if (handshake.nextState === 2 || handshake.nextState === 3) {
        const loginFrame = tryReadPacketFrame(mcBuf, hsFrame.totalBytes, MAX_LOGIN_START_PACKET_BYTES);
        if (loginFrame.status === "incomplete") return;
        if (loginFrame.status === "invalid") {
          rejectConn(`Invalid Login Start frame: ${loginFrame.reason}`);
          return;
        }

        const loginStart = parseMinecraftLoginStart(loginFrame.payload);
        if ("error" in loginStart) {
          rejectConn(loginStart.error);
          return;
        }

        // Strict case-sensitive identity check!
        if (loginStart.username !== redeemedMember.minecraftName) {
          rejectConn(
            `Username mismatch: expected "${redeemedMember.minecraftName}", got "${loginStart.username}"`
          );
          return;
        }
      }

      // Step 4: Verified! Forward clean Minecraft bytes (without SCT1 preamble) to local server
      cleanupPending();
      clientSocket.off("data", onData);
      this.options.onAccept?.({
        minecraftName: redeemedMember.minecraftName,
        nextState: handshake.nextState,
      });

      const upstream = net.createConnection({ host: serverHost, port: serverPort }, () => {
        upstream.write(mcBuf);
        clientSocket.pipe(upstream);
        upstream.pipe(clientSocket);
      });

      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
      upstream.on("close", () => clientSocket.destroy());
      clientSocket.on("close", () => upstream.destroy());
    };

    const onData = (chunk: Buffer) => {
      if (settled) return;
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > maxBufBytes) {
        rejectConn(`Oversized handshake payload (>${maxBufBytes} bytes)`);
        return;
      }
      void tryAdvance();
    };

    clientSocket.on("data", onData);
  }
}
