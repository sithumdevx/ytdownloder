(function (root) {
  "use strict";

  const BACKEND_BASE_URL = "http://127.0.0.1:8765";
  const NATIVE_HOST_NAME = "com.ytdl.companion";
  const SETUP_COMMAND = "powershell -ExecutionPolicy Bypass -File .\\installer\\install-windows.ps1";

  function buildSetupCommand(extensionId) {
    const cleanId = typeof extensionId === "string" ? extensionId.trim() : "";
    if (cleanId && /^[a-zA-Z0-9-]{8,64}$/.test(cleanId)) {
      return `${SETUP_COMMAND} -ExtensionId ${cleanId}`;
    }
    return SETUP_COMMAND;
  }

  const ALLOWED_HOSTS = new Set([
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
    "www.youtu.be",
    "youtube-nocookie.com",
    "www.youtube-nocookie.com",
    "tiktok.com",
    "www.tiktok.com",
    "m.tiktok.com",
    "facebook.com",
    "www.facebook.com",
    "m.facebook.com",
    "fb.watch",
    "instagram.com",
    "www.instagram.com",
    "x.com",
    "www.x.com",
    "twitter.com",
    "www.twitter.com",
    "mobile.twitter.com"
  ]);

  const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
  const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{2,128}$/;
  const MIX_PLAYLIST_ID_RE = /^RD[A-Za-z0-9_-]*$/i;

  function isMixPlaylistId(playlistId) {
    return typeof playlistId === "string" && MIX_PLAYLIST_ID_RE.test(playlistId.trim());
  }

  function parsePageContext(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl.trim()) {
      return null;
    }
    let parsed;
    try {
      parsed = new URL(rawUrl.trim());
    } catch (_) {
      return null;
    }

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }

    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    if (!ALLOWED_HOSTS.has(host)) {
      return null;
    }

    if (![
      "youtube.com",
      "www.youtube.com",
      "m.youtube.com",
      "music.youtube.com",
      "youtu.be",
      "www.youtu.be",
      "youtube-nocookie.com",
      "www.youtube-nocookie.com"
    ].includes(host)) {
      const platform =
        host.includes("tiktok") ? "tiktok" :
        host.includes("facebook") || host === "fb.watch" ? "facebook" :
        host.includes("instagram") ? "instagram" : "x";
      return {
        host,
        isMusic: false,
        platform,
        kind: "video",
        videoId: null,
        playlistId: null,
        hasPlaylist: false,
        isMix: false,
        playlistSupported: false,
        isPlaylistPage: false,
        normalizedUrl: `https://${host}${parsed.pathname}${parsed.search}`
      };
    }

    const isMusic = host === "music.youtube.com";
    const path = parsed.pathname || "/";
    const isWatchPath = path === "/watch" || path.startsWith("/watch/");
    const isPlaylistPath = path === "/playlist" || path.startsWith("/playlist/");
    const isShortHost = host === "youtu.be" || host === "www.youtu.be";

    let videoId = null;
    if (isShortHost) {
      const seg = path.split("/").filter(Boolean)[0];
      if (seg && VIDEO_ID_RE.test(seg)) videoId = seg;
    } else if (isWatchPath) {
      const v = parsed.searchParams.get("v");
      if (v && VIDEO_ID_RE.test(v)) videoId = v;
    }

    const rawList = parsed.searchParams.get("list");
    const playlistId = rawList && PLAYLIST_ID_RE.test(rawList) ? rawList : null;
    const isMix = isMixPlaylistId(playlistId);
    const playlistSupported = Boolean(playlistId) && !isMix;

    if (!videoId && !(isPlaylistPath && playlistId)) {
      return null;
    }

    const canonicalHost = isMusic ? "music.youtube.com" : "www.youtube.com";
    let kind = "video";
    let normalizedUrl = "";
    if (videoId && playlistId) {
      kind = "video_in_playlist";
      normalizedUrl = `https://${canonicalHost}/watch?v=${encodeURIComponent(videoId)}&list=${encodeURIComponent(playlistId)}`;
    } else if (isPlaylistPath && playlistId) {
      kind = "playlist";
      normalizedUrl = `https://${canonicalHost}/playlist?list=${encodeURIComponent(playlistId)}`;
    } else {
      normalizedUrl = `https://${canonicalHost}/watch?v=${encodeURIComponent(videoId)}`;
    }

    return {
      host,
      isMusic,
      platform: "youtube",
      kind,
      videoId,
      playlistId,
      hasPlaylist: Boolean(playlistId),
      isMix,
      playlistSupported,
      isPlaylistPage: kind === "playlist",
      normalizedUrl
    };
  }

  function formatBytes(bytes, estimated) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
      return "";
    }
    const units = ["B", "KB", "MB", "GB"];
    let val = bytes;
    let idx = 0;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx += 1;
    }
    const num = val >= 100 || idx === 0 ? Math.round(val) : val.toFixed(1);
    return `${estimated ? "~" : ""}${num} ${units[idx]}`;
  }

  function formatDuration(seconds) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
      return "";
    }
    const total = Math.round(seconds);
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
  }

  function formatSpeed(bps) {
    if (typeof bps !== "number" || !Number.isFinite(bps) || bps <= 0) {
      return "";
    }
    return `${formatBytes(bps, false)}/s`;
  }

  function formatEta(seconds) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
      return "";
    }
    if (seconds < 60) return `${Math.round(seconds)}s left`;
    const mins = Math.floor(seconds / 60);
    const secs = Math.round(seconds % 60);
    return `${mins}m ${String(secs).padStart(2, "0")}s left`;
  }

  const api = {
    BACKEND_BASE_URL,
    NATIVE_HOST_NAME,
    SETUP_COMMAND,
    buildSetupCommand,
    parsePageContext,
    isMixPlaylistId,
    formatBytes,
    formatDuration,
    formatSpeed,
    formatEta
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  root.YTDLUrlUtils = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
