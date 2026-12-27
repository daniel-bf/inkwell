"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { pipeline } = require("stream");
const { WebSocketServer } = require("ws");
const { createFileStore, UploadError } = require("./files");

// ─── Config (all from environment) ─────────────────────────────────────────
const PORT = parseInt(process.env.PORT || "3000", 10);
const HOST = process.env.HOST || "0.0.0.0";
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data"));
// Optional: anyone who opens the page with ?token=<ADMIN_TOKEN> gets host controls.
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";
const MAX_TEXT_LENGTH = parseInt(process.env.MAX_TEXT_LENGTH || "500000", 10);
// Shared files are deleted after MAX_FILE_AGE_DAYS, or oldest-first over MAX_STORAGE_MB.
const MAX_STORAGE_MB = positiveNumber("MAX_STORAGE_MB", 500);
const MAX_FILE_MB = Math.min(positiveNumber("MAX_FILE_MB", 25), MAX_STORAGE_MB);
const MAX_FILE_AGE_DAYS = positiveNumber("MAX_FILE_AGE_DAYS", 7);

function positiveNumber(name, fallback) {
  const value = Number(process.env[name]);
  return value > 0 && Number.isFinite(value) ? value : fallback;
}

const DATA_FILE = path.join(DATA_DIR, "editor-data.json");
const PUBLIC_DIR = path.join(__dirname, "public");

// ─── Document state ────────────────────────────────────────────────────────
let currentText = "";
let authorship = []; // parallel to currentText, one author name per char
let persistent = []; // parallel to currentText, true if char is pinned

// Only pinned characters survive a restart.
function loadData() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    const savedText = data.text || "";
    const savedAuthorship = data.authorship || [];
    const savedPersistent = data.persistent || [];

    for (let i = 0; i < savedText.length; i++) {
      if (savedPersistent[i]) {
        currentText += savedText[i];
        authorship.push(savedAuthorship[i] || "");
        persistent.push(true);
      }
    }
    console.log(`Loaded ${currentText.length} pinned characters from ${DATA_FILE}`);
  } catch (err) {
    console.error("Failed to load data:", err.message);
  }
}

function writeData() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ text: currentText, authorship, persistent }));
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    console.error("Failed to save data:", err.message);
  }
}

let saveTimer = null;
function saveData() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(writeData, 500);
}

loadData();

// ─── Helpers ───────────────────────────────────────────────────────────────
function diffTexts(oldText, newText) {
  let prefixLen = 0;
  while (prefixLen < oldText.length && prefixLen < newText.length
         && oldText[prefixLen] === newText[prefixLen]) {
    prefixLen++;
  }
  let oldSuffixStart = oldText.length;
  let newSuffixStart = newText.length;
  while (oldSuffixStart > prefixLen && newSuffixStart > prefixLen
         && oldText[oldSuffixStart - 1] === newText[newSuffixStart - 1]) {
    oldSuffixStart--;
    newSuffixStart--;
  }
  return {
    pos: prefixLen,
    deleteCount: oldSuffixStart - prefixLen,
    inserted: newText.slice(prefixLen, newSuffixStart),
  };
}

// Apply a text diff to a per-character array, filling inserted chars with `value`.
// (Avoids splice(...spread), which throws on very large pastes.)
function replaceRange(arr, diff, value) {
  return arr.slice(0, diff.pos)
    .concat(new Array(diff.inserted.length).fill(value), arr.slice(diff.pos + diff.deleteCount));
}

// Run-length encode an array: ["a","a","b"] -> [["a",2],["b",1]]
function rleEncode(arr, map = (v) => v) {
  const result = [];
  for (const item of arr) {
    const val = map(item);
    const last = result[result.length - 1];
    if (last && last[0] === val) last[1]++;
    else result.push([val, 1]);
  }
  return result;
}

const adjectives = [
  "Sleepy", "Grumpy", "Sneaky", "Dizzy", "Fluffy", "Chunky", "Wobbly",
  "Cranky", "Giggly", "Spicy", "Bouncy", "Fuzzy", "Clumsy", "Jazzy",
  "Cheeky", "Quirky", "Zany", "Peppy", "Goofy", "Sassy", "Rowdy",
  "Wacky", "Nerdy", "Funky", "Dorky", "Moody", "Snappy", "Bubbly",
];

const nouns = [
  "Penguin", "Cactus", "Potato", "Toaster", "Walrus", "Noodle", "Muffin",
  "Platypus", "Waffle", "Pickle", "Llama", "Taco", "Blobfish", "Narwhal",
  "Hamster", "Avocado", "Pretzel", "Raccoon", "Dumpling", "Capybara",
  "Panda", "Nugget", "Turnip", "Gecko", "Wombat", "Pancake", "Badger",
];

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function generateName() {
  return `${pick(adjectives)} ${pick(nouns)}`;
}

// ─── Shared files ──────────────────────────────────────────────────────────
const fileStore = createFileStore({
  dir: path.join(DATA_DIR, "uploads"),
  maxFileBytes: Math.floor(MAX_FILE_MB * 1024 * 1024),
  maxTotalBytes: Math.floor(MAX_STORAGE_MB * 1024 * 1024),
  maxAgeMs: MAX_FILE_AGE_DAYS * 24 * 60 * 60 * 1000,
  onChange: () => broadcast({ type: "files", files: fileStore.list() }),
});

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function handleUpload(req, res, url) {
  try {
    const file = await fileStore.save(req, {
      name: url.searchParams.get("name"),
      uploader: (url.searchParams.get("uploader") || "").trim().slice(0, 30),
      declaredSize: Number(req.headers["content-length"]) || 0,
    });
    sendJson(res, 201, { id: file.id });
  } catch (err) {
    if (res.destroyed) return; // the uploader went away
    const known = err instanceof UploadError;
    if (!known) console.error("Upload failed:", err.message);
    // The rest of the body is unread, so this connection can't be reused.
    res.setHeader("Connection", "close");
    sendJson(res, known ? err.status : 500, { error: known ? err.message : "The server could not save the file" });
  }
}

function handleDownload(res, id) {
  const file = fileStore.get(id);
  if (!file) return sendJson(res, 404, { error: "File not found" });

  const stream = fs.createReadStream(file.path);
  stream.once("error", () => {
    if (!res.headersSent) sendJson(res, 404, { error: "File not found" });
  });
  stream.once("open", () => {
    const asciiName = file.name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
    const utf8Name = encodeURIComponent(file.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
    // Always a download, never a page running on this site.
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": file.size,
      "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    });
    pipeline(stream, res, () => {});
  });
}

function handleFiles(req, res, url) {
  const id = url.pathname.slice("/api/files/".length);
  if (req.method === "GET" && id) return handleDownload(res, id);

  // Browsers don't let other sites send this header, so they can't make a
  // visitor upload or delete files here.
  if (req.headers["x-inkwell"] !== "1") return sendJson(res, 403, { error: "Missing X-Inkwell header" });
  if (req.method === "POST" && !id) return handleUpload(req, res, url);
  if (req.method === "DELETE" && id) {
    return fileStore.remove(id) ? sendJson(res, 200, {}) : sendJson(res, 404, { error: "File not found" });
  }
  return sendJson(res, 405, { error: "Method not allowed" });
}

// ─── HTTP: static files + health check ─────────────────────────────────────
const STATIC_FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "application/javascript; charset=utf-8"],
  "/files.js": ["files.js", "application/javascript; charset=utf-8"],
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (url.pathname === "/healthz") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", clients: wss.clients.size }));
    return;
  }

  if (url.pathname === "/api/files" || url.pathname.startsWith("/api/files/")) {
    handleFiles(req, res, url);
    return;
  }

  const file = STATIC_FILES[url.pathname];
  if (req.method !== "GET" || !file) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
    return;
  }

  const [name, type] = file;
  res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" });
  fs.createReadStream(path.join(PUBLIC_DIR, name)).pipe(res);
});

// Leave time for large uploads on slow connections (Node's default is 5 minutes).
server.requestTimeout = 30 * 60 * 1000;

// ─── WebSocket: real-time sync ─────────────────────────────────────────────
const wss = new WebSocketServer({ server, maxPayload: MAX_TEXT_LENGTH * 4 + 1024 });

function broadcast(payload, except) {
  const msg = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client !== except && client.readyState === client.OPEN) client.send(msg);
  }
}

function documentState() {
  return {
    text: currentText,
    authorship: rleEncode(authorship),
    persistent: rleEncode(persistent, (v) => (v ? 1 : 0)),
  };
}

function broadcastPeers() {
  const names = [...wss.clients].map((c) => c.peerName).filter(Boolean);
  broadcast({ type: "peers", count: names.length, names });
}

function safeEqual(a, b) {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// The host can pin/unpin text. That is either someone with ADMIN_TOKEN, or a
// direct (non-proxied) connection from the machine running the server.
function isHostConnection(req) {
  const token = new URL(req.url, "http://localhost").searchParams.get("token");
  if (ADMIN_TOKEN && token && safeEqual(token, ADMIN_TOKEN)) return true;

  const ip = req.socket.remoteAddress;
  const isLoopback = ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
  const isProxied = Boolean(req.headers["x-forwarded-for"] || req.headers["x-real-ip"]);
  return isLoopback && !isProxied;
}

function clampRange(msg) {
  const start = Math.max(0, Math.min(Number(msg.start) || 0, currentText.length));
  const end = Math.max(start, Math.min(Number(msg.end) || 0, currentText.length));
  return [start, end];
}

function setPersistentRange(msg, value) {
  const [start, end] = clampRange(msg);
  for (let i = start; i < end; i++) persistent[i] = value;
  saveData();
  broadcast({ type: "update", ...documentState() });
}

wss.on("connection", (ws, req) => {
  ws.peerName = generateName();
  ws.isHost = isHostConnection(req);
  ws.send(JSON.stringify({
    type: "init",
    name: ws.peerName,
    isHost: ws.isHost,
    files: fileStore.list(),
    fileLimits: fileStore.limits,
    ...documentState(),
  }));
  broadcastPeers();

  ws.on("message", (data) => {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    switch (msg.type) {
      case "update": {
        if (typeof msg.text !== "string" || msg.text.length > MAX_TEXT_LENGTH) return;
        const diff = diffTexts(currentText, msg.text);
        authorship = replaceRange(authorship, diff, ws.peerName);
        persistent = replaceRange(persistent, diff, false);
        currentText = msg.text;
        saveData();
        broadcast({ type: "update", editedBy: ws.peerName, ...documentState() }, ws);
        break;
      }

      case "setPersistent":
        if (ws.isHost) setPersistentRange(msg, true);
        break;

      case "clearPersistent":
        if (ws.isHost) setPersistentRange(msg, false);
        break;

      case "setName": {
        if (typeof msg.name !== "string") return;
        const newName = msg.name.trim().slice(0, 30);
        if (!newName || newName === ws.peerName) return;
        const oldName = ws.peerName;
        ws.peerName = newName;
        for (let i = 0; i < authorship.length; i++) {
          if (authorship[i] === oldName) authorship[i] = newName;
        }
        saveData();
        ws.send(JSON.stringify({ type: "nameChanged", name: newName }));
        broadcast({ type: "update", ...documentState() });
        broadcastPeers();
        break;
      }
    }
  });

  ws.on("close", broadcastPeers);
});

// ─── Startup / shutdown ────────────────────────────────────────────────────
function getLanIP() {
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const iface of ifaces) {
      if (iface.family === "IPv4" && !iface.internal) return iface.address;
    }
  }
  return null;
}

server.listen(PORT, HOST, () => {
  console.log(`Inkwell listening on ${HOST}:${PORT}`);
  console.log(`  Local:   http://localhost:${PORT}`);
  const lanIP = getLanIP();
  if (lanIP) console.log(`  Network: http://${lanIP}:${PORT}`);
  console.log(`  Data:    ${DATA_FILE}`);
});

function shutdown(signal) {
  console.log(`Received ${signal}, saving and shutting down`);
  clearTimeout(saveTimer);
  writeData();
  for (const client of wss.clients) client.close(1001, "Server shutting down");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
