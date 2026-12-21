import net from "node:net";
import {
  DEFAULT_FORWARDER_PORT,
  DEFAULT_GATE_PORT,
  type IssueTicketResponse,
} from "@sharedcraft/shared";
import { encodeTicketPreamble } from "./mc-protocol.js";
import { parseHostPort } from "./playit.js";

export interface ForwarderOptions {
  listenPort?: number;
  localGatePort?: number;
  isLocalHost: () => boolean;
  issueTicket: () => Promise<IssueTicketResponse>;
  onError?: (err: Error) => void;
}

/**
 * Local Minecraft TCP forwarder listening strictly on 127.0.0.1:25570.
 * - Requests a fresh single-use 30s join ticket for each connection.
 * - Sends the SCT1 ticket preamble before any Minecraft bytes (long-term tokens NEVER cross the tunnel).
 * - On the host PC, connects straight to local gate 127.0.0.1:25565.
 * - On a guest PC, connects to the active host's playit.gg address from the issued ticket.
 */
export class LocalForwarderServer {
  private server: net.Server | null = null;
  private readonly activeSockets = new Set<net.Socket>();

  constructor(private readonly options: ForwarderOptions) {}

  async start(): Promise<{ host: string; port: number }> {
    if (this.server) {
      const addr = this.server.address();
      if (addr && typeof addr === "object") {
        return { host: addr.address, port: addr.port };
      }
    }

    const listenPort = this.options.listenPort ?? DEFAULT_FORWARDER_PORT;
    const server = net.createServer((socket) => {
      void this.handleClient(socket);
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(listenPort, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr !== "object") {
      throw new Error("LocalForwarderServer failed to bind");
    }
    return { host: addr.address, port: addr.port };
  }

  /**
   * Closes all active forwarded connections (used during host handover in Phase 5).
   */
  disconnectAllClients(): void {
    for (const sock of this.activeSockets) {
      sock.destroy();
    }
    this.activeSockets.clear();
  }

  async stop(): Promise<void> {
    this.disconnectAllClients();
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handleClient(clientSocket: net.Socket): Promise<void> {
    this.activeSockets.add(clientSocket);
    clientSocket.on("close", () => this.activeSockets.delete(clientSocket));

    // Pause client until we've requested a ticket and connected to the gate
    clientSocket.pause();

    let ticketInfo: IssueTicketResponse;
    try {
      ticketInfo = await this.options.issueTicket();
    } catch (err) {
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
      clientSocket.destroy();
      return;
    }

    if (clientSocket.destroyed) return;

    const target = this.options.isLocalHost()
      ? { host: "127.0.0.1", port: this.options.localGatePort ?? DEFAULT_GATE_PORT }
      : parseHostPort(ticketInfo.hostAddress, DEFAULT_GATE_PORT);

    const preamble = encodeTicketPreamble(ticketInfo.ticket);

    const upstream = net.createConnection({ host: target.host, port: target.port }, () => {
      // Clear connect timeout once connected so active Minecraft sessions are not dropped when idle
      upstream.setTimeout(0);
      // Send single-use ticket BEFORE any Minecraft bytes
      upstream.write(preamble);
      clientSocket.resume();
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });

    upstream.setTimeout(15_000, () => {
      upstream.destroy();
      clientSocket.destroy();
    });

    upstream.on("error", (err) => {
      this.options.onError?.(err);
      clientSocket.destroy();
    });
    clientSocket.on("error", () => upstream.destroy());
    upstream.on("close", () => clientSocket.destroy());
    clientSocket.on("close", () => upstream.destroy());
  }
}
