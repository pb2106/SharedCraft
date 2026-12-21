import type { Lock, StatusResponse } from "@sharedcraft/shared";
import type { LocalForwarderServer } from "./forwarder.js";

export interface TakeoverWatcherOptions {
  canHost: boolean;
  pollIntervalMs?: number;
  getStatus: () => Promise<StatusResponse>;
  forwarder?: LocalForwarderServer;
  onHostChanged?: (newLock: Lock) => void;
  onSessionEnded?: () => void;
  onAttemptTakeover: () => Promise<"won" | "lost">;
  onError?: (err: Error) => void;
}

/**
 * Polls coordinator status while running as a guest.
 * - If another host takes over (lock.epoch increases), disconnects active forwarder sockets
 *   so Minecraft clients immediately reconnect through the forwarder to the new host.
 * - If the lock disappears due to handover or expiry (sessionState.mode !== "ended"),
 *   can-host apps race to join; the winner pulls and starts hosting.
 * - If the host ended the session for everyone (sessionState.mode === "ended"),
 *   stops polling and notifies the UI without attempting takeover.
 */
export class TakeoverWatcher {
  private timer: NodeJS.Timeout | null = null;
  private knownEpoch: number | null = null;
  private polling = false;
  private stopped = false;

  constructor(private readonly options: TakeoverWatcherOptions) {}

  start(initialEpoch: number | null = null): void {
    if (this.timer) return;
    this.stopped = false;
    this.knownEpoch = initialEpoch;
    const intervalMs = this.options.pollIntervalMs ?? 5000;
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async pollOnce(): Promise<void> {
    if (this.stopped || this.polling) return;
    this.polling = true;

    try {
      const status = await this.options.getStatus();
      if (this.stopped) return;

      if (status.lock) {
        if (this.knownEpoch !== null && status.lock.epoch !== this.knownEpoch) {
          // A new host took over -> drop stale forwarder sockets so players reconnect to new host
          this.options.forwarder?.disconnectAllClients();
          this.options.onHostChanged?.(status.lock);
        }
        this.knownEpoch = status.lock.epoch;
        return;
      }

      // Lock is null -> check whether host ended session for everyone vs handover/expiry
      if (status.sessionState?.mode === "ended") {
        this.options.forwarder?.disconnectAllClients();
        this.stop();
        this.options.onSessionEnded?.();
        return;
      }

      // Handover requested or previous host's lock expired -> canHost apps race to join!
      if (this.options.canHost) {
        const outcome = await this.options.onAttemptTakeover();
        if (outcome === "won") {
          this.stop();
        }
      }
    } catch (err) {
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
    } finally {
      this.polling = false;
    }
  }
}
