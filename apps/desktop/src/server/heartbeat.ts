import { HEARTBEAT_FAIL_STOP_MS, HEARTBEAT_INTERVAL_MS } from "@sharedcraft/shared";

export type HeartbeatLossReason = "LOCK_LOST" | "RENEWAL_TIMEOUT_90S";

export interface HeartbeatMonitorOptions {
  epoch: number;
  sendHeartbeat: (epoch: number) => Promise<{ ok: true }>;
  onLockLost: (reason: HeartbeatLossReason, detail: string) => void | Promise<void>;
  onRenewed?: (timestampMs: number) => void;
  onError?: (err: Error) => void;
  intervalMs?: number;
  failStopMs?: number;
  now?: () => number;
}

/**
 * Runs in the main process while hosting.
 * Sends heartbeats every 30s; if the lock is rejected (409 LOCK_LOST) OR cannot be renewed
 * for 90s (30s before the 120s lock TTL expires), triggers `onLockLost` so the host stops
 * the Minecraft server cleanly and keeps changes locally.
 */
export class HeartbeatMonitor {
  private timer: NodeJS.Timeout | null = null;
  private lastRenewedAt: number;
  private stopped = false;
  private inFlight = false;

  constructor(private readonly options: HeartbeatMonitorOptions) {
    this.lastRenewedAt = (options.now ?? Date.now)();
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    const now = this.options.now ?? Date.now;
    this.lastRenewedAt = now();

    const intervalMs = this.options.intervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.timer = setInterval(() => {
      void this.tick();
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

  getLastRenewedAt(): number {
    return this.lastRenewedAt;
  }

  async tick(): Promise<void> {
    if (this.stopped || this.inFlight) return;
    this.inFlight = true;
    const now = this.options.now ?? Date.now;
    const failStopMs = this.options.failStopMs ?? HEARTBEAT_FAIL_STOP_MS;

    try {
      await this.options.sendHeartbeat(this.options.epoch);
      if (this.stopped) return;
      this.lastRenewedAt = now();
      this.options.onRenewed?.(this.lastRenewedAt);
    } catch (err) {
      if (this.stopped) return;
      const error = err instanceof Error ? err : new Error(String(err));
      this.options.onError?.(error);

      // Immediate fail-stop if coordinator explicitly says lock is lost / stale epoch
      if (/lock lost|stale epoch|409/i.test(error.message)) {
        this.stop();
        await this.options.onLockLost("LOCK_LOST", error.message);
        return;
      }

      // Network / transient failure: fail-stop once 90s has elapsed since last successful renewal
      const elapsed = now() - this.lastRenewedAt;
      if (elapsed >= failStopMs) {
        this.stop();
        await this.options.onLockLost(
          "RENEWAL_TIMEOUT_90S",
          `Could not renew host lock for ${Math.round(elapsed / 1000)}s: ${error.message}`
        );
      }
    } finally {
      this.inFlight = false;
    }
  }
}
