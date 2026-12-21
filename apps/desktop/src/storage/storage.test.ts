import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import archiver from "archiver";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { syncDownloadWorld, syncUploadWorld } from "./world-sync.js";
import { extractWorldZip, resolveSafeZipEntryPath, zipWorldDirectory } from "./zip.js";

interface StoredFile {
  id: string;
  name: string;
  data: Buffer;
  sha256: string;
}

interface UploadSession {
  id: string;
  name: string;
  totalSize: number;
  chunks: Buffer[];
  received: number;
}

/**
 * Local mock Google Drive v3 HTTP server supporting:
 * - POST /upload/drive/v3/files?uploadType=resumable
 * - PUT  /upload/session/:id (chunked uploads, 308 Resume Incomplete, bytes *\/total status query)
 * - GET  /drive/v3/files/:id?alt=media (full 200 and Range 206 Partial Content)
 * - Programmable fault injection (upload 503 drops, download mid-stream cutoffs)
 */
function createMockDriveServer() {
  const files = new Map<string, StoredFile>();
  const sessions = new Map<string, UploadSession>();
  const faults = {
    failUploadAttemptsRemaining: 0,
    cutDownloadOnceAtBytes: 0,
    corruptDownloadBytes: false,
  };

  let nextId = 1;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    // 1. Initiate resumable upload
    if (req.method === "POST" && url.pathname === "/upload/drive/v3/files") {
      const totalSize = Number(req.headers["x-upload-content-length"] ?? "0");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const meta = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { name?: string };
      const sessionId = `sess-${nextId++}`;
      sessions.set(sessionId, {
        id: sessionId,
        name: meta.name ?? "world.zip",
        totalSize,
        chunks: [],
        received: 0,
      });
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      res.writeHead(200, {
        location: `http://127.0.0.1:${port}/upload/session/${sessionId}`,
      });
      res.end();
      return;
    }

    // 2. Upload chunk or query status
    if (req.method === "PUT" && url.pathname.startsWith("/upload/session/")) {
      const sessionId = url.pathname.slice("/upload/session/".length);
      const session = sessions.get(sessionId);
      if (!session) {
        res.writeHead(404);
        res.end("session not found");
        return;
      }

      const contentRange = String(req.headers["content-range"] ?? "");
      // Status query: bytes */TOTAL
      if (contentRange.startsWith("bytes */")) {
        const headers: Record<string, string> = {};
        if (session.received > 0) {
          headers["range"] = `bytes=0-${session.received - 1}`;
        }
        res.writeHead(308, headers);
        res.end();
        return;
      }

      // Read request body
      const bodyChunks: Buffer[] = [];
      for await (const chunk of req) bodyChunks.push(Buffer.from(chunk));
      const body = Buffer.concat(bodyChunks);

      // Fault injection: simulate transient 503 mid-upload after first chunk
      if (faults.failUploadAttemptsRemaining > 0 && session.received > 0) {
        faults.failUploadAttemptsRemaining--;
        res.writeHead(503);
        res.end("simulated transient upload interruption");
        return;
      }

      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange);
      if (!match) {
        res.writeHead(400);
        res.end("bad content-range");
        return;
      }
      const start = Number(match[1]);
      if (start !== session.received) {
        res.writeHead(400);
        res.end(`expected offset ${session.received}, got ${start}`);
        return;
      }

      session.chunks.push(body);
      session.received += body.length;

      if (session.received < session.totalSize) {
        res.writeHead(308, { range: `bytes=0-${session.received - 1}` });
        res.end();
        return;
      }

      // Upload complete
      const fullData = Buffer.concat(session.chunks);
      const sha256 = crypto.createHash("sha256").update(fullData).digest("hex");
      const fileId = `drive-file-${nextId++}`;
      files.set(fileId, { id: fileId, name: session.name, data: fullData, sha256 });
      sessions.delete(sessionId);

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: fileId,
          name: session.name,
          size: String(fullData.length),
          sha256Checksum: sha256,
        })
      );
      return;
    }

    // 3. Download file (supports Range -> 206 Partial Content and mid-stream cutoff simulation)
    if (req.method === "GET" && url.pathname.startsWith("/drive/v3/files/")) {
      const fileId = url.pathname.slice("/drive/v3/files/".length);
      const file = files.get(fileId);
      if (!file) {
        res.writeHead(404);
        res.end("file not found");
        return;
      }

      let data = file.data;
      if (faults.corruptDownloadBytes) {
        data = Buffer.from(file.data);
        if (data.length > 0) data[0] = data[0]! ^ 0xff;
      }

      const rangeHeader = req.headers["range"];
      let start = 0;
      let status = 200;
      if (rangeHeader) {
        const m = /^bytes=(\d+)-$/.exec(String(rangeHeader));
        if (m?.[1]) {
          start = Number(m[1]);
          status = 206;
        }
      }

      const slice = data.subarray(start);
      const headers: Record<string, string> = {
        "content-type": "application/zip",
        "content-length": String(slice.length),
      };
      if (status === 206) {
        headers["content-range"] = `bytes ${start}-${data.length - 1}/${data.length}`;
      }

      // Simulate premature connection drop mid-download
      if (faults.cutDownloadOnceAtBytes > 0 && start === 0) {
        const cutAt = Math.min(faults.cutDownloadOnceAtBytes, slice.length - 1);
        faults.cutDownloadOnceAtBytes = 0;
        res.writeHead(status, headers);
        res.write(slice.subarray(0, cutAt));
        res.destroy();
        return;
      }

      res.writeHead(status, headers);
      res.end(slice);
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  return { server, files, faults };
}

async function listFilesRecursive(dir: string, base = ""): Promise<Record<string, Buffer>> {
  const out: Record<string, Buffer> = {};
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(dir, e.name);
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) {
      Object.assign(out, await listFilesRecursive(full, rel));
    } else if (e.isFile()) {
      out[rel] = await fsp.readFile(full);
    }
  }
  return out;
}

describe("Phase 2 Desktop Storage (zip, traversal guard, resumable Drive sync, backup & swap)", () => {
  const mock = createMockDriveServer();
  let baseUrl = "";
  let tmpRoot = "";

  beforeAll(async () => {
    await new Promise<void>((resolve) => mock.server.listen(0, "127.0.0.1", resolve));
    const addr = mock.server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
  });

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "sharedcraft-p2-"));
    mock.faults.failUploadAttemptsRemaining = 0;
    mock.faults.cutDownloadOnceAtBytes = 0;
    mock.faults.corruptDownloadBytes = false;
  });

  afterEach(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  async function createSampleWorld(worldDir: string) {
    await fsp.mkdir(path.join(worldDir, "region"), { recursive: true });
    await fsp.mkdir(path.join(worldDir, "DIM-1", "region"), { recursive: true });
    await fsp.mkdir(path.join(worldDir, "playerdata"), { recursive: true });

    await fsp.writeFile(path.join(worldDir, "level.dat"), crypto.randomBytes(8 * 1024));
    await fsp.writeFile(path.join(worldDir, "region", "r.0.0.mca"), crypto.randomBytes(96 * 1024));
    await fsp.writeFile(path.join(worldDir, "DIM-1", "region", "r.0.0.mca"), crypto.randomBytes(32 * 1024));
    await fsp.writeFile(path.join(worldDir, "playerdata", "player1.dat"), Buffer.from("inventory-nbt-data"));
    // Minecraft lock files that MUST be excluded from zip
    await fsp.writeFile(path.join(worldDir, "session.lock"), Buffer.from("lock-root"));
    await fsp.writeFile(path.join(worldDir, "DIM-1", "session.lock"), Buffer.from("lock-nether"));
  }

  it("PC A uploads and PC B downloads an identical world, excluding session.lock and backing up PC B's old world", async () => {
    const pcAWorld = path.join(tmpRoot, "pcA", "world");
    const pcATemp = path.join(tmpRoot, "pcA", "tmp");
    const pcBWorld = path.join(tmpRoot, "pcB", "world");
    const pcBBackups = path.join(tmpRoot, "pcB", "backups");
    const pcBTemp = path.join(tmpRoot, "pcB", "tmp");

    await createSampleWorld(pcAWorld);

    // PC B already has an older local world that must be backed up before swap
    await fsp.mkdir(pcBWorld, { recursive: true });
    await fsp.writeFile(path.join(pcBWorld, "old-marker.txt"), "pcB-previous-world");

    const uploaded = await syncUploadWorld({
      worldDir: pcAWorld,
      tempDir: pcATemp,
      fileName: "world-v1.zip",
      folderId: "folder-1",
      accessToken: "ya29.test",
      chunkSize: 32 * 1024, // force multiple chunks
      retryBaseDelayMs: 10,
      uploadBaseUrl: `${baseUrl}/upload/drive/v3/files`,
    });

    expect(uploaded.fileId).toMatch(/^drive-file-/);
    expect(uploaded.fileCount).toBe(4); // 6 files minus 2 session.lock files

    const installed = await syncDownloadWorld({
      fileId: uploaded.fileId,
      expectedSha256: uploaded.sha256,
      expectedSize: uploaded.size,
      accessToken: "ya29.test",
      targetWorldDir: pcBWorld,
      backupsDir: pcBBackups,
      tempDir: pcBTemp,
      retryBaseDelayMs: 10,
      apiBaseUrl: `${baseUrl}/drive/v3/files`,
    });

    // Old world was backed up before swap
    expect(installed.backupPath).toBeTruthy();
    const oldMarker = await fsp.readFile(path.join(installed.backupPath!, "old-marker.txt"), "utf8");
    expect(oldMarker).toBe("pcB-previous-world");

    // PC B's world matches PC A's world byte-for-byte (minus session.lock)
    const filesA = await listFilesRecursive(pcAWorld);
    delete filesA["session.lock"];
    delete filesA["DIM-1/session.lock"];

    const filesB = await listFilesRecursive(pcBWorld);
    expect(Object.keys(filesB).sort()).toEqual(Object.keys(filesA).sort());
    for (const [rel, bufA] of Object.entries(filesA)) {
      expect(filesB[rel]!.equals(bufA)).toBe(true);
    }
    expect(fs.existsSync(path.join(pcBWorld, "session.lock"))).toBe(false);
    expect(fs.existsSync(path.join(pcBWorld, "DIM-1", "session.lock"))).toBe(false);
  });

  it("recovers cleanly from interrupted upload and interrupted download transfers", async () => {
    const pcAWorld = path.join(tmpRoot, "pcA", "world");
    const pcBWorld = path.join(tmpRoot, "pcB", "world");
    await createSampleWorld(pcAWorld);

    // Inject 2 mid-upload 503 failures -> must query 308/Range and resume cleanly
    mock.faults.failUploadAttemptsRemaining = 2;

    const uploaded = await syncUploadWorld({
      worldDir: pcAWorld,
      tempDir: path.join(tmpRoot, "pcA", "tmp"),
      fileName: "world-resumed.zip",
      folderId: "folder-1",
      accessToken: "ya29.test",
      chunkSize: 32 * 1024,
      maxRetries: 5,
      retryBaseDelayMs: 10,
      uploadBaseUrl: `${baseUrl}/upload/drive/v3/files`,
    });

    // Inject mid-download connection drop after 20 KiB -> must resume via Range: bytes=... (206)
    mock.faults.cutDownloadOnceAtBytes = 20 * 1024;

    await syncDownloadWorld({
      fileId: uploaded.fileId,
      expectedSha256: uploaded.sha256,
      expectedSize: uploaded.size,
      accessToken: "ya29.test",
      targetWorldDir: pcBWorld,
      backupsDir: path.join(tmpRoot, "pcB", "backups"),
      tempDir: path.join(tmpRoot, "pcB", "tmp"),
      maxRetries: 5,
      retryBaseDelayMs: 10,
      apiBaseUrl: `${baseUrl}/drive/v3/files`,
    });

    const filesA = await listFilesRecursive(pcAWorld);
    delete filesA["session.lock"];
    delete filesA["DIM-1/session.lock"];
    const filesB = await listFilesRecursive(pcBWorld);
    expect(Object.keys(filesB).sort()).toEqual(Object.keys(filesA).sort());
    for (const [rel, bufA] of Object.entries(filesA)) {
      expect(filesB[rel]!.equals(bufA)).toBe(true);
    }
  });

  it("leaves existing local world completely intact when a download fails checksum verification", async () => {
    const pcAWorld = path.join(tmpRoot, "pcA", "world");
    const pcBWorld = path.join(tmpRoot, "pcB", "world");
    await createSampleWorld(pcAWorld);
    await fsp.mkdir(pcBWorld, { recursive: true });
    await fsp.writeFile(path.join(pcBWorld, "safe.txt"), "must-survive");

    const uploaded = await syncUploadWorld({
      worldDir: pcAWorld,
      tempDir: path.join(tmpRoot, "pcA", "tmp"),
      fileName: "world-corrupt-test.zip",
      folderId: "folder-1",
      accessToken: "ya29.test",
      retryBaseDelayMs: 10,
      uploadBaseUrl: `${baseUrl}/upload/drive/v3/files`,
    });

    mock.faults.corruptDownloadBytes = true;

    await expect(
      syncDownloadWorld({
        fileId: uploaded.fileId,
        expectedSha256: uploaded.sha256,
        expectedSize: uploaded.size,
        accessToken: "ya29.test",
        targetWorldDir: pcBWorld,
        backupsDir: path.join(tmpRoot, "pcB", "backups"),
        tempDir: path.join(tmpRoot, "pcB", "tmp"),
        maxRetries: 1,
        retryBaseDelayMs: 10,
        apiBaseUrl: `${baseUrl}/drive/v3/files`,
      })
    ).rejects.toThrow(/SHA-256 mismatch/);

    // PC B's existing world was never overwritten or deleted
    expect(await fsp.readFile(path.join(pcBWorld, "safe.txt"), "utf8")).toBe("must-survive");
  });

  it("blocks zip path traversal attempts (../, absolute paths, Windows drive letters)", async () => {
    const dest = path.join(tmpRoot, "extract-dest");
    expect(() => resolveSafeZipEntryPath("../../evil.txt", dest)).toThrow(/traversal/i);
    expect(() => resolveSafeZipEntryPath("region/../../evil.txt", dest)).toThrow(/traversal/i);
    expect(() => resolveSafeZipEntryPath("/etc/passwd", dest)).toThrow(/absolute/i);
    expect(() => resolveSafeZipEntryPath("C:\\Windows\\evil.dll", dest)).toThrow(/absolute/i);
    expect(() => resolveSafeZipEntryPath("foo\0bar.txt", dest)).toThrow(/unsafe/i);

    // Build a genuine malicious zip containing raw "../escape.txt" in its ZIP headers
    // (archiver sanitizes "../" on creation, so we pack "xx/escape.txt" and patch the raw header bytes)
    const evilZip = path.join(tmpRoot, "evil.zip");
    await new Promise<void>((resolve, reject) => {
      const out = fs.createWriteStream(evilZip);
      const archive = archiver("zip");
      out.on("close", resolve);
      archive.on("error", reject);
      archive.pipe(out);
      archive.append(Buffer.from("pwned"), { name: "xx/escape.txt" });
      void archive.finalize();
    });
    const rawZip = await fsp.readFile(evilZip);
    const needle = Buffer.from("xx/escape.txt");
    const replacement = Buffer.from("../escape.txt");
    let idx = rawZip.indexOf(needle);
    let patchedCount = 0;
    while (idx !== -1) {
      replacement.copy(rawZip, idx);
      patchedCount++;
      idx = rawZip.indexOf(needle, idx + needle.length);
    }
    expect(patchedCount).toBeGreaterThanOrEqual(2); // local header + central directory
    await fsp.writeFile(evilZip, rawZip);

    await expect(extractWorldZip(evilZip, dest)).rejects.toThrow(/traversal|\.\./i);
    expect(fs.existsSync(path.join(tmpRoot, "escape.txt"))).toBe(false);
  });

  it("computes consistent streaming zip output", async () => {
    const worldDir = path.join(tmpRoot, "single-world");
    await createSampleWorld(worldDir);
    const zipPath = path.join(tmpRoot, "out.zip");
    const res = await zipWorldDirectory(worldDir, zipPath);
    expect(res.fileCount).toBe(4);
    expect(res.size).toBeGreaterThan(0);
    expect(res.sha256).toMatch(/^[a-f0-9]{64}$/);
  });
});
