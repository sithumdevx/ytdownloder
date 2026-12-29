(function () {
  "use strict";

  const utils = globalThis.YTDLUrlUtils;
  const API_BASE = utils.BACKEND_BASE_URL;
  const STORAGE_KEYS = {
    THEME_MODE: "ytdl_theme_mode",
    AUDIO_PREF: "ytdl_audio_pref",
    VIDEO_PREF: "ytdl_video_pref",
    COMPACT_ROWS: "ytdl_compact_rows",
    DEFAULT_OUTPUT_DIR: "ytdl_default_output_dir"
  };

  function normalizeThemeMode(raw) {
    if (raw === "light") return "light";
    return "dark";
  }

  const state = {
    filter: "all",
    jobs: [],
    summary: null,
    config: null,
    defaultOutputDir: "",
    maxConcurrencyLimit: 8,
    expandedJobs: new Set(),
    sse: null,
    pollTimer: null,
    helperPollTimer: null,
    startingHelper: false,
    toastTimer: null,
    settingsLoaded: false,
    themeMode: "dark",
    audioPref: "mp3",
    videoPref: "mp4",
    compactRows: false,
    savedPrefs: {
      outputDir: "",
      concurrency: 2,
      audioPref: "mp3",
      videoPref: "mp4",
      themeMode: "dark",
      compactRows: false
    }
  };

  const els = {
    backendStatus: document.getElementById("backend-status"),
    backendMeta: document.getElementById("backend-meta"),
    runtimeChips: document.getElementById("runtime-chips"),
    offlineCard: document.getElementById("offline-card"),
    offlineStatusText: document.getElementById("offline-status-text"),
    startHelperBtn: document.getElementById("start-helper-btn"),
    recheckHealthBtn: document.getElementById("recheck-health-btn"),
    setupCommandCode: document.getElementById("setup-command-code"),
    copySetupCmdBtn: document.getElementById("copy-setup-cmd-btn"),
    runtimeWarnings: document.getElementById("runtime-warnings"),
    errorBanner: document.getElementById("error-banner"),
    errorBannerText: document.getElementById("error-banner-text"),
    errorBannerClose: document.getElementById("error-banner-close"),
    settingsToggle: document.getElementById("settings-toggle"),
    settingsBackdrop: document.getElementById("settings-backdrop"),
    settingsPanel: document.getElementById("settings-panel"),
    settingsClose: document.getElementById("settings-close"),
    settingsCancelBtn: document.getElementById("settings-cancel-btn"),
    settingsResetBtn: document.getElementById("settings-reset-btn"),
    unsavedIndicator: document.getElementById("unsaved-indicator"),
    outputDirInput: document.getElementById("output-dir-input"),
    settingsCopyPathBtn: document.getElementById("settings-copy-path-btn"),
    concurrencyDecBtn: document.getElementById("concurrency-dec-btn"),
    concurrencyIncBtn: document.getElementById("concurrency-inc-btn"),
    concurrencySlider: document.getElementById("concurrency-slider"),
    concurrencyInput: document.getElementById("concurrency-input"),
    concurrencyHint: document.getElementById("concurrency-hint"),
    compactRowsToggle: document.getElementById("compact-rows-toggle"),
    nativeHelperStatus: document.getElementById("native-helper-status"),
    nativeHelperNote: document.getElementById("native-helper-note"),
    checkNativeHelperBtn: document.getElementById("check-native-helper-btn"),
    saveSettingsBtn: document.getElementById("save-settings-btn"),
    openFolderBtn: document.getElementById("open-folder-btn"),
    copyFolderBtn: document.getElementById("copy-folder-btn"),
    clearDoneBtn: document.getElementById("clear-done-btn"),
    statActive: document.getElementById("stat-active"),
    statQueued: document.getElementById("stat-queued"),
    statDone: document.getElementById("stat-done"),
    statError: document.getElementById("stat-error"),
    overallPct: document.getElementById("overall-pct"),
    overallBar: document.getElementById("overall-bar"),
    jobList: document.getElementById("job-list"),
    toast: document.getElementById("toast")
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function showErrorBanner(text, details) {
    if (details) {
      console.error("[YTDL Popup]", text, details);
    }
    els.errorBannerText.textContent = text;
    els.errorBanner.classList.remove("hidden");
  }

  function hideErrorBanner() {
    els.errorBanner.classList.add("hidden");
    els.errorBannerText.textContent = "";
  }

  function showToast(text, isError) {
    els.toast.textContent = text;
    els.toast.classList.toggle("toast-error", Boolean(isError));
    els.toast.classList.remove("hidden");
    if (state.toastTimer) clearTimeout(state.toastTimer);
    if (!isError) {
      state.toastTimer = setTimeout(() => {
        els.toast.classList.add("hidden");
      }, 2800);
    } else {
      console.error("[YTDL Popup Toast]", text);
    }
  }

  function formatRespError(resp, fallback) {
    if (!resp) return fallback;
    const prefix = [
      resp.status ? `HTTP ${resp.status}` : "",
      resp.code ? `[${resp.code}]` : ""
    ]
      .filter(Boolean)
      .join(" ");
    const msg = resp.error || fallback;
    return prefix ? `${prefix}: ${msg}` : msg;
  }

  function sendMessage(payload) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(payload, (resp) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(resp || { ok: false, error: "No response." });
      });
    });
  }

  function hasChromeStorage() {
    return (
      typeof chrome !== "undefined" &&
      Boolean(chrome.storage && chrome.storage.local && chrome.storage.local.get)
    );
  }

  function readLocalPrefs() {
    if (!hasChromeStorage()) return Promise.resolve({});
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(
          [
            STORAGE_KEYS.THEME_MODE,
            STORAGE_KEYS.AUDIO_PREF,
            STORAGE_KEYS.VIDEO_PREF,
            STORAGE_KEYS.COMPACT_ROWS,
            STORAGE_KEYS.DEFAULT_OUTPUT_DIR
          ],
          (result) => {
            if (chrome.runtime && chrome.runtime.lastError) {
              resolve({});
              return;
            }
            resolve(result || {});
          }
        );
      } catch (_) {
        resolve({});
      }
    });
  }

  function writeLocalPrefs(values) {
    if (!hasChromeStorage()) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        chrome.storage.local.set(values, () => resolve());
      } catch (_) {
        resolve();
      }
    });
  }

  function applyThemeMode(mode) {
    const valid = normalizeThemeMode(mode);
    state.themeMode = valid;
    if (document.documentElement && typeof document.documentElement.setAttribute === "function") {
      document.documentElement.setAttribute("data-theme", valid);
    }
    for (const btn of document.querySelectorAll("[data-theme-mode]")) {
      const isMatch = btn.getAttribute("data-theme-mode") === valid;
      btn.classList.toggle("active", isMatch);
      btn.setAttribute("aria-pressed", String(isMatch));
    }
  }

  function applyAudioPref(pref) {
    const valid = pref === "wav" ? "wav" : "mp3";
    state.audioPref = valid;
    for (const btn of document.querySelectorAll("[data-audio-pref]")) {
      const isMatch = btn.getAttribute("data-audio-pref") === valid;
      btn.classList.toggle("active", isMatch);
      btn.setAttribute("aria-pressed", String(isMatch));
    }
  }

  function applyVideoPref(pref) {
    const valid = ["mkv", "webm", "mov"].includes(pref) ? pref : "mp4";
    state.videoPref = valid;
    for (const btn of document.querySelectorAll("[data-video-pref]")) {
      const isMatch = btn.getAttribute("data-video-pref") === valid;
      btn.classList.toggle("active", isMatch);
      btn.setAttribute("aria-pressed", String(isMatch));
    }
  }

  function applyCompactRows(enabled) {
    state.compactRows = Boolean(enabled);
    if (els.compactRowsToggle) {
      els.compactRowsToggle.checked = state.compactRows;
    }
    if (els.jobList && els.jobList.classList) {
      els.jobList.classList.toggle("compact", state.compactRows);
    }
  }

  function clampConcurrency(rawVal) {
    const n = Number(rawVal);
    if (!Number.isFinite(n)) return 2;
    return Math.max(1, Math.min(state.maxConcurrencyLimit || 8, Math.round(n)));
  }

  function syncConcurrencyControls(rawVal) {
    const val = clampConcurrency(rawVal);
    if (els.concurrencyInput) els.concurrencyInput.value = String(val);
    if (els.concurrencySlider) els.concurrencySlider.value = String(val);
    if (els.concurrencyHint) {
      els.concurrencyHint.textContent = `${val} worker${val === 1 ? "" : "s"} · max ${state.maxConcurrencyLimit}`;
    }
    return val;
  }

  function applyBackendConfigLimits(config) {
    if (!config) return;
    const serverMax = Number(config.max_concurrency_limit);
    if (Number.isFinite(serverMax) && serverMax >= 1 && serverMax <= 8) {
      state.maxConcurrencyLimit = serverMax;
      if (els.concurrencyInput) els.concurrencyInput.setAttribute("max", String(serverMax));
      if (els.concurrencySlider) els.concurrencySlider.setAttribute("max", String(serverMax));
    }
    if (!state.defaultOutputDir && config.output_dir) {
      state.defaultOutputDir = String(config.output_dir);
      writeLocalPrefs({ [STORAGE_KEYS.DEFAULT_OUTPUT_DIR]: state.defaultOutputDir });
    }
  }

  function hasUnsavedSettings() {
    const currentDir = els.outputDirInput ? els.outputDirInput.value.trim() : "";
    const currentConc = clampConcurrency(els.concurrencyInput ? els.concurrencyInput.value : 2);
    return (
      currentDir !== state.savedPrefs.outputDir ||
      currentConc !== state.savedPrefs.concurrency ||
      state.audioPref !== state.savedPrefs.audioPref ||
      state.videoPref !== state.savedPrefs.videoPref ||
      state.themeMode !== state.savedPrefs.themeMode ||
      state.compactRows !== state.savedPrefs.compactRows
    );
  }

  function updateUnsavedIndicator() {
    if (!els.unsavedIndicator) return;
    els.unsavedIndicator.classList.toggle("hidden", !hasUnsavedSettings());
  }

  function openSettingsDrawer() {
    if (els.settingsPanel) els.settingsPanel.classList.remove("hidden");
    if (els.settingsBackdrop) els.settingsBackdrop.classList.remove("hidden");
    if (els.settingsToggle) els.settingsToggle.setAttribute("aria-expanded", "true");
    updateUnsavedIndicator();
  }

  function closeSettingsDrawer() {
    if (els.settingsPanel) els.settingsPanel.classList.add("hidden");
    if (els.settingsBackdrop) els.settingsBackdrop.classList.add("hidden");
    if (els.settingsToggle) els.settingsToggle.setAttribute("aria-expanded", "false");
  }

  function renderNativeHelperCheck(resp) {
    if (!els.nativeHelperStatus || !els.nativeHelperNote) return;
    if (resp && resp.ok) {
      els.nativeHelperStatus.textContent = resp.backend_running ? "Online" : "Ready";
      els.nativeHelperStatus.className = "status-pill status-online";
      els.nativeHelperNote.textContent = resp.backend_running
        ? "Native host responded and backend is running on 127.0.0.1:8765."
        : "Native host is registered and ready to wake the backend when offline.";
      return;
    }
    const code = resp && resp.code;
    els.nativeHelperStatus.textContent =
      code === "NATIVE_HOST_NOT_INSTALLED"
        ? "Missing"
        : code === "NATIVE_HOST_FORBIDDEN"
        ? "Blocked"
        : "Error";
    els.nativeHelperStatus.className = "status-pill status-offline";
    els.nativeHelperNote.textContent =
      (resp && resp.error) || "Could not reach Native Messaging host com.ytdl.companion.";
  }

  async function checkNativeHelper() {
    if (els.checkNativeHelperBtn) els.checkNativeHelperBtn.disabled = true;
    if (els.nativeHelperStatus) {
      els.nativeHelperStatus.textContent = "Checking";
      els.nativeHelperStatus.className = "status-pill status-degraded";
    }
    const resp = await sendMessage({ type: "PING_NATIVE_HOST" });
    renderNativeHelperCheck(resp);
    if (els.checkNativeHelperBtn) els.checkNativeHelperBtn.disabled = false;
  }

  function getSetupCommand() {
    const extId = chrome && chrome.runtime && chrome.runtime.id ? chrome.runtime.id : "";
    if (utils && typeof utils.buildSetupCommand === "function") {
      return utils.buildSetupCommand(extId);
    }
    return "powershell -ExecutionPolicy Bypass -File .\\installer\\install-windows.ps1";
  }

  function stopHelperPolling() {
    if (state.helperPollTimer) {
      clearInterval(state.helperPollTimer);
      state.helperPollTimer = null;
    }
  }

  function setOfflineCardState(statusText, isStarting) {
    if (!els.offlineCard) return;
    if (els.offlineStatusText && statusText) {
      els.offlineStatusText.textContent = statusText;
    }
    els.offlineCard.classList.toggle("starting", Boolean(isStarting));
    if (els.startHelperBtn) {
      els.startHelperBtn.disabled = Boolean(isStarting);
      els.startHelperBtn.textContent = isStarting ? "Starting…" : "Start Helper";
    }
    if (els.setupCommandCode) {
      els.setupCommandCode.textContent = getSetupCommand();
    }
  }

  function startHelperPolling() {
    stopHelperPolling();
    let attempts = 0;
    const maxAttempts = 15;
    state.helperPollTimer = setInterval(async () => {
      attempts += 1;
      const healthResp = await sendMessage({ type: "CHECK_HEALTH" });
      if (healthResp && healthResp.ok && healthResp.data) {
        stopHelperPolling();
        state.startingHelper = false;
        renderHealth(healthResp);
        showToast("Local helper is online.");
        await refreshJobsOnce();
        connectEventStream();
        return;
      }
      if (attempts >= maxAttempts) {
        stopHelperPolling();
        state.startingHelper = false;
        setOfflineCardState(
          "Helper did not come online yet. Check %LOCALAPPDATA%\\LocalYouTubeDownloader\\backend.log or run the setup command below.",
          false
        );
      } else {
        setOfflineCardState(
          `Waiting for 127.0.0.1:8765… (${attempts}/${maxAttempts})`,
          true
        );
      }
    }, 1000);
  }

  async function handleStartHelper() {
    if (state.startingHelper) return;
    state.startingHelper = true;
    setOfflineCardState("Waking local helper via Native Messaging…", true);

    const startResp = await sendMessage({ type: "START_BACKEND" });
    if (startResp && startResp.ok) {
      if (startResp.backend_running) {
        const healthResp = await sendMessage({ type: "CHECK_HEALTH" });
        if (healthResp && healthResp.ok && healthResp.data) {
          stopHelperPolling();
          state.startingHelper = false;
          renderHealth(healthResp);
          showToast("Local helper is online.");
          await refreshJobsOnce();
          connectEventStream();
          return;
        }
      }
      setOfflineCardState("Starting backend… waiting for 127.0.0.1:8765", true);
      startHelperPolling();
      return;
    }

    state.startingHelper = false;
    const detail =
      (startResp && startResp.error) ||
      "Native helper host is unavailable. Run the setup command below once in PowerShell.";
    setOfflineCardState(detail, false);
    showToast(detail, true);
  }

  function formatStatusLabel(status) {
    if (status === "error") return "failed";
    return status || "queued";
  }

  function renderRuntimeChips(ytdlp, ffmpeg) {
    if (!els.runtimeChips) return;
    clearChildren(els.runtimeChips);
    const ytdlpOk = Boolean(ytdlp && ytdlp.available !== false && ytdlp.version);
    const ffmpegOk = Boolean(ffmpeg && ffmpeg.available);
    els.runtimeChips.appendChild(
      el(
        "span",
        `runtime-chip ${ytdlpOk && !ytdlp.outdated ? "runtime-chip-ok" : "runtime-chip-warn"}`,
        ytdlpOk ? `yt-dlp ${ytdlp.version}` : "yt-dlp missing"
      )
    );
    els.runtimeChips.appendChild(
      el(
        "span",
        `runtime-chip ${ffmpegOk ? "runtime-chip-ok" : "runtime-chip-warn"}`,
        ffmpegOk ? "ffmpeg ready" : "ffmpeg missing"
      )
    );
    if (!ffmpegOk) {
      const hint = el(
        "span",
        "runtime-chip runtime-chip-hint",
        "Install ffmpeg: winget install Gyan.FFmpeg"
      );
      hint.title = "Set YTDL_FFMPEG_PATH or install ffmpeg, then restart the backend.";
      els.runtimeChips.appendChild(hint);
    }
    els.runtimeChips.classList.remove("hidden");
  }

  function renderHealth(healthResp) {
    clearChildren(els.runtimeWarnings);

    if (!healthResp || !healthResp.ok || !healthResp.data) {
      els.backendStatus.textContent = "Offline";
      els.backendStatus.className = "status-pill status-offline";
      els.backendMeta.textContent = "127.0.0.1:8765 not responding";
      if (els.runtimeChips) {
        clearChildren(els.runtimeChips);
        els.runtimeChips.classList.add("hidden");
      }
      if (els.offlineCard) {
        els.offlineCard.classList.remove("hidden");
        if (!state.startingHelper) {
          setOfflineCardState(
            "Start the companion backend on 127.0.0.1:8765 to probe and download media.",
            false
          );
        }
      } else {
        els.runtimeWarnings.classList.remove("hidden");
        els.runtimeWarnings.appendChild(
          el("div", null, "Backend offline. Run `python backend/run.py` to enable probing and downloads.")
        );
      }
      return;
    }

    stopHelperPolling();
    state.startingHelper = false;
    if (els.offlineCard) {
      els.offlineCard.classList.add("hidden");
      els.offlineCard.classList.remove("starting");
    }

    const data = healthResp.data;
    const rt = data.runtime || {};
    const ytdlp = rt.yt_dlp || {};
    const ffmpeg = rt.ffmpeg || {};
    const warnings = Array.isArray(rt.warnings) ? rt.warnings : [];

    if (data.status === "ok" && warnings.length === 0) {
      els.backendStatus.textContent = "Online";
      els.backendStatus.className = "status-pill status-online";
    } else {
      els.backendStatus.textContent = rt.ready ? "Warning" : "Setup";
      els.backendStatus.className = "status-pill status-degraded";
    }

    els.backendMeta.textContent = "127.0.0.1:8765";
    renderRuntimeChips(ytdlp, ffmpeg);

    if (warnings.length > 0) {
      els.runtimeWarnings.classList.remove("hidden");
      for (const msg of warnings) {
        els.runtimeWarnings.appendChild(el("div", null, msg));
      }
    } else {
      els.runtimeWarnings.classList.add("hidden");
    }

    if (data.config && !state.settingsLoaded) {
      state.config = data.config;
      applyBackendConfigLimits(data.config);
      els.outputDirInput.value = data.config.output_dir || "";
      const conc = syncConcurrencyControls(data.config.max_concurrency || 2);
      state.savedPrefs.outputDir = els.outputDirInput.value.trim();
      state.savedPrefs.concurrency = conc;
      state.settingsLoaded = true;
      updateUnsavedIndicator();
    }
  }

  function applySnapshot(snapshot) {
    if (!snapshot) return;
    state.jobs = Array.isArray(snapshot.jobs) ? snapshot.jobs : [];
    state.summary = snapshot.summary || null;
    if (snapshot.config) {
      state.config = snapshot.config;
      applyBackendConfigLimits(snapshot.config);
      if (!state.settingsLoaded) {
        els.outputDirInput.value = snapshot.config.output_dir || "";
        const conc = syncConcurrencyControls(snapshot.config.max_concurrency || 2);
        state.savedPrefs.outputDir = els.outputDirInput.value.trim();
        state.savedPrefs.concurrency = conc;
        state.settingsLoaded = true;
        updateUnsavedIndicator();
      }
    }

    if (state.summary) {
      els.statActive.textContent = String(state.summary.active_items || 0);
      els.statQueued.textContent = String(state.summary.queued_items || 0);
      els.statDone.textContent = String(state.summary.done_items || 0);
      els.statError.textContent = String(state.summary.error_items || 0);
      const pct = Math.max(0, Math.min(100, Number(state.summary.overall_progress || 0)));
      els.overallPct.textContent = `${Math.round(pct)}%`;
      els.overallBar.style.width = `${pct}%`;
      els.overallBar.className = `progress-fill${
        pct >= 100 && (state.summary.active_items || 0) === 0 && (state.summary.error_items || 0) === 0
          ? " done"
          : ""
      }`;
      sendMessage({ type: "UPDATE_BADGE", summary: state.summary }).catch(() => {});
    }

    // Surface the most recent failed item or partial playlist summary in the pinned banner.
    const latestFailedItem = findLatestFailedItem(state.jobs);
    if (latestFailedItem) {
      const { job, item } = latestFailedItem;
      if (job.is_playlist && job.status === "partial") {
        showErrorBanner(`${job.title}: ${formatJobSummaryText(job)}.`);
      } else {
        const code = item.error_code ? ` [${item.error_code}]` : "";
        showErrorBanner(
          `Job failed${code} (${job.title}): ${item.error || "Unknown error."}`
        );
      }
    }

    renderJobs();
  }

  function countUnavailableItems(job) {
    if (typeof job.unavailable_items === "number" && job.unavailable_items >= 0) {
      return job.unavailable_items;
    }
    if (!Array.isArray(job.items)) return 0;
    return job.items.filter(
      (i) =>
        i.status === "error" &&
        (i.error_code === "UNAVAILABLE" ||
          /unavailable|removed|private|members[- ]only|join this channel/i.test(i.error || ""))
    ).length;
  }

  function formatJobSummaryText(job) {
    if (!job.is_playlist && (job.total_items || 0) <= 1) {
      if (job.status === "error" && countUnavailableItems(job) > 0) {
        return "Unavailable";
      }
      return `${Math.round(job.progress || 0)}%`;
    }
    const total = job.total_items || 0;
    const done = job.done_items || 0;
    const unavailable = countUnavailableItems(job);
    const otherErrors = Math.max(0, (job.error_items || 0) - unavailable);
    const cancelled = job.cancelled_items || 0;
    const parts = [`${done}/${total} downloaded`];
    if (unavailable > 0) parts.push(`${unavailable} unavailable`);
    if (otherErrors > 0) parts.push(`${otherErrors} failed`);
    if (cancelled > 0) parts.push(`${cancelled} cancelled`);
    return parts.join(", ");
  }

  function findLatestFailedItem(jobs) {
    for (const job of jobs) {
      if (!Array.isArray(job.items)) continue;
      for (const item of job.items) {
        if (item.status === "error") {
          return { job, item };
        }
      }
    }
    return null;
  }

  function matchesFilter(job) {
    if (state.filter === "all") return true;
    if (state.filter === "active") {
      return ["queued", "downloading", "merging"].includes(job.status);
    }
    if (state.filter === "done") {
      return job.status === "done";
    }
    if (state.filter === "error") {
      return ["error", "partial", "cancelled"].includes(job.status);
    }
    return true;
  }

  function buildItemRow(job, item) {
    const row = el("div", "item-row");
    const top = el("div", "item-top");
    top.appendChild(el("span", "item-name", `${item.index}. ${item.title}`));
    top.appendChild(el("span", `badge badge-${item.status}`, formatStatusLabel(item.status)));
    row.appendChild(top);

    const track = el("div", "item-progress-mini");
    const fill = el(
      "div",
      `progress-fill${
        item.status === "done"
          ? " done"
          : item.status === "merging"
          ? " merging"
          : item.status === "error"
          ? " error"
          : item.status === "cancelled"
          ? " cancelled"
          : ""
      }`
    );
    fill.style.width = `${Math.max(0, Math.min(100, Number(item.progress || 0)))}%`;
    track.appendChild(fill);
    row.appendChild(track);

    const sub = el("div", "item-sub");
    const infoParts = [item.status, `${Math.round(item.progress || 0)}%`];
    if (item.status === "downloading") {
      const sp = utils.formatSpeed(item.speed_bps);
      const eta = utils.formatEta(item.eta_seconds);
      if (sp) infoParts.push(sp);
      if (eta) infoParts.push(eta);
    } else if (item.status === "merging") {
      infoParts.push("ffmpeg");
    } else if (item.status === "done" && item.sanitized_name) {
      infoParts.push(item.sanitized_name);
    } else if (item.status === "queued") {
      infoParts.push("waiting");
    }
    sub.appendChild(el("span", "item-sub-meta", infoParts.join(" · ")));

    const ctrl = el("div", "job-actions");
    if (["queued", "downloading", "merging"].includes(item.status)) {
      const cancelBtn = el("button", "mini-btn mini-btn-danger", "Cancel");
      cancelBtn.type = "button";
      cancelBtn.addEventListener("click", async () => {
        const resp = await sendMessage({
          type: "CANCEL_ITEM",
          jobId: job.job_id,
          itemId: item.item_id
        });
        if (!resp.ok) {
          const msg = formatRespError(resp, "Cancel failed.");
          showErrorBanner(msg, resp);
          showToast(msg, true);
        } else {
          await refreshJobsOnce();
        }
      });
      ctrl.appendChild(cancelBtn);
    } else if (item.status === "error" || item.status === "cancelled") {
      const retryBtn = el("button", "mini-btn mini-btn-accent", "Retry");
      retryBtn.type = "button";
      retryBtn.addEventListener("click", async () => {
        const resp = await sendMessage({
          type: "RETRY_ITEM",
          jobId: job.job_id,
          itemId: item.item_id
        });
        if (!resp.ok) {
          const msg = formatRespError(resp, "Retry failed.");
          showErrorBanner(msg, resp);
          showToast(msg, true);
        } else {
          hideErrorBanner();
          await refreshJobsOnce();
        }
      });
      ctrl.appendChild(retryBtn);
    }
    sub.appendChild(ctrl);
    row.appendChild(sub);

    if (item.error) {
      row.appendChild(el("div", "item-error", item.error));
    }
    return row;
  }

  function setFilterTab(nextFilter) {
    state.filter = nextFilter;
    for (const b of document.querySelectorAll(".filter-tab")) {
      const isActive = (b.getAttribute("data-filter") || "all") === nextFilter;
      b.classList.toggle("active", isActive);
      b.setAttribute("aria-selected", String(isActive));
    }
    renderJobs();
  }

  function updateFilterTabCounts() {
    const counts = {
      all: state.jobs.length,
      active: state.jobs.filter((j) => ["queued", "downloading", "merging"].includes(j.status)).length,
      done: state.jobs.filter((j) => j.status === "done").length,
      error: state.jobs.filter((j) => ["error", "partial", "cancelled"].includes(j.status)).length
    };
    const labels = { all: "All", active: "Active", done: "Done", error: "Failed" };
    for (const b of document.querySelectorAll(".filter-tab")) {
      const key = b.getAttribute("data-filter") || "all";
      const base = labels[key] || key;
      const count = counts[key] || 0;
      b.textContent = count > 0 ? `${base} (${count})` : base;
    }
  }

  function getActiveJobSpeedLabel(job) {
    if (!Array.isArray(job.items)) return "";
    const activeItem = job.items.find((i) => i.status === "downloading");
    if (activeItem) {
      const parts = [];
      const sp = utils.formatSpeed(activeItem.speed_bps);
      const eta = utils.formatEta(activeItem.eta_seconds);
      if (sp) parts.push(sp);
      if (eta) parts.push(eta);
      return parts.join(" · ");
    }
    if (job.status === "merging") return "Merging with ffmpeg…";
    if (job.status === "queued") return "Queued";
    return "";
  }

  function renderJobs() {
    updateFilterTabCounts();
    clearChildren(els.jobList);
    const filtered = state.jobs.filter(matchesFilter);

    if (filtered.length === 0) {
      const empty = el("div", "empty-state");
      const hasDone = state.jobs.some((j) => j.status === "done");
      const emptyTitle =
        state.jobs.length === 0
          ? "No downloads yet"
          : state.filter === "error"
          ? "No failed jobs"
          : state.filter === "active"
          ? "No active downloads"
          : "No matching jobs";
      const emptyCopy =
        state.jobs.length === 0
          ? "Open a YouTube or YouTube Music video/playlist and click Download."
          : hasDone && state.filter !== "done"
          ? "Completed downloads are ready in the Done tab."
          : "Switch filter tabs to view other queue items.";

      empty.appendChild(el("div", "empty-title", emptyTitle));
      empty.appendChild(el("p", "empty-text", emptyCopy));

      if (state.jobs.length > 0 && state.filter !== "all") {
        const actions = el("div", "empty-actions");
        if (hasDone && state.filter !== "done") {
          const showDoneBtn = el("button", "mini-btn mini-btn-accent empty-shortcut-btn", "Show Done");
          showDoneBtn.type = "button";
          showDoneBtn.addEventListener("click", () => setFilterTab("done"));
          actions.appendChild(showDoneBtn);
        }
        const showAllBtn = el("button", "mini-btn", "Show All");
        showAllBtn.type = "button";
        showAllBtn.addEventListener("click", () => setFilterTab("all"));
        actions.appendChild(showAllBtn);
        empty.appendChild(actions);
      }
      els.jobList.appendChild(empty);
      return;
    }

    for (const job of filtered) {
      const card = el("article", "job-card");

      // Row 1: Title + right-aligned progress % + subtle remove button when finished
      const rowTop = el("div", "job-row-top");
      rowTop.appendChild(el("div", "job-title", job.title));

      const topRight = el("div", "job-top-right");
      topRight.appendChild(el("span", "job-pct", `${Math.round(job.progress || 0)}%`));
      if (!["queued", "downloading", "merging"].includes(job.status)) {
        const delBtn = el("button", "row-del-btn", "×");
        delBtn.type = "button";
        delBtn.title = "Remove from list";
        delBtn.setAttribute("aria-label", "Remove job from list");
        delBtn.addEventListener("click", async () => {
          const resp = await sendMessage({ type: "DELETE_JOB", jobId: job.job_id });
          if (!resp.ok) showToast(resp.error || "Delete failed.");
          else await refreshJobsOnce();
        });
        topRight.appendChild(delBtn);
      }
      rowTop.appendChild(topRight);
      card.appendChild(rowTop);

      // Row 2: Status pill, format tag, inline progress bar, summary, and compact actions
      const rowBottom = el("div", "job-row-bottom");
      const metaInline = el("div", "job-meta-inline");
      metaInline.appendChild(el("span", `badge badge-${job.status}`, formatStatusLabel(job.status)));
      metaInline.appendChild(el("span", "job-format-pill", job.format_label));
      rowBottom.appendChild(metaInline);

      const inlineBar = el("div", "job-inline-bar");
      const fill = el(
        "div",
        `progress-fill${
          job.status === "done"
            ? " done"
            : job.status === "merging"
            ? " merging"
            : job.status === "error"
            ? " error"
            : job.status === "cancelled"
            ? " cancelled"
            : ""
        }`
      );
      fill.style.width = `${Math.max(0, Math.min(100, Number(job.progress || 0)))}%`;
      inlineBar.appendChild(fill);
      rowBottom.appendChild(inlineBar);

      const activeMeta = getActiveJobSpeedLabel(job);
      const summaryLabel = job.is_playlist || (job.total_items || 0) > 1
        ? formatJobSummaryText(job)
        : activeMeta || formatJobSummaryText(job);
      rowBottom.appendChild(el("span", "job-summary-text", summaryLabel));

      const jobActions = el("div", "job-actions");
      if (job.total_items > 1) {
        const isExpanded = state.expandedJobs.has(job.job_id);
        const toggleBtn = el("button", "mini-btn", isExpanded ? "Hide" : `Items (${job.total_items})`);
        toggleBtn.type = "button";
        toggleBtn.addEventListener("click", () => {
          if (state.expandedJobs.has(job.job_id)) state.expandedJobs.delete(job.job_id);
          else state.expandedJobs.add(job.job_id);
          renderJobs();
        });
        jobActions.appendChild(toggleBtn);
      }

      if ((job.error_items || 0) > 0) {
        const retryLabel =
          job.error_items > 1 ? `Retry Failed (${job.error_items})` : "Retry Failed";
        const retryAllBtn = el("button", "mini-btn mini-btn-accent", retryLabel);
        retryAllBtn.type = "button";
        retryAllBtn.addEventListener("click", async () => {
          const resp = await sendMessage({ type: "RETRY_JOB", jobId: job.job_id });
          if (!resp.ok) {
            const msg = formatRespError(resp, "Retry failed.");
            showErrorBanner(msg, resp);
            showToast(msg, true);
          } else {
            hideErrorBanner();
            await refreshJobsOnce();
          }
        });
        jobActions.appendChild(retryAllBtn);
      }

      if (["queued", "downloading", "merging"].includes(job.status)) {
        const cancelBtn = el("button", "mini-btn mini-btn-danger", "Cancel");
        cancelBtn.type = "button";
        cancelBtn.addEventListener("click", async () => {
          const resp = await sendMessage({ type: "CANCEL_JOB", jobId: job.job_id });
          if (!resp.ok) {
            const msg = formatRespError(resp, "Cancel failed.");
            showErrorBanner(msg, resp);
            showToast(msg, true);
          } else {
            await refreshJobsOnce();
          }
        });
        jobActions.appendChild(cancelBtn);
      } else {
        const openBtn = el("button", "mini-btn", "Open Folder");
        openBtn.type = "button";
        openBtn.addEventListener("click", async () => {
          const resp = await sendMessage({ type: "OPEN_FOLDER", path: job.output_dir });
          if (!resp.ok) showToast(resp.error || "Could not open folder.");
        });
        jobActions.appendChild(openBtn);
      }

      rowBottom.appendChild(jobActions);
      card.appendChild(rowBottom);

      const showItems =
        job.total_items === 1
          ? Boolean(job.items && job.items[0] && job.items[0].error)
          : state.expandedJobs.has(job.job_id);
      if (showItems && Array.isArray(job.items)) {
        const itemsWrap = el("div", "items-wrap");
        for (const item of job.items) {
          itemsWrap.appendChild(buildItemRow(job, item));
        }
        card.appendChild(itemsWrap);
      }

      els.jobList.appendChild(card);
    }
  }

  async function refreshJobsOnce() {
    const resp = await sendMessage({ type: "GET_JOBS" });
    if (resp.ok && resp.data) {
      applySnapshot(resp.data);
    } else if (resp && !resp.ok) {
      // Never clear existing error/downloading jobs when a poll fails.
      showErrorBanner(formatRespError(resp, "Failed to refresh download queue."), resp);
    }
  }

  function startFallbackPolling() {
    if (state.pollTimer) return;
    state.pollTimer = setInterval(async () => {
      const [healthResp, jobsResp] = await Promise.all([
        sendMessage({ type: "CHECK_HEALTH" }),
        sendMessage({ type: "GET_JOBS" })
      ]);
      renderHealth(healthResp);
      if (jobsResp.ok && jobsResp.data) {
        applySnapshot(jobsResp.data);
      }
    }, 2000);
  }

  function stopFallbackPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function connectEventStream() {
    if (state.sse) {
      try {
        state.sse.close();
      } catch (_) {}
      state.sse = null;
    }

    try {
      const es = new EventSource(`${API_BASE}/events`);
      state.sse = es;

      es.addEventListener("open", () => {
        stopFallbackPolling();
      });

      es.addEventListener("snapshot", (evt) => {
        try {
          const snapshot = JSON.parse(evt.data);
          applySnapshot(snapshot);
        } catch (_) {}
      });

      es.addEventListener("error", () => {
        startFallbackPolling();
      });
    } catch (_) {
      startFallbackPolling();
    }
  }

  // Wire UI events
  els.errorBannerClose.addEventListener("click", hideErrorBanner);
  els.toast.addEventListener("click", () => els.toast.classList.add("hidden"));

  if (els.setupCommandCode) {
    els.setupCommandCode.textContent = getSetupCommand();
  }
  if (els.startHelperBtn) {
    els.startHelperBtn.addEventListener("click", handleStartHelper);
  }
  if (els.recheckHealthBtn) {
    els.recheckHealthBtn.addEventListener("click", async () => {
      const [healthResp, jobsResp] = await Promise.all([
        sendMessage({ type: "CHECK_HEALTH" }),
        sendMessage({ type: "GET_JOBS" })
      ]);
      renderHealth(healthResp);
      if (healthResp.ok) {
        hideErrorBanner();
        showToast("Local helper is online.");
        connectEventStream();
      }
      if (jobsResp.ok && jobsResp.data) {
        applySnapshot(jobsResp.data);
      }
    });
  }
  if (els.copySetupCmdBtn) {
    els.copySetupCmdBtn.addEventListener("click", async () => {
      const cmd = getSetupCommand();
      try {
        await navigator.clipboard.writeText(cmd);
        showToast("Copied setup command.");
      } catch (_) {
        showToast("Clipboard blocked — select and copy the command above.", true);
      }
    });
  }

  els.settingsToggle.addEventListener("click", () => {
    const isHidden = els.settingsPanel.classList.contains("hidden");
    if (isHidden) openSettingsDrawer();
    else closeSettingsDrawer();
  });
  if (els.settingsClose) {
    els.settingsClose.addEventListener("click", closeSettingsDrawer);
  }
  if (els.settingsCancelBtn) {
    els.settingsCancelBtn.addEventListener("click", closeSettingsDrawer);
  }
  if (els.settingsBackdrop) {
    els.settingsBackdrop.addEventListener("click", closeSettingsDrawer);
  }
  if (els.outputDirInput) {
    els.outputDirInput.addEventListener("input", updateUnsavedIndicator);
  }
  if (els.settingsCopyPathBtn) {
    els.settingsCopyPathBtn.addEventListener("click", async () => {
      const val = els.outputDirInput ? els.outputDirInput.value.trim() : "";
      if (!val) {
        showToast("Output folder path is empty.", true);
        return;
      }
      try {
        await navigator.clipboard.writeText(val);
        showToast("Copied output folder path.");
      } catch (_) {
        showToast("Clipboard blocked — copy path from the field.", true);
      }
    });
  }
  if (els.settingsResetBtn) {
    els.settingsResetBtn.addEventListener("click", () => {
      if (state.defaultOutputDir && els.outputDirInput) {
        els.outputDirInput.value = state.defaultOutputDir;
      }
      syncConcurrencyControls(2);
      applyAudioPref("mp3");
      applyVideoPref("mp4");
      applyThemeMode("dark");
      applyCompactRows(false);
      updateUnsavedIndicator();
      showToast("Defaults restored — click Save to apply.");
    });
  }
  if (els.concurrencyDecBtn) {
    els.concurrencyDecBtn.addEventListener("click", () => {
      syncConcurrencyControls(clampConcurrency(els.concurrencyInput ? els.concurrencyInput.value : 2) - 1);
      updateUnsavedIndicator();
    });
  }
  if (els.concurrencyIncBtn) {
    els.concurrencyIncBtn.addEventListener("click", () => {
      syncConcurrencyControls(clampConcurrency(els.concurrencyInput ? els.concurrencyInput.value : 2) + 1);
      updateUnsavedIndicator();
    });
  }
  if (els.concurrencySlider) {
    els.concurrencySlider.addEventListener("input", () => {
      syncConcurrencyControls(els.concurrencySlider.value);
      updateUnsavedIndicator();
    });
  }
  if (els.concurrencyInput) {
    els.concurrencyInput.addEventListener("input", () => {
      syncConcurrencyControls(els.concurrencyInput.value);
      updateUnsavedIndicator();
    });
  }
  if (els.compactRowsToggle) {
    els.compactRowsToggle.addEventListener("change", () => {
      applyCompactRows(Boolean(els.compactRowsToggle.checked));
      updateUnsavedIndicator();
    });
  }
  for (const btn of document.querySelectorAll("[data-audio-pref]")) {
    btn.addEventListener("click", () => {
      applyAudioPref(btn.getAttribute("data-audio-pref") || "mp3");
      updateUnsavedIndicator();
    });
  }
  for (const btn of document.querySelectorAll("[data-video-pref]")) {
    btn.addEventListener("click", () => {
      applyVideoPref(btn.getAttribute("data-video-pref") || "mp4");
      updateUnsavedIndicator();
    });
  }
  for (const btn of document.querySelectorAll("[data-theme-mode]")) {
    btn.addEventListener("click", async () => {
      const nextTheme = normalizeThemeMode(btn.getAttribute("data-theme-mode"));
      applyThemeMode(nextTheme);
      // Toolbar quick switch persists immediately; drawer Save still tracks full draft.
      const isToolbarChip = String(btn.className || "").includes("theme-chip");
      if (isToolbarChip) {
        await writeLocalPrefs({ [STORAGE_KEYS.THEME_MODE]: nextTheme });
        state.savedPrefs.themeMode = nextTheme;
      }
      updateUnsavedIndicator();
    });
  }
  if (els.checkNativeHelperBtn) {
    els.checkNativeHelperBtn.addEventListener("click", checkNativeHelper);
  }
  window.addEventListener("keydown", (evt) => {
    if (evt && evt.key === "Escape" && els.settingsPanel && !els.settingsPanel.classList.contains("hidden")) {
      closeSettingsDrawer();
    }
  });

  els.saveSettingsBtn.addEventListener("click", async () => {
    const outputDir = els.outputDirInput.value.trim();
    const concurrency = syncConcurrencyControls(els.concurrencyInput.value);

    await writeLocalPrefs({
      [STORAGE_KEYS.THEME_MODE]: state.themeMode,
      [STORAGE_KEYS.AUDIO_PREF]: state.audioPref,
      [STORAGE_KEYS.VIDEO_PREF]: state.videoPref,
      [STORAGE_KEYS.COMPACT_ROWS]: state.compactRows
    });
    state.savedPrefs.themeMode = state.themeMode;
    state.savedPrefs.audioPref = state.audioPref;
    state.savedPrefs.videoPref = state.videoPref;
    state.savedPrefs.compactRows = state.compactRows;

    const resp = await sendMessage({
      type: "UPDATE_CONFIG",
      payload: {
        output_dir: outputDir || null,
        max_concurrency: concurrency
      }
    });
    if (resp.ok && resp.data) {
      state.config = resp.data;
      applyBackendConfigLimits(resp.data);
      els.outputDirInput.value = resp.data.output_dir || "";
      const savedConc = syncConcurrencyControls(resp.data.max_concurrency || concurrency);
      state.savedPrefs.outputDir = els.outputDirInput.value.trim();
      state.savedPrefs.concurrency = savedConc;
      updateUnsavedIndicator();
      showToast("Settings saved.");
      closeSettingsDrawer();
    } else if (resp && resp.code === "BACKEND_OFFLINE") {
      updateUnsavedIndicator();
      showToast("Appearance & audio prefs saved locally.");
    } else {
      const msg = formatRespError(resp, "Could not save settings.");
      showErrorBanner(msg, resp);
      showToast(msg, true);
    }
  });

  els.openFolderBtn.addEventListener("click", async () => {
    const resp = await sendMessage({ type: "OPEN_FOLDER", path: null });
    if (!resp.ok) {
      const msg = formatRespError(resp, "Could not open output folder.");
      showErrorBanner(msg, resp);
      showToast(msg, true);
    } else {
      showToast("Opened output folder.");
    }
  });

  els.copyFolderBtn.addEventListener("click", async () => {
    const folderPath = (state.config && state.config.output_dir) || els.outputDirInput.value.trim();
    if (!folderPath) {
      showToast("Output folder path unavailable.", true);
      return;
    }
    try {
      await navigator.clipboard.writeText(folderPath);
      showToast("Copied folder path.");
    } catch (_) {
      showToast("Clipboard blocked — copy path from Settings.", true);
    }
  });

  els.clearDoneBtn.addEventListener("click", async () => {
    const resp = await sendMessage({ type: "CLEAR_COMPLETED" });
    if (resp.ok && resp.data) {
      showToast(`Cleared ${resp.data.removed || 0} completed job(s).`);
      await refreshJobsOnce();
    } else {
      const msg = formatRespError(resp, "Could not clear jobs.");
      showErrorBanner(msg, resp);
      showToast(msg, true);
    }
  });

  for (const tabBtn of document.querySelectorAll(".filter-tab")) {
    tabBtn.addEventListener("click", () => {
      setFilterTab(tabBtn.getAttribute("data-filter") || "all");
    });
  }

  window.addEventListener("unload", () => {
    stopFallbackPolling();
    stopHelperPolling();
    if (state.sse) {
      try {
        state.sse.close();
      } catch (_) {}
    }
  });

  (async function init() {
    const localPrefs = await readLocalPrefs();
    if (localPrefs[STORAGE_KEYS.DEFAULT_OUTPUT_DIR]) {
      state.defaultOutputDir = String(localPrefs[STORAGE_KEYS.DEFAULT_OUTPUT_DIR]);
    }
    const initTheme = normalizeThemeMode(localPrefs[STORAGE_KEYS.THEME_MODE]);
    const initAudio = localPrefs[STORAGE_KEYS.AUDIO_PREF] || "mp3";
    const initVideo = localPrefs[STORAGE_KEYS.VIDEO_PREF] || "mp4";
    const initCompact = Boolean(localPrefs[STORAGE_KEYS.COMPACT_ROWS]);
    applyThemeMode(initTheme);
    applyAudioPref(initAudio);
    applyVideoPref(initVideo);
    applyCompactRows(initCompact);
    state.savedPrefs.themeMode = state.themeMode;
    state.savedPrefs.audioPref = state.audioPref;
    state.savedPrefs.videoPref = state.videoPref;
    state.savedPrefs.compactRows = state.compactRows;

    const [healthResp, jobsResp] = await Promise.all([
      sendMessage({ type: "CHECK_HEALTH" }),
      sendMessage({ type: "GET_JOBS" })
    ]);
    renderHealth(healthResp);
    if (jobsResp.ok && jobsResp.data) {
      applySnapshot(jobsResp.data);
    }
    connectEventStream();
  })();
})();
