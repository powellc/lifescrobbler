// --- SoundCloud current-track reporter ---
// Playing a track inside a set leaves the page URL unchanged, so the tab-based
// scrobbler cannot see it. The player badge carries the current track link;
// report every change and let the background start and stop the scrobble.

(() => {
  let lastUrl = "";
  let timer = null;

  function report() {
    const link = document.querySelector(".playbackSoundBadge__titleLink");
    const url = link && link.href ? link.href : "";
    if (!url || url === lastUrl) return;
    lastUrl = url;
    try {
      browser.runtime.sendMessage({ type: "soundcloud-track", url });
    } catch (err) {
      console.warn("LifeScrobbler: could not report the SoundCloud track", err);
    }
  }

  function schedule() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      report();
    }, 400);
  }

  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["href"],
  });

  report();
  window.addEventListener("pageshow", report);
})();
