"use strict";

// Shared files: each upload is stored as <id>.bin with its details in <id>.json.
// Files are removed once they are too old, or oldest-first when space runs out.

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { Transform } = require("stream");
const { pipeline } = require("stream/promises");

const MAX_PARALLEL_UPLOADS = 5;
const STORED_FILE = /^([0-9a-f]{32})\.(bin|json|part)$/;

class UploadError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ─── Allowed types ─────────────────────────────────────────────────────────
const startsWith = (...bytes) => async (file) => (await read(file, 0, bytes.length)).equals(Buffer.from(bytes));

const TYPES = {
  pdf: async (file) => (await read(file, 0, 1024)).includes("%PDF-"),
  docx: (file) => isOfficeFile(file, "word/"),
  xlsx: (file) => isOfficeFile(file, "xl/"),
  pptx: (file) => isOfficeFile(file, "ppt/"),
  odt: (file) => isOpenDocument(file, "text"),
  ods: (file) => isOpenDocument(file, "spreadsheet"),
  odp: (file) => isOpenDocument(file, "presentation"),
  // Plain text has no signature to check.
  txt: async () => true,
  md: async () => true,
  csv: async () => true,
  png: startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
  jpg: startsWith(0xff, 0xd8, 0xff),
  jpeg: startsWith(0xff, 0xd8, 0xff),
  gif: startsWith(0x47, 0x49, 0x46, 0x38),
  webp: async (file) => {
    const head = await read(file, 0, 12);
    return head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP";
  },
};

async function read(file, position, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

// List the names inside a zip from its central directory, without unpacking it.
async function zipEntryNames(file) {
  const { size } = await file.stat();
  const tailStart = Math.max(0, size - 65557); // end record + longest comment
  const tail = await read(file, tailStart, size - tailStart);
  const end = tail.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
  if (end < 0 || end + 22 > tail.length) return [];

  const length = tail.readUInt32LE(end + 12);
  const offset = tail.readUInt32LE(end + 16);
  if (length > 4 * 1024 * 1024 || offset + length > size) return [];

  const directory = await read(file, offset, length);
  const names = [];
  let pos = 0;
  while (pos + 46 <= directory.length && directory.readUInt32LE(pos) === 0x02014b50) {
    const nameLength = directory.readUInt16LE(pos + 28);
    names.push(directory.toString("utf8", pos + 46, pos + 46 + nameLength));
    pos += 46 + nameLength + directory.readUInt16LE(pos + 30) + directory.readUInt16LE(pos + 32);
  }
  return names;
}

async function isOfficeFile(file, folder) {
  const names = await zipEntryNames(file);
  return names.includes("[Content_Types].xml")
    && names.some((name) => name.startsWith(folder))
    && !names.some((name) => /vbaProject\.bin$/i.test(name)); // macros
}

// OpenDocument files start with an uncompressed "mimetype" entry.
async function isOpenDocument(file, kind) {
  const head = (await read(file, 0, 200)).toString("latin1");
  return head.startsWith("PK\x03\x04")
    && head.includes(`mimetypeapplication/vnd.oasis.opendocument.${kind}`)
    && (await zipEntryNames(file)).includes("content.xml");
}

const extensionOf = (name) => path.extname(name).slice(1).toLowerCase();

// Drop folders, control characters and text-direction overrides (which can
// disguise an extension), and keep the extension when shortening.
function cleanName(raw) {
  const name = String(raw || "").split(/[\\/]/).pop()
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .trim();
  const ext = path.extname(name);
  return [...name.slice(0, name.length - ext.length)].slice(0, 150).join("") + ext;
}

// ─── Store ─────────────────────────────────────────────────────────────────
function createFileStore({ dir, maxFileBytes, maxTotalBytes, maxAgeMs, onChange }) {
  const files = new Map(); // id -> { id, name, size, uploader, uploadedAt }
  let uploading = 0;

  const dataPath = (id) => path.join(dir, `${id}.bin`);
  const infoPath = (id) => path.join(dir, `${id}.json`);
  const isExpired = (file) => Date.now() >= file.uploadedAt + maxAgeMs;

  function load() {
    fs.mkdirSync(dir, { recursive: true });
    const stored = new Set(fs.readdirSync(dir));
    for (const entry of stored) {
      const [, id, kind] = STORED_FILE.exec(entry) || [];
      if (!id) continue;
      if (kind === "json" && stored.has(`${id}.bin`)) {
        try {
          const { name, uploader, uploadedAt } = JSON.parse(fs.readFileSync(infoPath(id), "utf8"));
          if (typeof name !== "string" || !Number.isFinite(uploadedAt)) throw new Error("missing details");
          files.set(id, { id, name, uploader, uploadedAt, size: fs.statSync(dataPath(id)).size });
        } catch (err) {
          console.error(`Skipping stored file ${id}:`, err.message);
        }
      } else if (kind !== "bin" || !stored.has(`${id}.json`)) {
        // Left over from an upload or delete that was interrupted.
        fs.rmSync(path.join(dir, entry), { force: true });
      }
    }
  }

  function discard(id) {
    files.delete(id);
    for (const file of [infoPath(id), dataPath(id)]) {
      try {
        fs.rmSync(file, { force: true });
      } catch (err) {
        console.error(`Failed to delete ${file}:`, err.message);
      }
    }
  }

  // Delete expired files, then the oldest ones until the rest fit the cap.
  function cleanup() {
    const oldestFirst = [...files.values()].sort((a, b) => a.uploadedAt - b.uploadedAt);
    let total = oldestFirst.reduce((sum, file) => sum + file.size, 0);
    let removed = 0;
    for (const file of oldestFirst) {
      if (!isExpired(file) && total <= maxTotalBytes) continue;
      discard(file.id);
      total -= file.size;
      removed++;
    }
    if (removed) console.log(`Cleaned up ${removed} shared file(s)`);
    return removed;
  }

  async function save(stream, { name: rawName, uploader, declaredSize }) {
    const name = cleanName(rawName);
    const ext = extensionOf(name);
    if (!Object.hasOwn(TYPES, ext)) throw new UploadError(415, "This file type is not allowed");
    const tooLarge = () => new UploadError(413, `Files can be at most ${formatSize(maxFileBytes)}`);
    if (declaredSize > maxFileBytes) throw tooLarge();
    if (uploading >= MAX_PARALLEL_UPLOADS) throw new UploadError(429, "Too many uploads at once, try again shortly");

    uploading++;
    const id = crypto.randomBytes(16).toString("hex");
    const partPath = path.join(dir, `${id}.part`);
    try {
      let size = 0;
      const limit = new Transform({
        transform(chunk, _encoding, done) {
          size += chunk.length;
          done(size > maxFileBytes ? tooLarge() : null, chunk);
        },
      });
      // Keep the request open on failure so the error can still be sent.
      await pipeline(stream.iterator({ destroyOnReturn: false }), limit, fs.createWriteStream(partPath, { flags: "wx" }));
      if (size === 0) throw new UploadError(400, "The file is empty");

      const handle = await fsp.open(partPath);
      try {
        if (!(await TYPES[ext](handle))) {
          throw new UploadError(415, `This doesn't look like a valid .${ext} file, or it contains macros`);
        }
      } finally {
        await handle.close();
      }

      const file = { id, name, size, uploader, uploadedAt: Date.now() };
      await fsp.rename(partPath, dataPath(id));
      await fsp.writeFile(infoPath(id), JSON.stringify(file));
      files.set(id, file);
      cleanup();
      onChange();
      return file;
    } catch (err) {
      await Promise.all([partPath, dataPath(id), infoPath(id)].map((file) => fsp.rm(file, { force: true })));
      throw err;
    } finally {
      uploading--;
    }
  }

  function get(id) {
    const file = files.get(id);
    return file && !isExpired(file) ? { ...file, path: dataPath(id) } : null;
  }

  function remove(id) {
    if (!files.has(id)) return false;
    discard(id);
    onChange();
    return true;
  }

  function list() {
    return [...files.values()]
      .filter((file) => !isExpired(file))
      .sort((a, b) => b.uploadedAt - a.uploadedAt)
      .map((file) => ({ ...file, expiresAt: file.uploadedAt + maxAgeMs }));
  }

  load();
  cleanup();
  setInterval(() => cleanup() && onChange(), 60 * 60 * 1000).unref();

  return { save, get, remove, list, limits: { maxFileBytes, extensions: Object.keys(TYPES) } };
}

function formatSize(bytes) {
  return `${Math.round((bytes / 1024 / 1024) * 10) / 10} MB`;
}

module.exports = { createFileStore, UploadError };
