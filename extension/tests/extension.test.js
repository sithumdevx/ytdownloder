"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const utils = require("../shared/url-utils.js");

test("Downloder branding exposes Dark/Light and MP3/WAV plus MP4/MKV/WEBM/MOV controls", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8")
  );
  const popupHtml = fs.readFileSync(
    path.join(__dirname, "..", "popup.html"),
    "utf8"
  );

  assert.equal(manifest.name, "Downloder");
  assert.equal(manifest.action.default_title, "Downloder");
  assert.match(popupHtml, />Downloder</);
  assert.equal((popupHtml.match(/data-theme-mode=/g) || []).length, 4);
  assert.doesNotMatch(popupHtml, /Aurora|OLED|M4A|MP3 \/ M4A/);
  assert.match(popupHtml, /Dark<\/button>/);
  assert.match(popupHtml, /Light<\/button>/);
  assert.match(popupHtml, />MP3<\/button>/);
  assert.match(popupHtml, />WAV<\/button>/);
  assert.match(popupHtml, />MP4<\/button>/);
  assert.match(popupHtml, />MKV<\/button>/);
  assert.match(popupHtml, />WEBM<\/button>/);
  assert.match(popupHtml, />MOV<\/button>/);
  assert.ok(manifest.host_permissions.some((host) => host.includes("tiktok.com")));
  assert.ok(manifest.host_permissions.some((host) => host.includes("facebook.com")));
  assert.ok(manifest.host_permissions.some((host) => host.includes("instagram.com")));
  assert.ok(manifest.host_permissions.some((host) => host.includes("x.com")));
  assert.ok(manifest.host_permissions.some((host) => host.includes("twitter.com")));
});

test("content.js exposes pointer dragging only for non-YouTube floating roots", () => {
  const content = fs.readFileSync(
    path.join(__dirname, "..", "content.js"),
    "utf8"
  );
  assert.match(content, /pointerdown/);
  assert.match(content, /pointermove/);
  assert.match(content, /pointerup/);
  assert.match(content, /ytdl_float_position:/);
  assert.match(content, /context\.platform !== "youtube"/);
});

test("url-utils routes TikTok, Facebook, Instagram, X, and Twitter URLs", () => {
  const cases = [
    ["https://www.tiktok.com/@creator/video/1234567890", "tiktok"],
    ["https://www.facebook.com/watch/?v=1234567890", "facebook"],
    ["https://www.instagram.com/reel/ABC123/", "instagram"],
    ["https://x.com/user/status/1234567890", "x"],
    ["https://twitter.com/user/status/1234567890", "x"]
  ];
  for (const [url, platform] of cases) {
    const context = utils.parsePageContext(url);
    assert.equal(context.platform, platform);
    assert.equal(context.kind, "video");
    assert.equal(context.hasPlaylist, false);
  }
  assert.equal(utils.parsePageContext("https://example.com/video/123"), null);
});

test("url-utils parses watch, playlist, watch+list, music, and short URLs", () => {
  const watch = utils.parsePageContext("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=12");
  assert.equal(watch.kind, "video");
  assert.equal(watch.videoId, "dQw4w9WgXcQ");
  assert.equal(watch.hasPlaylist, false);
  assert.equal(watch.isMusic, false);

  const watchList = utils.parsePageContext(
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLabcdef123456"
  );
  assert.equal(watchList.kind, "video_in_playlist");
  assert.equal(watchList.hasPlaylist, true);
  assert.equal(watchList.isPlaylistPage, false);
  assert.equal(watchList.playlistId, "PLabcdef123456");

  const music = utils.parsePageContext(
    "https://music.youtube.com/watch?v=abcDEF12345&list=RDAMVMabc"
  );
  assert.equal(music.isMusic, true);
  assert.equal(music.hasPlaylist, true);
  assert.equal(music.isMix, true);
  assert.equal(music.playlistSupported, false);

  assert.equal(utils.isMixPlaylistId("RDMM"), true);
  assert.equal(utils.isMixPlaylistId("RDAMVMabc"), true);
  assert.equal(utils.isMixPlaylistId("PLabcdef123456"), false);
  assert.equal(utils.isMixPlaylistId("OLAK5uy_nTestList01"), false);
  assert.equal(watchList.isMix, false);
  assert.equal(watchList.playlistSupported, true);

  const playlist = utils.parsePageContext(
    "https://www.youtube.com/playlist?list=PLonlylist999"
  );
  assert.equal(playlist.kind, "playlist");
  assert.equal(playlist.isPlaylistPage, true);
  assert.equal(playlist.videoId, null);

  assert.equal(utils.parsePageContext("https://www.youtube.com/"), null);
  assert.equal(utils.parsePageContext("https://evil.example/watch?v=dQw4w9WgXcQ"), null);
  assert.equal(utils.parsePageContext("javascript:alert(1)"), null);
});

test("url-utils formats bytes, duration, speed, and ETA", () => {
  assert.equal(utils.formatBytes(1024 * 1024 * 5, true), "~5.0 MB");
  assert.equal(utils.formatBytes(1500, false), "1.5 KB");
  assert.equal(utils.formatDuration(125), "2:05");
  assert.equal(utils.formatDuration(3661), "1:01:01");
  assert.equal(utils.formatSpeed(2 * 1024 * 1024), "2.0 MB/s");
  assert.equal(utils.formatEta(42), "42s left");
});

test("content.js avoids duplicate buttons across SPA navigation and re-renders", () => {
  const listeners = new Map();
  let intervalCount = 0;

  class MockNode {
    constructor(tagName) {
      this.tagName = String(tagName || "div").toUpperCase();
      this.id = "";
      this.className = "";
      this.textContent = "";
      this.children = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.style = {};
      this.nodeType = 1;
      this.classList = {
        _set: new Set(),
        add: (...cls) => cls.forEach((c) => this.classList._set.add(c)),
        remove: (...cls) => cls.forEach((c) => this.classList._set.delete(c)),
        toggle: (c, force) => {
          if (force === undefined) {
            if (this.classList._set.has(c)) this.classList._set.delete(c);
            else this.classList._set.add(c);
          } else if (force) this.classList._set.add(c);
          else this.classList._set.delete(c);
        },
        contains: (c) => this.classList._set.has(c)
      };
    }
    get parentElement() {
      return this.parentNode;
    }
    get firstChild() {
      return this.children[0] || null;
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const idx = this.children.indexOf(ref);
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.unshift(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === "id") this.id = String(v);
    }
    getAttribute(k) {
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    hasAttribute(k) {
      return this.attrs.has(k);
    }
    addEventListener() {}
    contains(other) {
      if (other === this) return true;
      return this.children.some((c) => c.contains && c.contains(other));
    }
    getBoundingClientRect() {
      return { left: 100, bottom: 200, top: 164, width: 110, height: 36 };
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    querySelectorAll(sel) {
      const parts = sel.split(",").map((s) => s.trim());
      const out = [];
      const walk = (node) => {
        for (const p of parts) {
          if (
            (p === "#ytdl-local-btn-root" && node.id === "ytdl-local-btn-root") ||
            (p === "[data-ytdl-injected='true']" && node.attrs.get("data-ytdl-injected") === "true") ||
            (p === ".ytdl-btn-label" && node.className.includes("ytdl-btn-label")) ||
            (p === "ytd-watch-metadata #actions #top-level-buttons-computed" &&
              node.id === "top-level-buttons-computed")
          ) {
            out.push(node);
            break;
          }
        }
        for (const ch of node.children) walk(ch);
      };
      walk(this);
      return out;
    }
  }

  const body = new MockNode("body");
  const actionBar = new MockNode("div");
  actionBar.id = "top-level-buttons-computed";
  body.appendChild(actionBar);

  const htmlEl = new MockNode("html");
  htmlEl.setAttribute("dark", "");

  const mockLocation = {
    href: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    hostname: "www.youtube.com"
  };

  const mockDocument = {
    body,
    documentElement: htmlEl,
    createElement: (tag) => new MockNode(tag),
    createElementNS: (_ns, tag) => new MockNode(tag),
    getElementById: (id) => {
      const walk = (n) => {
        if (n.id === id) return n;
        for (const c of n.children) {
          const hit = walk(c);
          if (hit) return hit;
        }
        return null;
      };
      return walk(body);
    },
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener: () => {}
  };

  const mockHistory = {
    pushState(_state, _title, url) {
      mockLocation.href = new URL(url, mockLocation.href).href;
    },
    replaceState(_state, _title, url) {
      mockLocation.href = new URL(url, mockLocation.href).href;
    }
  };

  const mockWindow = {
    innerWidth: 1280,
    innerHeight: 720,
    addEventListener: (name, fn) => {
      const list = listeners.get(name) || [];
      list.push(fn);
      listeners.set(name, list);
    },
    dispatchEvent: (evt) => {
      const list = listeners.get(evt.type) || [];
      for (const fn of list) fn(evt);
    }
  };

  const context = {
    globalThis: null,
    window: mockWindow,
    document: mockDocument,
    location: mockLocation,
    history: mockHistory,
    Event: class Event {
      constructor(type) {
        this.type = type;
      }
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    chrome: {
      runtime: {
        lastError: null,
        sendMessage: (_msg, cb) => cb({ ok: true, data: {} })
      }
    },
    YTDLUrlUtils: utils,
    setTimeout: (fn, ms) => {
      if (ms === 0 && typeof fn === "function") fn();
      return 1;
    },
    clearTimeout: () => {},
    setInterval: () => ++intervalCount,
    clearInterval: () => {},
    console
  };
  context.globalThis = context;

  const contentCode = fs.readFileSync(path.join(__dirname, "..", "content.js"), "utf8");
  vm.runInNewContext(contentCode, context);

  // Initial watch page injects exactly 1 button.
  assert.equal(body.querySelectorAll("#ytdl-local-btn-root").length, 1);

  // Re-running script is a no-op (no duplicate button, no double history hook).
  vm.runInNewContext(contentCode, context);
  assert.equal(body.querySelectorAll("#ytdl-local-btn-root").length, 1);

  // Navigating to another watch video via pushState keeps exactly 1 button.
  mockHistory.pushState({}, "", "/watch?v=9bZkp7q19f0");
  assert.equal(body.querySelectorAll("#ytdl-local-btn-root").length, 1);

  // Firing yt-navigate-finish repeatedly keeps exactly 1 button.
  mockWindow.dispatchEvent({ type: "yt-navigate-finish" });
  mockWindow.dispatchEvent({ type: "yt-navigate-finish" });
  assert.equal(body.querySelectorAll("#ytdl-local-btn-root").length, 1);

  // Navigating to YouTube home removes the injected button cleanly.
  mockHistory.pushState({}, "", "/");
  assert.equal(body.querySelectorAll("#ytdl-local-btn-root").length, 0);

  // Navigating to playlist view re-injects exactly 1 button with playlist label.
  mockHistory.pushState({}, "", "/playlist?list=PLtest12345678");
  const buttons = body.querySelectorAll("#ytdl-local-btn-root");
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].querySelector(".ytdl-btn-label").textContent, "Download Playlist");
});

test("content.js keeps popover alive across DOM syncs, replaceState timestamp updates, and rejected POST /download", async () => {
  const listeners = new Map();
  let lastMessage = null;
  let sendDownloadHandler = (_msg, cb) =>
    cb({
      ok: false,
      status: 503,
      code: "FFMPEG_MISSING",
      error: "ffmpeg missing test message"
    });

  class MockNode {
    constructor(tagName) {
      this.tagName = String(tagName || "div").toUpperCase();
      this.id = "";
      this.className = "";
      this.textContent = "";
      this.children = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.style = {};
      this.nodeType = 1;
      this.isConnected = true;
      this._listeners = new Map();
      this.classList = {
        _set: new Set(),
        add: (...cls) => cls.forEach((c) => this.classList._set.add(c)),
        remove: (...cls) => cls.forEach((c) => this.classList._set.delete(c)),
        toggle: (c, force) => {
          if (force === undefined) {
            if (this.classList._set.has(c)) this.classList._set.delete(c);
            else this.classList._set.add(c);
          } else if (force) this.classList._set.add(c);
          else this.classList._set.delete(c);
        },
        contains: (c) => this.classList._set.has(c)
      };
    }
    get parentElement() {
      return this.parentNode;
    }
    get firstChild() {
      return this.children[0] || null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? this.parentNode.children[idx + 1] || null : null;
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const idx = this.children.indexOf(ref);
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === "id") this.id = String(v);
    }
    getAttribute(k) {
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    hasAttribute(k) {
      return this.attrs.has(k);
    }
    addEventListener(name, fn) {
      const arr = this._listeners.get(name) || [];
      arr.push(fn);
      this._listeners.set(name, arr);
    }
    async click() {
      const evt = {
        target: this,
        preventDefault() {},
        stopPropagation() {}
      };
      const arr = this._listeners.get("click") || [];
      for (const fn of arr) {
        await fn(evt);
      }
    }
    contains(other) {
      if (other === this) return true;
      return this.children.some((c) => c.contains && c.contains(other));
    }
    getBoundingClientRect() {
      return { left: 100, bottom: 200, top: 164, width: 110, height: 36 };
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    querySelectorAll(sel) {
      const parts = sel.split(",").map((s) => s.trim());
      const out = [];
      const matchesOne = (node, p) => {
        if (p === "#ytdl-local-btn-root") return node.id === "ytdl-local-btn-root";
        if (p === "#ytdl-local-popover") return node.id === "ytdl-local-popover";
        if (p === "#ytdl-pop-banner") return node.id === "ytdl-pop-banner";
        if (p === "[data-ytdl-role='button-root']") return node.attrs.get("data-ytdl-role") === "button-root";
        if (p === "[data-ytdl-injected='true']") return node.attrs.get("data-ytdl-injected") === "true";
        if (p.startsWith(".")) return node.className.split(/\s+/).includes(p.slice(1));
        if (p === "ytd-watch-metadata #actions #top-level-buttons-computed") {
          return node.id === "top-level-buttons-computed";
        }
        return false;
      };
      const walk = (node) => {
        for (const p of parts) {
          if (matchesOne(node, p)) {
            out.push(node);
            break;
          }
        }
        for (const ch of node.children) walk(ch);
      };
      walk(this);
      return out;
    }
  }

  const body = new MockNode("body");
  const actionBar = new MockNode("div");
  actionBar.id = "top-level-buttons-computed";
  body.appendChild(actionBar);

  const htmlEl = new MockNode("html");
  htmlEl.setAttribute("dark", "");
  const mockLocation = {
    href: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    hostname: "www.youtube.com"
  };

  const mockDocument = {
    body,
    documentElement: htmlEl,
    createElement: (tag) => new MockNode(tag),
    createElementNS: (_ns, tag) => new MockNode(tag),
    getElementById: (id) => {
      const walk = (n) => {
        if (n.id === id) return n;
        for (const c of n.children) {
          const hit = walk(c);
          if (hit) return hit;
        }
        return null;
      };
      return walk(body);
    },
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener: () => {}
  };

  const mockHistory = {
    pushState(_s, _t, url) {
      mockLocation.href = new URL(url, mockLocation.href).href;
    },
    replaceState(_s, _t, url) {
      mockLocation.href = new URL(url, mockLocation.href).href;
    }
  };

  const mockWindow = {
    innerWidth: 1280,
    innerHeight: 720,
    addEventListener: (name, fn) => {
      const list = listeners.get(name) || [];
      list.push(fn);
      listeners.set(name, list);
    },
    dispatchEvent: (evt) => {
      const list = listeners.get(evt.type) || [];
      for (const fn of list) fn(evt);
    }
  };

  const quietConsole = { info() {}, error() {}, warn() {}, log() {} };
  const context = {
    globalThis: null,
    window: mockWindow,
    document: mockDocument,
    location: mockLocation,
    history: mockHistory,
    Event: class Event {
      constructor(type) {
        this.type = type;
      }
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    chrome: {
      runtime: {
        lastError: null,
        sendMessage: (msg, cb) => {
          lastMessage = msg;
          if (msg.type === "PROBE_URL") {
            cb({
              ok: true,
              data: {
                normalized_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                kind: "video",
                is_music: false,
                title: "Test Video",
                duration_seconds: 120,
                has_playlist: false,
                video_options: [
                  {
                    id: "video-1080p",
                    mode: "video",
                    label: "1080p MP4",
                    container: "mp4",
                    requires_ffmpeg: true,
                    estimated_size_bytes: 1024 * 1024 * 12,
                    size_is_estimated: true
                  }
                ],
                audio_options: [],
                warnings: [],
                ffmpeg_available: false,
                yt_dlp_version: "2026.12.12"
              }
            });
            return;
          }
          if (msg.type === "START_DOWNLOAD") {
            sendDownloadHandler(msg, cb);
            return;
          }
          cb({ ok: true, data: {} });
        }
      }
    },
    YTDLUrlUtils: utils,
    setTimeout: (fn, ms) => {
      if (ms === 0 && typeof fn === "function") fn();
      return 1;
    },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    console: quietConsole
  };
  context.globalThis = context;

  const contentCode = fs.readFileSync(path.join(__dirname, "..", "content.js"), "utf8");
  vm.runInNewContext(contentCode, context);

  // Open popover
  const triggerBtn = mockDocument.querySelector(".ytdl-trigger-btn");
  await triggerBtn.click();
  await new Promise((r) => setImmediate(r));

  assert.ok(mockDocument.getElementById("ytdl-local-popover"), "popover should be mounted");

  // Regression check: firing yt-navigate-finish or replaceState(&t=42s) MUST NOT destroy the popover!
  mockHistory.replaceState({}, "", "/watch?v=dQw4w9WgXcQ&t=42s");
  mockWindow.dispatchEvent({ type: "yt-navigate-finish" });
  assert.ok(
    mockDocument.getElementById("ytdl-local-popover"),
    "popover must stay visible across DOM syncs and same-video replaceState"
  );

  // Clicking format row MUST still send START_DOWNLOAD even when probe.ffmpeg_available was false,
  // and must display the exact backend HTTP status/code/message in #ytdl-pop-banner!
  const formatRow = mockDocument.querySelector(".ytdl-format-row");
  assert.ok(formatRow, "format row should exist");
  await formatRow.click();
  await new Promise((r) => setImmediate(r));

  assert.equal(lastMessage.type, "START_DOWNLOAD");
  assert.equal(lastMessage.payload.format_id, "video-1080p");
  assert.ok(mockDocument.getElementById("ytdl-local-popover"), "popover must remain open after rejection");
  const banner = mockDocument.getElementById("ytdl-pop-banner");
  assert.ok(banner, "pinned error banner must be shown");
  const bannerText = banner.querySelector(".ytdl-alert-title").textContent + " " + banner.querySelector(".ytdl-alert-text").textContent;
  assert.match(bannerText, /503/);
  assert.match(bannerText, /FFMPEG_MISSING/);
  assert.match(bannerText, /ffmpeg missing test message/);
});

test("content.js hides playlist toggle and defaults to single-video for RD* Mix URLs", async () => {
  const listeners = new Map();
  let lastDownloadPayload = null;
  let probePayloadToReturn = null;

  class MockNode {
    constructor(tagName) {
      this.tagName = String(tagName || "div").toUpperCase();
      this.id = "";
      this.className = "";
      this.textContent = "";
      this.children = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.style = {};
      this.nodeType = 1;
      this.isConnected = true;
      this._listeners = new Map();
      this.classList = {
        _set: new Set(),
        add: (...cls) => cls.forEach((c) => this.classList._set.add(c)),
        remove: (...cls) => cls.forEach((c) => this.classList._set.delete(c)),
        toggle: (c, force) => {
          if (force === undefined) {
            if (this.classList._set.has(c)) this.classList._set.delete(c);
            else this.classList._set.add(c);
          } else if (force) this.classList._set.add(c);
          else this.classList._set.delete(c);
        },
        contains: (c) => this.classList._set.has(c)
      };
    }
    get parentElement() { return this.parentNode; }
    get firstChild() { return this.children[0] || null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? this.parentNode.children[idx + 1] || null : null;
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const idx = this.children.indexOf(ref);
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) { this.children.splice(idx, 1); child.parentNode = null; }
      return child;
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === "id") this.id = String(v); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    addEventListener(name, fn) {
      const arr = this._listeners.get(name) || [];
      arr.push(fn);
      this._listeners.set(name, arr);
    }
    async click() {
      const evt = { target: this, preventDefault() {}, stopPropagation() {} };
      for (const fn of this._listeners.get("click") || []) await fn(evt);
    }
    contains(other) { return other === this || this.children.some((c) => c.contains && c.contains(other)); }
    getBoundingClientRect() { return { left: 100, bottom: 200, top: 164, width: 110, height: 36 }; }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    querySelectorAll(sel) {
      const parts = sel.split(",").map((s) => s.trim());
      const out = [];
      const matchesOne = (node, p) => {
        if (p === "#ytdl-local-btn-root") return node.id === "ytdl-local-btn-root";
        if (p === "#ytdl-local-popover") return node.id === "ytdl-local-popover";
        if (p === "[data-ytdl-role='button-root']") return node.attrs.get("data-ytdl-role") === "button-root";
        if (p.startsWith(".")) return node.className.split(/\s+/).includes(p.slice(1));
        if (p === "ytd-watch-metadata #actions #top-level-buttons-computed") {
          return node.id === "top-level-buttons-computed";
        }
        return false;
      };
      const walk = (node) => {
        for (const p of parts) { if (matchesOne(node, p)) { out.push(node); break; } }
        for (const ch of node.children) walk(ch);
      };
      walk(this);
      return out;
    }
  }

  const body = new MockNode("body");
  const actionBar = new MockNode("div");
  actionBar.id = "top-level-buttons-computed";
  body.appendChild(actionBar);
  const htmlEl = new MockNode("html");
  htmlEl.setAttribute("dark", "");
  const mockLocation = {
    href: "https://www.youtube.com/watch?v=abcDEF12345&list=RDMMabcDEF12345",
    hostname: "www.youtube.com"
  };
  const mockDocument = {
    body,
    documentElement: htmlEl,
    createElement: (tag) => new MockNode(tag),
    createElementNS: (_ns, tag) => new MockNode(tag),
    getElementById: (id) => {
      const walk = (n) => {
        if (n.id === id) return n;
        for (const c of n.children) { const hit = walk(c); if (hit) return hit; }
        return null;
      };
      return walk(body);
    },
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener: () => {}
  };
  const mockHistory = {
    pushState(_s, _t, url) { mockLocation.href = new URL(url, mockLocation.href).href; },
    replaceState(_s, _t, url) { mockLocation.href = new URL(url, mockLocation.href).href; }
  };
  const mockWindow = {
    innerWidth: 1280,
    innerHeight: 720,
    addEventListener: (name, fn) => {
      const list = listeners.get(name) || [];
      list.push(fn);
      listeners.set(name, list);
    },
    dispatchEvent: (evt) => { for (const fn of listeners.get(evt.type) || []) fn(evt); }
  };

  const context = {
    globalThis: null,
    window: mockWindow,
    document: mockDocument,
    location: mockLocation,
    history: mockHistory,
    Event: class Event { constructor(type) { this.type = type; } },
    MutationObserver: class { observe() {} disconnect() {} },
    chrome: {
      runtime: {
        lastError: null,
        sendMessage: (msg, cb) => {
          if (msg.type === "PROBE_URL") { cb({ ok: true, data: probePayloadToReturn }); return; }
          if (msg.type === "START_DOWNLOAD") {
            lastDownloadPayload = msg.payload;
            cb({ ok: true, data: { job_id: "j1", total_items: 1 } });
            return;
          }
          cb({ ok: true, data: {} });
        }
      }
    },
    YTDLUrlUtils: utils,
    setTimeout: (fn, ms) => {
      if (ms === 0 && typeof fn === "function") fn();
      return 1;
    },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    console: { info() {}, error() {}, warn() {}, log() {} }
  };
  context.globalThis = context;

  const contentCode = fs.readFileSync(path.join(__dirname, "..", "content.js"), "utf8");
  vm.runInNewContext(contentCode, context);

  // 1) RDMM* Mix URL hides playlist toggle and downloads single video only
  probePayloadToReturn = {
    normalized_url: "https://www.youtube.com/watch?v=abcDEF12345&list=RDMMabcDEF12345",
    kind: "video_in_playlist",
    is_music: false,
    title: "Mix Track",
    has_playlist: true,
    is_mix: true,
    playlist_supported: false,
    playlist_message: "Mix playlists cannot be downloaded in bulk.",
    playlist_id: "RDMMabcDEF12345",
    video_options: [{ id: "video-720p", mode: "video", label: "720p MP4", container: "mp4", requires_ffmpeg: true }],
    audio_options: [],
    warnings: [],
    ffmpeg_available: true,
    yt_dlp_version: "2026.12.12"
  };

  await mockDocument.querySelector(".ytdl-trigger-btn").click();
  await new Promise((r) => setImmediate(r));
  assert.equal(mockDocument.querySelector(".ytdl-playlist-toggle"), null, "Mix must hide playlist toggle");
  assert.ok(mockDocument.querySelector(".ytdl-alert-info-box"), "Mix must show friendly single-track note");

  await mockDocument.querySelector(".ytdl-format-row").click();
  await new Promise((r) => setImmediate(r));
  assert.equal(lastDownloadPayload.download_playlist, false, "Mix must default to single video");

  // 2) Normal PL* playlist keeps playlist toggle visible
  mockHistory.pushState({}, "", "/watch?v=abcDEF12345&list=PLnormal12345");
  probePayloadToReturn = {
    normalized_url: "https://www.youtube.com/watch?v=abcDEF12345&list=PLnormal12345",
    kind: "video_in_playlist",
    is_music: false,
    title: "Playlist Video",
    has_playlist: true,
    is_mix: false,
    playlist_supported: true,
    playlist_id: "PLnormal12345",
    playlist_title: "My Favorites",
    playlist_item_count: 12,
    video_options: [{ id: "video-720p", mode: "video", label: "720p MP4", container: "mp4", requires_ffmpeg: true }],
    audio_options: [],
    warnings: [],
    ffmpeg_available: true,
    yt_dlp_version: "2026.12.12"
  };
  await mockDocument.querySelector(".ytdl-trigger-btn").click();
  await new Promise((r) => setImmediate(r));
  assert.ok(mockDocument.querySelector(".ytdl-playlist-toggle"), "PL* playlist must show toggle");
});

test("content.js never wraps history.replaceState, never touches player APIs, and binds global listeners only when popover is open", async () => {
  const contentCode = fs.readFileSync(path.join(__dirname, "..", "content.js"), "utf8");
  assert.doesNotMatch(contentCode, /currentTime|seekTo|\.playbackRate|wheel/);

  const addedListeners = [];
  const removedListeners = [];
  let observerCallback = null;
  let scheduledTimers = 0;

  class MockNode {
    constructor(tagName) {
      this.tagName = String(tagName || "div").toUpperCase();
      this.id = "";
      this.className = "";
      this.textContent = "";
      this.children = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.style = {};
      this.nodeType = 1;
      this._listeners = new Map();
      this.classList = {
        _set: new Set(),
        add: (...cls) => cls.forEach((c) => this.classList._set.add(c)),
        remove: (...cls) => cls.forEach((c) => this.classList._set.delete(c)),
        toggle: (c, force) => {
          if (force) this.classList._set.add(c);
          else this.classList._set.delete(c);
        },
        contains: (c) => this.classList._set.has(c)
      };
    }
    get parentElement() { return this.parentNode; }
    get firstChild() { return this.children[0] || null; }
    get nextSibling() { return null; }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const idx = this.children.indexOf(ref);
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.unshift(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) { this.children.splice(idx, 1); child.parentNode = null; }
      return child;
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === "id") this.id = String(v); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (sel === "#movie_player" && cur.id === "movie_player") return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    addEventListener(name, fn) {
      const arr = this._listeners.get(name) || [];
      arr.push(fn);
      this._listeners.set(name, arr);
    }
    async click() {
      const evt = { target: this, preventDefault() {}, stopPropagation() {} };
      for (const fn of this._listeners.get("click") || []) await fn(evt);
    }
    contains(other) { return other === this || this.children.some((c) => c.contains && c.contains(other)); }
    getBoundingClientRect() { return { left: 100, bottom: 200, top: 164, width: 110, height: 36 }; }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        if (
          (sel.includes("#ytdl-local-btn-root") && node.id === "ytdl-local-btn-root") ||
          (sel.includes(".ytdl-trigger-btn") && node.className.includes("ytdl-trigger-btn")) ||
          (sel.includes(".ytdl-pop-close") && node.className.includes("ytdl-pop-close")) ||
          (sel.includes("#top-level-buttons-computed") && node.id === "top-level-buttons-computed")
        ) {
          out.push(node);
        }
        for (const ch of node.children) walk(ch);
      };
      walk(this);
      return out;
    }
  }

  const body = new MockNode("body");
  const player = new MockNode("div");
  player.id = "movie_player";
  const scrubber = new MockNode("div");
  player.appendChild(scrubber);
  body.appendChild(player);

  const actionBar = new MockNode("div");
  actionBar.id = "top-level-buttons-computed";
  body.appendChild(actionBar);

  const htmlEl = new MockNode("html");
  htmlEl.setAttribute("dark", "");
  const mockLocation = {
    href: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    hostname: "www.youtube.com"
  };

  const originalReplaceState = function origReplace(_s, _t, url) {
    mockLocation.href = new URL(url, mockLocation.href).href;
  };
  const mockHistory = {
    pushState(_s, _t, url) { mockLocation.href = new URL(url, mockLocation.href).href; },
    replaceState: originalReplaceState
  };

  const mockDocument = {
    body,
    documentElement: htmlEl,
    createElement: (tag) => new MockNode(tag),
    createElementNS: (_ns, tag) => new MockNode(tag),
    getElementById: (id) => {
      const walk = (n) => {
        if (n.id === id) return n;
        for (const c of n.children) { const hit = walk(c); if (hit) return hit; }
        return null;
      };
      return walk(body);
    },
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener: (name, fn, capture) => addedListeners.push({ name, fn, capture }),
    removeEventListener: (name, fn, capture) => removedListeners.push({ name, fn, capture })
  };

  const mockWindow = {
    innerWidth: 1280,
    innerHeight: 720,
    addEventListener() {},
    dispatchEvent() {}
  };

  const context = {
    globalThis: null,
    window: mockWindow,
    document: mockDocument,
    location: mockLocation,
    history: mockHistory,
    Event: class Event { constructor(type) { this.type = type; } },
    MutationObserver: class {
      constructor(cb) { observerCallback = cb; }
      observe() {}
      disconnect() {}
    },
    chrome: {
      runtime: {
        lastError: null,
        sendMessage: (_msg, cb) => cb({ ok: false, status: 503, code: "OFFLINE", error: "offline" })
      }
    },
    YTDLUrlUtils: utils,
    setTimeout: () => { scheduledTimers += 1; return scheduledTimers; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    console: { info() {}, error() {}, warn() {}, log() {} }
  };
  context.globalThis = context;

  vm.runInNewContext(contentCode, context);

  // history.replaceState must stay completely untouched!
  assert.equal(mockHistory.replaceState, originalReplaceState);

  // No global click/keydown listeners while popover is closed.
  assert.equal(addedListeners.length, 0);

  // Mutations inside #movie_player must NOT schedule any sync timer.
  observerCallback([{ target: scrubber }]);
  assert.equal(scheduledTimers, 0);

  // Opening popover binds click/keydown in bubble phase (capture: false), closing unbinds them.
  await mockDocument.querySelector(".ytdl-trigger-btn").click();
  await new Promise((r) => setImmediate(r));
  assert.equal(addedListeners.length, 2);
  assert.ok(addedListeners.every((l) => l.capture === false));

  await mockDocument.querySelector(".ytdl-pop-close").click();
  assert.equal(removedListeners.length, 2);
});

test("popup.js formats partial playlist summary counts and scopes Retry Failed to errors", async () => {
  class MockEl {
    constructor(tag, id = "") {
      this.tagName = String(tag || "div").toUpperCase();
      this.id = id;
      this.className = "";
      this.textContent = "";
      this.value = "";
      this.style = {};
      this.children = [];
      this.parentNode = null;
      this.attrs = new Map();
      this._listeners = new Map();
      this.classList = {
        _set: new Set(),
        add: (...cls) => cls.forEach((c) => this.classList._set.add(c)),
        remove: (...cls) => cls.forEach((c) => this.classList._set.delete(c)),
        toggle: (c, force) => {
          if (force === undefined) {
            if (this.classList._set.has(c)) this.classList._set.delete(c);
            else this.classList._set.add(c);
          } else if (force) this.classList._set.add(c);
          else this.classList._set.delete(c);
        },
        contains: (c) => this.classList._set.has(c)
      };
    }
    get firstChild() { return this.children[0] || null; }
    appendChild(ch) { ch.parentNode = this; this.children.push(ch); return ch; }
    removeChild(ch) {
      const idx = this.children.indexOf(ch);
      if (idx >= 0) { this.children.splice(idx, 1); ch.parentNode = null; }
      return ch;
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    addEventListener(name, fn) {
      const arr = this._listeners.get(name) || [];
      arr.push(fn);
      this._listeners.set(name, arr);
    }
    allText() {
      return [this.textContent, ...this.children.map((c) => c.allText())].join(" ");
    }
  }

  const byId = new Map();
  for (const id of [
    "backend-status", "backend-meta", "runtime-warnings", "error-banner",
    "error-banner-text", "error-banner-close", "settings-toggle", "settings-panel",
    "output-dir-input", "concurrency-input", "save-settings-btn", "open-folder-btn",
    "copy-folder-btn", "clear-done-btn", "stat-active", "stat-queued", "stat-done",
    "stat-error", "overall-pct", "overall-bar", "job-list", "toast"
  ]) {
    byId.set(id, new MockEl("div", id));
  }

  const jobsSnapshot = {
    jobs: [
      {
        job_id: "pl-partial",
        title: "Roadtrip Mix",
        source_url: "https://www.youtube.com/playlist?list=PLroadtrip123",
        is_playlist: true,
        mode: "audio",
        format_id: "audio-mp3-192",
        format_label: "MP3 · 192 kbps",
        container: "mp3",
        output_dir: "C:\\Downloads\\Roadtrip",
        status: "partial",
        progress: 97.0,
        total_items: 33,
        queued_items: 0,
        active_items: 0,
        done_items: 32,
        error_items: 1,
        unavailable_items: 1,
        cancelled_items: 0,
        items: [
          {
            item_id: "i1",
            index: 12,
            title: "Removed Song",
            sanitized_name: "Removed Song",
            url: "https://www.youtube.com/watch?v=deadbeef001",
            status: "error",
            progress: 0,
            error_code: "UNAVAILABLE",
            error: "This video is unavailable or has been removed."
          }
        ]
      },
      {
        job_id: "pl-cancelled",
        title: "Cancelled Only",
        source_url: "https://www.youtube.com/playlist?list=PLcancelled99",
        is_playlist: true,
        mode: "video",
        format_id: "video-720p",
        format_label: "720p MP4",
        container: "mp4",
        output_dir: "C:\\Downloads\\Cancelled",
        status: "cancelled",
        progress: 0,
        total_items: 2,
        queued_items: 0,
        active_items: 0,
        done_items: 0,
        error_items: 0,
        unavailable_items: 0,
        cancelled_items: 2,
        items: []
      }
    ],
    summary: {
      total_jobs: 2,
      total_items: 35,
      queued_items: 0,
      active_items: 0,
      done_items: 32,
      error_items: 1,
      cancelled_items: 2,
      overall_progress: 91.4
    },
    config: { output_dir: "C:\\Downloads", max_concurrency: 2 }
  };

  const context = {
    globalThis: null,
    YTDLUrlUtils: utils,
    document: {
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => new MockEl(tag),
      querySelectorAll: () => []
    },
    window: { addEventListener() {} },
    EventSource: class { addEventListener() {} close() {} },
    chrome: {
      runtime: {
        lastError: null,
        sendMessage: (msg, cb) => {
          if (msg.type === "CHECK_HEALTH") {
            cb({ ok: true, data: { status: "ok", runtime: { ready: true, warnings: [], yt_dlp: { version: "2026.12.12" }, ffmpeg: { available: true } }, config: jobsSnapshot.config } });
          } else if (msg.type === "GET_JOBS") {
            cb({ ok: true, data: jobsSnapshot });
          } else {
            cb({ ok: true, data: {} });
          }
        }
      }
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    console: { info() {}, error() {}, warn() {}, log() {} }
  };
  context.globalThis = context;

  const popupCode = fs.readFileSync(path.join(__dirname, "..", "popup.js"), "utf8");
  vm.runInNewContext(popupCode, context);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const jobList = byId.get("job-list");
  assert.equal(jobList.children.length, 2);

  const partialCardText = jobList.children[0].allText();
  assert.match(partialCardText, /32\/33 downloaded, 1 unavailable/);
  assert.match(partialCardText, /Retry Failed/);

  const cancelledCardText = jobList.children[1].allText();
  assert.match(cancelledCardText, /0\/2 downloaded, 2 cancelled/);
  assert.doesNotMatch(cancelledCardText, /Retry Failed/);

  assert.match(byId.get("error-banner-text").textContent, /32\/33 downloaded, 1 unavailable/);
});

test("url-utils exports native host name and builds setup command", () => {
  assert.equal(utils.NATIVE_HOST_NAME, "com.ytdl.companion");
  assert.match(utils.SETUP_COMMAND, /install-windows\.ps1/);
  assert.equal(
    utils.buildSetupCommand("abcdefghijklmnopabcdefghijklmnop"),
    `${utils.SETUP_COMMAND} -ExtensionId abcdefghijklmnopabcdefghijklmnop`
  );
  assert.equal(utils.buildSetupCommand("bad id!"), utils.SETUP_COMMAND);
});

test("popup.js shows offline card with Start Helper, fallback command, and polls until online", async () => {
  class MockEl {
    constructor(tag, id = "") {
      this.tagName = String(tag || "div").toUpperCase();
      this.id = id;
      this.className = "";
      this.textContent = "";
      this.value = "";
      this.disabled = false;
      this.style = {};
      this.children = [];
      this.parentNode = null;
      this.attrs = new Map();
      this._listeners = new Map();
      this.classList = {
        _set: new Set(),
        add: (...cls) => cls.forEach((c) => this.classList._set.add(c)),
        remove: (...cls) => cls.forEach((c) => this.classList._set.delete(c)),
        toggle: (c, force) => {
          if (force === undefined) {
            if (this.classList._set.has(c)) this.classList._set.delete(c);
            else this.classList._set.add(c);
          } else if (force) this.classList._set.add(c);
          else this.classList._set.delete(c);
        },
        contains: (c) => this.classList._set.has(c)
      };
    }
    get firstChild() { return this.children[0] || null; }
    appendChild(ch) { ch.parentNode = this; this.children.push(ch); return ch; }
    removeChild(ch) {
      const idx = this.children.indexOf(ch);
      if (idx >= 0) { this.children.splice(idx, 1); ch.parentNode = null; }
      return ch;
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    addEventListener(name, fn) {
      const arr = this._listeners.get(name) || [];
      arr.push(fn);
      this._listeners.set(name, arr);
    }
    async click() {
      for (const fn of this._listeners.get("click") || []) await fn({});
    }
  }

  const byId = new Map();
  for (const id of [
    "backend-status", "backend-meta", "offline-card", "offline-status-text",
    "start-helper-btn", "recheck-health-btn", "setup-command-code", "copy-setup-cmd-btn",
    "runtime-warnings", "error-banner", "error-banner-text", "error-banner-close",
    "settings-toggle", "settings-panel", "output-dir-input", "concurrency-input",
    "save-settings-btn", "open-folder-btn", "copy-folder-btn", "clear-done-btn",
    "stat-active", "stat-queued", "stat-done", "stat-error", "overall-pct",
    "overall-bar", "job-list", "toast"
  ]) {
    const node = new MockEl("div", id);
    if (id === "offline-card") node.classList.add("hidden");
    byId.set(id, node);
  }

  let backendOnline = false;
  let startBackendCalls = 0;
  let pollCallback = null;
  let clearedIntervals = 0;

  const context = {
    globalThis: null,
    YTDLUrlUtils: utils,
    document: {
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => new MockEl(tag),
      querySelectorAll: () => []
    },
    window: { addEventListener() {} },
    navigator: { clipboard: { writeText: async () => {} } },
    EventSource: class { addEventListener() {} close() {} },
    chrome: {
      runtime: {
        id: "abcdefghijklmnopabcdefghijklmnop",
        lastError: null,
        sendMessage: (msg, cb) => {
          if (msg.type === "CHECK_HEALTH") {
            if (backendOnline) {
              cb({
                ok: true,
                data: {
                  status: "ok",
                  runtime: { ready: true, warnings: [], yt_dlp: { version: "2026.12.12" }, ffmpeg: { available: true } },
                  config: { output_dir: "C:\\Downloads", max_concurrency: 2 }
                }
              });
            } else {
              cb({ ok: false, status: 0, code: "BACKEND_OFFLINE", error: "Cannot reach backend." });
            }
            return;
          }
          if (msg.type === "START_BACKEND") {
            startBackendCalls += 1;
            cb({ ok: true, action: "start_backend", status: "starting", backend_running: false });
            return;
          }
          if (msg.type === "GET_JOBS") {
            cb({ ok: backendOnline, data: backendOnline ? { jobs: [], summary: { active_items: 0, queued_items: 0, done_items: 0, error_items: 0, overall_progress: 0 } } : null });
            return;
          }
          cb({ ok: true, data: {} });
        }
      }
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: (fn) => {
      pollCallback = fn;
      return 42;
    },
    clearInterval: () => {
      clearedIntervals += 1;
    },
    console: { info() {}, error() {}, warn() {}, log() {} }
  };
  context.globalThis = context;

  const popupCode = fs.readFileSync(path.join(__dirname, "..", "popup.js"), "utf8");
  vm.runInNewContext(popupCode, context);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(byId.get("offline-card").classList.contains("hidden"), false, "offline card should be visible");
  assert.match(byId.get("setup-command-code").textContent, /abcdefghijklmnopabcdefghijklmnop/);

  await byId.get("start-helper-btn").click();
  await new Promise((r) => setImmediate(r));
  assert.equal(startBackendCalls, 1);
  assert.equal(typeof pollCallback, "function", "should poll until backend comes online");
  assert.equal(byId.get("start-helper-btn").disabled, true);

  backendOnline = true;
  await pollCallback();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(byId.get("offline-card").classList.contains("hidden"), true, "offline card should hide once online");
  assert.equal(byId.get("backend-status").textContent, "Online");
  assert.ok(clearedIntervals >= 1, "polling interval should be cleared when online");
});

test("content.js renders offline card on BACKEND_OFFLINE and wakes backend via Start Helper", async () => {
  class MockNode {
    constructor(tagName) {
      this.tagName = String(tagName || "div").toUpperCase();
      this.id = "";
      this.className = "";
      this.textContent = "";
      this.children = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.style = {};
      this.disabled = false;
      this.nodeType = 1;
      this.isConnected = true;
      this._listeners = new Map();
      this.classList = {
        _set: new Set(),
        add: (...cls) => cls.forEach((c) => this.classList._set.add(c)),
        remove: (...cls) => cls.forEach((c) => this.classList._set.delete(c)),
        toggle: (c, force) => {
          if (force) this.classList._set.add(c);
          else this.classList._set.delete(c);
        },
        contains: (c) => this.classList._set.has(c)
      };
    }
    get parentElement() { return this.parentNode; }
    get firstChild() { return this.children[0] || null; }
    get nextSibling() { return null; }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const idx = this.children.indexOf(ref);
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.unshift(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) { this.children.splice(idx, 1); child.parentNode = null; }
      return child;
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === "id") this.id = String(v); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    addEventListener(name, fn) {
      const arr = this._listeners.get(name) || [];
      arr.push(fn);
      this._listeners.set(name, arr);
    }
    async click() {
      const evt = { target: this, preventDefault() {}, stopPropagation() {} };
      for (const fn of this._listeners.get("click") || []) await fn(evt);
    }
    contains(other) { return other === this || this.children.some((c) => c.contains && c.contains(other)); }
    getBoundingClientRect() { return { left: 100, bottom: 200, top: 164, width: 110, height: 36 }; }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    querySelectorAll(sel) {
      const parts = sel.split(",").map((s) => s.trim());
      const out = [];
      const matchesOne = (node, p) => {
        if (p === "#ytdl-local-btn-root") return node.id === "ytdl-local-btn-root";
        if (p === "#ytdl-local-popover") return node.id === "ytdl-local-popover";
        if (p === "[data-ytdl-role='button-root']") return node.attrs.get("data-ytdl-role") === "button-root";
        if (p.startsWith(".")) return node.className.split(/\s+/).includes(p.slice(1));
        if (p === "ytd-watch-metadata #actions #top-level-buttons-computed") {
          return node.id === "top-level-buttons-computed";
        }
        return false;
      };
      const walk = (node) => {
        for (const p of parts) { if (matchesOne(node, p)) { out.push(node); break; } }
        for (const ch of node.children) walk(ch);
      };
      walk(this);
      return out;
    }
  }

  const body = new MockNode("body");
  const actionBar = new MockNode("div");
  actionBar.id = "top-level-buttons-computed";
  body.appendChild(actionBar);
  const htmlEl = new MockNode("html");
  htmlEl.setAttribute("dark", "");

  let online = false;
  let startBackendCalls = 0;
  let probeCalls = 0;

  const context = {
    globalThis: null,
    window: { innerWidth: 1280, innerHeight: 720, addEventListener() {}, dispatchEvent() {} },
    document: {
      body,
      documentElement: htmlEl,
      createElement: (tag) => new MockNode(tag),
      createElementNS: (_ns, tag) => new MockNode(tag),
      getElementById: (id) => {
        const walk = (n) => {
          if (n.id === id) return n;
          for (const c of n.children) { const hit = walk(c); if (hit) return hit; }
          return null;
        };
        return walk(body);
      },
      querySelector: (sel) => body.querySelector(sel),
      querySelectorAll: (sel) => body.querySelectorAll(sel),
      addEventListener() {},
      removeEventListener() {}
    },
    location: { href: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", hostname: "www.youtube.com" },
    history: { pushState() {}, replaceState() {} },
    navigator: { clipboard: { writeText: async () => {} } },
    Event: class Event { constructor(type) { this.type = type; } },
    MutationObserver: class { observe() {} disconnect() {} },
    chrome: {
      runtime: {
        id: "abcdefghijklmnopabcdefghijklmnop",
        lastError: null,
        sendMessage: (msg, cb) => {
          if (msg.type === "PROBE_URL") {
            probeCalls += 1;
            if (!online) {
              cb({ ok: false, status: 0, code: "BACKEND_OFFLINE", error: "offline" });
            } else {
              cb({
                ok: true,
                data: {
                  normalized_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                  kind: "video",
                  is_music: false,
                  title: "Recovered Video",
                  has_playlist: false,
                  video_options: [{ id: "video-720p", mode: "video", label: "720p MP4", container: "mp4", requires_ffmpeg: true }],
                  audio_options: [],
                  warnings: [],
                  ffmpeg_available: true,
                  yt_dlp_version: "2026.12.12"
                }
              });
            }
            return;
          }
          if (msg.type === "START_BACKEND") {
            startBackendCalls += 1;
            online = true;
            cb({ ok: true, action: "start_backend", status: "started", backend_running: true });
            return;
          }
          cb({ ok: true, data: {} });
        }
      }
    },
    YTDLUrlUtils: utils,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    console: { info() {}, error() {}, warn() {}, log() {} }
  };
  context.globalThis = context;

  const contentCode = fs.readFileSync(path.join(__dirname, "..", "content.js"), "utf8");
  vm.runInNewContext(contentCode, context);

  await body.querySelector(".ytdl-trigger-btn").click();
  await new Promise((r) => setImmediate(r));
  assert.ok(body.querySelector(".ytdl-offline-card"), "offline card should render");
  assert.ok(body.querySelector(".ytdl-start-helper-btn"), "Start Helper button should render");
  assert.match(body.querySelector(".ytdl-cmd-code").textContent, /abcdefghijklmnopabcdefghijklmnop/);

  await body.querySelector(".ytdl-start-helper-btn").click();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(startBackendCalls, 1);
  assert.equal(probeCalls, 2, "should automatically re-probe after backend wakes up");
  assert.ok(body.querySelector(".ytdl-format-row"), "format list should render after recovery");
});

test("popup.js renders runtime chips, filter counts, Show Done shortcut, and failed status label", async () => {
  class MockEl {
    constructor(tag, id = "") {
      this.tagName = String(tag || "div").toUpperCase();
      this.id = id;
      this.className = "";
      this.textContent = "";
      this.value = "";
      this.style = {};
      this.children = [];
      this.parentNode = null;
      this.attrs = new Map();
      this._listeners = new Map();
      this.classList = {
        _set: new Set(),
        add: (...cls) => cls.forEach((c) => this.classList._set.add(c)),
        remove: (...cls) => cls.forEach((c) => this.classList._set.delete(c)),
        toggle: (c, force) => {
          if (force === undefined) {
            if (this.classList._set.has(c)) this.classList._set.delete(c);
            else this.classList._set.add(c);
          } else if (force) this.classList._set.add(c);
          else this.classList._set.delete(c);
        },
        contains: (c) => this.classList._set.has(c)
      };
    }
    get firstChild() { return this.children[0] || null; }
    appendChild(ch) { ch.parentNode = this; this.children.push(ch); return ch; }
    removeChild(ch) {
      const idx = this.children.indexOf(ch);
      if (idx >= 0) { this.children.splice(idx, 1); ch.parentNode = null; }
      return ch;
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    addEventListener(name, fn) {
      const arr = this._listeners.get(name) || [];
      arr.push(fn);
      this._listeners.set(name, arr);
    }
    async click() {
      for (const fn of this._listeners.get("click") || []) await fn({});
    }
    allText() {
      return [this.textContent, ...this.children.map((c) => c.allText())].join(" ");
    }
    findByClass(cls) {
      const hits = [];
      const walk = (n) => {
        if ((n.className || "").split(/\s+/).includes(cls)) hits.push(n);
        for (const c of n.children) walk(c);
      };
      walk(this);
      return hits;
    }
  }

  const byId = new Map();
  for (const id of [
    "backend-status", "backend-meta", "runtime-chips", "offline-card",
    "offline-status-text", "start-helper-btn", "recheck-health-btn",
    "setup-command-code", "copy-setup-cmd-btn", "runtime-warnings",
    "error-banner", "error-banner-text", "error-banner-close",
    "settings-toggle", "settings-panel", "output-dir-input",
    "concurrency-input", "save-settings-btn", "open-folder-btn",
    "copy-folder-btn", "clear-done-btn", "stat-active", "stat-queued",
    "stat-done", "stat-error", "overall-pct", "overall-bar", "job-list", "toast"
  ]) {
    byId.set(id, new MockEl("div", id));
  }

  const filterTabs = ["all", "active", "done", "error"].map((filter) => {
    const t = new MockEl("button");
    t.setAttribute("data-filter", filter);
    if (filter === "all") t.classList.add("active");
    return t;
  });

  const snapshot = {
    jobs: [
      {
        job_id: "done-1",
        title: "Finished Track",
        is_playlist: false,
        format_label: "MP3 · 320 kbps",
        output_dir: "C:\\Downloads",
        status: "done",
        progress: 100,
        total_items: 1,
        done_items: 1,
        error_items: 0,
        cancelled_items: 0,
        items: [{ item_id: "i1", index: 1, title: "Finished Track", status: "done", progress: 100 }]
      }
    ],
    summary: { active_items: 0, queued_items: 0, done_items: 1, error_items: 0, overall_progress: 100 },
    config: { output_dir: "C:\\Downloads", max_concurrency: 2 }
  };

  const context = {
    globalThis: null,
    YTDLUrlUtils: utils,
    document: {
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => new MockEl(tag),
      querySelectorAll: (sel) => (sel === ".filter-tab" ? filterTabs : [])
    },
    window: { addEventListener() {} },
    EventSource: class { addEventListener() {} close() {} },
    chrome: {
      runtime: {
        lastError: null,
        sendMessage: (msg, cb) => {
          if (msg.type === "CHECK_HEALTH") {
            cb({
              ok: true,
              data: {
                status: "ok",
                runtime: { ready: true, warnings: [], yt_dlp: { version: "2026.12.12", available: true }, ffmpeg: { available: true } },
                config: snapshot.config
              }
            });
          } else if (msg.type === "GET_JOBS") {
            cb({ ok: true, data: snapshot });
          } else {
            cb({ ok: true, data: {} });
          }
        }
      }
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    console: { info() {}, error() {}, warn() {}, log() {} }
  };
  context.globalThis = context;

  const popupCode = fs.readFileSync(path.join(__dirname, "..", "popup.js"), "utf8");
  vm.runInNewContext(popupCode, context);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.match(byId.get("runtime-chips").allText(), /ffmpeg ready/);
  assert.equal(filterTabs[0].textContent, "All (1)");
  assert.equal(filterTabs[2].textContent, "Done (1)");
  assert.match(byId.get("job-list").allText(), /Open Folder/);

  // Switch to Failed tab with zero failures -> empty state offers "Show Done" shortcut
  await filterTabs[3].click();
  const shortcutBtns = byId.get("job-list").findByClass("empty-shortcut-btn");
  assert.equal(shortcutBtns.length, 1);
  assert.equal(shortcutBtns[0].textContent, "Show Done");

  await shortcutBtns[0].click();
  assert.equal(filterTabs[2].classList.contains("active"), true);
  assert.equal(filterTabs[2].getAttribute("aria-selected"), "true");
  assert.match(byId.get("job-list").allText(), /Finished Track/);
});

test("content.js renders format badges, bitrate tags, sticky footer pills, and accessible tabs", async () => {
  class MockNode {
    constructor(tagName) {
      this.tagName = String(tagName || "div").toUpperCase();
      this.id = "";
      this.className = "";
      this.textContent = "";
      this.children = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.style = {};
      this.disabled = false;
      this.nodeType = 1;
      this.isConnected = true;
      this._listeners = new Map();
      this.classList = {
        _set: new Set(),
        add: (...cls) => cls.forEach((c) => this.classList._set.add(c)),
        remove: (...cls) => cls.forEach((c) => this.classList._set.delete(c)),
        toggle: (c, force) => {
          if (force) this.classList._set.add(c);
          else this.classList._set.delete(c);
        },
        contains: (c) => this.classList._set.has(c)
      };
    }
    get parentElement() { return this.parentNode; }
    get firstChild() { return this.children[0] || null; }
    get nextSibling() { return null; }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const idx = this.children.indexOf(ref);
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.unshift(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) { this.children.splice(idx, 1); child.parentNode = null; }
      return child;
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === "id") this.id = String(v); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    addEventListener(name, fn) {
      const arr = this._listeners.get(name) || [];
      arr.push(fn);
      this._listeners.set(name, arr);
    }
    async click() {
      const evt = { target: this, preventDefault() {}, stopPropagation() {} };
      for (const fn of this._listeners.get("click") || []) await fn(evt);
    }
    contains(other) { return other === this || this.children.some((c) => c.contains && c.contains(other)); }
    getBoundingClientRect() { return { left: 100, bottom: 200, top: 164, width: 110, height: 36 }; }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        if (
          (sel === "#ytdl-local-btn-root" && node.id === "ytdl-local-btn-root") ||
          (sel === "#ytdl-local-popover" && node.id === "ytdl-local-popover") ||
          (sel.startsWith(".") && (node.className || "").split(/\s+/).includes(sel.slice(1))) ||
          (sel === "ytmusic-player-bar .right-controls-buttons" && node.id === "music-right-controls")
        ) {
          out.push(node);
        }
        for (const ch of node.children) walk(ch);
      };
      walk(this);
      return out;
    }
    allText() {
      return [this.textContent, ...this.children.map((c) => c.allText())].join(" ");
    }
  }

  const body = new MockNode("body");
  const musicBar = new MockNode("div");
  musicBar.id = "music-right-controls";
  body.appendChild(musicBar);

  const htmlEl = new MockNode("html");
  htmlEl.setAttribute("dark", "");

  const context = {
    globalThis: null,
    window: { innerWidth: 1280, innerHeight: 720, addEventListener() {}, dispatchEvent() {} },
    document: {
      body,
      documentElement: htmlEl,
      createElement: (tag) => new MockNode(tag),
      createElementNS: (_ns, tag) => new MockNode(tag),
      getElementById: (id) => {
        const walk = (n) => {
          if (n.id === id) return n;
          for (const c of n.children) { const hit = walk(c); if (hit) return hit; }
          return null;
        };
        return walk(body);
      },
      querySelector: (sel) => body.querySelector(sel),
      querySelectorAll: (sel) => body.querySelectorAll(sel),
      addEventListener() {},
      removeEventListener() {}
    },
    location: { href: "https://music.youtube.com/watch?v=abcDEF12345", hostname: "music.youtube.com" },
    history: { pushState() {}, replaceState() {} },
    Event: class Event { constructor(type) { this.type = type; } },
    MutationObserver: class { observe() {} disconnect() {} },
    chrome: {
      runtime: {
        lastError: null,
        sendMessage: (msg, cb) => {
          if (msg.type === "PROBE_URL") {
            cb({
              ok: true,
              data: {
                normalized_url: "https://music.youtube.com/watch?v=abcDEF12345",
                kind: "video",
                is_music: true,
                title: "Night Drive",
                has_playlist: false,
                video_options: [],
                audio_options: [
                  {
                    id: "audio-mp3-320",
                    mode: "audio",
                    label: "MP3 · High",
                    container: "mp3",
                    audio_bitrate_kbps: 320,
                    codec_hint: "mp3",
                    requires_ffmpeg: true,
                    estimated_size_bytes: 8 * 1024 * 1024,
                    size_is_estimated: true
                  }
                ],
                warnings: [],
                ffmpeg_available: true,
                yt_dlp_version: "2026.12.12"
              }
            });
            return;
          }
          cb({ ok: true, data: {} });
        }
      }
    },
    YTDLUrlUtils: utils,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    console: { info() {}, error() {}, warn() {}, log() {} }
  };
  context.globalThis = context;

  const contentCode = fs.readFileSync(path.join(__dirname, "..", "content.js"), "utf8");
  vm.runInNewContext(contentCode, context);

  assert.equal(body.querySelector("#ytdl-local-btn-root").classList.contains("ytdl-music"), true);

  await body.querySelector(".ytdl-trigger-btn").click();
  await new Promise((r) => setImmediate(r));

  const tabs = body.querySelector(".ytdl-tabs");
  assert.equal(tabs.getAttribute("role"), "tablist");
  const fmtBadge = body.querySelector(".ytdl-fmt-badge");
  assert.equal(fmtBadge.textContent, "MP3");
  assert.match(body.querySelector(".ytdl-format-meta").allText(), /320 kbps/);
  assert.match(body.querySelector(".ytdl-format-meta").allText(), /ffmpeg ready/);
  assert.match(body.querySelector(".ytdl-pop-footer").allText(), /Online/);
  assert.match(body.querySelector(".ytdl-pop-footer").allText(), /ffmpeg ready/);
});

test("popup.js settings drawer handles theme/audio prefs, concurrency slider sync, unsaved badge, and helper ping", async () => {
  class MockEl {
    constructor(tag, id = "") {
      this.tagName = String(tag || "div").toUpperCase();
      this.id = id;
      this.className = "";
      this.textContent = "";
      this.value = "";
      this.disabled = false;
      this.style = {};
      this.children = [];
      this.parentNode = null;
      this.attrs = new Map();
      this._listeners = new Map();
      this.classList = {
        _set: new Set(),
        add: (...cls) => cls.forEach((c) => this.classList._set.add(c)),
        remove: (...cls) => cls.forEach((c) => this.classList._set.delete(c)),
        toggle: (c, force) => {
          if (force === undefined) {
            if (this.classList._set.has(c)) this.classList._set.delete(c);
            else this.classList._set.add(c);
          } else if (force) this.classList._set.add(c);
          else this.classList._set.delete(c);
        },
        contains: (c) => this.classList._set.has(c)
      };
    }
    get firstChild() { return this.children[0] || null; }
    appendChild(ch) { ch.parentNode = this; this.children.push(ch); return ch; }
    removeChild(ch) {
      const idx = this.children.indexOf(ch);
      if (idx >= 0) { this.children.splice(idx, 1); ch.parentNode = null; }
      return ch;
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    addEventListener(name, fn) {
      const arr = this._listeners.get(name) || [];
      arr.push(fn);
      this._listeners.set(name, arr);
    }
    async emit(name) {
      for (const fn of this._listeners.get(name) || []) await fn({});
    }
    async click() { return this.emit("click"); }
  }

  const ids = [
    "backend-status", "backend-meta", "runtime-chips", "offline-card",
    "offline-status-text", "start-helper-btn", "recheck-health-btn",
    "setup-command-code", "copy-setup-cmd-btn", "runtime-warnings",
    "error-banner", "error-banner-text", "error-banner-close",
    "settings-toggle", "settings-backdrop", "settings-panel", "settings-close",
    "settings-cancel-btn", "unsaved-indicator", "output-dir-input",
    "settings-copy-path-btn", "settings-reset-dir-btn", "concurrency-slider",
    "concurrency-input", "concurrency-hint", "native-helper-status",
    "native-helper-note", "check-native-helper-btn", "save-settings-btn",
    "open-folder-btn", "copy-folder-btn", "clear-done-btn", "stat-active",
    "stat-queued", "stat-done", "stat-error", "overall-pct", "overall-bar",
    "job-list", "toast"
  ];
  const byId = new Map();
  for (const id of ids) {
    const node = new MockEl("div", id);
    if (["settings-panel", "settings-backdrop", "unsaved-indicator", "offline-card"].includes(id)) {
      node.classList.add("hidden");
    }
    byId.set(id, node);
  }

  const themeBtns = ["dark", "light"].map((mode) => {
    const b = new MockEl("button");
    b.setAttribute("data-theme-mode", mode);
    return b;
  });
  const audioBtns = ["mp3", "wav"].map((pref) => {
    const b = new MockEl("button");
    b.setAttribute("data-audio-pref", pref);
    return b;
  });
  const videoBtns = ["mp4", "mkv", "webm", "mov"].map((pref) => {
    const b = new MockEl("button");
    b.setAttribute("data-video-pref", pref);
    return b;
  });

  const htmlRoot = new MockEl("html");
  const store = {};
  let lastConfigPayload = null;
  let pingCalls = 0;

  const context = {
    globalThis: null,
    YTDLUrlUtils: utils,
    document: {
      documentElement: htmlRoot,
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => new MockEl(tag),
      querySelectorAll: (sel) => {
        if (sel === "[data-theme-mode]") return themeBtns;
        if (sel === "[data-audio-pref]") return audioBtns;
        if (sel === "[data-video-pref]") return videoBtns;
        return [];
      }
    },
    window: { addEventListener() {} },
    navigator: { clipboard: { writeText: async () => {} } },
    EventSource: class { addEventListener() {} close() {} },
    chrome: {
      storage: {
        local: {
          get: (_keys, cb) => cb({ ...store }),
          set: (vals, cb) => { Object.assign(store, vals); if (cb) cb(); }
        }
      },
      runtime: {
        lastError: null,
        sendMessage: (msg, cb) => {
          if (msg.type === "CHECK_HEALTH") {
            cb({
              ok: true,
              data: {
                status: "ok",
                runtime: { ready: true, warnings: [], yt_dlp: { version: "2026.12.12", available: true }, ffmpeg: { available: true } },
                config: { output_dir: "C:\\Downloads\\YT", max_concurrency: 2, max_concurrency_limit: 6 }
              }
            });
          } else if (msg.type === "GET_JOBS") {
            cb({ ok: true, data: { jobs: [], summary: { active_items: 0, queued_items: 0, done_items: 0, error_items: 0, overall_progress: 0 } } });
          } else if (msg.type === "UPDATE_CONFIG") {
            lastConfigPayload = msg.payload;
            cb({ ok: true, data: { output_dir: msg.payload.output_dir, max_concurrency: msg.payload.max_concurrency, max_concurrency_limit: 6 } });
          } else if (msg.type === "PING_NATIVE_HOST") {
            pingCalls += 1;
            cb({ ok: true, action: "ping", backend_running: true });
          } else {
            cb({ ok: true, data: {} });
          }
        }
      }
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    console: { info() {}, error() {}, warn() {}, log() {} }
  };
  context.globalThis = context;

  const popupCode = fs.readFileSync(path.join(__dirname, "..", "popup.js"), "utf8");
  vm.runInNewContext(popupCode, context);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(htmlRoot.getAttribute("data-theme"), "dark");
  assert.equal(byId.get("unsaved-indicator").classList.contains("hidden"), true);

  // Open slide-over drawer
  await byId.get("settings-toggle").click();
  assert.equal(byId.get("settings-panel").classList.contains("hidden"), false);
  assert.equal(byId.get("settings-backdrop").classList.contains("hidden"), false);

  // Switch theme to Light, choose WAV/MKV, and set the slider to 8 (clamped to backend limit 6)
  await themeBtns[1].click();
  await audioBtns[0].click();
  await audioBtns[1].click();
  await videoBtns[1].click();
  byId.get("concurrency-slider").value = "8";
  await byId.get("concurrency-slider").emit("input");

  assert.equal(htmlRoot.getAttribute("data-theme"), "light");
  assert.equal(byId.get("concurrency-input").value, "6");
  assert.equal(byId.get("unsaved-indicator").classList.contains("hidden"), false, "unsaved badge must show");

  // Ping Native Helper
  await byId.get("check-native-helper-btn").click();
  await new Promise((r) => setImmediate(r));
  assert.equal(pingCalls, 1);
  assert.equal(byId.get("native-helper-status").textContent, "Online");

  // Save settings -> persists to chrome.storage.local + posts clamped config + closes drawer + toast
  await byId.get("save-settings-btn").click();
  await new Promise((r) => setImmediate(r));
  assert.equal(store.ytdl_theme_mode, "light");
  assert.equal(store.ytdl_audio_pref, "wav");
  assert.equal(store.ytdl_video_pref, "mkv");
  assert.equal(lastConfigPayload.max_concurrency, 6);
  assert.equal(byId.get("unsaved-indicator").classList.contains("hidden"), true);
  assert.equal(byId.get("settings-panel").classList.contains("hidden"), true);
  assert.equal(byId.get("toast").textContent, "Settings saved.");
});

test("extension JS files contain zero unsafe DOM/eval sinks", () => {
  const files = [
    "shared/url-utils.js",
    "background.js",
    "content.js",
    "popup.js"
  ];
  const forbidden = /\b(innerHTML|outerHTML|document\.write)\b|\beval\s*\(/;
  for (const rel of files) {
    const full = path.join(__dirname, "..", rel);
    const src = fs.readFileSync(full, "utf8");
    assert.doesNotMatch(src, forbidden, `${rel} must not use unsafe DOM/eval sinks`);
  }
});
