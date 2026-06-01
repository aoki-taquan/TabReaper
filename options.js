// TabReaper - options ページのロジック

const DEFAULT_SETTINGS = {
  timeoutMinutes: 30,
  checkIntervalMinutes: 1,
  excludePinned: true,
  excludeDomains: [],
  reapBackgroundWindows: true,
};

const els = {
  timeout: document.getElementById("timeout"),
  interval: document.getElementById("interval"),
  excludePinned: document.getElementById("excludePinned"),
  reapBackgroundWindows: document.getElementById("reapBackgroundWindows"),
  domains: document.getElementById("domains"),
  save: document.getElementById("save"),
  status: document.getElementById("status"),
};

async function load() {
  const { settings } = await chrome.storage.local.get("settings");
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  els.timeout.value = s.timeoutMinutes;
  els.interval.value = s.checkIntervalMinutes;
  els.excludePinned.checked = s.excludePinned;
  els.reapBackgroundWindows.checked = s.reapBackgroundWindows;
  els.domains.value = (s.excludeDomains || []).join("\n");
}

function parseDomains(text) {
  return text
    .split("\n")
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line.length > 0);
}

async function save() {
  const timeoutMinutes = Math.max(
    1,
    Math.min(1440, parseInt(els.timeout.value, 10) || DEFAULT_SETTINGS.timeoutMinutes)
  );
  const checkIntervalMinutes = Math.max(
    1,
    Math.min(60, parseInt(els.interval.value, 10) || DEFAULT_SETTINGS.checkIntervalMinutes)
  );
  const settings = {
    timeoutMinutes,
    checkIntervalMinutes,
    excludePinned: els.excludePinned.checked,
    reapBackgroundWindows: els.reapBackgroundWindows.checked,
    excludeDomains: parseDomains(els.domains.value),
  };
  await chrome.storage.local.set({ settings });

  // 入力欄を正規化後の値で更新
  els.timeout.value = timeoutMinutes;
  els.interval.value = checkIntervalMinutes;

  els.status.textContent = "保存しました";
  setTimeout(() => (els.status.textContent = ""), 2000);
}

els.save.addEventListener("click", save);
load();
