/* ChatGPT Exporter — core logic (chrome.downloads edition)
 *
 * How it works
 * ─────────────
 * Folder choice: a subfolder name (e.g. "chatgpt-export") is stored in
 *   chrome.storage.local. Files land in Downloads/<subfolder>/…
 *
 * Per-chat files: each conversation is written to
 *   Downloads/<subfolder>/chats/<title>__<uuid>.json
 *   via chrome.downloads.download(). We wait for the download to
 *   actually complete before moving on, using chrome.downloads.onChanged.
 *   The download entry is then erased from the download manager list
 *   so it doesn't fill up with thousands of entries.
 *
 * Resume state: every successfully exported conversation is stored in
 *   IndexedDB (full conversation object). On restart we read the set of
 *   IDs from IndexedDB and skip anything already there. This is immune to
 *   the user clearing browser download history.
 *
 * Merged file: we read all conversation objects back from IndexedDB,
 *   sort newest-first, and download as a single conversations_<ts>.json.
 *   This matches the shape of ChatGPT's official Settings → Export file.
 *
 * Retry policy: 429 / 5xx / network errors → wait (configurable,
 *   default 30 s) and retry forever. 401/403 → abort immediately with a
 *   "log back in" message. Stop button is checked between attempts.
 */

"use strict";

// ─── Constants ───────────────────────────────────────────────────────────────

const API_BASE = "https://chatgpt.com";
const DB_NAME  = "chatgpt_exporter";
const DB_VER   = 1;

// ─── State ───────────────────────────────────────────────────────────────────

let db            = null;   // IDBDatabase
let isRunning     = false;
let stopRequested = false;

// ─── Tiny helpers ────────────────────────────────────────────────────────────

const $    = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg, type = "info") {
  const ts  = new Date().toLocaleTimeString();
  const div = document.createElement("div");
  div.className = `log-entry ${type}`;
  div.textContent = `[${ts}] ${msg}`;
  const el = $("log");
  el.appendChild(div);
  el.scrollTop = el.scrollHeight;
  console.log(`[exporter:${type}] ${msg}`);
}

function setStatus(s) { $("status").textContent = s; }

function setProgress(cur, total) {
  $("progress-text").textContent = `${cur} / ${total}`;
  $("progress-bar").style.width  = total > 0 ? `${(cur / total) * 100}%` : "0%";
}

function sanitizeFilename(name) {
  return (name || "untitled")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || "untitled";
}

function getRetryDelayMs() {
  return Math.max(1, parseInt($("retry-delay").value, 10) || 30) * 1000;
}

// ─── IndexedDB ───────────────────────────────────────────────────────────────
// Stores the full conversation JSON keyed by conversation ID.
// Serves two purposes: resume detection AND building the merged file.

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = (e) => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains("conversations")) {
        d.createObjectStore("conversations", { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  });
}

function dbPut(conv) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("conversations", "readwrite");
    tx.objectStore("conversations").put(conv);
    tx.oncomplete = resolve;
    tx.onerror    = () => reject(tx.error);
  });
}

function dbGetAllKeys() {
  return new Promise((resolve, reject) => {
    const tx  = db.transaction("conversations", "readonly");
    const req = tx.objectStore("conversations").getAllKeys();
    req.onsuccess = () =>
      resolve(new Set(req.result.map((k) => String(k).toLowerCase())));
    req.onerror = () => reject(req.error);
  });
}

function dbGetAll() {
  return new Promise((resolve, reject) => {
    const tx  = db.transaction("conversations", "readonly");
    const req = tx.objectStore("conversations").getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  });
}

function dbGetCount() {
  return new Promise((resolve, reject) => {
    const tx  = db.transaction("conversations", "readonly");
    const req = tx.objectStore("conversations").count();
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  });
}

function dbClear() {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("conversations", "readwrite");
    tx.objectStore("conversations").clear();
    tx.oncomplete = resolve;
    tx.onerror    = () => reject(tx.error);
  });
}

// ─── Settings ────────────────────────────────────────────────────────────────

function loadSettings() {
  return new Promise((resolve) =>
    chrome.storage.local.get(
      { subfolder: "chatgpt-export", requestDelay: 800, retryDelay: 30, pageSize: 100 },
      resolve
    )
  );
}

function saveSettings(s) {
  return new Promise((resolve) => chrome.storage.local.set(s, resolve));
}

// ─── chrome.downloads helpers ────────────────────────────────────────────────

/**
 * Download a Blob as `filename` (relative to the browser's Downloads folder).
 * Waits until the download is fully written to disk before resolving.
 * NOTE: entries are NOT erased here — they are kept so that a resumed run
 * can query them via getExportedIdsFromHistory(). eraseDownloadHistory()
 * is called once at the very end of each run instead.
 */
function downloadBlob(blob, filename) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);

    chrome.downloads.download(
      { url, filename, conflictAction: "overwrite", saveAs: false },
      (downloadId) => {
        // Revoke the object URL soon after; we're done with it whether or not
        // we end up waiting for the download.
        setTimeout(() => URL.revokeObjectURL(url), 60_000);

        if (chrome.runtime.lastError) {
          URL.revokeObjectURL(url);
          return reject(new Error(chrome.runtime.lastError.message));
        }
        if (downloadId === undefined) {
          URL.revokeObjectURL(url);
          return reject(new Error(
            "Download failed to start. Make sure \"Ask where to save each " +
            "file\" is turned off in brave://settings/downloads."
          ));
        }

        // The download might have already completed synchronously (unlikely
        // but possible for very small files). Check first, then listen.
        chrome.downloads.search({ id: downloadId }, (results) => {
          const item = results && results[0];

          if (item && item.state === "complete") {
            URL.revokeObjectURL(url);
            return resolve();
          }
          if (item && item.state === "interrupted") {
            URL.revokeObjectURL(url);
            return reject(new Error(`Download interrupted: ${item.error || "unknown"}`));
          }

          // Still in progress — listen for the state change.
          function onChanged(delta) {
            if (delta.id !== downloadId) return;
            if (delta.state?.current === "complete") {
              chrome.downloads.onChanged.removeListener(onChanged);
              URL.revokeObjectURL(url);
              resolve();
            } else if (delta.state?.current === "interrupted") {
              chrome.downloads.onChanged.removeListener(onChanged);
              URL.revokeObjectURL(url);
              reject(new Error(`Download interrupted: ${delta.error?.current || "unknown"}`));
            }
          }
          chrome.downloads.onChanged.addListener(onChanged);
        });
      }
    );
  });
}

function downloadJson(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  return downloadBlob(blob, filename);
}


// ─── Download history helpers ─────────────────────────────────────────────────

/**
 * Query chrome.downloads history for files that look like our per-chat exports
 * inside `subfolder`. Returns a Set of conversation UUIDs.
 *
 * This is used as a fallback resume source alongside IndexedDB: if a previous
 * run wrote a file to disk but failed to save it to IDB (e.g. due to the now-
 * fixed id-normalisation bug), the file still shows up in download history and
 * we can skip re-fetching it.
 */
function getExportedIdsFromHistory(subfolder) {
  return new Promise((resolve) => {
    // Match the UUID at the tail of any filename in our chats subfolder.
    // The full path on disk varies by OS so we only anchor on the UUID suffix.
    chrome.downloads.search(
      {
        filenameRegex: "__[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\\.json$",
        state: "complete",
        limit: 0,
      },
      (items) => {
        const ids = new Set();
        const subfolderSlash = subfolder.replace(/\\/g, "/");
        for (const item of items || []) {
          // Only count files that are actually inside our subfolder's chats dir.
          const normalised = (item.filename || "").replace(/\\/g, "/");
          if (!normalised.includes(subfolderSlash + "/chats/")) continue;
          const m = normalised.match(
            /__([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/i
          );
          if (m) ids.add(m[1].toLowerCase());
        }
        resolve(ids);
      }
    );
  });
}

/**
 * Erase all download history entries that belong to our subfolder.
 * Called once at the very end of each run (success, stop, or error).
 */
function eraseDownloadHistory(subfolder) {
  return new Promise((resolve) => {
    const subfolderSlash = subfolder.replace(/\\/g, "/");
    chrome.downloads.search({ limit: 0 }, (items) => {
      for (const item of items || []) {
        const normalised = (item.filename || "").replace(/\\/g, "/");
        if (normalised.includes(subfolderSlash + "/")) {
          chrome.downloads.erase({ id: item.id });
        }
      }
      resolve();
    });
  });
}

// ─── ChatGPT API ─────────────────────────────────────────────────────────────

async function getAccessToken() {
  let res;
  try {
    res = await fetch(`${API_BASE}/api/auth/session`, {
      credentials: "include",
      headers: { Accept: "application/json" },
    });
  } catch (e) {
    throw new Error(
      `Could not reach chatgpt.com (${e.message}). Are you connected to the internet?`
    );
  }
  if (res.status === 401 || res.status === 403 || !res.ok) {
    throw new Error(
      `Session fetch failed (HTTP ${res.status}). ` +
      `Open chatgpt.com in another tab, log in, then try again.`
    );
  }
  const data = await res.json();
  if (!data.accessToken) {
    throw new Error(
      "No access token found. Open chatgpt.com, log in, then try again."
    );
  }
  return data.accessToken;
}

/**
 * fetch() wrapper with infinite retry on transient errors.
 * Hard-aborts on 401/403 (auth failure) and on stopRequested.
 */
async function fetchWithRetry(url, options) {
  while (true) {
    if (stopRequested) throw new Error("Export stopped by user");

    let res;
    try {
      res = await fetch(url, options);
    } catch (e) {
      log(`Network error on ${url}: ${e.message}. Waiting ${getRetryDelayMs() / 1000}s…`, "warn");
      await sleep(getRetryDelayMs());
      continue;
    }

    // Auth failures — retrying is pointless; user must re-login.
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `Auth failed (HTTP ${res.status}). Log back into ChatGPT and restart the export.`
      );
    }

    // Transient failures — rate limit, server overload, gateway timeouts.
    const isTransient =
      res.status === 408 || res.status === 425 || res.status === 429 ||
      (res.status >= 500 && res.status < 600);

    if (isTransient) {
      log(
        `HTTP ${res.status} from ${url}. ` +
        `Waiting ${getRetryDelayMs() / 1000}s before retry…`,
        "warn"
      );
      await sleep(getRetryDelayMs());
      continue;
    }

    if (!res.ok) {
      // Non-transient client error (e.g. 404 — conversation deleted).
      // Bubble it up so the caller can decide whether to skip or abort.
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }

    return res;
  }
}

async function listAllConversations(token) {
  const all   = [];
  let offset  = 0;
  const limit = Math.max(10, Math.min(500, parseInt($("page-size").value, 10) || 100));

  log("Fetching conversation list…");

  while (true) {
    if (stopRequested) throw new Error("Export stopped by user");

    const url =
      `${API_BASE}/backend-api/conversations` +
      `?offset=${offset}&limit=${limit}&order=updated`;

    const res  = await fetchWithRetry(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      credentials: "include",
    });
    const data = await res.json();

    const items = Array.isArray(data.items) ? data.items : [];
    all.push(...items);

    const total = typeof data.total === "number" ? data.total : null;
    log(`  …${all.length}${total != null ? ` of ${total}` : ""} listed`);

    if (items.length === 0) break;
    if (total != null && all.length >= total) break;
    offset += items.length;

    await sleep(300); // polite pause between listing pages
  }

  // Deduplicate (the API can overlap between pages on a busy account).
  const seen = new Set();
  return all.filter((c) => c?.id && !seen.has(c.id) && seen.add(c.id));
}

async function fetchConversation(id, token) {
  const res = await fetchWithRetry(
    `${API_BASE}/backend-api/conversation/${id}`,
    {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      credentials: "include",
    }
  );
  return res.json();
}

// ─── Main export flow ─────────────────────────────────────────────────────────

async function startExport() {
  isRunning     = true;
  stopRequested = false;
  $("start-btn").disabled     = true;
  $("stop-btn").disabled      = false;
  $("merge-btn").disabled     = true;
  $("clear-data-btn").disabled = true;
  setStatus("Running");

  const subfolder    = ($("subfolder").value.trim() || "chatgpt-export")
                         .replace(/\\/g, "/").replace(/\/$/, "");
  const requestDelay = Math.max(0, parseInt($("request-delay").value, 10) || 0);

  // Persist settings for next time.
  await saveSettings({
    subfolder,
    requestDelay,
    retryDelay: parseInt($("retry-delay").value, 10) || 30,
    pageSize:   parseInt($("page-size").value, 10) || 100,
  });

  try {
    log("Authenticating with ChatGPT…");
    const token = await getAccessToken();
    log("Authenticated.", "success");

    const allConvs  = await listAllConversations(token);
    log(`Found ${allConvs.length} conversation(s) total.`, "success");

    // Build the set of already-exported IDs from two sources:
    //  • IndexedDB — the primary store, populated by every successful export
    //  • Download history — fallback for chats that landed on disk but whose
    //    IDB write previously failed (e.g. the now-fixed id-normalisation bug)
    const idbIds     = await dbGetAllKeys();
    const historyIds = await getExportedIdsFromHistory(subfolder);
    const exportedIds = new Set([...idbIds, ...historyIds]);

    const onDiskOnly = [...historyIds].filter((id) => !idbIds.has(id)).length;
    if (onDiskOnly > 0) {
      log(`Recovered ${onDiskOnly} chat(s) from download history that were missing from local cache.`, "warn");
    }

    if (exportedIds.size > 0) {
      log(`Resume: ${exportedIds.size} already exported, ${allConvs.length - exportedIds.size} to go.`);
    } else {
      log(`Starting fresh: ${allConvs.length} conversation(s) to export.`);
    }

    setProgress(exportedIds.size, allConvs.length);

    let count  = exportedIds.size;
    let failed = 0;

    for (const conv of allConvs) {
      if (stopRequested) break;
      if (exportedIds.has(conv.id.toLowerCase())) continue;

      const title = conv.title || "Untitled";
      log(`Exporting: ${title}`);

      try {
        // 1. Fetch the full conversation from the ChatGPT API.
        const raw = await fetchConversation(conv.id, token);

        // The detail endpoint sometimes returns `conversation_id` instead of
        // `id` at the top level. Normalise so IndexedDB (keyPath: "id") and
        // the filename both have a reliable value.
        const convId = raw.id || raw.conversation_id || conv.id;

        // Strip internal-only fields that bloat the files and are meaningless
        // outside ChatGPT's own renderer. `safe_urls` is a URL allowlist used
        // for safe link rendering — it can be hundreds of KB and has nothing
        // to do with your chat history.
        const { safe_urls, ...rest } = raw;
        const full = { ...rest, id: convId };

        const filename = `${sanitizeFilename(full.title || title)}__${convId}.json`;

        // 2. Save to disk via chrome.downloads (and wait for completion).
        await downloadJson(`${subfolder}/chats/${filename}`, full);

        // 3. Save to IndexedDB for resume detection and later merging.
        //    Do this AFTER the download succeeds so our local state is always
        //    consistent with what's on disk.
        await dbPut(full);

        exportedIds.add(convId.toLowerCase());
        count++;
        setProgress(count, allConvs.length);

      } catch (e) {
        if (e.message === "Export stopped by user") throw e;
        // fetchWithRetry already retried transient errors forever.
        // Getting here means a genuine non-retryable failure (e.g. 404 on a
        // deleted conversation, or a download error). Log it and continue.
        failed++;
        log(`  ✗ Skipped after error: ${e.message}`, "error");
      }

      // Small pause between chat fetches to stay within rate limits.
      if (requestDelay > 0) await sleep(requestDelay);
    }

    if (stopRequested) {
      log("Export stopped. Re-run with the same subfolder to resume.", "warn");
      setStatus("Stopped");
      return;
    }

    if (failed > 0) {
      log(
        `Done with ${failed} failure(s) — these are likely chats that were ` +
        `deleted between listing and fetching. All others were saved.`,
        "warn"
      );
    } else {
      log("All conversations exported successfully.", "success");
    }

    log("Building merged export file…");
    const mergedFilename = await runMerge(subfolder);
    log(`Wrote: ${mergedFilename}`, "success");
    setStatus(failed > 0 ? "Completed (with warnings)" : "Completed ✓");
    await updateDbCount();

  } catch (e) {
    log(`Aborted: ${e.message}`, "error");
    setStatus("Error");
  } finally {
    // Erase our download history entries now that the run is over.
    // They were kept during the run so a restart could query them for resume.
    try { await eraseDownloadHistory(subfolder); } catch { /* best effort */ }
    isRunning     = false;
    stopRequested = false;
    $("start-btn").disabled      = false;
    $("stop-btn").disabled       = true;
    $("merge-btn").disabled      = false;
    $("clear-data-btn").disabled = false;
  }
}

async function runMerge(subfolder) {
  subfolder = subfolder
    || ($("subfolder").value.trim() || "chatgpt-export").replace(/\\/g, "/").replace(/\/$/, "");

  const all = await dbGetAll();
  if (all.length === 0) {
    throw new Error("No locally cached conversations to merge. Run an export first.");
  }
  log(`Merging ${all.length} conversation(s)…`);

  // Newest-first, matching ChatGPT's official export ordering.
  all.sort((a, b) => (b.create_time || 0) - (a.create_time || 0));

  const ts       = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const filename = `${subfolder}/conversations_${ts}.json`;
  await downloadJson(filename, all);
  return filename;
}

// ─── UI helpers ──────────────────────────────────────────────────────────────

function updateSubfolderHint() {
  const subfolder = $("subfolder").value.trim() || "chatgpt-export";
  $("subfolder-hint").textContent =
    `Downloads/${subfolder}/chats/<title>__<id>.json`;
}

async function updateDbCount() {
  try {
    const n = await dbGetCount();
    $("db-count").textContent =
      n > 0
        ? `${n} conversation(s) saved in local cache — export can resume.`
        : "Local cache is empty.";
  } catch { /* ignore */ }
}

// ─── Initialisation ──────────────────────────────────────────────────────────

async function init() {
  db = await openDB();

  // Restore persisted settings.
  const s = await loadSettings();
  $("subfolder").value      = s.subfolder;
  $("request-delay").value  = s.requestDelay;
  $("retry-delay").value    = s.retryDelay;
  $("page-size").value      = s.pageSize;

  updateSubfolderHint();
  await updateDbCount();

  // Wire up events.
  $("subfolder").addEventListener("input", updateSubfolderHint);

  $("start-btn").addEventListener("click", startExport);

  $("stop-btn").addEventListener("click", () => {
    stopRequested = true;
    log("Stop requested — will finish the current request then stop.", "warn");
  });

  $("merge-btn").addEventListener("click", async () => {
    $("merge-btn").disabled = true;
    $("start-btn").disabled = true;
    try {
      const name = await runMerge();
      log(`Merged export written: ${name}`, "success");
    } catch (e) {
      log(`Merge failed: ${e.message}`, "error");
    } finally {
      $("merge-btn").disabled = false;
      $("start-btn").disabled = false;
    }
  });

  $("clear-data-btn").addEventListener("click", async () => {
    const n = await dbGetCount();
    if (n === 0) {
      log("Local cache is already empty.");
      return;
    }
    const ok = confirm(
      `This will delete the ${n} conversation(s) stored locally for resume ` +
      `and merge.\n\nFiles already on disk are NOT affected.\n\nContinue?`
    );
    if (!ok) return;
    await dbClear();
    log("Local cache cleared. Next export will start from scratch.", "warn");
    await updateDbCount();
  });

  $("clear-log-btn").addEventListener("click", () => { $("log").innerHTML = ""; });

  $("open-dl-settings").addEventListener("click", (e) => {
    e.preventDefault();
    // Opens Brave's download settings in a new tab.
    chrome.tabs.create({ url: "brave://settings/downloads" });
  });

  // Warn before closing mid-export.
  window.addEventListener("beforeunload", (e) => {
    if (isRunning) {
      e.preventDefault();
      e.returnValue = "Export is in progress — closing this tab will pause it.";
    }
  });
}

document.addEventListener("DOMContentLoaded", init);
