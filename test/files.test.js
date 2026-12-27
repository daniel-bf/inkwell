"use strict";

const { test, afterEach } = require("node:test");
const assert = require("node:assert");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");

const DAY = 24 * 60 * 60 * 1000;
const HEADERS = { "X-Inkwell": "1" };
let port = 20000 + Math.floor(Math.random() * 20000);
let running = [];
let folders = [];

afterEach(async () => {
  for (const app of running) await app.stop();
  for (const dir of folders) fs.rmSync(dir, { recursive: true, force: true });
  running = [];
  folders = [];
});

function dataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inkwell-test-"));
  folders.push(dir);
  return dir;
}

async function start(dir, env = {}) {
  const myPort = port++;
  const child = spawn(process.execPath, [path.join(__dirname, "../server.js")], {
    env: { ...process.env, PORT: myPort, HOST: "127.0.0.1", DATA_DIR: dir, ...env },
  });
  for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
    if (String(chunk).includes("listening")) break;
  }
  child.stdout.resume();
  const url = `http://127.0.0.1:${myPort}/api/files`;
  const app = {
    port: myPort,
    url,
    upload: (name, body, headers = HEADERS) =>
      fetch(`${url}?${new URLSearchParams({ name, uploader: "Dana" })}`, { method: "POST", headers, body }),
    async list() {
      const ws = new WebSocket(`ws://127.0.0.1:${myPort}`);
      const [data] = await once(ws, "message");
      ws.terminate();
      return JSON.parse(data).files;
    },
    async stop() {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await once(child, "exit");
    },
  };
  running.push(app);
  return app;
}

// A minimal zip with empty entries.
function zip(names) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const name of names) {
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(name.length, 26);
    local.write(name, 30);
    const entry = Buffer.alloc(46 + name.length);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    entry.write(name, 46);
    locals.push(local);
    central.push(entry);
    offset += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const storedFiles = (dir) => fs.readdirSync(path.join(dir, "uploads"));

test("upload, download, live update and delete", async () => {
  const app = await start(dataDir());
  const ws = new WebSocket(`ws://127.0.0.1:${app.port}`);
  const messages = [];
  ws.on("message", (data) => messages.push(JSON.parse(data)));
  await once(ws, "message");

  const res = await app.upload("../דוח 'סופי'.txt", "shalom");
  assert.equal(res.status, 201);
  const { id } = await res.json();

  const [file] = await app.list();
  assert.equal(file.name, "דוח 'סופי'.txt");
  assert.equal(file.uploader, "Dana");
  assert.equal(file.size, 6);
  assert.ok(messages.some((m) => m.type === "files" && m.files[0].id === id));

  const download = await fetch(`${app.url}/${id}`);
  assert.equal(await download.text(), "shalom");
  assert.match(download.headers.get("content-disposition"), /^attachment;/);
  assert.ok(download.headers.get("content-disposition").includes(encodeURIComponent("דוח")));
  assert.equal(download.headers.get("x-content-type-options"), "nosniff");

  assert.equal((await fetch(`${app.url}/${id}`, { method: "DELETE" })).status, 403);
  assert.equal((await fetch(`${app.url}/${id}`, { method: "DELETE", headers: HEADERS })).status, 200);
  assert.equal((await fetch(`${app.url}/${id}`)).status, 404);
  ws.terminate();
});

test("only allowed types with matching contents are accepted", async () => {
  const dir = dataDir();
  const app = await start(dir);
  const docx = ["[Content_Types].xml", "word/document.xml"];
  const cases = [
    ["a.exe", "MZ", 415],
    ["a.html", "<p>", 415],
    ["a.svg", "<svg/>", 415],
    ["a.zip", zip(["a"]), 415],
    ["a.docm", zip(docx), 415],
    ["constructor", "x", 415],
    ["a.constructor", "x", 415],
    ["a.pdf", "MZ", 415],
    ["a.png", "<html>", 415],
    ["a.docx", "PK", 415],
    ["a.docx", zip(["evil.js"]), 415],
    ["a.docx", zip([...docx, "word/vbaProject.bin"]), 415],
    ["a.xlsx", zip(docx), 415],
    ["a.txt", "", 400],
    ["a.PDF", "%PDF-1.7", 201],
    ["a.docx", zip(docx), 201],
    ["a.csv", "a,b", 201],
  ];
  for (const [name, body, status] of cases) {
    assert.equal((await app.upload(name, body)).status, status, name);
  }
  assert.equal((await app.upload("a.txt", "x", {})).status, 403);
  assert.equal(storedFiles(dir).length, 3 * 2);
});

test("files over the size limit are refused, with or without a declared size", async () => {
  const dir = dataDir();
  const app = await start(dir, { MAX_FILE_MB: "1" });
  assert.equal((await app.upload("ok.txt", Buffer.alloc(1024 * 1024, "a"))).status, 201);
  assert.equal((await app.upload("big.txt", Buffer.alloc(1024 * 1024 + 1, "a"))).status, 413);

  const status = await new Promise((resolve, reject) => {
    const req = http.request(`${app.url}?name=big.txt`, { method: "POST", headers: HEADERS }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.write(Buffer.alloc(1024 * 1024 + 1, "a")); // chunked, no Content-Length
  });
  assert.equal(status, 413);
  assert.equal(storedFiles(dir).length, 2);
});

test("an interrupted upload leaves nothing behind", async () => {
  const dir = dataDir();
  const app = await start(dir);
  const req = http.request(`${app.url}?name=a.txt`, { method: "POST", headers: HEADERS });
  req.on("error", () => {});
  req.write("partial");
  while (!storedFiles(dir).length) await new Promise((r) => setTimeout(r, 20));
  req.destroy();
  for (let i = 0; i < 100 && storedFiles(dir).length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(storedFiles(dir), []);
});

test("the oldest files are deleted when space runs out", async () => {
  const app = await start(dataDir(), { MAX_STORAGE_MB: "1" });
  for (const name of ["1.txt", "2.txt", "3.txt"]) {
    assert.equal((await app.upload(name, Buffer.alloc(400 * 1024, "a"))).status, 201);
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.deepEqual((await app.list()).map((f) => f.name), ["3.txt", "2.txt"]);
});

test("a restart keeps files, deletes expired ones and clears leftovers", async () => {
  const dir = dataDir();
  let app = await start(dir);
  await app.upload("old.txt", "old");
  await app.upload("new.txt", "new");
  const old = (await app.list()).find((f) => f.name === "old.txt");
  await app.stop();

  const info = path.join(dir, "uploads", `${old.id}.json`);
  fs.writeFileSync(info, JSON.stringify({ ...old, uploadedAt: Date.now() - 8 * DAY }));
  fs.writeFileSync(path.join(dir, "uploads", `${"a".repeat(32)}.part`), "x");
  fs.writeFileSync(path.join(dir, "uploads", "unrelated.txt"), "x");

  app = await start(dir);
  const files = await app.list();
  assert.deepEqual(files.map((f) => f.name), ["new.txt"]);
  assert.equal(await (await fetch(`${app.url}/${files[0].id}`)).text(), "new");
  assert.deepEqual(storedFiles(dir).sort(), [`${files[0].id}.bin`, `${files[0].id}.json`, "unrelated.txt"].sort());
});
