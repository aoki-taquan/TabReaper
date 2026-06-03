// TabReaper - background service worker
//
// 最後に見てから一定時間経過したタブを自動で閉じる。
// 除外: 音が出ているタブ / 未保存変更で警告が出るタブ(beforeunload 能動 probe) /
//       フォーカス中ウィンドウのアクティブタブ / ピン留め / システムページ / ユーザー指定ドメイン。
//
// 設計原則:
//  - ネットワーク送信ゼロ・サードパーティ依存ゼロ
//  - storage には tabId→最終閲覧時刻 と設定のみ。URL/タイトルは保存しない
//  - MV3 SW は停止するため状態は storage に永続化し、判定は chrome.alarms で起こす

const ALARM_NAME = "tabreaper-sweep";
const NONE = chrome.windows.WINDOW_ID_NONE;

const DEFAULT_SETTINGS = {
  timeoutMinutes: 30,
  checkIntervalMinutes: 1,
  excludePinned: true,
  excludeDomains: [], // 例: "localhost", "docs.google.com"
  // バックグラウンド(非フォーカス)ウィンドウのアクティブタブも閉じる対象にする。
  // ON にすると放置されたバックグラウンドウィンドウは丸ごと閉じ得る。
  // 常に保護されるのは「フォーカス中ウィンドウのアクティブタブ(=今見ているタブ)」のみ。
  // Chrome 全体が別アプリの裏にある間も、30 分放置タブは閉じてよいという方針。
  reapBackgroundWindows: true,
};

// 注入・閉鎖の対象外にするスキーム(システム/特権ページ)
const RESTRICTED_SCHEMES = [
  "chrome:",
  "chrome-extension:",
  "chrome-search:",
  "chrome-untrusted:",
  "devtools:",
  "edge:",
  "about:",
  "view-source:",
];

// --- 直列化ロック -----------------------------------------------------------
// storage の read-modify-write は非アトミック。複数イベントが並行発火すると
// 古いスナップショットを書き戻して取りこぼす。状態を触る処理は全てこのロックで
// 直列化する(MV3 SW インスタンス内のメモリチェーン。SW 停止時は並行性も無い)。
let _lock = Promise.resolve();
function withLock(fn) {
  const result = _lock.then(fn, fn);
  _lock = result.then(
    () => {},
    () => {}
  );
  return result;
}

// --- storage ヘルパ ---------------------------------------------------------

async function getSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

async function getLastSeen() {
  const { lastSeen } = await chrome.storage.local.get("lastSeen");
  return lastSeen || {};
}

async function setLastSeen(lastSeen) {
  await chrome.storage.local.set({ lastSeen });
}

async function getActiveByWindow() {
  const { activeByWindow } = await chrome.storage.local.get("activeByWindow");
  return activeByWindow || {};
}

async function setActiveByWindow(activeByWindow) {
  await chrome.storage.local.set({ activeByWindow });
}

async function getLastFocusedWindowId() {
  const { lastFocusedWindowId } = await chrome.storage.local.get(
    "lastFocusedWindowId"
  );
  return lastFocusedWindowId == null ? NONE : lastFocusedWindowId;
}

async function setLastFocusedWindowId(id) {
  await chrome.storage.local.set({ lastFocusedWindowId: id });
}

// 現在時刻。SW では Date.now() が利用可能。
function now() {
  return Date.now();
}

// フォーカス中ウィンドウ ID を取得(無ければ NONE)。
async function getFocusedWindowId() {
  try {
    const win = await chrome.windows.getLastFocused();
    if (win && win.focused) return win.id;
  } catch {
    /* ignore */
  }
  return NONE;
}

// --- 初期化 -----------------------------------------------------------------

async function ensureAlarm() {
  const settings = await getSettings();
  // Chrome 本番は periodInMinutes の最小を 1 分に丸める。下限を 1 に揃える。
  const period = Math.max(1, settings.checkIntervalMinutes || 1);
  await chrome.alarms.create(ALARM_NAME, { periodInMinutes: period });
}

// 既存タブを seed し、現存しない tabId のエントリを一掃する(storage 肥大・誤紐付け防止)。
// 未訪問タブも作成時刻相当(=現在時刻)からカウント開始する。
async function seedExistingTabs() {
  const tabs = await chrome.tabs.query({});
  const lastSeen = await getLastSeen();
  const activeByWindow = {};
  const present = new Set();
  const t = now();
  for (const tab of tabs) {
    if (tab.id == null) continue;
    present.add(String(tab.id));
    if (lastSeen[tab.id] == null) lastSeen[tab.id] = t;
    if (tab.active && tab.windowId != null) activeByWindow[tab.windowId] = tab.id;
  }
  // reconciliation: 現存しないタブの時刻を削除
  for (const key of Object.keys(lastSeen)) {
    if (!present.has(key)) delete lastSeen[key];
  }
  await setLastSeen(lastSeen);
  await setActiveByWindow(activeByWindow);
  await setLastFocusedWindowId(await getFocusedWindowId());
}

chrome.runtime.onInstalled.addListener(() => {
  withLock(async () => {
    const { settings } = await chrome.storage.local.get("settings");
    if (!settings) await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
    await seedExistingTabs();
  })
    .then(ensureAlarm)
    .catch((err) => console.error("[TabReaper] onInstalled failed:", err));
});

chrome.runtime.onStartup.addListener(() => {
  withLock(seedExistingTabs)
    .then(ensureAlarm)
    .catch((err) => console.error("[TabReaper] onStartup failed:", err));
});

// --- 閲覧時刻の記録 ---------------------------------------------------------

// タブが新規作成されたら作成時刻を記録(未訪問タブは作成時刻からカウント)。
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.id == null) return;
  withLock(async () => {
    const lastSeen = await getLastSeen();
    if (lastSeen[tab.id] == null) {
      lastSeen[tab.id] = now();
      await setLastSeen(lastSeen);
    }
  }).catch((err) => console.error("[TabReaper] onCreated failed:", err));
});

// タブが閉じられたら stale エントリを掃除(storage 肥大・誤紐付け防止)。
chrome.tabs.onRemoved.addListener((tabId) => {
  withLock(async () => {
    const lastSeen = await getLastSeen();
    if (tabId in lastSeen) {
      delete lastSeen[tabId];
      await setLastSeen(lastSeen);
    }
    const activeByWindow = await getActiveByWindow();
    let changed = false;
    for (const [win, id] of Object.entries(activeByWindow)) {
      if (Number(id) === tabId) {
        delete activeByWindow[win];
        changed = true;
      }
    }
    if (changed) await setActiveByWindow(activeByWindow);
  }).catch((err) => console.error("[TabReaper] onRemoved failed:", err));
});

// タブ切り替え(同一ウィンドウ内): 直前のアクティブタブに「離れた時刻」を刻む。
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  withLock(async () => {
    const t = now();
    const lastSeen = await getLastSeen();
    const activeByWindow = await getActiveByWindow();

    const prev = activeByWindow[windowId];
    if (prev != null && Number(prev) !== tabId) {
      lastSeen[prev] = t; // 直前まで見ていたタブは今この瞬間に離れた
    }
    lastSeen[tabId] = t; // 新しくアクティブになったタブも更新
    activeByWindow[windowId] = tabId;

    await setLastSeen(lastSeen);
    await setActiveByWindow(activeByWindow);
  }).catch((err) => console.error("[TabReaper] onActivated failed:", err));
});

// ウィンドウのフォーカス移動: 直前にフォーカスしていたウィンドウのアクティブタブに
// 「離れた時刻」を刻む。離れたウィンドウだけを対象にすることで、ブラウザ全体を
// 離れた(windowId===NONE)場合に時計が止まらず正しく経過する。
chrome.windows.onFocusChanged.addListener((windowId) => {
  withLock(async () => {
    const t = now();
    const prev = await getLastFocusedWindowId();
    await setLastFocusedWindowId(windowId);
    if (prev === NONE || prev === windowId) return;

    const activeByWindow = await getActiveByWindow();
    const leftTabId = activeByWindow[prev];
    if (leftTabId == null) return;
    const lastSeen = await getLastSeen();
    lastSeen[leftTabId] = t;
    await setLastSeen(lastSeen);
  }).catch((err) => console.error("[TabReaper] onFocusChanged failed:", err));
});

// --- 判定ロジック -----------------------------------------------------------

function getHostname(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function isRestrictedUrl(url) {
  if (!url) return true; // url 不明なページは安全側で対象外
  return RESTRICTED_SCHEMES.some((s) => url.startsWith(s));
}

// ドメイン除外: 完全一致 or サブドメイン一致("example.com" は "a.example.com" も含む)
function matchesExcludeDomain(hostname, domains) {
  if (!hostname) return false;
  return domains.some((dom) => {
    if (!dom) return false;
    return hostname === dom || hostname.endsWith("." + dom);
  });
}

// MAIN world で実行される probe 本体。
// ページが「閉じる際に警告を出す状態」か(=未保存変更等)を best-effort で判定する。
//  - window.onbeforeunload に関数が設定されている(レガシーな戻り値スタイル)
//  - 合成 beforeunload で preventDefault() が呼ばれる
//  - 合成 beforeunload で returnValue に非空値が代入される
// いずれかなら警告ありとみなす。ブラウザの実ダイアログ条件と完全一致はしない点に注意。
function beforeUnloadProbe() {
  try {
    let warned = false;
    if (typeof window.onbeforeunload === "function") warned = true;

    const e = new Event("beforeunload", { cancelable: true });
    // 旧スタイル e.returnValue = "メッセージ" を捕捉するため setter を差し替える
    Object.defineProperty(e, "returnValue", {
      configurable: true,
      get() {
        return "";
      },
      set(v) {
        if (v !== "" && v != null && v !== false) warned = true;
      },
    });
    window.dispatchEvent(e);
    if (e.defaultPrevented) warned = true;
    return warned;
  } catch (err) {
    // 何かあれば安全側で「警告あり=閉じない」を返す
    return true;
  }
}

// 1タブに対して beforeunload probe を実行。
// 注入できない/失敗した場合は安全側で true(=閉じない)を返す。
async function probeBeforeUnload(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: beforeUnloadProbe,
    });
    if (results && results.length > 0) {
      return Boolean(results[0].result);
    }
    return true;
  } catch (err) {
    return true; // 注入失敗時は保護
  }
}

// 閉じる直前の最終チェック付きで実際にタブを閉じる。
async function closeTabSafely(tabId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return; // 既に閉じている
  }
  // probe と remove の間の競合対策: 直前に状態を再確認
  if (tab.audible) return;
  // フォーカス中ウィンドウのアクティブタブだけは絶対に閉じない
  // (バックグラウンドウィンドウのアクティブタブは reapBackgroundWindows 次第で閉じ得る)
  if (tab.active) {
    const focused = await getFocusedWindowId();
    if (focused !== NONE && tab.windowId === focused) return;
  }
  // ブラウザが意図せず終了するのを防ぐ: 全体で残りタブが1枚なら閉じない。
  // (ウィンドウ単位の丸ごと閉鎖は許容するが、最後の1枚=Chrome 終了は防ぐ)
  const all = await chrome.tabs.query({});
  if (all.length <= 1) return;
  try {
    await chrome.tabs.remove(tabId);
  } catch {
    // 既に閉じている等は無視
  }
}

// メインの掃除処理。
async function sweep() {
  const settings = await getSettings();
  const timeoutMs = Math.max(1, settings.timeoutMinutes) * 60 * 1000;
  const excludeDomains = (settings.excludeDomains || [])
    .map((d) => String(d).trim().toLowerCase())
    .filter(Boolean);

  // 候補抽出と seed 書き込みはロック下で(他イベントとの競合回避)。
  // probe / close は時間がかかるためロック外で行う。
  const candidates = await withLock(async () => {
    const t = now();
    const tabs = await chrome.tabs.query({});
    const lastSeen = await getLastSeen();
    const focusedWindowId = await getFocusedWindowId();

    const cands = [];
    let seedChanged = false;

    for (const tab of tabs) {
      if (tab.id == null) continue;

      if (tab.active) {
        // フォーカス中ウィンドウのアクティブタブ = 見ている最中。時刻更新して保護。
        if (tab.windowId === focusedWindowId) {
          lastSeen[tab.id] = t;
          seedChanged = true;
          continue;
        }
        // 非フォーカスウィンドウのアクティブタブ。設定 OFF の時だけ保護。
        // ON なら 30 分放置されていれば閉じ得る(Chrome 全体が別アプリの裏でも同様)。
        if (!settings.reapBackgroundWindows) continue;
        // 通常判定へ落として閉じ得る対象にする。
      }

      // lastSeen が無いタブは seed して今回は見送る(満了まで猶予を与える)
      if (lastSeen[tab.id] == null) {
        lastSeen[tab.id] = t;
        seedChanged = true;
        continue;
      }

      // 除外条件(probe 前に弾けるもの)
      if (tab.audible) continue;
      if (settings.excludePinned && tab.pinned) continue;
      if (isRestrictedUrl(tab.url)) continue;
      if (matchesExcludeDomain(getHostname(tab.url || ""), excludeDomains)) continue;

      const age = t - lastSeen[tab.id];
      if (age < timeoutMs) continue;

      cands.push({ id: tab.id, discarded: Boolean(tab.discarded) });
    }

    if (seedChanged) await setLastSeen(lastSeen);
    return cands;
  });

  // 候補を処理。discarded タブは未保存状態を持たないので probe 不要で閉じる。
  for (const c of candidates) {
    if (!c.discarded) {
      const wouldWarn = await probeBeforeUnload(c.id);
      if (wouldWarn) continue;
    }
    await closeTabSafely(c.id);
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    sweep().catch((err) => console.error("[TabReaper] sweep failed:", err));
  }
});

// スリープ/ロックからの復帰時の取りこぼし対策。
// MV3 の periodic alarm は OS スリープ中に停止し、復帰後の再開が不安定で
// (特に長時間スリープ)、次の発火まで sweep が走らないことがある。
// idle が active に戻った瞬間に alarm を貼り直し、sweep を即時実行して回収する。
// idle/locked からの復帰はいずれも "active" として通知される。
chrome.idle.onStateChanged.addListener((state) => {
  if (state !== "active") return;
  ensureAlarm().catch((err) =>
    console.error("[TabReaper] ensureAlarm (idle) failed:", err)
  );
  sweep().catch((err) =>
    console.error("[TabReaper] sweep (idle) failed:", err)
  );
});

// 設定変更を即時反映(チェック間隔が変わったらアラーム再作成)
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.settings) {
    ensureAlarm().catch((err) =>
      console.error("[TabReaper] ensureAlarm failed:", err)
    );
  }
});

// SW がコールドスタートした時もアラームを確実に用意する
ensureAlarm().catch((err) => console.error("[TabReaper] init failed:", err));
