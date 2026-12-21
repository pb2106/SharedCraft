export const LOCK_TTL_MS = 120_000; // 120 seconds
export const HEARTBEAT_INTERVAL_MS = 30_000; // 30 seconds
export const HEARTBEAT_FAIL_STOP_MS = 90_000; // 90 seconds before lock expires
export const DEFAULT_CHECKPOINT_INTERVAL_SEC = 300; // 5 minutes
export const MIN_CHECKPOINT_INTERVAL_SEC = 60;
export const MAX_CHECKPOINT_INTERVAL_SEC = 3600;

export const MIN_APP_VERSION = "0.1.0";
export const APP_VERSION_HEADER = "x-app-version";

export const DEFAULT_GATE_PORT = 25565;
export const DEFAULT_SERVER_PORT = 25566;
export const DEFAULT_FORWARDER_PORT = 25570;

export const MAX_RETAINED_VERSIONS = 5;

export const TICKET_TTL_MS = 30_000; // 30 seconds, single-use
export const TICKET_PREAMBLE_MAGIC = "SCT1";

