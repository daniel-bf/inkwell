const editor = document.getElementById("editor");
const backdrop = document.getElementById("backdrop");
const highlights = document.getElementById("highlights");
const dot = document.getElementById("dot");
const peersEl = document.getElementById("peers");
const myNameEl = document.getElementById("myName");
const peerListEl = document.getElementById("peerList");
const tooltipEl = document.getElementById("author-tooltip");
const nameModal = document.getElementById("name-modal");
const nameInput = document.getElementById("name-input");
const nameSaveBtn = document.getElementById("name-save");
const nameCancelBtn = document.getElementById("name-cancel");
const hostControlsEl = document.getElementById("hostControls");
const btnPin = document.getElementById("btn-pin");
const btnUnpin = document.getElementById("btn-unpin");
const notificationEl = document.getElementById("notification");
const introModal = document.getElementById("intro-modal");
const introNameInput = document.getElementById("intro-name-input");
const introStartBtn = document.getElementById("intro-start");

let isRemoteUpdate = false;
let pendingInit = null;
let notificationTimer = null;
let debounceTimer = null;
let myName = "";
let isHost = false;
let clientAuthorship = [];
let clientPersistent = [];
let lastLocalText = "";

const AUTHOR_COLORS = [
  "#2a2040", "#1e3a2a", "#3a2020", "#1e2e3a", "#3a3420", "#2a1e3a",
  "#1e3a3a", "#3a2a1e", "#2a3a1e", "#3a1e2e", "#1e2a3a", "#2e3a1e",
];

function nameToColor(name) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = ((hash << 5) - hash + name.charCodeAt(i)) | 0;
  }
  return AUTHOR_COLORS[Math.abs(hash) % AUTHOR_COLORS.length];
}

// Fill an element with a colored swatch followed by plain text (never HTML,
// since names come from other users).
function setSwatchLabel(el, color, text) {
  const swatch = document.createElement("span");
  swatch.className = "swatch";
  swatch.style.background = color;
  el.replaceChildren(swatch, document.createTextNode(text));
}

function showNotification(author) {
  if (author === myName || !author) return;
  const color = nameToColor(author);
  setSwatchLabel(notificationEl, color, `${author} is editing`);
  notificationEl.classList.add("visible");
  clearTimeout(notificationTimer);
  notificationTimer = setTimeout(() => {
    notificationEl.classList.remove("visible");
  }, 2000);
}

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

function rleDecode(rle) {
  const result = [];
  for (const [name, count] of rle) {
    for (let i = 0; i < count; i++) result.push(name);
  }
  return result;
}

function rleDecodeBool(rle) {
  const result = [];
  if (!rle) return result;
  for (const [val, count] of rle) {
    for (let i = 0; i < count; i++) result.push(!!val);
  }
  return result;
}

function renderHighlights() {
  const text = editor.value;
  if (text.length === 0) { highlights.innerHTML = ""; return; }
  let html = "";
  let i = 0;
  while (i < text.length) {
    const author = clientAuthorship[i] || "";
    const isPersistent = clientPersistent[i] || false;
    const color = author ? nameToColor(author) : "transparent";
    let j = i + 1;
    while (j < text.length && 
           (clientAuthorship[j] || "") === author && 
           (clientPersistent[j] || false) === isPersistent) j++;
    const chunk = text.slice(i, j)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    const safeAuthor = author.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
    html += `<span data-author="${safeAuthor}" style="background:${color}">${chunk}</span>`;
    i = j;
  }
  highlights.innerHTML = html;
}

// Scroll sync
editor.addEventListener("scroll", () => {
  highlights.style.transform = `translate(-${editor.scrollLeft}px, -${editor.scrollTop}px)`;
});

// Hover tooltip
let lastTooltipAuthor = "";
editor.addEventListener("mousemove", (e) => {
  // Briefly let the backdrop receive hit testing
  backdrop.style.pointerEvents = "auto";
  backdrop.style.zIndex = "2";
  const el = document.elementFromPoint(e.clientX, e.clientY);
  backdrop.style.pointerEvents = "";
  backdrop.style.zIndex = "";
  const author = el && el.dataset && el.dataset.author;
  if (author) {
    if (author !== lastTooltipAuthor) {
      const color = nameToColor(author);
      const label = author === myName ? `${author} (you)` : author;
      setSwatchLabel(tooltipEl, color, label);
      lastTooltipAuthor = author;
    }
    tooltipEl.style.left = e.clientX + 12 + "px";
    tooltipEl.style.top = e.clientY - 28 + "px";
    tooltipEl.classList.add("visible");
  } else {
    tooltipEl.classList.remove("visible");
    lastTooltipAuthor = "";
  }
});
editor.addEventListener("mouseleave", () => {
  tooltipEl.classList.remove("visible");
  lastTooltipAuthor = "";
});

peersEl.addEventListener("click", () => {
  peerListEl.classList.toggle("open");
});
document.addEventListener("click", (e) => {
  if (!e.target.closest(".status")) peerListEl.classList.remove("open");
});

// Name editing
myNameEl.addEventListener("click", () => {
  nameInput.value = myName;
  nameModal.classList.add("open");
  nameInput.focus();
  nameInput.select();
});

nameCancelBtn.addEventListener("click", () => {
  nameModal.classList.remove("open");
});

nameSaveBtn.addEventListener("click", () => {
  const newName = nameInput.value.trim();
  if (newName && newName !== myName) {
    ws.send(JSON.stringify({ type: "setName", name: newName }));
  }
  nameModal.classList.remove("open");
});

nameInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    nameSaveBtn.click();
  } else if (e.key === "Escape") {
    nameModal.classList.remove("open");
  }
});

nameModal.addEventListener("click", (e) => {
  if (e.target === nameModal) nameModal.classList.remove("open");
});

// Intro modal logic
function completeIntro() {
  const customName = introNameInput.value.trim();
  introModal.classList.remove("open");
  if (customName) {
    ws.send(JSON.stringify({ type: "setName", name: customName }));
  }
  // Apply pending init data
  if (pendingInit) {
    applyInitOrUpdate(pendingInit);
    pendingInit = null;
  }
}

introStartBtn.addEventListener("click", completeIntro);
introNameInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") completeIntro();
});

// Host: Pin/Unpin selection
btnPin.addEventListener("click", () => {
  const start = editor.selectionStart;
  const end = editor.selectionEnd;
  if (start < end) {
    ws.send(JSON.stringify({ type: "setPersistent", start, end }));
  }
});

btnUnpin.addEventListener("click", () => {
  const start = editor.selectionStart;
  const end = editor.selectionEnd;
  if (start < end) {
    ws.send(JSON.stringify({ type: "clearPersistent", start, end }));
  }
});

const wsProtocol = location.protocol === "https:" ? "wss:" : "ws:";
const ws = new WebSocket(`${wsProtocol}//${location.host}${location.search}`);

ws.addEventListener("open", () => {
  dot.classList.add("connected");
});

ws.addEventListener("close", () => {
  dot.classList.remove("connected");
  peersEl.textContent = "disconnected";
});

function applyInitOrUpdate(msg) {
  const start = editor.selectionStart;
  const end = editor.selectionEnd;
  isRemoteUpdate = true;
  editor.value = msg.text;
  editor.selectionStart = start;
  editor.selectionEnd = end;
  isRemoteUpdate = false;
  lastLocalText = msg.text;
  clientAuthorship = msg.authorship ? rleDecode(msg.authorship) : [];
  clientPersistent = msg.persistent ? rleDecodeBool(msg.persistent) : [];
  renderHighlights();
  if (msg.type === "update" && msg.editedBy) {
    showNotification(msg.editedBy);
  }
}

ws.addEventListener("message", (e) => {
  const msg = JSON.parse(e.data);

  if (msg.type === "init" || msg.type === "nameChanged") {
    myName = msg.name;
    myNameEl.textContent = myName;
    document.title = `${myName} — Inkwell`;
  }

  if (msg.type === "init") {
    sharedFiles.setLimits(msg.fileLimits);
  }
  if (msg.type === "init" || msg.type === "files") {
    sharedFiles.setFiles(msg.files);
  }

  if (msg.type === "init") {
    isHost = msg.isHost || false;
    if (isHost) {
      hostControlsEl.classList.add("visible");
    }
    // Show intro modal and store init data
    pendingInit = msg;
    introModal.classList.add("open");
    introNameInput.focus();
    return;
  }

  if (msg.type === "update") {
    applyInitOrUpdate(msg);
  }

  if (msg.type === "peers") {
    peersEl.textContent = msg.count === 1 ? "1 user" : `${msg.count} users`;
    peerListEl.innerHTML = "";
    for (const name of msg.names) {
      const div = document.createElement("div");
      if (name === myName) div.className = "me";
      const swatch = document.createElement("span");
      swatch.className = "swatch";
      swatch.style.background = nameToColor(name);
      div.appendChild(swatch);
      div.appendChild(document.createTextNode(name + (name === myName ? " (you)" : "")));
      peerListEl.appendChild(div);
    }
  }
});

editor.addEventListener("input", () => {
  if (isRemoteUpdate) return;

  const newText = editor.value;
  const diff = diffTexts(lastLocalText, newText);
  clientAuthorship.splice(diff.pos, diff.deleteCount);
  clientPersistent.splice(diff.pos, diff.deleteCount);
  const newEntries = Array(diff.inserted.length).fill(myName);
  const newPersistent = Array(diff.inserted.length).fill(false);
  clientAuthorship.splice(diff.pos, 0, ...newEntries);
  clientPersistent.splice(diff.pos, 0, ...newPersistent);
  lastLocalText = newText;
  renderHighlights();

  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    ws.send(JSON.stringify({ type: "update", text: editor.value }));
  }, 50);
});
