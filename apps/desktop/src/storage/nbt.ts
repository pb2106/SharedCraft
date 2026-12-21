import zlib from "node:zlib";

export const TAG_END = 0;
export const TAG_BYTE = 1;
export const TAG_SHORT = 2;
export const TAG_INT = 3;
export const TAG_LONG = 4;
export const TAG_FLOAT = 5;
export const TAG_DOUBLE = 6;
export const TAG_BYTE_ARRAY = 7;
export const TAG_STRING = 8;
export const TAG_LIST = 9;
export const TAG_COMPOUND = 10;
export const TAG_INT_ARRAY = 11;
export const TAG_LONG_ARRAY = 12;

export interface NbtTag {
  type: number;
  value: unknown;
}

export type NbtCompound = Record<string, NbtTag>;

export interface NbtList {
  elemType: number;
  items: unknown[];
}

export interface ParsedNbtRoot {
  name: string;
  value: NbtCompound;
}

class NbtReader {
  private offset = 0;

  constructor(private readonly buf: Buffer) {}

  readByte(): number {
    const v = this.buf.readInt8(this.offset);
    this.offset += 1;
    return v;
  }

  readUInt16(): number {
    const v = this.buf.readUInt16BE(this.offset);
    this.offset += 2;
    return v;
  }

  readShort(): number {
    const v = this.buf.readInt16BE(this.offset);
    this.offset += 2;
    return v;
  }

  readInt(): number {
    const v = this.buf.readInt32BE(this.offset);
    this.offset += 4;
    return v;
  }

  readLong(): bigint {
    const v = this.buf.readBigInt64BE(this.offset);
    this.offset += 8;
    return v;
  }

  readFloat(): number {
    const v = this.buf.readFloatBE(this.offset);
    this.offset += 4;
    return v;
  }

  readDouble(): number {
    const v = this.buf.readDoubleBE(this.offset);
    this.offset += 8;
    return v;
  }

  readString(): string {
    const len = this.readUInt16();
    const s = this.buf.subarray(this.offset, this.offset + len).toString("utf8");
    this.offset += len;
    return s;
  }

  readPayload(type: number): unknown {
    switch (type) {
      case TAG_BYTE:
        return this.readByte();
      case TAG_SHORT:
        return this.readShort();
      case TAG_INT:
        return this.readInt();
      case TAG_LONG:
        return this.readLong();
      case TAG_FLOAT:
        return this.readFloat();
      case TAG_DOUBLE:
        return this.readDouble();
      case TAG_BYTE_ARRAY: {
        const len = this.readInt();
        const arr = Buffer.from(this.buf.subarray(this.offset, this.offset + len));
        this.offset += len;
        return arr;
      }
      case TAG_STRING:
        return this.readString();
      case TAG_LIST: {
        const elemType = this.readByte();
        const len = this.readInt();
        const items: unknown[] = [];
        for (let i = 0; i < len; i++) {
          items.push(this.readPayload(elemType));
        }
        return { elemType, items } satisfies NbtList;
      }
      case TAG_COMPOUND: {
        const compound: NbtCompound = {};
        while (true) {
          const childType = this.readByte();
          if (childType === TAG_END) break;
          const childName = this.readString();
          compound[childName] = { type: childType, value: this.readPayload(childType) };
        }
        return compound;
      }
      case TAG_INT_ARRAY: {
        const len = this.readInt();
        const arr: number[] = [];
        for (let i = 0; i < len; i++) arr.push(this.readInt());
        return arr;
      }
      case TAG_LONG_ARRAY: {
        const len = this.readInt();
        const arr: bigint[] = [];
        for (let i = 0; i < len; i++) arr.push(this.readLong());
        return arr;
      }
      default:
        throw new Error(`Unknown NBT tag type: ${type}`);
    }
  }
}

class NbtWriter {
  private readonly chunks: Buffer[] = [];

  writeByte(v: number): void {
    const b = Buffer.allocUnsafe(1);
    b.writeInt8(v, 0);
    this.chunks.push(b);
  }

  writeShort(v: number): void {
    const b = Buffer.allocUnsafe(2);
    b.writeInt16BE(v, 0);
    this.chunks.push(b);
  }

  writeUInt16(v: number): void {
    const b = Buffer.allocUnsafe(2);
    b.writeUInt16BE(v, 0);
    this.chunks.push(b);
  }

  writeInt(v: number): void {
    const b = Buffer.allocUnsafe(4);
    b.writeInt32BE(v, 0);
    this.chunks.push(b);
  }

  writeLong(v: bigint): void {
    const b = Buffer.allocUnsafe(8);
    b.writeBigInt64BE(v, 0);
    this.chunks.push(b);
  }

  writeFloat(v: number): void {
    const b = Buffer.allocUnsafe(4);
    b.writeFloatBE(v, 0);
    this.chunks.push(b);
  }

  writeDouble(v: number): void {
    const b = Buffer.allocUnsafe(8);
    b.writeDoubleBE(v, 0);
    this.chunks.push(b);
  }

  writeString(s: string): void {
    const buf = Buffer.from(s, "utf8");
    this.writeUInt16(buf.length);
    this.chunks.push(buf);
  }

  writePayload(type: number, value: unknown): void {
    switch (type) {
      case TAG_BYTE:
        this.writeByte(value as number);
        break;
      case TAG_SHORT:
        this.writeShort(value as number);
        break;
      case TAG_INT:
        this.writeInt(value as number);
        break;
      case TAG_LONG:
        this.writeLong(value as bigint);
        break;
      case TAG_FLOAT:
        this.writeFloat(value as number);
        break;
      case TAG_DOUBLE:
        this.writeDouble(value as number);
        break;
      case TAG_BYTE_ARRAY: {
        const buf = value as Buffer;
        this.writeInt(buf.length);
        this.chunks.push(buf);
        break;
      }
      case TAG_STRING:
        this.writeString(value as string);
        break;
      case TAG_LIST: {
        const list = value as NbtList;
        this.writeByte(list.elemType);
        this.writeInt(list.items.length);
        for (const item of list.items) {
          this.writePayload(list.elemType, item);
        }
        break;
      }
      case TAG_COMPOUND: {
        const comp = value as NbtCompound;
        for (const [k, tag] of Object.entries(comp)) {
          this.writeByte(tag.type);
          this.writeString(k);
          this.writePayload(tag.type, tag.value);
        }
        this.writeByte(TAG_END);
        break;
      }
      case TAG_INT_ARRAY: {
        const arr = value as number[];
        this.writeInt(arr.length);
        for (const n of arr) this.writeInt(n);
        break;
      }
      case TAG_LONG_ARRAY: {
        const arr = value as bigint[];
        this.writeInt(arr.length);
        for (const n of arr) this.writeLong(n);
        break;
      }
      default:
        throw new Error(`Unknown NBT tag type: ${type}`);
    }
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

export function isGzipped(buf: Buffer): boolean {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

export function parseNbtBuffer(raw: Buffer): ParsedNbtRoot {
  const uncompressed = isGzipped(raw) ? zlib.gunzipSync(raw) : raw;
  const reader = new NbtReader(uncompressed);
  const rootType = reader.readByte();
  if (rootType !== TAG_COMPOUND) {
    throw new Error(`Expected root TAG_Compound (10), got ${rootType}`);
  }
  const name = reader.readString();
  const value = reader.readPayload(TAG_COMPOUND) as NbtCompound;
  return { name, value };
}

export function writeGzippedNbt(rootName: string, compound: NbtCompound): Buffer {
  const writer = new NbtWriter();
  writer.writeByte(TAG_COMPOUND);
  writer.writeString(rootName);
  writer.writePayload(TAG_COMPOUND, compound);
  return zlib.gzipSync(writer.toBuffer());
}
