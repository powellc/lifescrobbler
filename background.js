// --- LifeScrobbler background script ---
// Requires shared_settings.js for DEFAULT_SETTINGS and helpers.

const activeTabs = new Map();   // tabId -> timeout
const currentURLs = new Map();  // tabId -> current URL
const pausedTabs = new Set();   // tabId -> paused state
const activeTabByWindow = new Map(); // windowId -> active tabId
const startedTabs = new Set();  // tabIds with a start already sent
const soundcloudTimers = new Map(); // tabId -> pending track start
const soundcloudTracks = new Map(); // tabId -> track URL already started
const soundcloudPending = new Map(); // tabId -> track URL waiting for the delay
let focusedWindowId = null;

// ---------------------------------------------------------------------------
// Utility helpers
// ---------------------------------------------------------------------------

async function getSettings() {
  return new Promise(resolve => {
    browser.storage.local.get(DEFAULT_SETTINGS, resolve);
  });
}

function updateIcon(tabId, state) {
  const icons = {
    paused: "icons/pause.png",
    wait: "icons/wait.png",
    scrobbled: "icons/check.png"
  };
  const path = icons[state] || "icons/icon-32.png";
  browser.browserAction.setIcon({ tabId, path });
}

// Enhanced pattern matcher with wildcard and regex support
function matchesPatterns(url, patterns) {
  try {
    const { hostname, href } = new URL(url);

    return (patterns || []).some(entry => {
      if (!entry) return false;
      entry = entry.trim();

      // Regex support
      if (entry.startsWith("/") && entry.endsWith("/")) {
        try {
          const re = new RegExp(entry.slice(1, -1));
          return re.test(href);
        } catch {
          return false;
        }
      }

      // Wildcard domain support
      if (entry.startsWith("*.")) {
        const domain = entry.slice(2).toLowerCase();
        return (
          hostname.toLowerCase().endsWith("." + domain) ||
          hostname.toLowerCase() === domain
        );
      }

      // Substring match
      return href.includes(entry);
    });
  } catch (e) {
    console.warn("matchesPatterns error:", e);
    return false;
  }
}

function isBlacklisted(url, blacklist) {
  // moz-extension pages are always skipped.
  return matchesPatterns(url, [...blacklist, "moz-extension://"]);
}

// Pages that keep their scrobble when the tab or window loses focus.
function isNoStop(url, settings) {
  return matchesPatterns(url, settings.noStop);
}

// Per-site delay override (e.g., amazon.com every 1 second)
function getDelayForUrl(url, settings) {
  const hostname = new URL(url).hostname;
  const overrides = settings.siteDelays || {};
  for (const [pattern, delay] of Object.entries(overrides)) {
    if (hostname.includes(pattern)) {
      return delay;
    }
  }
  return settings.delaySeconds;
}

function isScrobbleable(url) {
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

function isSoundCloudPage(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "soundcloud.com" || host.endsWith(".soundcloud.com");
  } catch {
    return false;
  }
}

// SoundCloud pages report the player's current track through a content script.
// Sets keep the page URL, so a page-level start would never name the track.
const COMIC_READER_HOSTS = ["batcave.biz", "readcomicsonline.ru"];

function isComicReader(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return COMIC_READER_HOSTS.some(
      (domain) => host === domain || host.endsWith("." + domain)
    );
  } catch {
    return false;
  }
}

// The per-issue key. Pages of one issue share it; a series or chapter index
// has none. batcave keeps the page in the fragment, readcomics in the path.
function comicIssueKey(url) {
  if (!isComicReader(url)) return "";
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split("/").filter(Boolean);
    const host = parsed.hostname.toLowerCase();
    if (host === "batcave.biz" || host.endsWith(".batcave.biz")) {
      if (parts[0] !== "reader" || parts.length < 3) return "";
      return `batcave:${parts[1]}:${parts[2]}`;
    }
    if (parts[0] !== "comic" || parts.length < 3) return "";
    return `rco:${parts[1]}:${parts[2]}`;
  } catch {
    return "";
  }
}

// A comic page change updates the issue's scrobble instead of starting a new
// one. The server keys the page log by the page number and reuses the row.
async function handleComicPage(tabId, newUrl, prevUrl, settings) {
  if (!isComicReader(newUrl)) return false;
  const key = comicIssueKey(newUrl);
  const previousKey = prevUrl ? comicIssueKey(prevUrl) : "";

  if (!key) {
    // A series or chapter index is not reading; end anything still open.
    await stopTab(tabId, prevUrl, settings);
    return true;
  }

  if (previousKey !== key) {
    await stopTab(tabId, prevUrl, settings);
  }
  if (settings.paused || pausedTabs.has(tabId)) return true;
  if (isBlacklisted(newUrl, settings.blacklist)) return true;

  startedTabs.add(tabId);
  scrobbleStart(newUrl, settings.scrobbleBaseUrl, prevUrl);
  updateIcon(tabId, "scrobbled");
  setTimeout(() => updateIcon(tabId, "wait"), 3000);
  return true;
}

function cancelSoundCloudStart(tabId) {
  const timeout = soundcloudTimers.get(tabId);
  if (timeout) clearTimeout(timeout);
  soundcloudTimers.delete(tabId);
  soundcloudPending.delete(tabId);
}

async function stopSoundCloudTrack(tabId, settings) {
  cancelSoundCloudStart(tabId);
  const url = soundcloudTracks.get(tabId);
  if (!url) return;
  soundcloudTracks.delete(tabId);
  await scrobbleStop(url, settings.scrobbleBaseUrl);
}

async function scheduleSoundCloudTrack(tabId, url) {
  const settings = await getSettings();
  if (!url || !isScrobbleable(url) || isBlacklisted(url, settings.blacklist)) {
    await stopSoundCloudTrack(tabId, settings);
    return;
  }
  if (settings.paused || pausedTabs.has(tabId)) {
    await stopSoundCloudTrack(tabId, settings);
    return;
  }
  if (soundcloudTracks.get(tabId) === url) return;
  if (soundcloudPending.get(tabId) === url) return;

  await stopSoundCloudTrack(tabId, settings);
  const delay = getDelayForUrl(url, settings);
  const timeout = setTimeout(() => {
    if (soundcloudTimers.get(tabId) !== timeout) return;
    soundcloudTimers.delete(tabId);
    soundcloudPending.delete(tabId);
    soundcloudTracks.set(tabId, url);
    scrobbleStart(url, settings.scrobbleBaseUrl, currentURLs.get(tabId) || null);
    updateIcon(tabId, "scrobbled");
    setTimeout(() => updateIcon(tabId, "wait"), 3000);
  }, delay * 1000);
  soundcloudTimers.set(tabId, timeout);
  soundcloudPending.set(tabId, url);
}

// ---------------------------------------------------------------------------
// Scrobbling functions
// ---------------------------------------------------------------------------

async function scrobbleStart(url, baseUrl, referrer = null) {
  let endpoint = `${baseUrl}/?source=Firefox&scrobble_url=${encodeURIComponent(url)}`;
  if (referrer) endpoint += `&referrer=${encodeURIComponent(referrer)}`;

  try {
    await fetch(endpoint, { method: "GET" });
    console.log("LifeScrobbler: started", url, referrer ? `(ref: ${referrer})` : "");
  } catch (err) {
    console.error("LifeScrobbler: start failed", url, err);
  }
}

async function scrobbleStop(url, baseUrl) {
  if (!url) return;
  const endpoint = `${baseUrl}/?action=stop&scrobble_url=${encodeURIComponent(url)}`;
  try {
    await fetch(endpoint, { method: "GET" });
    console.log("LifeScrobbler: stopped", url);
  } catch (err) {
    console.error("LifeScrobbler: stop failed", url, err);
  }
}

// Cancel a pending start and end the scrobble for a tab, if one is open.
// reason "view" means the tab lost focus; a no-stop page is left untouched.
async function stopTab(tabId, url, settings, reason = "navigate") {
  // A SoundCloud track keeps playing while the tab is unfocused.
  if (reason !== "view") {
    await stopSoundCloudTrack(tabId, settings);
  }
  if (reason === "view" && url && isNoStop(url, settings)) return;
  const timeout = activeTabs.get(tabId);
  if (timeout) {
    clearTimeout(timeout);
    activeTabs.delete(tabId);
  }
  if (!startedTabs.delete(tabId)) return;
  if (!url || !isScrobbleable(url) || isBlacklisted(url, settings.blacklist)) {
    return;
  }
  await scrobbleStop(url, settings.scrobbleBaseUrl);
}

// Start a scrobble after the configured delay, unless one is pending or open.
function scheduleStart(tabId, url, referrer, settings) {
  if (!isScrobbleable(url)) return;
  if (isSoundCloudPage(url)) return;
  if (settings.paused || pausedTabs.has(tabId)) return;
  if (isBlacklisted(url, settings.blacklist)) return;
  if (activeTabs.has(tabId) || startedTabs.has(tabId)) return;

  const siteDelay = getDelayForUrl(url, settings);
  const timeout = setTimeout(() => {
    // A newer navigation or a stop may have replaced this timer.
    if (activeTabs.get(tabId) !== timeout) return;
    activeTabs.delete(tabId);
    startedTabs.add(tabId);
    scrobbleStart(url, settings.scrobbleBaseUrl, referrer);
    updateIcon(tabId, "scrobbled");
    setTimeout(() => updateIcon(tabId, "wait"), 3000);
  }, siteDelay * 1000);

  activeTabs.set(tabId, timeout);
}

// ---------------------------------------------------------------------------
// Event handlers
// ---------------------------------------------------------------------------

// Main listener: when navigating to a new URL
browser.webNavigation.onCommitted.addListener(async (details) => {
  if (details.frameId !== 0) return; // only main frame
  const tabId = details.tabId;
  const newUrl = details.url;
  const prevUrl = currentURLs.get(tabId) || null;
  currentURLs.set(tabId, newUrl);

  const settings = await getSettings();

  if (await handleComicPage(tabId, newUrl, prevUrl, settings)) return;

  // End the previous page even when the new URL is skipped.
  await stopTab(tabId, prevUrl, settings);
  scheduleStart(tabId, newUrl, prevUrl, settings);
});

// batcave keeps the page in the fragment, which does not commit a navigation.
browser.webNavigation.onReferenceFragmentUpdated.addListener(async (details) => {
  if (details.frameId !== 0) return;
  const tabId = details.tabId;
  const newUrl = details.url;
  const prevUrl = currentURLs.get(tabId) || null;
  currentURLs.set(tabId, newUrl);
  const settings = await getSettings();
  await handleComicPage(tabId, newUrl, prevUrl, settings);
});

browser.webNavigation.onHistoryStateUpdated.addListener(async (details) => {
  if (details.frameId !== 0) return;
  const tabId = details.tabId;
  const newUrl = details.url;
  const prevUrl = currentURLs.get(tabId) || null;
  currentURLs.set(tabId, newUrl);
  const settings = await getSettings();
  await handleComicPage(tabId, newUrl, prevUrl, settings);
});

// Handle tab close (send stop)
browser.tabs.onRemoved.addListener(async (tabId) => {
  const url = currentURLs.get(tabId);
  for (const [windowId, activeId] of activeTabByWindow) {
    if (activeId === tabId) activeTabByWindow.delete(windowId);
  }
  const settings = await getSettings();
  await stopTab(tabId, url, settings);
  currentURLs.delete(tabId);
});

// Handle a tab becoming active: stop the tab it replaced, then resume this one
browser.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  const previousTabId = activeTabByWindow.get(windowId);
  activeTabByWindow.set(windowId, tabId);

  const settings = await getSettings();

  if (previousTabId !== undefined && previousTabId !== tabId) {
    await stopTab(previousTabId, currentURLs.get(previousTabId), settings, "view");
  }

  // A tab in an unfocused window is not being viewed.
  if (focusedWindowId !== null && windowId !== focusedWindowId) return;

  scheduleStart(tabId, currentURLs.get(tabId), null, settings);
});

// Stop the active tab when its window loses focus; resume it on focus gain.
browser.windows.onFocusChanged.addListener(async (windowId) => {
  const previousWindowId = focusedWindowId;
  focusedWindowId = windowId;
  if (previousWindowId === windowId) return;

  const settings = await getSettings();

  if (previousWindowId !== null && previousWindowId !== windowId) {
    const previousTabId = activeTabByWindow.get(previousWindowId);
    if (previousTabId !== undefined) {
      await stopTab(previousTabId, currentURLs.get(previousTabId), settings, "view");
    }
  }

  if (windowId === browser.windows.WINDOW_ID_NONE) return;

  const activeTabId = activeTabByWindow.get(windowId);
  if (activeTabId !== undefined) {
    scheduleStart(activeTabId, currentURLs.get(activeTabId), null, settings);
  }
});

// The content script on a SoundCloud page reports the player's current track.
browser.runtime.onMessage.addListener((message, sender) => {
  if (!message || message.type !== "soundcloud-track") return;
  const tabId = sender.tab && sender.tab.id;
  if (tabId === undefined) return;
  scheduleSoundCloudTrack(tabId, message.url);
});

// Toggle pause via toolbar icon click
browser.browserAction.onClicked.addListener(async (tab) => {
  const settings = await getSettings();
  const tabId = tab.id;
  if (pausedTabs.has(tabId)) {
    pausedTabs.delete(tabId);
    updateIcon(tabId, "wait");
  } else {
    pausedTabs.add(tabId);
    updateIcon(tabId, "paused");
  }
  // Persist pause state
  await browser.storage.local.set({ pausedTabs: Array.from(pausedTabs) });
});

// Restore paused and active tabs on startup
(async function restoreState() {
  const data = await browser.storage.local.get({ pausedTabs: [] });
  for (const tabId of data.pausedTabs) pausedTabs.add(tabId);

  const activeTabsList = await browser.tabs.query({ active: true });
  for (const tab of activeTabsList) {
    activeTabByWindow.set(tab.windowId, tab.id);
  }

  try {
    const focusedWindow = await browser.windows.getLastFocused();
    focusedWindowId = focusedWindow.id;
  } catch {
    focusedWindowId = null;
  }
})();
