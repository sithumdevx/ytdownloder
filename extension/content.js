(function () {
  "use strict";

  const utils = globalThis.YTDLUrlUtils;
  if (!utils) {
    return;
  }

  // Prevent double initialization if content script is re-injected.
  if (globalThis.__ytdlContentInitialized) {
    return;
  }
  globalThis.__ytdlContentInitialized = true;

  const BTN_ROOT_ID = "ytdl-local-btn-root";
  const POPOVER_ID = "ytdl-local-popover";
  const TOAST_ID = "ytdl-local-toast";
  const NAV_EVENT_NAME = "ytdl-location-change";

  const STORAGE_KEYS = {
    THEME_MODE: "ytdl_theme_mode",
    AUDIO_PREF: "ytdl_audio_pref"
  };

  const state = {
    currentNavKey: "",
    context: null,
    popoverOpen: false,
    probeSeq: 0,
    probeData: null,
    downloadAllPlaylist: false,
    activeTab: "video",
    busyFormatId: null,
    themeMode: "dark",
    audioPref: "mp3",
    banner: null, // { type: "info"|"success"|"error", title: string, message: string }
    observer: null,
    debounceTimer: null,
    urlPollTimer: null,
    offlinePollTimer: null,
    startingHelper: false,
    globalListenersBound: false
  };

  function getNavKey(context) {
    if (!context) return "";
    return `${context.isMusic ? "m" : "w"}:${context.kind}:${context.videoId || ""}:${context.playlistId || ""}`;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clearChildren(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function createDownloadIconSvg() {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "16");
    svg.setAttribute("height", "16");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2.1");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");

    const arrow = document.createElementNS(ns, "path");
    arrow.setAttribute("d", "M12 3v12m0 0-4-4m4 4 4-4");
    const tray = document.createElementNS(ns, "path");
    tray.setAttribute("d", "M5 17v2a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-2");
    svg.appendChild(arrow);
    svg.appendChild(tray);
    return svg;
  }

  function sendMessage(payload) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (response) => {
          if (chrome.runtime.lastError) {
            resolve({
              ok: false,
              error: chrome.runtime.lastError.message || "Extension background worker unavailable."
            });
            return;
          }
          resolve(response || { ok: false, error: "Empty response from extension worker." });
        });
      } catch (err) {
        resolve({ ok: false, error: String(err) });
      }
    });
  }

  function findMountTarget(context) {
    if (!context) return null;

    if (context.platform && context.platform !== "youtube") {
      return { container: document.body, mode: "floating" };
    }

    if (context.isMusic) {
      if (context.isPlaylistPage) {
        const musicPlSelectors = [
          "ytmusic-responsive-header-renderer #action-buttons",
          "ytmusic-editable-playlist-detail-header-renderer .top-level-buttons",
          "ytmusic-detail-header-renderer #buttons",
          "ytmusic-responsive-header-renderer .action-buttons"
        ];
        for (const sel of musicPlSelectors) {
          const found = document.querySelector(sel);
          if (found) return { container: found, mode: "inline" };
        }
        return { container: document.body, mode: "floating" };
      }

      const musicWatchSelectors = [
        "ytmusic-player-bar .right-controls-buttons",
        "ytmusic-player-bar .middle-controls-buttons",
        "ytmusic-player-page #tabs"
      ];
      for (const sel of musicWatchSelectors) {
        const found = document.querySelector(sel);
        if (found) return { container: found, mode: "inline-music" };
      }
      return { container: document.body, mode: "floating" };
    }

    if (context.isPlaylistPage) {
      const plSelectors = [
        "ytd-playlist-header-renderer .metadata-action-bar .actions",
        "ytd-playlist-header-renderer .play-menu",
        "yt-page-header-renderer yt-flexible-actions-view-model",
        "ytd-playlist-header-renderer #action-buttons",
        "ytd-browse[page-subtype='playlist'] yt-flexible-actions-view-model"
      ];
      for (const sel of plSelectors) {
        const found = document.querySelector(sel);
        if (found) return { container: found, mode: "inline" };
      }
      return { container: document.body, mode: "floating" };
    }

    // Standard YouTube watch page
    const watchSelectors = [
      "ytd-watch-metadata #actions-inner #menu #top-level-buttons-computed",
      "ytd-watch-metadata #actions #top-level-buttons-computed",
      "ytd-watch-metadata #actions-inner",
      "ytd-watch-metadata #actions",
      "#above-the-fold #top-row #actions"
    ];
    for (const sel of watchSelectors) {
      const found = document.querySelector(sel);
      if (found) return { container: found, mode: "inline" };
    }
    return null;
  }

  function removeDuplicateRoots(keepNode) {
    // Only deduplicate button roots — NEVER remove the popover or toast!
    const nodes = document.querySelectorAll(`#${BTN_ROOT_ID}, [data-ytdl-role='button-root']`);
    for (const node of nodes) {
      if (node !== keepNode && node.parentNode) {
        node.parentNode.removeChild(node);
      }
    }
  }

  function removeInjectedUI() {
    if (!state.busyFormatId) {
      closePopover();
    }
    const nodes = document.querySelectorAll(`#${BTN_ROOT_ID}, [data-ytdl-role='button-root']`);
    for (const node of nodes) {
      if (node.parentNode) node.parentNode.removeChild(node);
    }
  }

  function detectThemeIsLight() {
    if (state.themeMode === "light") return true;
    if (state.themeMode === "dark") return false;
    const html = document.documentElement;
    if (html && !html.hasAttribute("dark") && location.hostname !== "music.youtube.com") {
      return true;
    }
    return false;
  }

  function applyStoredPreferences() {
    const root = document.getElementById(BTN_ROOT_ID);
    if (root) root.classList.toggle("ytdl-light", detectThemeIsLight());
    const pop = document.getElementById(POPOVER_ID);
    if (pop) pop.classList.toggle("ytdl-light", detectThemeIsLight());
  }

  function loadStoredPreferences() {
    if (
      typeof chrome === "undefined" ||
      !chrome.storage ||
      !chrome.storage.local ||
      typeof chrome.storage.local.get !== "function"
    ) {
      return;
    }
    try {
      chrome.storage.local.get([STORAGE_KEYS.THEME_MODE, STORAGE_KEYS.AUDIO_PREF], (res) => {
        if (!res) return;
        if (res[STORAGE_KEYS.THEME_MODE]) {
          state.themeMode =
            res[STORAGE_KEYS.THEME_MODE] === "light" ? "light" : "dark";
        }
        if (res[STORAGE_KEYS.AUDIO_PREF] === "mp3" || res[STORAGE_KEYS.AUDIO_PREF] === "wav") {
          state.audioPref = res[STORAGE_KEYS.AUDIO_PREF];
        }
        applyStoredPreferences();
      });
      if (chrome.storage.onChanged && typeof chrome.storage.onChanged.addListener === "function") {
        chrome.storage.onChanged.addListener((changes, area) => {
          if (area !== "local" || !changes) return;
          if (changes[STORAGE_KEYS.THEME_MODE] && changes[STORAGE_KEYS.THEME_MODE].newValue) {
            state.themeMode =
              changes[STORAGE_KEYS.THEME_MODE].newValue === "light" ? "light" : "dark";
          }
          if (changes[STORAGE_KEYS.AUDIO_PREF] && changes[STORAGE_KEYS.AUDIO_PREF].newValue) {
            state.audioPref =
              changes[STORAGE_KEYS.AUDIO_PREF].newValue === "wav" ? "wav" : "mp3";
          }
          applyStoredPreferences();
        });
      }
    } catch (_) {}
  }

  function setupFloatingDrag(root, button, context) {
    if (!context.platform || context.platform === "youtube" || context.isMusic) return;
    const storageKey = `ytdl_float_position:${location.hostname}`;
    let pointerId = null;
    let startX = 0;
    let startY = 0;
    let originLeft = 0;
    let originTop = 0;
    let moved = false;

    const clampPosition = (left, top) => {
      const rect = root.getBoundingClientRect();
      const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
      const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
      return {
        left: Math.max(8, Math.min(maxLeft, left)),
        top: Math.max(8, Math.min(maxTop, top))
      };
    };

    const applyPosition = (left, top) => {
      const clamped = clampPosition(left, top);
      root.style.position = "fixed";
      root.style.right = "auto";
      root.style.bottom = "auto";
      root.style.left = `${Math.round(clamped.left)}px`;
      root.style.top = `${Math.round(clamped.top)}px`;
    };

    if (chrome && chrome.storage && chrome.storage.local) {
      chrome.storage.local.get([storageKey], (result) => {
        const saved = result && result[storageKey];
        if (
          saved &&
          Number.isFinite(saved.left) &&
          Number.isFinite(saved.top)
        ) {
          applyPosition(saved.left, saved.top);
        }
      });
    }

    button.addEventListener("pointerdown", (evt) => {
      if (evt.pointerType === "mouse" && evt.button !== 0) return;
      pointerId = evt.pointerId;
      startX = evt.clientX;
      startY = evt.clientY;
      const rect = root.getBoundingClientRect();
      originLeft = rect.left;
      originTop = rect.top;
      moved = false;
      try {
        button.setPointerCapture(pointerId);
      } catch (_) {}
      root.classList.add("ytdl-dragging");
    });

    button.addEventListener("pointermove", (evt) => {
      if (evt.pointerId !== pointerId) return;
      const dx = evt.clientX - startX;
      const dy = evt.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 6) return;
      moved = true;
      evt.preventDefault();
      applyPosition(originLeft + dx, originTop + dy);
    });

    const finishDrag = (evt) => {
      if (evt.pointerId !== pointerId) return;
      pointerId = null;
      root.classList.remove("ytdl-dragging");
      if (moved) {
        root.setAttribute("data-ytdl-drag-moved", "true");
        const rect = root.getBoundingClientRect();
        if (chrome && chrome.storage && chrome.storage.local) {
          chrome.storage.local.set({
            [storageKey]: { left: Math.round(rect.left), top: Math.round(rect.top) }
          });
        }
      }
    };
    button.addEventListener("pointerup", finishDrag);
    button.addEventListener("pointercancel", finishDrag);
  }

  function buildButtonRoot(context, mountMode) {
    const root = el("div", "ytdl-btn-root");
    root.id = BTN_ROOT_ID;
    root.setAttribute("data-ytdl-injected", "true");
    root.setAttribute("data-ytdl-role", "button-root");
    root.setAttribute("data-ytdl-mode", mountMode);
    if (detectThemeIsLight()) {
      root.classList.add("ytdl-light");
    }

    const btn = el("button", "ytdl-trigger-btn");
    btn.type = "button";
    if (context.isMusic) {
      root.classList.add("ytdl-music");
    }
    btn.setAttribute("aria-haspopup", "dialog");
    btn.setAttribute("aria-expanded", "false");
    btn.setAttribute("title", "Download via local backend (yt-dlp + ffmpeg)");

    const iconWrap = el("span", "ytdl-btn-icon");
    iconWrap.appendChild(createDownloadIconSvg());
    const label = el(
      "span",
      "ytdl-btn-label",
      context.isPlaylistPage ? "Download Playlist" : "Download"
    );

    btn.appendChild(iconWrap);
    btn.appendChild(label);
    btn.addEventListener("click", (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      if (root.getAttribute("data-ytdl-drag-moved") === "true") {
        root.removeAttribute("data-ytdl-drag-moved");
        return;
      }
      togglePopover(btn);
    });

    root.appendChild(btn);
    if (mountMode === "floating") {
      setupFloatingDrag(root, btn, context);
    }
    return root;
  }

  function syncButtonInjection() {
    const context = utils.parsePageContext(location.href);
    state.currentNavKey = getNavKey(context);
    state.context = context;

    if (!context) {
      removeInjectedUI();
      return;
    }

    const target = findMountTarget(context);
    if (!target || !target.container) {
      return;
    }

    const existing = document.getElementById(BTN_ROOT_ID);
    if (existing) {
      const isRightContainer = existing.parentElement === target.container;
      const isSameMode = existing.getAttribute("data-ytdl-mode") === target.mode;
      const expectedLabel = context.isPlaylistPage ? "Download Playlist" : "Download";
      const labelEl = existing.querySelector(".ytdl-btn-label");
      const labelMatches = !labelEl || labelEl.textContent === expectedLabel;
      const wantLight = detectThemeIsLight();
      const themeMatches = existing.classList.contains("ytdl-light") === wantLight;

      // Fast path: button is already mounted correctly; do not touch DOM during playback.
      if (isRightContainer && isSameMode && labelMatches && themeMatches) {
        return;
      }

      removeDuplicateRoots(existing);
      if (!labelMatches && labelEl) {
        labelEl.textContent = expectedLabel;
      }
      if (!themeMatches) {
        existing.classList.toggle("ytdl-light", wantLight);
      }
      if (isRightContainer && isSameMode) {
        return;
      }
      // Upgrade from floating fallback or stale container cleanly.
      if (existing.parentNode) {
        existing.parentNode.removeChild(existing);
      }
    }

    const root = buildButtonRoot(context, target.mode);
    if (target.mode === "inline-music") {
      target.container.insertBefore(root, target.container.firstChild);
    } else {
      target.container.appendChild(root);
    }
    removeDuplicateRoots(root);
  }

  function positionPopover(popover, anchorBtn) {
    const rect = anchorBtn.getBoundingClientRect();
    const popWidth = Math.min(360, window.innerWidth - 24);
    popover.style.width = `${popWidth}px`;

    let left = rect.left;
    if (left + popWidth > window.innerWidth - 12) {
      left = Math.max(12, window.innerWidth - popWidth - 12);
    }
    if (left < 12) left = 12;

    const estimatedHeight = 420;
    let top = rect.bottom + 8;
    if (top + estimatedHeight > window.innerHeight - 12 && rect.top > estimatedHeight + 16) {
      top = Math.max(12, rect.top - Math.min(popover.offsetHeight || estimatedHeight, rect.top - 16) - 8);
    }
    if (top < 12) top = 12;

    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
    popover.style.maxHeight = `${Math.max(220, window.innerHeight - top - 16)}px`;
  }

  function showPageToast(type, title, message) {
    let toast = document.getElementById(TOAST_ID);
    if (!toast) {
      toast = el("div", "ytdl-page-toast");
      toast.id = TOAST_ID;
      toast.setAttribute("data-ytdl-injected", "true");
      toast.setAttribute("data-ytdl-role", "toast");
      toast.setAttribute("role", "status");
      document.body.appendChild(toast);
    }
    clearChildren(toast);
    toast.className = `ytdl-page-toast ytdl-page-toast-${type}${detectThemeIsLight() ? " ytdl-light" : ""}`;
    const textWrap = el("div", "ytdl-page-toast-body");
    textWrap.appendChild(el("div", "ytdl-page-toast-title", title));
    textWrap.appendChild(el("div", "ytdl-page-toast-msg", message));
    const closeBtn = el("button", "ytdl-pop-close", "×");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "Dismiss notification");
    closeBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    });
    toast.appendChild(textWrap);
    toast.appendChild(closeBtn);
    if (type === "success") {
      setTimeout(() => {
        if (toast.parentNode && toast.classList.contains("ytdl-page-toast-success")) {
          toast.parentNode.removeChild(toast);
        }
      }, 6000);
    }
  }

  function formatErrorSummary(resp) {
    const statusPart = resp.status ? `HTTP ${resp.status}` : "Network error";
    const codePart = resp.code ? `[${resp.code}]` : "";
    const prefix = [statusPart, codePart].filter(Boolean).join(" ");
    const msg = resp.error || "Unknown backend error.";
    return { title: `Download rejected (${prefix})`, message: msg };
  }

  function onDocumentClickWhileOpen(evt) {
    if (!state.popoverOpen || state.busyFormatId) return;
    const pop = document.getElementById(POPOVER_ID);
    const root = document.getElementById(BTN_ROOT_ID);
    const toast = document.getElementById(TOAST_ID);
    if (pop && pop.contains(evt.target)) return;
    if (root && root.contains(evt.target)) return;
    if (toast && toast.contains(evt.target)) return;
    // Ignore clicks on nodes detached by an in-place re-render inside the popover.
    if (evt.target && evt.target.isConnected === false) return;
    closePopover(true);
  }

  function onDocumentKeydownWhileOpen(evt) {
    if (evt.key === "Escape" && state.popoverOpen && !state.busyFormatId) {
      closePopover(true);
    }
  }

  function bindPopoverListeners() {
    if (state.globalListenersBound) return;
    state.globalListenersBound = true;
    // Attach listeners in bubble phase and ONLY while the popover is open
    // so zero global click/key handlers run during normal video playback or scrubbing.
    document.addEventListener("click", onDocumentClickWhileOpen, false);
    document.addEventListener("keydown", onDocumentKeydownWhileOpen, false);
  }

  function unbindPopoverListeners() {
    if (!state.globalListenersBound) return;
    state.globalListenersBound = false;
    if (typeof document.removeEventListener === "function") {
      document.removeEventListener("click", onDocumentClickWhileOpen, false);
      document.removeEventListener("keydown", onDocumentKeydownWhileOpen, false);
    }
  }

  function getSetupCommand() {
    const extId =
      typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id
        ? chrome.runtime.id
        : "";
    if (utils && typeof utils.buildSetupCommand === "function") {
      return utils.buildSetupCommand(extId);
    }
    return "powershell -ExecutionPolicy Bypass -File .\\installer\\install-windows.ps1";
  }

  function stopOfflinePolling() {
    if (state.offlinePollTimer) {
      clearInterval(state.offlinePollTimer);
      state.offlinePollTimer = null;
    }
    state.startingHelper = false;
  }

  function closePopover(force) {
    if (!force && state.busyFormatId) {
      return;
    }
    state.popoverOpen = false;
    state.probeSeq += 1;
    stopOfflinePolling();
    unbindPopoverListeners();
    const existing = document.getElementById(POPOVER_ID);
    if (existing && existing.parentNode) {
      existing.parentNode.removeChild(existing);
    }
    const trigger = document.querySelector(`#${BTN_ROOT_ID} .ytdl-trigger-btn`);
    if (trigger) {
      trigger.setAttribute("aria-expanded", "false");
    }
  }

  function getOrCreatePopover(anchorBtn) {
    let pop = document.getElementById(POPOVER_ID);
    if (!pop) {
      pop = el("div", "ytdl-popover");
      pop.id = POPOVER_ID;
      pop.setAttribute("role", "dialog");
      pop.setAttribute("aria-label", "Download options");
      pop.setAttribute("data-ytdl-injected", "true");
      pop.setAttribute("data-ytdl-role", "popover");
      pop.addEventListener("click", (evt) => evt.stopPropagation());
      document.body.appendChild(pop);
    }
    pop.classList.toggle("ytdl-light", detectThemeIsLight());
    positionPopover(pop, anchorBtn);
    return pop;
  }

  function renderPopoverHeader(pop, titleText, subtitleText) {
    const header = el("div", "ytdl-pop-header");
    const info = el("div", "ytdl-pop-title-wrap");
    info.appendChild(el("div", "ytdl-pop-title", titleText || "Downloder"));
    if (subtitleText) {
      info.appendChild(el("div", "ytdl-pop-subtitle", subtitleText));
    }
    const closeBtn = el("button", "ytdl-pop-close", "×");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "Close");
    closeBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      closePopover(true);
    });
    header.appendChild(info);
    header.appendChild(closeBtn);
    pop.appendChild(header);
  }

  function renderPinnedBanner(pop) {
    const existing = pop.querySelector("#ytdl-pop-banner");
    if (existing && existing.parentNode) {
      existing.parentNode.removeChild(existing);
    }
    if (!state.banner) return;

    const { type, title, message } = state.banner;
    const cls =
      type === "error"
        ? "ytdl-alert-error"
        : type === "success"
        ? "ytdl-feedback-success"
        : "ytdl-alert-info";
    const banner = el("div", `ytdl-pop-banner ${cls}`);
    banner.id = "ytdl-pop-banner";
    banner.setAttribute("role", type === "error" ? "alert" : "status");

    const textWrap = el("div", "ytdl-pop-banner-text");
    if (title) textWrap.appendChild(el("div", "ytdl-alert-title", title));
    if (message) textWrap.appendChild(el("div", "ytdl-alert-text", message));

    const dismiss = el("button", "ytdl-banner-close", "×");
    dismiss.type = "button";
    dismiss.setAttribute("aria-label", "Dismiss message");
    dismiss.addEventListener("click", (evt) => {
      evt.stopPropagation();
      state.banner = null;
      if (banner.parentNode) banner.parentNode.removeChild(banner);
    });

    banner.appendChild(textWrap);
    banner.appendChild(dismiss);

    const header = pop.querySelector(".ytdl-pop-header");
    if (header && header.nextSibling) {
      pop.insertBefore(banner, header.nextSibling);
    } else {
      pop.appendChild(banner);
    }
  }

  function renderLoading(pop) {
    clearChildren(pop);
    renderPopoverHeader(pop, "Inspecting media...", "Connecting to 127.0.0.1:8765");
    const body = el("div", "ytdl-pop-body ytdl-pop-center");
    body.appendChild(el("div", "ytdl-spinner"));
    body.appendChild(el("p", "ytdl-muted", "Fetching qualities, formats & sizes..."));
    pop.appendChild(body);
  }

  function renderOfflineCard(pop, anchorBtn, statusMessage, isStarting) {
    clearChildren(pop);
    renderPopoverHeader(pop, "Local helper offline", "127.0.0.1:8765 is not running");

    const body = el("div", "ytdl-pop-body");
    const card = el("div", `ytdl-offline-card${isStarting ? " ytdl-offline-starting" : ""}`);

    const head = el("div", "ytdl-offline-card-head");
    head.appendChild(el("div", "ytdl-offline-dot"));
    const copy = el("div", "ytdl-offline-copy");
    copy.appendChild(el("div", "ytdl-offline-title", "Helper is offline"));
    const statusEl = el(
      "div",
      "ytdl-offline-status",
      statusMessage || "Click Start Helper to wake the local backend automatically."
    );
    copy.appendChild(statusEl);
    head.appendChild(copy);
    card.appendChild(head);

    const actions = el("div", "ytdl-offline-actions");
    const startBtn = el(
      "button",
      "ytdl-action-btn ytdl-action-primary ytdl-start-helper-btn",
      isStarting ? "Starting…" : "Start Helper"
    );
    startBtn.type = "button";
    startBtn.disabled = Boolean(isStarting);
    startBtn.addEventListener("click", (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      startHelperFromPopover(anchorBtn);
    });

    const retryBtn = el("button", "ytdl-action-btn ytdl-action-secondary", "Retry");
    retryBtn.type = "button";
    retryBtn.addEventListener("click", (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      stopOfflinePolling();
      runProbe(anchorBtn);
    });

    actions.appendChild(startBtn);
    actions.appendChild(retryBtn);
    card.appendChild(actions);

    const fallback = el("div", "ytdl-offline-fallback");
    fallback.appendChild(
      el("div", "ytdl-offline-fallback-label", "One-time auto-start setup (Windows PowerShell):")
    );
    const cmdRow = el("div", "ytdl-cmd-row");
    const setupCmd = getSetupCommand();
    const cmdCode = el("code", "ytdl-cmd-code", setupCmd);
    const copyBtn = el("button", "ytdl-action-btn ytdl-action-secondary ytdl-copy-cmd-btn", "Copy");
    copyBtn.type = "button";
    copyBtn.addEventListener("click", async (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      try {
        if (navigator && navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(setupCmd);
          copyBtn.textContent = "Copied";
          setTimeout(() => {
            copyBtn.textContent = "Copy";
          }, 2000);
        } else {
          copyBtn.textContent = "Select";
        }
      } catch (_) {
        copyBtn.textContent = "Blocked";
      }
    });
    cmdRow.appendChild(cmdCode);
    cmdRow.appendChild(copyBtn);
    fallback.appendChild(cmdRow);
    card.appendChild(fallback);

    body.appendChild(card);
    pop.appendChild(body);
    positionPopover(pop, anchorBtn);
  }

  function pollHelperUntilOnline(anchorBtn) {
    if (state.offlinePollTimer) {
      clearInterval(state.offlinePollTimer);
      state.offlinePollTimer = null;
    }
    let attempts = 0;
    const maxAttempts = 15;
    state.offlinePollTimer = setInterval(async () => {
      if (!state.popoverOpen) {
        stopOfflinePolling();
        return;
      }
      attempts += 1;
      const healthResp = await sendMessage({ type: "CHECK_HEALTH" });
      if (healthResp && healthResp.ok && healthResp.data) {
        stopOfflinePolling();
        if (state.popoverOpen) {
          runProbe(anchorBtn);
        }
        return;
      }
      const activePop = document.getElementById(POPOVER_ID);
      if (!activePop || !state.popoverOpen) {
        stopOfflinePolling();
        return;
      }
      if (attempts >= maxAttempts) {
        stopOfflinePolling();
        renderOfflineCard(
          activePop,
          anchorBtn,
          "Helper did not come online yet. Check backend.log or run the setup command below.",
          false
        );
      } else {
        const statusEl = activePop.querySelector(".ytdl-offline-status");
        if (statusEl) {
          statusEl.textContent = `Waiting for 127.0.0.1:8765… (${attempts}/${maxAttempts})`;
        }
      }
    }, 1000);
  }

  async function startHelperFromPopover(anchorBtn) {
    if (state.startingHelper) return;
    state.startingHelper = true;

    const pop = document.getElementById(POPOVER_ID);
    if (pop) {
      renderOfflineCard(pop, anchorBtn, "Waking local helper via Native Messaging…", true);
    }

    const startResp = await sendMessage({ type: "START_BACKEND" });
    if (!state.popoverOpen) {
      stopOfflinePolling();
      return;
    }

    const activePop = document.getElementById(POPOVER_ID);
    if (!activePop) {
      stopOfflinePolling();
      return;
    }

    if (startResp && startResp.ok) {
      if (startResp.backend_running) {
        stopOfflinePolling();
        runProbe(anchorBtn);
        return;
      }
      renderOfflineCard(activePop, anchorBtn, "Starting backend… waiting for 127.0.0.1:8765", true);
      pollHelperUntilOnline(anchorBtn);
      return;
    }

    state.startingHelper = false;
    const msg =
      (startResp && startResp.error) ||
      "Native helper host is not registered yet. Run the setup command below once in PowerShell.";
    renderOfflineCard(activePop, anchorBtn, msg, false);
  }

  function renderError(pop, message, onRetry) {
    clearChildren(pop);
    renderPopoverHeader(pop, "Could not load formats", "Local backend check");
    const body = el("div", "ytdl-pop-body");
    const box = el("div", "ytdl-alert ytdl-alert-error");
    box.appendChild(el("div", "ytdl-alert-title", "Probe failed"));
    box.appendChild(el("div", "ytdl-alert-text", message));
    body.appendChild(box);

    const actions = el("div", "ytdl-pop-actions");
    const retryBtn = el("button", "ytdl-action-btn ytdl-action-primary", "Retry");
    retryBtn.type = "button";
    retryBtn.addEventListener("click", onRetry);
    actions.appendChild(retryBtn);
    body.appendChild(actions);
    pop.appendChild(body);
  }

  function renderFeedback(container, type, text) {
    const existing = container.querySelector(".ytdl-feedback-bar");
    if (existing) existing.remove();
    const bar = el("div", `ytdl-feedback-bar ytdl-feedback-${type}`, text);
    container.appendChild(bar);
  }

  function getFormatContainerLabel(opt) {
    const raw = (opt && opt.container ? String(opt.container) : "").trim().toUpperCase();
    if (raw) return raw;
    if (opt && opt.mode === "audio") return "AUDIO";
    return "MP4";
  }

  function renderFormatRow(opt, probe, anchorBtn) {
    const row = el("button", "ytdl-format-row");
    row.type = "button";
    row.setAttribute("data-format-id", opt.id);
    row.disabled = state.busyFormatId !== null;

    const containerLabel = getFormatContainerLabel(opt);
    const containerKey = containerLabel.toLowerCase().replace(/[^a-z0-9]/g, "");

    const left = el("div", "ytdl-format-left");
    const labelLine = el("div", "ytdl-format-label-line");
    labelLine.appendChild(
      el("span", `ytdl-fmt-badge ytdl-fmt-${containerKey || "default"}`, containerLabel)
    );
    labelLine.appendChild(el("span", "ytdl-format-label", opt.label));
    if (opt.mode === "audio" && containerKey === state.audioPref) {
      labelLine.appendChild(el("span", "ytdl-pref-pill", "Preferred"));
    }
    left.appendChild(labelLine);

    const metaLine = el("div", "ytdl-format-meta");
    if (opt.codec_hint) {
      metaLine.appendChild(el("span", "ytdl-meta-tag", String(opt.codec_hint).toUpperCase()));
    }
    if (opt.audio_bitrate_kbps) {
      metaLine.appendChild(el("span", "ytdl-meta-tag", `${opt.audio_bitrate_kbps} kbps`));
    } else if (opt.fps && Number(opt.fps) >= 50) {
      metaLine.appendChild(el("span", "ytdl-meta-tag", `${Math.round(Number(opt.fps))} fps`));
    }
    if (opt.requires_ffmpeg) {
      const badge = el(
        "span",
        probe.ffmpeg_available ? "ytdl-chip ytdl-chip-ok" : "ytdl-chip ytdl-chip-warn",
        probe.ffmpeg_available ? "ffmpeg ready" : "needs ffmpeg"
      );
      metaLine.appendChild(badge);
    }
    if (metaLine.firstChild) {
      left.appendChild(metaLine);
    }

    const right = el("div", "ytdl-format-right");
    const sizeText = state.downloadAllPlaylist
      ? "per item"
      : utils.formatBytes(opt.estimated_size_bytes, opt.size_is_estimated);
    if (sizeText) {
      right.appendChild(el("span", "ytdl-format-size", sizeText));
    }
    const actionLabel = state.busyFormatId === opt.id ? "Queueing…" : "Get";
    right.appendChild(el("span", "ytdl-format-cta", actionLabel));

    row.appendChild(left);
    row.appendChild(right);

    row.addEventListener("click", async (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      if (state.busyFormatId) return;

      const isMixPlaylist = Boolean(
        probe.is_mix || probe.playlist_supported === false || utils.isMixPlaylistId(probe.playlist_id)
      );
      const reqPayload = {
        url: probe.normalized_url,
        mode: opt.mode,
        format_id: opt.id,
        download_playlist: Boolean(state.downloadAllPlaylist && probe.has_playlist && !isMixPlaylist),
        title: probe.title || null
      };

      state.busyFormatId = opt.id;
      state.banner = {
        type: "info",
        title: "Sending download request…",
        message: `Queueing ${opt.label} via 127.0.0.1:8765`
      };
      console.info("[YTDL] Requesting POST /download:", reqPayload);

      // Update row button states in place without tearing down the clicked DOM node.
      const popNow = document.getElementById(POPOVER_ID);
      if (popNow) {
        for (const r of popNow.querySelectorAll(".ytdl-format-row")) {
          r.disabled = true;
          const cta = r.querySelector(".ytdl-format-cta");
          if (cta) {
            cta.textContent = r.getAttribute("data-format-id") === opt.id ? "Queueing…" : "Get";
          }
        }
        renderPinnedBanner(popNow);
      }

      const resp = await sendMessage({
        type: "START_DOWNLOAD",
        payload: reqPayload
      });

      state.busyFormatId = null;

      if (resp.ok && resp.data) {
        const count = resp.data.total_items || 1;
        const msg = `Queued ${count > 1 ? `${count} playlist items` : "download"} (${opt.label}). Open extension popup to track progress.`;
        state.banner = { type: "success", title: "Download queued", message: msg };
        console.info("[YTDL] Download queued:", resp.data);
      } else {
        const summary = formatErrorSummary(resp);
        state.banner = { type: "error", title: summary.title, message: summary.message };
        console.error("[YTDL] Download request failed:", resp);
      }

      const currentPop = document.getElementById(POPOVER_ID);
      if (currentPop && state.popoverOpen) {
        renderProbeResult(currentPop, probe, anchorBtn);
      } else if (state.banner) {
        // Fallback if the user manually closed the popover while the request was in flight.
        showPageToast(state.banner.type, state.banner.title, state.banner.message);
      }
    });

    return row;
  }

  function renderProbeResult(pop, probe, anchorBtn) {
    if (!pop) return;
    clearChildren(pop);

    const subtitleParts = [];
    if (probe.kind === "playlist") {
      subtitleParts.push(`Playlist · ${probe.playlist_item_count} item${probe.playlist_item_count === 1 ? "" : "s"}`);
    } else {
      if (probe.is_music) subtitleParts.push("YouTube Music");
      const dur = utils.formatDuration(probe.duration_seconds);
      if (dur) subtitleParts.push(dur);
    }
    if (probe.uploader) subtitleParts.push(probe.uploader);

    renderPopoverHeader(pop, probe.title, subtitleParts.join(" · "));
    renderPinnedBanner(pop);

    const body = el("div", "ytdl-pop-body");

    if (Array.isArray(probe.warnings) && probe.warnings.length > 0) {
      for (const warn of probe.warnings) {
        const warnBox = el("div", "ytdl-alert ytdl-alert-warn");
        warnBox.appendChild(el("div", "ytdl-alert-text", warn));
        body.appendChild(warnBox);
      }
    }

    const isMixPlaylist = Boolean(
      probe.is_mix || probe.playlist_supported === false || utils.isMixPlaylistId(probe.playlist_id)
    );
    if (probe.has_playlist && isMixPlaylist) {
      // Auto-generated RD* Mix / radio playlists cannot be downloaded in bulk;
      // keep the popover cleanly defaulted to single-video download.
      state.downloadAllPlaylist = false;
      const mixNote = el("div", "ytdl-alert ytdl-alert-info-box");
      mixNote.appendChild(
        el(
          "div",
          "ytdl-alert-text",
          probe.playlist_message ||
            "Mix/radio playlist (list=RD...) cannot be downloaded as a full playlist — downloading this single track."
        )
      );
      body.appendChild(mixNote);
    } else if (probe.has_playlist) {
      const plRow = el("label", "ytdl-playlist-toggle");
      const checkbox = el("input", "ytdl-checkbox");
      checkbox.type = "checkbox";
      checkbox.checked = Boolean(state.downloadAllPlaylist);
      checkbox.disabled = probe.kind === "playlist";
      checkbox.addEventListener("change", () => {
        state.downloadAllPlaylist = checkbox.checked;
        renderProbeResult(pop, probe, anchorBtn);
      });

      const plTextWrap = el("div", "ytdl-playlist-text");
      const countText = probe.playlist_item_count
        ? ` (${probe.playlist_item_count}${probe.playlist_truncated ? "+" : ""} items)`
        : "";
      plTextWrap.appendChild(
        el("div", "ytdl-playlist-label", `Download All in Playlist${countText}`)
      );
      if (probe.playlist_title) {
        plTextWrap.appendChild(el("div", "ytdl-playlist-sub", probe.playlist_title));
      }
      plRow.appendChild(checkbox);
      plRow.appendChild(plTextWrap);
      body.appendChild(plRow);
    }

    const tabs = el("div", "ytdl-tabs");
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "Format category");
    const videoTab = el(
      "button",
      `ytdl-tab${state.activeTab === "video" ? " ytdl-tab-active" : ""}`,
      "Video"
    );
    videoTab.type = "button";
    videoTab.setAttribute("role", "tab");
    videoTab.setAttribute("aria-selected", String(state.activeTab === "video"));
    videoTab.addEventListener("click", () => {
      state.activeTab = "video";
      renderProbeResult(pop, probe, anchorBtn);
    });

    const audioTab = el(
      "button",
      `ytdl-tab${state.activeTab === "audio" ? " ytdl-tab-active" : ""}`,
      "Audio (MP3 / WAV)"
    );
    audioTab.type = "button";
    audioTab.setAttribute("role", "tab");
    audioTab.setAttribute("aria-selected", String(state.activeTab === "audio"));
    audioTab.addEventListener("click", () => {
      state.activeTab = "audio";
      renderProbeResult(pop, probe, anchorBtn);
    });

    tabs.appendChild(videoTab);
    tabs.appendChild(audioTab);
    body.appendChild(tabs);

    const list = el("div", "ytdl-format-list");
    const options = state.activeTab === "audio" ? probe.audio_options : probe.video_options;
    if (!Array.isArray(options) || options.length === 0) {
      list.appendChild(el("p", "ytdl-muted", "No formats available for this tab."));
    } else {
      for (const opt of options) {
        list.appendChild(renderFormatRow(opt, probe, anchorBtn));
      }
    }
    body.appendChild(list);

    const footer = el("div", "ytdl-pop-footer");
    footer.appendChild(el("span", "ytdl-status-pill ytdl-status-online", "Online"));
    const footerMeta = el("div", "ytdl-pop-footer-meta");
    footerMeta.appendChild(
      el(
        "span",
        `ytdl-status-pill ${probe.ffmpeg_available ? "ytdl-status-online" : "ytdl-status-warn"}`,
        probe.ffmpeg_available ? "ffmpeg ready" : "ffmpeg missing"
      )
    );
    if (probe.yt_dlp_version) {
      footerMeta.appendChild(el("span", "ytdl-footer-ver", `yt-dlp ${probe.yt_dlp_version}`));
    }
    footer.appendChild(footerMeta);
    pop.appendChild(body);
    pop.appendChild(footer);
    positionPopover(pop, anchorBtn);
  }

  async function runProbe(anchorBtn) {
    const context = utils.parsePageContext(location.href);
    if (!context) {
      closePopover();
      return;
    }

    const seq = ++state.probeSeq;
    state.banner = null;
    const pop = getOrCreatePopover(anchorBtn);
    renderLoading(pop);

    const resp = await sendMessage({
      type: "PROBE_URL",
      url: context.normalizedUrl,
      include_playlist: context.hasPlaylist
    });

    // Ignore stale response if user navigated or reopened popover.
    if (seq !== state.probeSeq || !state.popoverOpen) {
      return;
    }

    const activePop = document.getElementById(POPOVER_ID);
    if (!activePop) return;

    if (!resp.ok || !resp.data) {
      console.error("[YTDL] POST /probe failed:", resp);
      if (resp.code === "BACKEND_OFFLINE" || resp.status === 0) {
        renderOfflineCard(
          activePop,
          anchorBtn,
          "Start the local helper on 127.0.0.1:8765 to load formats and downloads.",
          false
        );
        return;
      }
      const errStatus = resp.status ? ` (HTTP ${resp.status}${resp.code ? ` · ${resp.code}` : ""})` : "";
      renderError(
        activePop,
        `${resp.error || "Could not reach local backend at http://127.0.0.1:8765. Is it running?"}${errStatus}`,
        () => runProbe(anchorBtn)
      );
      return;
    }

    state.probeData = resp.data;
    const isMix = Boolean(
      resp.data.is_mix || resp.data.playlist_supported === false || utils.isMixPlaylistId(resp.data.playlist_id)
    );
    state.downloadAllPlaylist = resp.data.kind === "playlist" && !isMix;
    state.activeTab = context.isMusic ? "audio" : "video";
    renderProbeResult(activePop, resp.data, anchorBtn);
  }

  function togglePopover(anchorBtn) {
    if (state.popoverOpen) {
      closePopover();
      return;
    }
    state.popoverOpen = true;
    bindPopoverListeners();
    anchorBtn.setAttribute("aria-expanded", "true");
    runProbe(anchorBtn);
  }

  function scheduleSync(delayMs) {
    if (state.debounceTimer) {
      clearTimeout(state.debounceTimer);
    }
    state.debounceTimer = setTimeout(() => {
      state.debounceTimer = null;
      syncButtonInjection();
    }, delayMs);
  }

  function handleNavigation() {
    const nextCtx = utils.parsePageContext(location.href);
    const nextKey = getNavKey(nextCtx);
    const identityChanged = nextKey !== state.currentNavKey;

    // Only react to real changes in normalized (v, list) IDs.
    // Ignore playback/timestamp replaceState updates (&t=, &si=, &feature=).
    if (!identityChanged) {
      if (nextCtx && !document.getElementById(BTN_ROOT_ID)) {
        syncButtonInjection();
      }
      return;
    }

    if (!state.busyFormatId) {
      closePopover(true);
      state.probeData = null;
      state.banner = null;
    }
    syncButtonInjection();
    // Follow-up syncs handle delayed SPA metadata hydration after a real navigation.
    setTimeout(syncButtonInjection, 250);
    setTimeout(syncButtonInjection, 900);
  }

  function patchHistoryApi() {
    if (globalThis.__ytdlHistoryPatched) return;
    globalThis.__ytdlHistoryPatched = true;

    // Intentionally DO NOT wrap history.replaceState: YouTube updates playback
    // timestamps and tracking params via replaceState and never needs re-syncing.
    const originalPushState = history.pushState;
    if (typeof originalPushState === "function") {
      history.pushState = function patchedPushState(...args) {
        const result = originalPushState.apply(this, args);
        // Dispatch asynchronously so we never interrupt YouTube's transition stack.
        setTimeout(() => {
          window.dispatchEvent(new Event(NAV_EVENT_NAME));
        }, 0);
        return result;
      };
    }
  }

  function isOwnNode(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.id === BTN_ROOT_ID || node.id === POPOVER_ID || node.id === TOAST_ID) return true;
    if (node.hasAttribute && node.hasAttribute("data-ytdl-injected")) return true;
    return Boolean(
      node.closest &&
        (node.closest(`#${BTN_ROOT_ID}`) ||
          node.closest(`#${POPOVER_ID}`) ||
          node.closest(`#${TOAST_ID}`))
    );
  }

  function isPlayerNode(node) {
    if (!node || node.nodeType !== 1) return false;
    if (
      node.id === "movie_player" ||
      node.id === "player" ||
      node.tagName === "VIDEO" ||
      node.tagName === "YTD-PLAYER"
    ) {
      return true;
    }
    return Boolean(
      node.closest &&
        (node.closest("#movie_player") ||
          node.closest("#player") ||
          node.closest(".html5-video-player") ||
          node.closest("ytmusic-player-bar .progress-bar") ||
          node.closest("ytd-player"))
    );
  }

  function startObserver() {
    if (state.observer || !document.body) return;
    state.observer = new MutationObserver((mutations) => {
      let relevant = false;
      for (const m of mutations) {
        if (!isOwnNode(m.target) && !isPlayerNode(m.target)) {
          relevant = true;
          break;
        }
      }
      if (relevant) {
        scheduleSync(300);
      }
    });
    state.observer.observe(document.body, { childList: true, subtree: true });
  }

  window.addEventListener("resize", () => {
    if (!state.popoverOpen) return;
    const pop = document.getElementById(POPOVER_ID);
    const btn = document.querySelector(`#${BTN_ROOT_ID} .ytdl-trigger-btn`);
    if (pop && btn) positionPopover(pop, btn);
  });

  window.addEventListener("yt-navigate-finish", handleNavigation);
  window.addEventListener("yt-page-data-updated", handleNavigation);
  window.addEventListener("popstate", handleNavigation);
  window.addEventListener(NAV_EVENT_NAME, handleNavigation);

  loadStoredPreferences();
  patchHistoryApi();
  syncButtonInjection();
  startObserver();

  // Lightweight fallback for YouTube Music track switches that bypass pushState/yt events.
  // Strictly compares normalized (v, list) IDs so playback timestamp ticks are ignored.
  state.urlPollTimer = setInterval(() => {
    const nextCtx = utils.parsePageContext(location.href);
    const nextKey = getNavKey(nextCtx);
    if (nextKey !== state.currentNavKey) {
      handleNavigation();
    } else if (nextCtx && !document.getElementById(BTN_ROOT_ID)) {
      syncButtonInjection();
    }
  }, 1000);
})();
