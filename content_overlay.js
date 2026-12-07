(() => {
  if (window.top !== window) return;
  if (document.getElementById("x-auto-poster-overlay-host")) return;

  const DEFAULT_SETTINGS = {
    intervalMinutes: 60,
    intervalJitterPercent: 35,
    maxPostsPerDay: 25,
    loopDelaySeconds: 45,
    remoteUrl: "",
    remoteToken: "",
    aiBridgeUrl: "http://127.0.0.1:8090",
    autoModeEnabled: false,
    autoModeMediaType: "photo",
    autoModeQuery: "",
    autoModeApiKey: "",
    autoModeCaption: "",
    autoModeCredit: true,
    autoReplyEnabled: false,
    autoReplyFeedUrl: "https://x.com/explore",
    autoReplySearchQuery: "",
    autoReplySearchTab: "live",
    autoReplyScrolls: 4,
    autoReplyInstructions: "",
    autoReplySkipReplies: false,
    watcherScrollSeconds: 3.5,
  };

  const host = document.createElement("div");
  host.id = "x-auto-poster-overlay-host";
  host.style.cssText =
    "position:fixed;right:12px;bottom:72px;z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;";
  const shadow = host.attachShadow({ mode: "open" });

  shadow.innerHTML = `
    <style>
      :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
      * { box-sizing: border-box; }
      #pill {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        background: rgba(15, 20, 25, 0.94);
        color: #eff3f4;
        border: 1px solid #2f3336;
        border-radius: 9999px;
        padding: 8px 13px;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.45);
        user-select: none;
        -webkit-tap-highlight-color: transparent;
      }
      #pill:hover { border-color: #1d9bf0; }
      .dot {
        width: 9px;
        height: 9px;
        border-radius: 50%;
        background: #71767b;
        flex: 0 0 auto;
      }
      .dot.on { background: #00ba7c; }
      .dot.busy { background: #1d9bf0; animation: pulse 1s infinite; }
      .dot.paused { background: #f4212e; }
      @keyframes pulse {
        0%, 100% { opacity: 1; transform: scale(1); }
        50% { opacity: 0.45; transform: scale(1.25); }
      }
      #panel {
        display: none;
        width: min(292px, calc(100vw - 24px));
        max-height: 70vh;
        overflow-y: auto;
        background: #0f1419;
        color: #eff3f4;
        border: 1px solid #2f3336;
        border-radius: 14px;
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.6);
        font-size: 12px;
      }
      #panel.open { display: block; }
      .hdr {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 9px 11px;
        border-bottom: 1px solid #2f3336;
      }
      .hdr-title {
        display: flex;
        align-items: center;
        gap: 7px;
        font-weight: 700;
        font-size: 13px;
      }
      .hdr-actions { display: flex; gap: 5px; }
      .icon-btn {
        background: transparent;
        color: #8b98a5;
        border: 1px solid #2f3336;
        border-radius: 9999px;
        padding: 2px 8px;
        font-size: 12px;
        cursor: pointer;
      }
      .icon-btn:hover { color: #eff3f4; border-color: #536471; }
      .body { padding: 10px 11px 11px; display: flex; flex-direction: column; gap: 8px; }
      #pauseBox {
        display: none;
        background: rgba(244, 33, 46, 0.14);
        border: 1px solid rgba(244, 33, 46, 0.45);
        color: #ffb3b8;
        border-radius: 8px;
        padding: 7px 8px;
        font-size: 11px;
      }
      #pauseBox button { margin-top: 6px; width: 100%; }
      input[type="text"], input[type="number"], input[type="password"] {
        width: 100%;
        background: #16181c;
        color: #eff3f4;
        border: 1px solid #2f3336;
        border-radius: 9px;
        padding: 8px 10px;
        font-size: 13px;
        outline: none;
      }
      input:focus { border-color: #1d9bf0; }
      button.btn {
        width: 100%;
        border: 1px solid #2f3336;
        background: #16181c;
        color: #eff3f4;
        border-radius: 9999px;
        padding: 9px 12px;
        font-size: 13px;
        font-weight: 700;
        cursor: pointer;
      }
      button.btn.primary { background: #1d9bf0; border-color: #1d9bf0; color: #fff; }
      button.btn.primary:hover { background: #1a8cd8; }
      button.btn.danger { background: #f4212e; border-color: #f4212e; color: #fff; }
      button.btn.danger:hover { background: #dc1c28; }
      button.btn.sm { padding: 5px 10px; font-size: 11px; }
      #statusLine {
        font-size: 11.5px;
        line-height: 1.35;
        color: #b7c2cc;
        background: #16181c;
        border: 1px solid #2f3336;
        border-radius: 8px;
        padding: 7px 9px;
        word-break: break-word;
      }
      #statusLine.err { border-color: rgba(244, 33, 46, 0.5); color: #ffb3b8; }
      #tokenPrompt { display: none; }
      #settingsBox {
        display: none;
        border-top: 1px solid #2f3336;
        padding-top: 8px;
        flex-direction: column;
        gap: 7px;
      }
      #settingsBox.open { display: flex; }
      .row { display: flex; gap: 6px; }
      .row > * { flex: 1; }
      label.field { display: flex; flex-direction: column; gap: 3px; font-size: 11px; color: #8b98a5; }
      label.field input { padding: 6px 8px; font-size: 12px; }
      .mode-tabs {
        display: flex;
        gap: 4px;
        background: #16181c;
        border: 1px solid #2f3336;
        border-radius: 9999px;
        padding: 3px;
      }
      .mode-tab {
        flex: 1;
        border: none;
        background: transparent;
        color: #8b98a5;
        border-radius: 9999px;
        padding: 5px 8px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
      }
      .mode-tab.active {
        background: #1d9bf0;
        color: #fff;
      }
      #replySection, #watchSection {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .hidden { display: none !important; }
      #watchStatsBox {
        font-size: 11.5px;
        line-height: 1.4;
        color: #b7c2cc;
        background: #16181c;
        border: 1px solid #2f3336;
        border-radius: 8px;
        padding: 7px 9px;
      }
      #watchStatsBox strong { color: #eff3f4; }
    </style>

    <button id="pill" type="button" title="Open X Auto">
      <span id="pillDot" class="dot"></span>
      <span id="pillLabel">X Auto</span>
    </button>

    <div id="panel">
      <div class="hdr">
        <div class="hdr-title">
          <span id="hdrDot" class="dot"></span>
          <span>X Auto</span>
        </div>
        <div class="hdr-actions">
          <button id="gearBtn" class="icon-btn" type="button" title="Settings">⚙</button>
          <button id="collapseBtn" class="icon-btn" type="button" title="Minimize">—</button>
        </div>
      </div>

      <div class="body">
        <div id="pauseBox">
          <div id="pauseText"></div>
          <button id="resumeBtn" class="btn sm" type="button">Resume</button>
        </div>

        <div class="mode-tabs" role="tablist">
          <button id="modeReplyBtn" class="mode-tab active" type="button" role="tab">Auto-Reply</button>
          <button id="modeWatchBtn" class="mode-tab" type="button" role="tab">Watcher</button>
        </div>

        <div id="tokenPrompt">
          <input id="quickToken" type="password" placeholder="Paste Termux bridge token" />
        </div>

        <div id="replySection">
          <input id="searchQuery" type="text" placeholder="Search topic (e.g. hardware)" />
          <button id="toggleBtn" class="btn primary" type="button">Start</button>
          <div id="statusLine">Ready.</div>
        </div>

        <div id="watchSection" class="hidden">
          <input id="watchQuery" type="text" placeholder="Topic (blank = watch current page)" />
          <button id="watchToggleBtn" class="btn primary" type="button">Start Watching</button>
          <div id="watchStatsBox">Ready to collect tweets.</div>
          <div class="row">
            <button id="watchExportBtn" class="btn sm" type="button">Export JSON</button>
            <button id="watchRefreshBtn" class="btn sm" type="button">DB Stats</button>
          </div>
        </div>

        <div id="settingsBox">
          <div class="row">
            <label class="field">
              <span>Delay (sec)</span>
              <input id="loopDelaySeconds" type="number" min="15" />
            </label>
            <label class="field">
              <span>Max / 24h</span>
              <input id="maxDaily" type="number" min="1" />
            </label>
          </div>
          <label class="field">
            <span>Watch scroll interval (sec)</span>
            <input id="watcherScrollSeconds" type="number" min="1.5" max="30" step="0.5" />
          </label>
          <label class="field">
            <span>Reply tone (optional)</span>
            <input id="instructions" type="text" placeholder="e.g. casual, short, witty" />
          </label>
          <label class="field">
            <span>Bridge URL</span>
            <input id="aiBridgeUrl" type="text" placeholder="http://127.0.0.1:8090" />
          </label>
          <label class="field">
            <span>Bridge token</span>
            <input id="remoteToken" type="password" placeholder="Termux bridge token" />
          </label>
        </div>
      </div>
    </div>
  `;

  document.documentElement.appendChild(host);

  const $ = (id) => shadow.getElementById(id);
  const pill = $("pill");
  const pillDot = $("pillDot");
  const pillLabel = $("pillLabel");
  const panel = $("panel");
  const hdrDot = $("hdrDot");
  const gearBtn = $("gearBtn");
  const collapseBtn = $("collapseBtn");
  const pauseBox = $("pauseBox");
  const pauseText = $("pauseText");
  const resumeBtn = $("resumeBtn");
  const modeReplyBtn = $("modeReplyBtn");
  const modeWatchBtn = $("modeWatchBtn");
  const replySection = $("replySection");
  const watchSection = $("watchSection");
  const watchQueryEl = $("watchQuery");
  const watchToggleBtn = $("watchToggleBtn");
  const watchStatsBox = $("watchStatsBox");
  const watchExportBtn = $("watchExportBtn");
  const watchRefreshBtn = $("watchRefreshBtn");
  const watcherScrollSecondsEl = $("watcherScrollSeconds");
  const searchQueryEl = $("searchQuery");
  const tokenPrompt = $("tokenPrompt");
  const quickTokenEl = $("quickToken");
  const toggleBtn = $("toggleBtn");
  const statusLine = $("statusLine");
  const settingsBox = $("settingsBox");
  const loopDelaySecondsEl = $("loopDelaySeconds");
  const maxDailyEl = $("maxDaily");
  const instructionsEl = $("instructions");
  const aiBridgeUrlEl = $("aiBridgeUrl");
  const remoteTokenEl = $("remoteToken");

  let overlayMode = "reply"; // "reply" | "watch"
  let loopRunningState = false;
  let watcherRunningState = false;
  let watcherScrollSecState = 3.5;
  let watcherStatsState = { localTotal: 0, dbTotal: null, bridgeSynced: false, bridgeError: "" };
  let watcherSessionCount = 0;
  let watcherLastHandle = "";
  let watcherSeenMap = new Map();
  let watcherBuffer = [];
  let watcherFlushTimer = null;
  let watcherScrollTimer = null;
  let watcherObserver = null;
  let watcherScrapeDebounce = null;
  let watcherLastScrollY = -1;
  let watcherStallCount = 0;

  let loopNextStepAtState = 0;
  let isBusyState = false;
  let isPausedState = false;
  let lastLiveText = "";
  let lastLiveError = false;
  let nextBrowseScrollAt = 0;
  let repliedUrlsCache = new Set();
  let repliedKeysCache = new Set();

  async function getSettings() {
    const { settings } = await chrome.storage.local.get("settings");
    return Object.assign({}, DEFAULT_SETTINGS, settings || {});
  }

  async function saveSettingsPatch(extra = {}) {
    const current = await getSettings();
    const tokenVal =
      (remoteTokenEl.value.trim() || quickTokenEl.value.trim() || current.remoteToken || "").trim();
    const updated = Object.assign(
      {},
      current,
      {
        autoReplySearchQuery: searchQueryEl.value.trim(),
        loopDelaySeconds: Math.max(15, parseInt(loopDelaySecondsEl.value, 10) || 45),
        maxPostsPerDay: Math.max(1, parseInt(maxDailyEl.value, 10) || 25),
        watcherScrollSeconds: Math.min(30, Math.max(1.5, parseFloat(watcherScrollSecondsEl.value) || 3.5)),
        autoReplyInstructions: instructionsEl.value.trim(),
        aiBridgeUrl: (aiBridgeUrlEl.value.trim() || "http://127.0.0.1:8090").replace(/\/+$/, ""),
        remoteToken: tokenVal,
      },
      extra
    );
    await chrome.storage.local.set({ settings: updated });
    return updated;
  }

  async function setExpanded(open) {
    panel.classList.toggle("open", open);
    pill.style.display = open ? "none" : "inline-flex";
    await chrome.storage.local.set({ overlayExpanded: !!open });
  }

  pill.onclick = () => setExpanded(true);
  collapseBtn.onclick = () => setExpanded(false);
  gearBtn.onclick = () => settingsBox.classList.toggle("open");

  async function setOverlayMode(mode) {
    overlayMode = mode === "watch" ? "watch" : "reply";
    modeReplyBtn.classList.toggle("active", overlayMode === "reply");
    modeWatchBtn.classList.toggle("active", overlayMode === "watch");
    replySection.classList.toggle("hidden", overlayMode !== "reply");
    watchSection.classList.toggle("hidden", overlayMode !== "watch");
    await chrome.storage.local.set({ overlayMode });
    if (overlayMode === "watch") {
      chrome.runtime.sendMessage({ type: "WATCHER_STATS" }, () => {
        void chrome.runtime.lastError;
      });
    }
  }

  modeReplyBtn.onclick = () => setOverlayMode("reply");
  modeWatchBtn.onclick = () => setOverlayMode("watch");

  async function renderAll() {
    const data = await chrome.storage.local.get([
      "settings",
      "overlayExpanded",
      "overlayMode",
      "automationPaused",
      "pauseReason",
      "liveOverlayStatus",
      "loopRunning",
      "loopNextStepAt",
      "repliedTweetUrls",
      "repliedTextKeys",
      "watcherRunning",
      "watcherQuery",
      "watcherStats",
    ]);

    const settings = Object.assign({}, DEFAULT_SETTINGS, data.settings || {});
    loopRunningState = !!data.loopRunning;
    loopNextStepAtState = data.loopNextStepAt || 0;
    watcherRunningState = !!data.watcherRunning;
    watcherScrollSecState = Math.min(30, Math.max(1.5, Number(settings.watcherScrollSeconds) || 3.5));
    watcherStatsState = Object.assign(
      { localTotal: 0, dbTotal: null, bridgeSynced: false, bridgeError: "" },
      data.watcherStats || {}
    );
    repliedUrlsCache = new Set(Array.isArray(data.repliedTweetUrls) ? data.repliedTweetUrls : []);
    repliedKeysCache = new Set(Array.isArray(data.repliedTextKeys) ? data.repliedTextKeys : []);

    overlayMode = data.overlayMode === "watch" ? "watch" : "reply";
    modeReplyBtn.classList.toggle("active", overlayMode === "reply");
    modeWatchBtn.classList.toggle("active", overlayMode === "watch");
    replySection.classList.toggle("hidden", overlayMode !== "reply");
    watchSection.classList.toggle("hidden", overlayMode !== "watch");

    const activeEl = shadow.activeElement;
    if (activeEl !== searchQueryEl) searchQueryEl.value = settings.autoReplySearchQuery || "";
    if (activeEl !== watchQueryEl) watchQueryEl.value = data.watcherQuery || "";
    if (activeEl !== loopDelaySecondsEl) loopDelaySecondsEl.value = settings.loopDelaySeconds || 45;
    if (activeEl !== maxDailyEl) maxDailyEl.value = settings.maxPostsPerDay || 25;
    if (activeEl !== watcherScrollSecondsEl) watcherScrollSecondsEl.value = watcherScrollSecState;
    if (activeEl !== instructionsEl) instructionsEl.value = settings.autoReplyInstructions || "";
    if (activeEl !== aiBridgeUrlEl) aiBridgeUrlEl.value = settings.aiBridgeUrl || "http://127.0.0.1:8090";
    if (activeEl !== remoteTokenEl) remoteTokenEl.value = settings.remoteToken || "";

    // Local Termux bridge is open without a token; keep quick token prompt hidden.
    tokenPrompt.style.display = "none";

    const expanded = !!data.overlayExpanded;
    panel.classList.toggle("open", expanded);
    pill.style.display = expanded ? "none" : "inline-flex";

    const paused = !!data.automationPaused;
    isPausedState = paused;
    pauseBox.style.display = paused ? "block" : "none";
    pauseText.textContent = data.pauseReason || "Paused.";

    toggleBtn.textContent = loopRunningState ? "Stop" : "Start";
    toggleBtn.className = loopRunningState ? "btn danger" : "btn primary";

    watchToggleBtn.textContent = watcherRunningState ? "Stop Watching" : "Start Watching";
    watchToggleBtn.className = watcherRunningState ? "btn danger" : "btn primary";

    const live = data.liveOverlayStatus || null;
    const liveAgeMs = live?.at ? Date.now() - live.at : Infinity;
    const busyNow = !!(live?.busy && liveAgeMs < 180000);
    isBusyState = busyNow;
    lastLiveText = live?.text || "";
    lastLiveError = !!live?.error;

    const dotState =
      busyNow || watcherRunningState ? "busy" : paused ? "paused" : loopRunningState ? "on" : "";
    pillDot.className = "dot " + dotState;
    hdrDot.className = "dot " + dotState;

    updateCountdownUi(hasToken);
    updateWatcherUi();
    syncWatcherLifecycle();
  }

  function updateWatcherUi() {
    const dbCount =
      watcherStatsState.bridgeSynced && typeof watcherStatsState.dbTotal === "number"
        ? watcherStatsState.dbTotal
        : watcherStatsState.localTotal || 0;
    const dbLabel = watcherStatsState.bridgeSynced
      ? "SQLite DB synced"
      : watcherStatsState.bridgeError
        ? `Local DB (${watcherStatsState.bridgeError})`
        : "Local DB";
    const stateLabel = watcherRunningState ? "Watching & scrolling" : "Idle";
    const lastPart = watcherLastHandle ? ` · last ${watcherLastHandle}` : "";
    watchStatsBox.innerHTML =
      `<strong>${stateLabel}</strong> · Session: <strong>${watcherSessionCount}</strong><br>` +
      `Total in DB: <strong>${dbCount}</strong> · ${dbLabel}${lastPart}`;
  }

  function updateCountdownUi(hasToken = true) {
    const waitSec = loopNextStepAtState > Date.now() ? Math.ceil((loopNextStepAtState - Date.now()) / 1000) : 0;

    if (watcherRunningState) {
      const dbCount =
        watcherStatsState.bridgeSynced && typeof watcherStatsState.dbTotal === "number"
          ? watcherStatsState.dbTotal
          : watcherStatsState.localTotal || watcherSessionCount;
      pillLabel.textContent = `Watch · ${dbCount}`;
    } else if (isBusyState && lastLiveText) {
      pillLabel.textContent = lastLiveText.length > 20 ? lastLiveText.slice(0, 20) + "…" : lastLiveText;
    } else if (isPausedState) {
      pillLabel.textContent = "Paused";
    } else if (loopRunningState) {
      pillLabel.textContent = waitSec > 0 ? `Browsing ${waitSec}s` : "Running…";
    } else {
      pillLabel.textContent = "X Auto";
    }

    if (lastLiveText) {
      statusLine.textContent =
        !isBusyState && loopRunningState && waitSec > 0
          ? `${lastLiveText.replace(/(?:Next|Browsing.*?) in ~?\d+s…?/, "").trim()} · browsing (${waitSec}s)`
          : lastLiveText;
      statusLine.classList.toggle("err", lastLiveError && !isBusyState);
    } else {
      statusLine.textContent = hasToken ? "Enter a topic and tap Start." : "Paste bridge token, enter topic, tap Start.";
      statusLine.classList.remove("err");
    }
  }

  for (const el of [
    searchQueryEl,
    loopDelaySecondsEl,
    maxDailyEl,
    watcherScrollSecondsEl,
    instructionsEl,
    aiBridgeUrlEl,
    remoteTokenEl,
  ]) {
    el.onchange = () => saveSettingsPatch();
  }
  watchQueryEl.onchange = () => {
    chrome.storage.local.set({ watcherQuery: watchQueryEl.value.trim() });
  };
  quickTokenEl.onchange = () => {
    remoteTokenEl.value = quickTokenEl.value.trim();
    saveSettingsPatch();
  };

  resumeBtn.onclick = () => {
    chrome.runtime.sendMessage({ type: "RESUME_AUTOMATION" }, () => {
      if (chrome.runtime.lastError) return;
      renderAll();
    });
  };

  toggleBtn.onclick = async () => {
    if (loopRunningState) {
      chrome.runtime.sendMessage({ type: "STOP_LOOP" }, () => {
        if (chrome.runtime.lastError) return;
        renderAll();
      });
      return;
    }
    const settings = await saveSettingsPatch();
    if (watcherRunningState) {
      await chrome.storage.local.set({ watcherRunning: false });
    }
    statusLine.textContent = settings.autoReplySearchQuery
      ? `Starting search for "${settings.autoReplySearchQuery}"…`
      : "Starting on X…";
    statusLine.classList.remove("err");
    chrome.runtime.sendMessage(
      {
        type: "START_LOOP",
        searchQuery: settings.autoReplySearchQuery,
      },
      (res) => {
        if (chrome.runtime.lastError) return;
        if (res && !res.ok && res.error) {
          statusLine.textContent = res.error;
          statusLine.classList.add("err");
        }
      }
    );
  };

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (
      changes.settings ||
      changes.overlayExpanded ||
      changes.overlayMode ||
      changes.automationPaused ||
      changes.pauseReason ||
      changes.liveOverlayStatus ||
      changes.loopRunning ||
      changes.loopNextStepAt ||
      changes.repliedTweetUrls ||
      changes.repliedTextKeys ||
      changes.watcherRunning ||
      changes.watcherQuery ||
      changes.watcherStats
    ) {
      renderAll();
    }
  });

  // ---------- Watcher Mode (continuous scroll & tweet DB collection) ----------

  function parseCompactCount(raw) {
    if (!raw) return 0;
    const s = String(raw).trim().replace(/,/g, "");
    const m = s.match(/(\d+(?:\.\d+)?)\s*([KMB])?/i);
    if (!m) return 0;
    const n = parseFloat(m[1]);
    if (!Number.isFinite(n)) return 0;
    const unit = (m[2] || "").toUpperCase();
    if (unit === "K") return Math.round(n * 1000);
    if (unit === "M") return Math.round(n * 1000000);
    if (unit === "B") return Math.round(n * 1000000000);
    return Math.round(n);
  }

  function isWatcherAdArticle(article) {
    if (article.querySelector('[data-testid="placementTracking"]')) return true;
    const spans = article.querySelectorAll("span");
    for (const sp of spans) {
      const t = (sp.textContent || "").trim();
      if (t === "Ad" || t === "Promoted") return true;
    }
    return false;
  }

  function extractMetricFromButton(article, testId) {
    const btn = article.querySelector(`[data-testid="${testId}"]`);
    if (!btn) return 0;
    const aria = btn.getAttribute("aria-label") || "";
    if (aria) {
      const count = parseCompactCount(aria);
      if (count > 0) return count;
    }
    return parseCompactCount(btn.textContent || "");
  }

  function extractSingleTweet(article) {
    if (!article || isWatcherAdArticle(article)) return null;
    const links = Array.from(article.querySelectorAll('a[href*="/status/"]'));
    const chosenLink =
      links.find((a) => a.querySelector("time")) ||
      links.find((a) => {
        try {
          return /^\/[^/]+\/status\/\d+$/.test(new URL(a.href).pathname);
        } catch {
          return false;
        }
      }) ||
      links[0];
    if (!chosenLink) return null;

    let match = null;
    try {
      match = new URL(chosenLink.href).pathname.match(/^\/([^/]+)\/status\/(\d+)(?:\/|$)/);
    } catch {
      return null;
    }
    if (!match) return null;
    const rawHandle = match[1];
    const tweetId = match[2];
    if (!rawHandle || rawHandle.toLowerCase() === "i") return null;

    const textEl =
      article.querySelector('[data-testid="tweetText"]') ||
      article.querySelector('[lang]:not([data-testid="User-Name"])');
    const text = (textEl?.innerText || textEl?.textContent || "").trim().slice(0, 4000);

    const userNameEl = article.querySelector('[data-testid="User-Name"]');
    const authorLines = (userNameEl?.innerText || userNameEl?.textContent || "")
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    const author = authorLines[0] || `@${rawHandle}`;

    const timeEl = chosenLink.querySelector("time") || article.querySelector("time");
    const createdAt = timeEl?.getAttribute("datetime") || "";

    const socialCtx = (article.querySelector('[data-testid="socialContext"]')?.textContent || "").toLowerCase();
    const isRetweet = socialCtx.includes("reposted") || socialCtx.includes("retweeted");

    let isReply = false;
    for (const el of article.querySelectorAll("div, span")) {
      const t = (el.textContent || "").trim();
      if (t.length > 0 && t.length < 140 && /^Replying to\s+@/i.test(t)) {
        isReply = true;
        break;
      }
    }

    const mediaUrls = [];
    article.querySelectorAll('img[src*="pbs.twimg.com/media"], video[poster]').forEach((m) => {
      const u = m.tagName === "VIDEO" ? m.getAttribute("poster") : m.getAttribute("src");
      if (u && !mediaUrls.includes(u)) mediaUrls.push(u);
    });

    const extLinks = [];
    article.querySelectorAll('a[href^="http"]').forEach((a) => {
      const h = a.href || "";
      if (!h || /^https?:\/\/(x\.com|twitter\.com)\//i.test(h)) return;
      if (!extLinks.includes(h)) extLinks.push(h);
    });

    const analyticsEl = article.querySelector('a[href*="/analytics"]');
    const views = analyticsEl
      ? parseCompactCount(analyticsEl.getAttribute("aria-label") || analyticsEl.textContent || "")
      : 0;

    return {
      tweetId,
      statusUrl: `https://x.com/${rawHandle}/status/${tweetId}`,
      handle: `@${rawHandle}`,
      author,
      text,
      createdAt,
      isReply,
      isRetweet,
      metrics: {
        replies: extractMetricFromButton(article, "reply"),
        reposts: extractMetricFromButton(article, "retweet"),
        likes: extractMetricFromButton(article, "like"),
        views,
      },
      mediaUrls: mediaUrls.slice(0, 8),
      links: extLinks.slice(0, 8),
      sourceUrl: location.href,
      query: watchQueryEl.value.trim(),
      capturedAt: Date.now(),
    };
  }

  function scrapeVisibleTweetsForWatcher() {
    if (!watcherRunningState) return;
    const nodes = document.querySelectorAll('[data-testid="tweet"], article');
    let addedHere = 0;
    for (const node of nodes) {
      const tweet = extractSingleTweet(node);
      if (!tweet) continue;
      const prev = watcherSeenMap.get(tweet.tweetId);
      if (!prev) {
        watcherSeenMap.set(tweet.tweetId, tweet);
        watcherBuffer.push(tweet);
        watcherSessionCount++;
        watcherLastHandle = tweet.handle;
        addedHere++;
      } else if (
        tweet.text.length > prev.text.length ||
        (tweet.metrics.likes || 0) > (prev.metrics.likes || 0)
      ) {
        watcherSeenMap.set(tweet.tweetId, tweet);
        watcherBuffer.push(tweet);
      }
    }
    if (addedHere > 0) {
      updateWatcherUi();
      updateCountdownUi();
    }
    if (watcherBuffer.length >= 15) {
      flushWatcherBuffer();
    }
  }

  function flushWatcherBuffer() {
    if (!watcherBuffer.length) return;
    const batch = watcherBuffer.splice(0, watcherBuffer.length);
    chrome.runtime.sendMessage(
      {
        type: "WATCHER_TWEETS",
        tweets: batch,
        sourceUrl: location.href,
        query: watchQueryEl.value.trim(),
      },
      (res) => {
        if (chrome.runtime.lastError) return;
        if (res && res.ok) {
          watcherStatsState = {
            localTotal: res.localTotal ?? watcherStatsState.localTotal,
            dbTotal: res.dbTotal ?? watcherStatsState.dbTotal,
            bridgeSynced: !!res.bridgeSynced,
            bridgeError: res.bridgeError || "",
          };
          updateWatcherUi();
          updateCountdownUi();
        }
      }
    );
  }

  function isChallengeOrAuthWall() {
    if (/^\/(account\/access|i\/flow\/login|login)/i.test(location.pathname)) return true;
    const bodyTxt = (document.body?.innerText || "").slice(0, 1500);
    return /verify you are human|arkose|suspicious activity|account has been locked/i.test(bodyTxt);
  }

  function getScrollTop() {
    return window.scrollY || document.scrollingElement?.scrollTop || document.documentElement?.scrollTop || 0;
  }

  function scrollFeedBy(delta) {
    const before = getScrollTop();
    try {
      window.scrollBy({ top: delta, behavior: "smooth" });
    } catch {
      window.scrollBy(0, delta);
    }
    setTimeout(() => {
      if (!watcherRunningState) return;
      const after = getScrollTop();
      if (Math.abs(after - before) < 8) {
        const scroller = document.scrollingElement || document.documentElement || document.body;
        if (scroller) scroller.scrollTop = before + delta;
        if (Math.abs(getScrollTop() - before) < 8 && delta > 0) {
          const tweets = document.querySelectorAll('[data-testid="tweet"], article');
          const last = tweets[tweets.length - 1];
          if (last) last.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      }
    }, 450);
  }

  function runWatcherScrollStep() {
    watcherScrollTimer = null;
    if (!watcherRunningState) return;
    if (isPausedState) {
      scheduleNextWatcherScroll();
      return;
    }

    if (isChallengeOrAuthWall()) {
      chrome.storage.local.set({
        watcherRunning: false,
        automationPaused: true,
        pauseReason: "Watcher paused: X showed a login or verification screen.",
      });
      flushWatcherBuffer();
      return;
    }

    // Pause if user is actively typing in an overlay input.
    if (shadow.activeElement && /^(INPUT|TEXTAREA)$/.test(shadow.activeElement.tagName)) {
      scheduleNextWatcherScroll();
      return;
    }

    // Pause off-screen videos so Android/Kiwi doesn't OOM.
    document.querySelectorAll("video").forEach((v) => {
      try {
        const vr = v.getBoundingClientRect();
        if (vr.bottom < 0 || vr.top > window.innerHeight) v.pause();
      } catch {}
    });

    scrapeVisibleTweetsForWatcher();

    const curY = getScrollTop();
    if (Math.abs(curY - watcherLastScrollY) < 8) {
      watcherStallCount++;
    } else {
      watcherStallCount = 0;
    }
    watcherLastScrollY = curY;

    if (watcherStallCount >= 4) {
      // Nudge up slightly and click any visible "Retry" / "Show new posts" button.
      const retryBtn = Array.from(document.querySelectorAll('button, [role="button"]')).find((b) =>
        /^(retry|show \d+ posts?|show new posts)$/i.test((b.textContent || "").trim())
      );
      if (retryBtn) {
        retryBtn.click();
      } else {
        scrollFeedBy(-180);
        setTimeout(() => {
          if (watcherRunningState) scrollFeedBy(Math.round(window.innerHeight * 0.9));
        }, 550);
      }
      watcherStallCount = 0;
    } else {
      const stepRatio = 0.6 + Math.random() * 0.35;
      scrollFeedBy(Math.round(window.innerHeight * stepRatio));
    }

    scheduleNextWatcherScroll();
  }

  function scheduleNextWatcherScroll(delayOverrideMs = null) {
    if (watcherScrollTimer) clearTimeout(watcherScrollTimer);
    watcherScrollTimer = null;
    if (!watcherRunningState) return;
    const baseMs = watcherScrollSecState * 1000;
    const jitterMs =
      typeof delayOverrideMs === "number" ? delayOverrideMs : baseMs * (0.75 + Math.random() * 0.5);
    watcherScrollTimer = setTimeout(runWatcherScrollStep, jitterMs);
  }

  function syncWatcherLifecycle() {
    if (watcherRunningState) {
      if (!watcherObserver) {
        watcherObserver = new MutationObserver(() => {
          if (watcherScrapeDebounce) return;
          watcherScrapeDebounce = setTimeout(() => {
            watcherScrapeDebounce = null;
            scrapeVisibleTweetsForWatcher();
          }, 600);
        });
        watcherObserver.observe(document.body || document.documentElement, {
          childList: true,
          subtree: true,
        });
      }
      if (!watcherFlushTimer) {
        watcherFlushTimer = setInterval(flushWatcherBuffer, 3000);
      }
      if (!watcherScrollTimer) {
        scrapeVisibleTweetsForWatcher();
        scheduleNextWatcherScroll(900);
      }
    } else {
      if (watcherObserver) {
        watcherObserver.disconnect();
        watcherObserver = null;
      }
      if (watcherFlushTimer) {
        clearInterval(watcherFlushTimer);
        watcherFlushTimer = null;
      }
      if (watcherScrollTimer) {
        clearTimeout(watcherScrollTimer);
        watcherScrollTimer = null;
      }
      flushWatcherBuffer();
    }
  }

  watchToggleBtn.onclick = async () => {
    if (watcherRunningState) {
      watcherRunningState = false;
      syncWatcherLifecycle();
      flushWatcherBuffer();
      await chrome.storage.local.set({ watcherRunning: false });
      return;
    }
    if (shadow.activeElement && typeof shadow.activeElement.blur === "function") {
      shadow.activeElement.blur();
    }
    await saveSettingsPatch();
    const q = watchQueryEl.value.trim();
    if (loopRunningState) {
      chrome.runtime.sendMessage({ type: "STOP_LOOP" }, () => {
        void chrome.runtime.lastError;
      });
    }
    watcherStallCount = 0;
    watcherLastScrollY = -1;
    watcherRunningState = true;
    isPausedState = false;
    await chrome.storage.local.set({
      watcherRunning: true,
      watcherQuery: q,
      overlayMode: "watch",
      automationPaused: false,
      pauseReason: "",
    });
    if (q) {
      const targetSearch = `https://x.com/search?q=${encodeURIComponent(q)}&src=typed_query&f=live`;
      const curParams = new URLSearchParams(location.search);
      if (location.pathname !== "/search" || (curParams.get("q") || "").trim() !== q) {
        location.href = targetSearch;
        return;
      }
    }
    syncWatcherLifecycle();
    scrapeVisibleTweetsForWatcher();
  };

  watchRefreshBtn.onclick = () => {
    watchRefreshBtn.textContent = "Checking…";
    chrome.runtime.sendMessage({ type: "WATCHER_STATS" }, (res) => {
      watchRefreshBtn.textContent = "DB Stats";
      if (chrome.runtime.lastError || !res?.ok) return;
      watcherStatsState = res;
      updateWatcherUi();
    });
  };

  watchExportBtn.onclick = () => {
    watchExportBtn.textContent = "Exporting…";
    chrome.runtime.sendMessage({ type: "WATCHER_EXPORT" }, (res) => {
      watchExportBtn.textContent = "Export JSON";
      if (chrome.runtime.lastError || !res?.ok) return;
      const blob = new Blob([JSON.stringify(res.items || [], null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const stamp = new Date().toISOString().slice(0, 10);
      a.href = url;
      a.download = `x-tweets-${stamp}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    });
  };

  window.addEventListener("pagehide", () => {
    if (watcherBuffer.length) flushWatcherBuffer();
  });

  function maybeBrowseScrollForNextTweet() {
    if (!loopRunningState || isBusyState || isPausedState) return;
    if (!loopNextStepAtState || Date.now() >= loopNextStepAtState - 2500) return;
    if (Date.now() < nextBrowseScrollAt) return;
    if (!/^\/(?:search|home|explore)(?:[/?#]|$)/.test(location.pathname)) return;
    // Don't scroll while a reply modal/composer is open or user is typing in the overlay.
    if (document.querySelector('button[aria-label="Close"], textarea[aria-label*="reply" i]')) return;
    if (shadow.activeElement && /^(INPUT|TEXTAREA)$/.test(shadow.activeElement.tagName)) return;

    // Pause off-screen auto-playing videos so Android/Kiwi doesn't OOM ("Aw, Snap!").
    document.querySelectorAll("video").forEach((v) => {
      try {
        const vr = v.getBoundingClientRect();
        if (vr.bottom < 0 || vr.top > window.innerHeight) v.pause();
      } catch {}
    });

    // Look for a fresh unseen tweet already centered on screen (using textContent
    // instead of innerText to avoid forced layout reflows on mobile).
    const articles = Array.from(document.querySelectorAll('[data-testid="tweet"], article')).slice(0, 15);
    let foundFreshOnScreen = null;
    for (const art of articles) {
      const r = art.getBoundingClientRect();
      if (r.top < 40 || r.top > window.innerHeight * 0.72) continue;
      if (r.height < 40) continue;
      const link = art.querySelector('a[href*="/status/"]');
      let normUrl = null;
      if (link) {
        try {
          const u = new URL(link.href);
          const m = u.pathname.match(/^\/([^/]+)\/status\/(\d+)(?:\/|$)/);
          if (m) normUrl = `https://x.com/${m[1]}/status/${m[2]}`;
        } catch {}
      }
      if (normUrl && repliedUrlsCache.has(normUrl)) continue;
      const rawTxt = (art.textContent || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 80);
      if (rawTxt.length < 10 || repliedKeysCache.has(rawTxt)) continue;
      if (art.getAttribute("data-xauto-next") === "1" && loopNextStepAtState - Date.now() > 14000) continue;
      foundFreshOnScreen = art;
      break;
    }

    if (foundFreshOnScreen && loopNextStepAtState - Date.now() <= 18000 && Math.random() < 0.72) {
      document.querySelectorAll('[data-xauto-next="1"]').forEach((n) => n.removeAttribute("data-xauto-next"));
      foundFreshOnScreen.setAttribute("data-xauto-next", "1");
      foundFreshOnScreen.scrollIntoView({ behavior: "smooth", block: Math.random() < 0.5 ? "center" : "nearest" });
      nextBrowseScrollAt = Date.now() + 5500 + Math.random() * 6500;
      return;
    }

    // Vary how and when we scroll like a real thumb browsing X:
    // - ~14% occasional slight scroll-up glance back
    // - ~28% small nudge read
    // - ~38% medium skim
    // - ~20% quick longer flick (sometimes two mini-flicks)
    const roll = Math.random();
    let delta;
    let pauseMs;
    if (roll < 0.14 && window.scrollY > 400) {
      delta = -Math.round(window.innerHeight * (0.12 + Math.random() * 0.22));
      pauseMs = 3000 + Math.random() * 4500;
    } else if (roll < 0.42) {
      delta = Math.round(window.innerHeight * (0.18 + Math.random() * 0.24));
      pauseMs = 4500 + Math.random() * 6500;
    } else if (roll < 0.80) {
      delta = Math.round(window.innerHeight * (0.42 + Math.random() * 0.36));
      pauseMs = 3500 + Math.random() * 5500;
    } else {
      delta = Math.round(window.innerHeight * (0.82 + Math.random() * 0.48));
      pauseMs = 2400 + Math.random() * 4200;
    }

    window.scrollBy({ top: delta, behavior: "smooth" });
    if (roll >= 0.88) {
      // Occasional double-flick follow-up
      setTimeout(() => {
        if (loopRunningState && !isBusyState && !isPausedState) {
          window.scrollBy({ top: Math.round(window.innerHeight * (0.2 + Math.random() * 0.25)), behavior: "smooth" });
        }
      }, 550 + Math.random() * 650);
    }
    nextBrowseScrollAt = Date.now() + pauseMs;
  }

  // Lightweight heartbeat: updates countdown text in memory (no storage churn),
  // casually scrolls/browses between replies, and triggers the next step on time.
  setInterval(() => {
    if (loopRunningState) {
      updateCountdownUi();
      if (!loopNextStepAtState || Date.now() >= loopNextStepAtState) {
        chrome.runtime.sendMessage({ type: "LOOP_TICK" }, () => {
          void chrome.runtime.lastError;
        });
      } else {
        maybeBrowseScrollForNextTweet();
      }
    }
  }, 3000);

  renderAll();
})();
