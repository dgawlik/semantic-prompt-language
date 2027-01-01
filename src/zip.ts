import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { SplCompileError } from "./ast.js";

export interface ZipExtractLimits {
  maxUncompressedBytes?: number;
  maxFiles?: number;
  maxRatio?: number;
}

export interface ZipWriteEntry {
  name: string;
  content: Buffer | string;
  compress?: boolean;
  /** Optional Unix mode in upper 16 bits of external attributes (e.g. 0o120777 for symlink test fixtures). */
  unixMode?: number;
}

const DEFAULT_MAX_BYTES = 100 * 1024 * 1024; // 100 MB (RUNTIME.md §3.2)
const DEFAULT_MAX_FILES = 10_000;
const DEFAULT_MAX_RATIO = 100;

// CRC-32 table
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Creates a valid standard ZIP archive buffer (useful for packaging and tests).
 */
export function createZipBuffer(entries: ZipWriteEntry[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const raw = typeof e.content === "string" ? Buffer.from(e.content, "utf8") : e.content;
    const compress = e.compress ?? true;
    const data = compress ? zlib.deflateRawSync(raw) : raw;
    const method = compress ? 8 : 0;
    const crc = crc32(raw);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    localChunks.push(local, data);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // version made by: Unix (3)
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    const extAttr = ((e.unixMode ?? 0o100644) << 16) >>> 0;
    central.writeUInt32LE(extAttr, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    centralChunks.push(central);
    offset += local.length + data.length;
  }

  const centralSize = centralChunks.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, ...centralChunks, eocd]);
}

function validateEntryPath(rawName: string): string {
  if (rawName.includes("\0")) {
    throw new SplCompileError([
      { code: "E_UNSAFE_ARCHIVE", message: `Archive entry contains NUL byte: '${rawName}'` },
    ]);
  }
  const normalized = rawName.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new SplCompileError([
      { code: "E_UNSAFE_ARCHIVE", message: `Archive entry has forbidden absolute path: '${rawName}'` },
    ]);
  }
  const segs = normalized.split("/");
  for (const seg of segs) {
    if (seg === "..") {
      throw new SplCompileError([
        { code: "E_UNSAFE_ARCHIVE", message: `Archive entry contains parent traversal '..' (zip-slip): '${rawName}'` },
      ]);
    }
  }
  return normalized;
}

/**
 * Safely extracts a ZIP archive to `destDir` enforcing zip-slip, symlink,
 * and zip-bomb limits (RUNTIME.md §3.2).
 */
export function extractZipSafe(zipBuf: Buffer, destDir: string, limits: ZipExtractLimits = {}): string[] {
  const maxBytes = limits.maxUncompressedBytes ?? DEFAULT_MAX_BYTES;
  const maxFiles = limits.maxFiles ?? DEFAULT_MAX_FILES;
  const maxRatio = limits.maxRatio ?? DEFAULT_MAX_RATIO;

  // Locate End of Central Directory (EOCD)
  let eocdPos = -1;
  const minPos = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minPos; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos === -1) {
    throw new SplCompileError([{ code: "E_UNSAFE_ARCHIVE", message: "Invalid ZIP archive: missing EOCD signature" }]);
  }

  const totalEntries = zipBuf.readUInt16LE(eocdPos + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdPos + 16);

  if (totalEntries > maxFiles) {
    throw new SplCompileError([
      {
        code: "E_ARCHIVE_LIMIT",
        message: `Archive contains ${totalEntries} entries exceeding max file limit (${maxFiles})`,
      },
    ]);
  }

  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });

  const extracted: string[] = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > zipBuf.length || zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new SplCompileError([{ code: "E_UNSAFE_ARCHIVE", message: "Corrupt ZIP central directory header" }]);
    }

    const versionMadeBy = zipBuf.readUInt16LE(cursor + 4);
    const method = zipBuf.readUInt16LE(cursor + 10);
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const extAttr = zipBuf.readUInt32LE(cursor + 38);
    const localOffset = zipBuf.readUInt32LE(cursor + 42);

    const rawName = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    // Symlink check (Unix file mode in upper 16 bits of external attributes)
    const unixType = (extAttr >>> 16) & 0o170000;
    const isUnix = (versionMadeBy >>> 8) === 3 || unixType !== 0;
    if (isUnix && unixType === 0o120000) {
      throw new SplCompileError([
        { code: "E_UNSAFE_SYMLINK", message: `Archive entry '${rawName}' is a symlink, which is forbidden (§3.2)` },
      ]);
    }

    const cleanRel = validateEntryPath(rawName);
    if (!cleanRel || cleanRel.endsWith("/")) {
      if (cleanRel) {
        const dirTarget = path.resolve(resolvedDest, cleanRel);
        if (!dirTarget.startsWith(resolvedDest + path.sep) && dirTarget !== resolvedDest) {
          throw new SplCompileError([
            { code: "E_UNSAFE_ARCHIVE", message: `Archive directory escapes target root: '${rawName}'` },
          ]);
        }
        fs.mkdirSync(dirTarget, { recursive: true });
      }
      continue;
    }

    // Zip-bomb header checks before inflating
    if (totalUncompressed + uncompSize > maxBytes) {
      throw new SplCompileError([
        {
          code: "E_ARCHIVE_LIMIT",
          message: `Archive uncompressed size exceeds limit of ${maxBytes} bytes (§3.2)`,
        },
      ]);
    }
    if (compSize > 0 && uncompSize > 4096 && uncompSize / compSize > maxRatio) {
      throw new SplCompileError([
        {
          code: "E_ARCHIVE_LIMIT",
          message: `Archive entry '${rawName}' compression ratio (${Math.round(uncompSize / compSize)}:1) exceeds zip-bomb limit (${maxRatio}:1)`,
        },
      ]);
    }

    // Read local file header
    if (localOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new SplCompileError([{ code: "E_UNSAFE_ARCHIVE", message: `Corrupt local header for '${rawName}'` }]);
    }
    const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compData = zipBuf.subarray(dataStart, dataStart + compSize);

    let inflated: Buffer;
    if (method === 0) {
      inflated = compData;
    } else if (method === 8) {
      inflated = zlib.inflateRawSync(compData, { maxOutputLength: Math.max(1, maxBytes - totalUncompressed) });
    } else {
      throw new SplCompileError([
        { code: "E_UNSAFE_ARCHIVE", message: `Unsupported ZIP compression method ${method} for '${rawName}'` },
      ]);
    }

    totalUncompressed += inflated.length;
    if (totalUncompressed > maxBytes) {
      throw new SplCompileError([
        { code: "E_ARCHIVE_LIMIT", message: `Archive actual uncompressed size exceeds limit of ${maxBytes} bytes` },
      ]);
    }
    if (compSize > 0 && inflated.length > 4096 && inflated.length / compSize > maxRatio) {
      throw new SplCompileError([
        {
          code: "E_ARCHIVE_LIMIT",
          message: `Archive entry '${rawName}' actual compression ratio exceeds zip-bomb limit (${maxRatio}:1)`,
        },
      ]);
    }

    const outPath = path.resolve(resolvedDest, cleanRel);
    if (!outPath.startsWith(resolvedDest + path.sep)) {
      throw new SplCompileError([
        { code: "E_UNSAFE_ARCHIVE", message: `Archive entry escapes extraction root: '${rawName}'` },
      ]);
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, inflated);
    extracted.push(cleanRel);
  }

  return extracted.sort();
}
