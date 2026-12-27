# Inkwell

A tiny real-time shared text board. Everyone who opens the page edits the same
text, sees who wrote what (hover a highlight), and who else is online. Works on
a LAN or behind a reverse proxy on the internet.

- One Node.js process, one dependency (`ws`)
- Text is live-only by default; the host can **pin** parts of it so they
  survive a restart
- Share documents and images through the **Files** panel; old files are cleaned
  up automatically
- No accounts and no database: everything is kept in one data folder

## Run with Docker (recommended)

```bash
cp .env.example .env        # optional: set ADMIN_TOKEN / INKWELL_PORT
docker compose up -d --build
```

Open `http://<server>:3000`. Pinned text and shared files are stored in
the `inkwell-data` volume.

## Run with Node

Requires Node.js 18+.

```bash
npm ci
npm start
```

## Configuration

All settings are environment variables:

| Variable          | Default   | Description                                                   |
| ----------------- | --------- | ------------------------------------------------------------- |
| `PORT`            | `3000`    | Port the server listens on                                    |
| `HOST`            | `0.0.0.0` | Interface to bind                                             |
| `DATA_DIR`        | `./data`  | Folder for pinned text and shared files (`uploads/`)          |
| `ADMIN_TOKEN`     | _(empty)_ | Open the page with `?token=<value>` to get the Pin/Unpin buttons |
| `MAX_TEXT_LENGTH` | `500000`  | Largest document (in characters) the server accepts           |
| `MAX_FILE_MB`     | `25`      | Largest file that can be shared                               |
| `MAX_FILE_AGE_DAYS` | `7`     | Shared files are deleted after this many days                 |
| `MAX_STORAGE_MB`  | `500`     | Space for shared files; the oldest are deleted when it's full |
| `INKWELL_PORT`    | `3000`    | Host port published by `docker compose`                       |

### Host controls

The host can select text and **Pin** it (kept across restarts) or **Unpin** it.
You are the host if you either:

- open the page from the same machine the server runs on (`http://localhost:3000`,
  without Docker or a proxy in between), or
- open it with `?token=<ADMIN_TOKEN>`.

When running in Docker or behind a proxy, set `ADMIN_TOKEN` to use host controls.
Generate one with `openssl rand -hex 24` and keep it out of git (`.env` is ignored).

### Shared files

Open **Files** in the header, or drag files onto the page. Everyone who can open
the board can upload, download and delete files, so put a password in front of it
if it's reachable from the internet.

- **Allowed:** PDF, DOCX, XLSX, PPTX, ODT, ODS, ODP, TXT, MD, CSV, PNG, JPG, GIF, WEBP
- PDFs, Office files and images must match their extension, and Office files with
  macros are refused. This is not a virus scan.
- Files are always downloaded, never opened as a page on the site.
- Cleanup runs at startup, every hour and after each upload.

## Reverse proxy

WebSockets share the page's URL, so the proxy must forward the `Upgrade`
header. Example for nginx:

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    client_max_body_size 26m;   # nginx refuses uploads over 1 MB by default; keep above MAX_FILE_MB
}
```

Over HTTPS the page connects with `wss://` automatically.

## Health check

`GET /healthz` returns `{"status":"ok","clients":<n>}`. The Docker image uses it
for its `HEALTHCHECK`.

## Project layout

```
server.js          HTTP + WebSocket server, document state, persistence
files.js           Shared file storage: allowed types, limits, cleanup
public/index.html  Page markup
public/style.css   Styles
public/app.js      Editor, highlighting and sync logic
public/files.js    Files panel: upload, list, drag and drop
test/              Tests for shared files (`npm test`)
```
