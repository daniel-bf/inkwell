"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

// ─── Config (all from environment) ─────────────────────────────────────────
const PORT = parseInt(process.env.PORT || "3000", 10);
const HOST = process.env.HOST || "0.0.0.0";
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data"));
// Optional: anyone who opens the page with ?token=<ADMIN_TOKEN> gets host controls.
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";
const MAX_TEXT_LENGTH = parseInt(process.env.MAX_TEXT_LENGTH || "500000", 10);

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

// ─── HTTP: static files + health check ─────────────────────────────────────
const STATIC_FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "application/javascript; charset=utf-8"],
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (url.pathname === "/healthz") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", clients: wss.clients.size }));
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
  ws.send(JSON.stringify({ type: "init", name: ws.peerName, isHost: ws.isHost, ...documentState() }));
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
