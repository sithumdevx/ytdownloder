importScripts("shared/url-utils.js");

const API_BASE = globalThis.YTDLUrlUtils.BACKEND_BASE_URL;
const NATIVE_HOST_NAME = globalThis.YTDLUrlUtils.NATIVE_HOST_NAME || "com.ytdl.companion";
const REQUEST_TIMEOUT_MS = 35000;
const NATIVE_TIMEOUT_MS = 7000;

function isSupportedMediaUrl(rawUrl) {
  return Boolean(
    globalThis.YTDLUrlUtils &&
    typeof globalThis.YTDLUrlUtils.parsePageContext === "function" &&
    globalThis.YTDLUrlUtils.parsePageContext(rawUrl)
  );
}

function mapNativeHostError(rawMessage) {
  const msg = String(rawMessage || "Native messaging host call failed.");
  const lower = msg.toLowerCase();
  if (lower.includes("not found") || lower.includes("no such native application")) {
    return {
      ok: false,
      code: "NATIVE_HOST_NOT_INSTALLED",
      error: "Native helper host is not registered yet. Run the setup command below once in PowerShell."
    };
  }
  if (lower.includes("forbidden") || lower.includes("access to the specified")) {
    return {
      ok: false,
      code: "NATIVE_HOST_FORBIDDEN",
      error: `This extension ID (${chrome.runtime.id || "unknown"}) is not authorized in the native host manifest. Re-run setup with -ExtensionId.`
    };
  }
  return {
    ok: false,
    code: "NATIVE_HOST_ERROR",
    error: msg
  };
}

function callNativeHost(action, timeoutMs = NATIVE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    if (typeof chrome === "undefined" || !chrome.runtime || typeof chrome.runtime.sendNativeMessage !== "function") {
      resolve({
        ok: false,
        code: "NATIVE_HOST_UNAVAILABLE",
        error: "Native Messaging API is unavailable in this browser context."
      });
      return;
    }

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        code: "NATIVE_HOST_TIMEOUT",
        error: "Timed out waiting for the local native helper host."
      });
    }, timeoutMs);

    try {
      chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action }, (response) => {
        if (chrome.runtime.lastError) {
          finish(mapNativeHostError(chrome.runtime.lastError.message));
          return;
        }
        if (!response || typeof response !== "object") {
          finish({
            ok: false,
            code: "NATIVE_HOST_EMPTY",
            error: "Native helper host returned an empty response."
          });
          return;
        }
        finish(response);
      });
    } catch (err) {
      finish(mapNativeHostError(err && err.message ? err.message : String(err)));
    }
  });
}

async function fetchJson(path, options = {}) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), options.timeoutMs || REQUEST_TIMEOUT_MS);

  try {
    const fetchOpts = {
      method: options.method || "GET",
      headers: {
        Accept: "application/json",
        ...(options.body !== undefined ? { "Content-Type": "application/json" } : {})
      },
      signal: controller.signal
    };
    if (options.body !== undefined) {
      fetchOpts.body = JSON.stringify(options.body);
    }

    const res = await fetch(`${API_BASE}${path}`, fetchOpts);
    let data = null;
    try {
      data = await res.json();
    } catch (_) {
      data = null;
    }

    if (!res.ok) {
      const detail = data && data.detail;
      let message = `Request failed (HTTP ${res.status})`;
      let code = (data && data.code) || "HTTP_ERROR";
      if (typeof detail === "string") {
        message = detail;
      } else if (detail && typeof detail === "object") {
        message = detail.message || detail.detail || (data && data.message) || message;
        code = detail.code || code;
      } else if (data && typeof data.message === "string") {
        message = data.message;
      }
      const errResp = { ok: false, status: res.status, code, error: message };
      console.error(`[YTDL] ${fetchOpts.method} ${path} failed:`, errResp);
      return errResp;
    }

    return { ok: true, status: res.status, data };
  } catch (err) {
    if (err && err.name === "AbortError") {
      const errResp = {
        ok: false,
        status: 0,
        code: "TIMEOUT",
        error: "Local backend timed out while responding. Please try again."
      };
      console.error(`[YTDL] ${options.method || "GET"} ${path} timeout:`, errResp);
      return errResp;
    }
    const errResp = {
      ok: false,
      status: 0,
      code: "BACKEND_OFFLINE",
      error: `Cannot reach local backend at ${API_BASE}. Make sure the FastAPI server is running.`
    };
    console.error(`[YTDL] ${options.method || "GET"} ${path} network error:`, err);
    return errResp;
  } finally {
    clearTimeout(timeoutId);
  }
}

function updateBadgeFromSummary(summary) {
  if (!summary || !chrome.action) return;
  const activeCount = (summary.active_items || 0) + (summary.queued_items || 0);
  const errorCount = summary.error_items || 0;

  if (activeCount > 0) {
    chrome.action.setBadgeText({ text: String(activeCount > 99 ? "99+" : activeCount) });
    chrome.action.setBadgeBackgroundColor({ color: "#ef4444" });
  } else if (errorCount > 0) {
    chrome.action.setBadgeText({ text: "!" });
    chrome.action.setBadgeBackgroundColor({ color: "#f59e0b" });
  } else {
    chrome.action.setBadgeText({ text: "" });
  }
}

async function refreshBadge() {
  const resp = await fetchJson("/jobs", { timeoutMs: 4000 });
  if (resp.ok && resp.data && resp.data.summary) {
    updateBadgeFromSummary(resp.data.summary);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Accept messages strictly from our own extension contexts.
  if (sender && sender.id && sender.id !== chrome.runtime.id) {
    sendResponse({ ok: false, error: "Unauthorized sender." });
    return false;
  }

  if (!message || typeof message.type !== "string") {
    sendResponse({ ok: false, error: "Invalid message." });
    return false;
  }

  (async () => {
    switch (message.type) {
      case "CHECK_HEALTH": {
        const resp = await fetchJson("/health", { timeoutMs: 5000 });
        if (resp.ok && resp.data && resp.data.queue) {
          updateBadgeFromSummary(resp.data.queue);
        }
        return resp;
      }

      case "PING_NATIVE_HOST": {
        return callNativeHost("ping", 5000);
      }

      case "START_BACKEND": {
        const resp = await callNativeHost("start_backend", 8000);
        if (resp && resp.ok && resp.backend_running) {
          await refreshBadge();
        }
        return resp;
      }

      case "PROBE_URL": {
        if (!isSupportedMediaUrl(message.url)) {
          return { ok: false, status: 400, code: "INVALID_URL", error: "Unsupported media URL." };
        }
        return fetchJson("/probe", {
          method: "POST",
          body: {
            url: message.url,
            include_playlist: message.include_playlist !== false
          },
          timeoutMs: 45000
        });
      }

      case "START_DOWNLOAD": {
        if (!message.payload || !isSupportedMediaUrl(message.payload.url)) {
          return { ok: false, status: 400, code: "INVALID_URL", error: "Unsupported media URL." };
        }
        console.info("[YTDL] POST /download payload:", message.payload);
        const resp = await fetchJson("/download", {
          method: "POST",
          body: message.payload,
          timeoutMs: 45000
        });
        if (resp.ok) {
          console.info("[YTDL] POST /download queued:", resp.data && resp.data.job_id);
          await refreshBadge();
        } else {
          console.error("[YTDL] POST /download rejected:", resp);
        }
        return resp;
      }

      case "GET_JOBS": {
        const resp = await fetchJson("/jobs", { timeoutMs: 6000 });
        if (resp.ok && resp.data && resp.data.summary) {
          updateBadgeFromSummary(resp.data.summary);
        }
        return resp;
      }

      case "UPDATE_BADGE": {
        if (message.summary) {
          updateBadgeFromSummary(message.summary);
        }
        return { ok: true };
      }

      case "CANCEL_JOB": {
        const resp = await fetchJson(`/jobs/${encodeURIComponent(message.jobId)}/cancel`, {
          method: "POST",
          timeoutMs: 6000
        });
        if (resp.ok) await refreshBadge();
        return resp;
      }

      case "CANCEL_ITEM": {
        const resp = await fetchJson(
          `/jobs/${encodeURIComponent(message.jobId)}/items/${encodeURIComponent(message.itemId)}/cancel`,
          { method: "POST", timeoutMs: 6000 }
        );
        if (resp.ok) await refreshBadge();
        return resp;
      }

      case "RETRY_JOB": {
        const resp = await fetchJson(`/jobs/${encodeURIComponent(message.jobId)}/retry`, {
          method: "POST",
          timeoutMs: 6000
        });
        if (resp.ok) await refreshBadge();
        return resp;
      }

      case "RETRY_ITEM": {
        const resp = await fetchJson(
          `/jobs/${encodeURIComponent(message.jobId)}/items/${encodeURIComponent(message.itemId)}/retry`,
          { method: "POST", timeoutMs: 6000 }
        );
        if (resp.ok) await refreshBadge();
        return resp;
      }

      case "DELETE_JOB": {
        const resp = await fetchJson(`/jobs/${encodeURIComponent(message.jobId)}`, {
          method: "DELETE",
          timeoutMs: 6000
        });
        if (resp.ok) await refreshBadge();
        return resp;
      }

      case "CLEAR_COMPLETED": {
        const resp = await fetchJson("/jobs/clear-completed", {
          method: "POST",
          timeoutMs: 6000
        });
        if (resp.ok) await refreshBadge();
        return resp;
      }

      case "UPDATE_CONFIG": {
        return fetchJson("/config", {
          method: "POST",
          body: message.payload,
          timeoutMs: 6000
        });
      }

      case "OPEN_FOLDER": {
        return fetchJson("/open-folder", {
          method: "POST",
          body: { path: message.path || null },
          timeoutMs: 6000
        });
      }

      default:
        return { ok: false, error: `Unknown message type: ${message.type}` };
    }
  })()
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: String(err) }));

  return true;
});

chrome.runtime.onInstalled.addListener(() => {
  refreshBadge().catch(() => {});
});
