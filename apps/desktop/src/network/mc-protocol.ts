import { TICKET_PREAMBLE_MAGIC } from "@sharedcraft/shared";

const MAGIC_BUF = Buffer.from(TICKET_PREAMBLE_MAGIC, "ascii"); // 4 bytes: "SCT1"
export const MAX_TICKET_BYTES = 256;
export const MAX_HANDSHAKE_PACKET_BYTES = 1024;
export const MAX_LOGIN_START_PACKET_BYTES = 256;

export function encodeTicketPreamble(ticket: string): Buffer {
  const ticketBuf = Buffer.from(ticket, "utf8");
  if (ticketBuf.length === 0 || ticketBuf.length > MAX_TICKET_BYTES) {
    throw new Error(`Invalid ticket length: ${ticketBuf.length}`);
  }
  const lenBuf = Buffer.allocUnsafe(2);
  lenBuf.writeUInt16BE(ticketBuf.length, 0);
  return Buffer.concat([MAGIC_BUF, lenBuf, ticketBuf]);
}

export type PreambleParseResult =
  | { status: "incomplete" }
  | { status: "invalid"; reason: string }
  | { status: "ok"; ticket: string; bytesConsumed: number };

export function tryDecodeTicketPreamble(buf: Buffer): PreambleParseResult {
  // Check magic prefix as soon as we have at least 4 bytes (rejects raw Minecraft traffic immediately)
  if (buf.length >= 4 && !buf.subarray(0, 4).equals(MAGIC_BUF)) {
    return { status: "invalid", reason: "Missing SharedCraft ticket preamble (direct connection rejected)" };
  }
  if (buf.length < 6) {
    return { status: "incomplete" };
  }
  const ticketLen = buf.readUInt16BE(4);
  if (ticketLen < 16 || ticketLen > MAX_TICKET_BYTES) {
    return { status: "invalid", reason: `Invalid ticket length: ${ticketLen}` };
  }
  const totalNeeded = 6 + ticketLen;
  if (buf.length < totalNeeded) {
    return { status: "incomplete" };
  }
  const ticket = buf.subarray(6, totalNeeded).toString("utf8");
  return { status: "ok", ticket, bytesConsumed: totalNeeded };
}

// --- Minecraft Java Edition VarInt & Packet Framing ---

export function writeVarInt(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let temp = v & 0x7f;
    v >>>= 7;
    if (v !== 0) temp |= 0x80;
    bytes.push(temp);
  } while (v !== 0);
  return Buffer.from(bytes);
}

export type VarIntReadResult =
  | { status: "incomplete" }
  | { status: "invalid"; reason: string }
  | { status: "ok"; value: number; bytesRead: number };

export function readVarInt(buf: Buffer, offset = 0): VarIntReadResult {
  let numRead = 0;
  let result = 0;

  while (true) {
    if (offset + numRead >= buf.length) {
      return { status: "incomplete" };
    }
    const byte = buf[offset + numRead]!;
    result |= (byte & 0x7f) << (7 * numRead);
    numRead++;
    if (numRead > 5) {
      return { status: "invalid", reason: "VarInt exceeds 5 bytes" };
    }
    if ((byte & 0x80) === 0) {
      return { status: "ok", value: result, bytesRead: numRead };
    }
  }
}

export function writeMcString(str: string): Buffer {
  const data = Buffer.from(str, "utf8");
  return Buffer.concat([writeVarInt(data.length), data]);
}

export function readMcString(
  buf: Buffer,
  offset: number,
  maxCharLen: number
): { value: string; nextOffset: number } | { error: string } {
  const lenRes = readVarInt(buf, offset);
  if (lenRes.status !== "ok") return { error: "Malformed or truncated MC string length" };
  const byteLen = lenRes.value;
  if (byteLen < 0 || byteLen > maxCharLen * 4) {
    return { error: `MC string byte length out of bounds: ${byteLen}` };
  }
  const start = offset + lenRes.bytesRead;
  const end = start + byteLen;
  if (end > buf.length) {
    return { error: "Truncated MC string payload" };
  }
  const value = buf.subarray(start, end).toString("utf8");
  if (value.length > maxCharLen) {
    return { error: `MC string exceeds max length ${maxCharLen}` };
  }
  return { value, nextOffset: end };
}

export type PacketFrameResult =
  | { status: "incomplete" }
  | { status: "invalid"; reason: string }
  | { status: "ok"; payload: Buffer; totalBytes: number };

export function tryReadPacketFrame(buf: Buffer, offset: number, maxPayloadBytes: number): PacketFrameResult {
  const lenRes = readVarInt(buf, offset);
  if (lenRes.status === "incomplete") return { status: "incomplete" };
  if (lenRes.status === "invalid") return { status: "invalid", reason: lenRes.reason };

  const payloadLen = lenRes.value;
  if (payloadLen <= 0 || payloadLen > maxPayloadBytes) {
    return { status: "invalid", reason: `Packet size out of bounds: ${payloadLen}` };
  }

  const payloadStart = offset + lenRes.bytesRead;
  const payloadEnd = payloadStart + payloadLen;
  if (payloadEnd > buf.length) {
    return { status: "incomplete" };
  }

  return {
    status: "ok",
    payload: buf.subarray(payloadStart, payloadEnd),
    totalBytes: lenRes.bytesRead + payloadLen,
  };
}

export interface ParsedHandshake {
  protocolVersion: number;
  serverAddress: string;
  serverPort: number;
  nextState: number; // 1 = Status, 2 = Login, 3 = Transfer
}

export function parseMinecraftHandshake(payload: Buffer): ParsedHandshake | { error: string } {
  const idRes = readVarInt(payload, 0);
  if (idRes.status !== "ok" || idRes.value !== 0x00) {
    return { error: "Expected Handshake packet ID 0x00" };
  }
  let cursor = idRes.bytesRead;

  const protoRes = readVarInt(payload, cursor);
  if (protoRes.status !== "ok") return { error: "Malformed protocol version VarInt" };
  cursor += protoRes.bytesRead;

  const addrRes = readMcString(payload, cursor, 255);
  if ("error" in addrRes) return addrRes;
  cursor = addrRes.nextOffset;

  if (cursor + 2 > payload.length) return { error: "Truncated server port in Handshake" };
  const serverPort = payload.readUInt16BE(cursor);
  cursor += 2;

  const stateRes = readVarInt(payload, cursor);
  if (stateRes.status !== "ok") return { error: "Malformed nextState VarInt" };
  if (stateRes.value !== 1 && stateRes.value !== 2 && stateRes.value !== 3) {
    return { error: `Unsupported Handshake nextState: ${stateRes.value}` };
  }

  return {
    protocolVersion: protoRes.value,
    serverAddress: addrRes.value,
    serverPort,
    nextState: stateRes.value,
  };
}

export function parseMinecraftLoginStart(payload: Buffer): { username: string } | { error: string } {
  const idRes = readVarInt(payload, 0);
  if (idRes.status !== "ok" || idRes.value !== 0x00) {
    return { error: "Expected Login Start packet ID 0x00" };
  }
  const nameRes = readMcString(payload, idRes.bytesRead, 16);
  if ("error" in nameRes) return nameRes;
  if (nameRes.value.length < 1 || nameRes.value.length > 16) {
    return { error: "Invalid Minecraft username length in Login Start" };
  }
  return { username: nameRes.value };
}

/**
 * Helper to construct a valid Minecraft packet frame (used in tests and probes).
 */
export function buildMcPacket(packetId: number, fields: Buffer[]): Buffer {
  const payload = Buffer.concat([writeVarInt(packetId), ...fields]);
  return Buffer.concat([writeVarInt(payload.length), payload]);
}

export function buildHandshakePacket(options: {
  protocolVersion?: number;
  serverAddress?: string;
  serverPort?: number;
  nextState: 1 | 2 | 3;
}): Buffer {
  const portBuf = Buffer.allocUnsafe(2);
  portBuf.writeUInt16BE(options.serverPort ?? 25570, 0);
  return buildMcPacket(0x00, [
    writeVarInt(options.protocolVersion ?? 769),
    writeMcString(options.serverAddress ?? "127.0.0.1"),
    portBuf,
    writeVarInt(options.nextState),
  ]);
}

export function buildLoginStartPacket(username: string): Buffer {
  return buildMcPacket(0x00, [writeMcString(username)]);
}
