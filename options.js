document.addEventListener("DOMContentLoaded", restore);
document.getElementById("save").addEventListener("click", save);

function setStatus(message, kind = "") {
  const status = document.getElementById("status");
  status.textContent = message;
  status.className = kind;
}

function restore() {
  browser.storage.local.get(DEFAULT_SETTINGS, (items) => {
    document.getElementById("delay").value = items.delaySeconds;
    document.getElementById("blacklist").value = items.blacklist.join("\n");
    document.getElementById("noStop").value = (items.noStop || []).join("\n");
    document.getElementById("scrobbleBaseUrl").value = items.scrobbleBaseUrl;
    document.getElementById("siteDelays").value = Object.entries(
      items.siteDelays || {},
    )
      .map(([domain, seconds]) => `${domain}=${seconds}`)
      .join("\n");
  });
}

function save() {
  const delaySeconds = Number.parseInt(
    document.getElementById("delay").value,
    10,
  );
  if (!Number.isInteger(delaySeconds) || delaySeconds < 1) {
    setStatus("Delay must be a whole number of seconds.", "error");
    return;
  }

  const rawBaseUrl = document
    .getElementById("scrobbleBaseUrl")
    .value.trim()
    .replace(/\/+$/, "");
  let scrobbleBaseUrl;
  try {
    const parsed = new URL(rawBaseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("unsupported protocol");
    }
    if (parsed.search || parsed.hash) {
      setStatus("Endpoint must not include a query string or fragment.", "error");
      return;
    }
    scrobbleBaseUrl = parsed.toString().replace(/\/+$/, "");
  } catch {
    setStatus("Enter a valid http(s) endpoint URL.", "error");
    return;
  }

  const blacklist = document
    .getElementById("blacklist")
    .value.split("\n")
    .map((entry) => entry.trim())
    .filter(Boolean);

  const noStop = document
    .getElementById("noStop")
    .value.split("\n")
    .map((entry) => entry.trim())
    .filter(Boolean);

  const siteDelays = {};
  for (const line of document.getElementById("siteDelays").value.split("\n")) {
    const [domain, seconds] = line.split("=");
    if (!domain?.trim() || !seconds?.trim()) continue;
    const parsed = Number.parseFloat(seconds);
    if (Number.isFinite(parsed) && parsed > 0) {
      siteDelays[domain.trim()] = parsed;
    }
  }

  browser.storage.local.set(
    { delaySeconds, blacklist, noStop, scrobbleBaseUrl, siteDelays },
    () => {
      setStatus("Settings saved.", "ok");
      setTimeout(() => setStatus(""), 1500);
    },
  );
}
