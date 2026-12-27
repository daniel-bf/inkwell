// Files panel. app.js passes in the list and limits it gets from the server.
const sharedFiles = (() => {
  const button = document.getElementById("btn-files");
  const panel = document.getElementById("files-panel");
  const uploadButton = document.getElementById("files-upload");
  const input = document.getElementById("files-input");
  const status = document.getElementById("files-status");
  const listEl = document.getElementById("files-list");
  const hint = document.getElementById("files-hint");
  const dropOverlay = document.getElementById("drop-overlay");

  let limits = { maxFileBytes: Infinity, extensions: [] };
  let busy = false;

  function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${Math.round((bytes / 1024 / 1024) * 10) / 10} MB`;
  }

  function formatTimeLeft(expiresAt) {
    const hours = Math.max(1, Math.round((expiresAt - Date.now()) / 3600000));
    return hours < 48 ? `${hours}h left` : `${Math.round(hours / 24)} days left`;
  }

  function setOpen(open) {
    panel.classList.toggle("open", open);
    button.setAttribute("aria-expanded", String(open));
  }

  function setStatus(text, isError = false) {
    status.textContent = text;
    status.classList.toggle("error", isError);
  }

  function setLimits(newLimits) {
    limits = newLimits;
    input.accept = limits.extensions.map((ext) => `.${ext}`).join(",");
    hint.textContent = `Documents and images up to ${formatSize(limits.maxFileBytes)}. Old files are deleted automatically.`;
  }

  function setFiles(files) {
    button.textContent = files.length ? `Files (${files.length})` : "Files";
    listEl.replaceChildren(...files.map(renderFile));
  }

  function renderFile(file) {
    const link = document.createElement("a");
    link.href = `/api/files/${file.id}`;
    link.download = file.name;
    link.textContent = file.name;
    link.title = file.name;
    link.dir = "auto";

    const details = document.createElement("span");
    details.className = "details";
    const uploader = document.createElement("bdi");
    uploader.textContent = file.uploader;
    details.append(`${formatSize(file.size)} · `, uploader, ` · ${formatTimeLeft(file.expiresAt)}`);

    const info = document.createElement("div");
    info.className = "info";
    info.append(link, details);

    // The first click asks, the second one deletes.
    const deleteButton = document.createElement("button");
    deleteButton.textContent = "Delete";
    deleteButton.setAttribute("aria-label", `Delete ${file.name}`);
    deleteButton.addEventListener("click", () => {
      if (deleteButton.classList.contains("confirm")) {
        deleteFile(file);
        return;
      }
      deleteButton.classList.add("confirm");
      deleteButton.textContent = "Sure?";
      deleteButton.setAttribute("aria-label", `Confirm deleting ${file.name}`);
    });
    deleteButton.addEventListener("blur", () => {
      deleteButton.classList.remove("confirm");
      deleteButton.textContent = "Delete";
      deleteButton.setAttribute("aria-label", `Delete ${file.name}`);
    });

    const item = document.createElement("li");
    item.append(info, deleteButton);
    return item;
  }

  async function deleteFile(file) {
    try {
      const res = await fetch(`/api/files/${file.id}`, { method: "DELETE", headers: { "X-Inkwell": "1" } });
      if (!res.ok && res.status !== 404) throw new Error();
      setStatus("");
    } catch {
      setStatus(`Could not delete ${file.name}`, true);
    }
  }

  function problemWith(file) {
    const dot = file.name.lastIndexOf(".");
    const ext = dot < 0 ? "" : file.name.slice(dot + 1).toLowerCase();
    if (!limits.extensions.includes(ext)) return "this file type is not allowed";
    if (file.size > limits.maxFileBytes) return `larger than ${formatSize(limits.maxFileBytes)}`;
    if (file.size === 0) return "the file is empty";
    return null;
  }

  // XMLHttpRequest because fetch can't report upload progress.
  function send(file, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/files?${new URLSearchParams({ name: file.name, uploader: myName })}`);
      xhr.setRequestHeader("X-Inkwell", "1");
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.upload.addEventListener("progress", (e) => {
        if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
      });
      xhr.addEventListener("error", () => reject(new Error("the connection failed")));
      xhr.addEventListener("load", () => {
        if (xhr.status === 201) return resolve();
        let message = `the server answered ${xhr.status}`;
        if (xhr.status === 413) message = "too large for the server or its proxy";
        try {
          message = JSON.parse(xhr.responseText).error || message;
        } catch {
          // Not from Inkwell, for example a proxy's error page.
        }
        reject(new Error(message));
      });
      xhr.send(file);
    });
  }

  async function upload(files) {
    if (!files.length) return;
    setOpen(true);
    if (busy) {
      setStatus("Wait for the current upload to finish", true);
      return;
    }
    busy = true;
    uploadButton.disabled = true;
    const failures = [];
    for (const [i, file] of files.entries()) {
      const label = files.length > 1 ? `${file.name} (${i + 1} of ${files.length})` : file.name;
      const problem = problemWith(file);
      if (problem) {
        failures.push(`${file.name}: ${problem}`);
        continue;
      }
      setStatus(`Uploading ${label}`);
      try {
        await send(file, (percent) => setStatus(`Uploading ${label}: ${percent}%`));
      } catch (err) {
        failures.push(`${file.name}: ${err.message}`);
      }
    }
    busy = false;
    uploadButton.disabled = false;
    setStatus(failures.join("\n"), failures.length > 0);
  }

  button.addEventListener("click", () => setOpen(!panel.classList.contains("open")));
  uploadButton.addEventListener("click", () => input.click());
  input.addEventListener("change", () => {
    upload([...input.files]);
    input.value = "";
  });

  // Drag and drop anywhere on the page. Dragging text still works as usual.
  const hasFiles = (e) => e.dataTransfer && e.dataTransfer.types.includes("Files");
  let dragDepth = 0;
  document.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    dragDepth++;
    dropOverlay.classList.add("visible");
  });
  document.addEventListener("dragleave", (e) => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropOverlay.classList.remove("visible");
  });
  document.addEventListener("dragover", (e) => {
    if (hasFiles(e)) e.preventDefault();
  });
  document.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    dropOverlay.classList.remove("visible");
    upload([...e.dataTransfer.files]);
  });

  return { setLimits, setFiles };
})();
