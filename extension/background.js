const WS_URL = "ws://127.0.0.1:8765";
const KEEPALIVE_ALARM = "ag-bridge-keepalive";
const PING_INTERVAL_MS = 20000;
const RECONNECT_DELAY_MS = 3000;

let socket = null;
let pingTimer = null;
let reconnectTimer = null;

function stopTimers() {
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, RECONNECT_DELAY_MS);
}

function connect() {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }

  try {
    socket = new WebSocket(WS_URL);
  } catch (err) {
    console.warn("[AG Bridge] WebSocket init failed:", err);
    scheduleReconnect();
    return;
  }

  socket.onopen = () => {
    console.log("[AG Bridge] Connected to", WS_URL);
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "ping" }));
      }
    }, PING_INTERVAL_MS);
  };

  socket.onmessage = async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    if (msg.type === "pong") return;
    if (!msg.request_id || !msg.action) return;

    const result = await handleCommand(msg.action, msg.params || {});
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({
          request_id: msg.request_id,
          result,
        })
      );
    }
  };

  socket.onclose = () => {
    stopTimers();
    socket = null;
    scheduleReconnect();
  };

  socket.onerror = () => {
    // onclose will handle cleanup and reconnect
  };
}

async function getActiveTab() {
  let tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tabs.length) {
    tabs = await chrome.tabs.query({ active: true });
  }
  return tabs[0] || null;
}

async function sendToTab(tabId, payload) {
  try {
    return await chrome.tabs.sendMessage(tabId, payload);
  } catch {
    // Tab may have been open before the extension loaded; inject content.js on demand.
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content.js"],
    });
    return await chrome.tabs.sendMessage(tabId, payload);
  }
}

function isAllowedHttpUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function waitForTabLoad(tabId, timeoutMs = 12000) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;

    function finish(result) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      resolve(result);
    }

    function onUpdated(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        finish({ timed_out: false });
      }
    }

    function onRemoved(removedTabId) {
      if (removedTabId === tabId) {
        finish({ timed_out: false, closed: true });
      }
    }

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    timer = setTimeout(() => finish({ timed_out: true }), timeoutMs);
  });
}

function flattenBookmarks(nodes, folderParts = [], out = []) {
  for (const node of nodes || []) {
    if (node.url) {
      out.push({
        id: node.id,
        title: node.title || "",
        url: node.url,
        folder: folderParts.join(" / "),
      });
    } else if (Array.isArray(node.children)) {
      const nextFolder = node.title ? [...folderParts, node.title] : folderParts;
      flattenBookmarks(node.children, nextFolder, out);
    }
  }
  return out;
}

async function waitForCreatedTabIfComplete(tabId, waitPromise) {
  try {
    const current = await chrome.tabs.get(tabId);
    if (current && current.status === "complete" && current.url && current.url !== "about:blank") {
      return { timed_out: false };
    }
  } catch {
    return { timed_out: false, closed: true };
  }
  return await waitPromise;
}

async function resolveTargetTab(tabId) {
  if (tabId !== undefined && tabId !== null && tabId !== "") {
    const numericId = Number(tabId);
    if (!Number.isInteger(numericId)) {
      return { tab: null, error: `Invalid tab_id: ${tabId}` };
    }
    try {
      const tab = await chrome.tabs.get(numericId);
      return { tab, error: null };
    } catch {
      return { tab: null, error: `Tab ${numericId} not found.` };
    }
  }
  const tab = await getActiveTab();
  if (!tab || !tab.id) {
    return { tab: null, error: "No active tab found." };
  }
  return { tab, error: null };
}

async function handleNavigate(params) {
  const url = String(params.url || "").trim();
  if (!isAllowedHttpUrl(url)) {
    return {
      ok: false,
      error: `Invalid or disallowed URL: ${url}. Only http:// and https:// URLs are allowed.`,
    };
  }

  const waitUntilLoaded = params.wait_until_loaded !== false;
  const hasExplicitTabId =
    params.tab_id !== undefined && params.tab_id !== null && params.tab_id !== "";

  let tab = null;
  let tabId;
  let loadResult = { timed_out: false };

  if (hasExplicitTabId) {
    const resolved = await resolveTargetTab(params.tab_id);
    if (!resolved.tab || !resolved.tab.id) {
      return { ok: false, error: resolved.error };
    }
    tab = resolved.tab;
    tabId = tab.id;
    const waitPromise = waitUntilLoaded ? waitForTabLoad(tabId) : null;
    await chrome.tabs.update(tabId, { url });
    if (waitPromise) {
      loadResult = await waitPromise;
    }
  } else {
    tab = await getActiveTab();
    if (!tab || !tab.id) {
      const created = await chrome.tabs.create({ url, active: true });
      tabId = created.id;
      if (waitUntilLoaded && tabId) {
        const waitPromise = waitForTabLoad(tabId);
        loadResult = await waitForCreatedTabIfComplete(tabId, waitPromise);
      }
    } else {
      tabId = tab.id;
      const waitPromise = waitUntilLoaded ? waitForTabLoad(tabId) : null;
      await chrome.tabs.update(tabId, { url });
      if (waitPromise) {
        loadResult = await waitPromise;
      }
    }
  }

  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return {
      ok: false,
      error: "Target tab was closed before navigation completed.",
    };
  }

  return {
    ok: true,
    tab_id: tab.id,
    window_id: tab.windowId,
    url: tab.url || url,
    title: tab.title || "",
    status: tab.status || "",
    timed_out: Boolean(loadResult.timed_out),
  };
}

async function handleOpenNewTab(params) {
  const active = params.active !== false;
  const waitUntilLoaded = params.wait_until_loaded !== false;
  const rawUrl = String(params.url || "").trim();

  if (rawUrl && !isAllowedHttpUrl(rawUrl)) {
    return {
      ok: false,
      error: `Invalid or disallowed URL: ${rawUrl}. Only http:// and https:// URLs are allowed.`,
    };
  }

  const createOpts = rawUrl ? { url: rawUrl, active } : { active };
  if (params.window_id !== undefined && params.window_id !== null && params.window_id !== "") {
    const numericWindowId = Number(params.window_id);
    if (!Number.isInteger(numericWindowId)) {
      return { ok: false, error: `Invalid window_id: ${params.window_id}` };
    }
    createOpts.windowId = numericWindowId;
  }

  const created = await chrome.tabs.create(createOpts);
  let loadResult = { timed_out: false };

  if (rawUrl && waitUntilLoaded && created.id) {
    const waitPromise = waitForTabLoad(created.id);
    loadResult = await waitForCreatedTabIfComplete(created.id, waitPromise);
  }

  let tab = created;
  try {
    tab = await chrome.tabs.get(created.id);
  } catch {
    return {
      ok: false,
      error: "New tab was closed before load completed.",
    };
  }

  return {
    ok: true,
    tab_id: tab.id,
    window_id: tab.windowId,
    url: tab.url || rawUrl,
    title: tab.title || "",
    active: Boolean(tab.active),
    timed_out: Boolean(loadResult.timed_out),
  };
}

async function handleOpenNewWindow(params) {
  const rawUrl = String(params.url || "").trim();
  const focused = params.focused !== false;
  const state = String(params.state || "normal").trim().toLowerCase();
  const waitUntilLoaded = params.wait_until_loaded !== false;

  if (!["normal", "minimized", "maximized"].includes(state)) {
    return {
      ok: false,
      error: `Invalid window state '${state}'. Allowed values: normal, minimized, maximized.`,
    };
  }

  if (rawUrl && !isAllowedHttpUrl(rawUrl)) {
    return {
      ok: false,
      error: `Invalid or disallowed URL: ${rawUrl}. Only http:// and https:// URLs are allowed.`,
    };
  }

  const createOpts = {};
  if (rawUrl) {
    createOpts.url = rawUrl;
  }
  if (state === "minimized") {
    // Chrome throws if focused is combined with state: "minimized".
    createOpts.state = "minimized";
  } else {
    createOpts.focused = focused;
    if (state !== "normal") {
      createOpts.state = state;
    }
  }

  const win = await chrome.windows.create(createOpts);
  let tab = (win.tabs && win.tabs[0]) || null;
  if (!tab && win.id !== undefined) {
    const winTabs = await chrome.tabs.query({ windowId: win.id });
    tab = winTabs[0] || null;
  }

  let loadResult = { timed_out: false };
  if (rawUrl && waitUntilLoaded && tab && tab.id) {
    const waitPromise = waitForTabLoad(tab.id);
    loadResult = await waitForCreatedTabIfComplete(tab.id, waitPromise);
  }

  if (tab && tab.id) {
    try {
      tab = await chrome.tabs.get(tab.id);
    } catch {
      tab = null;
    }
  }

  return {
    ok: true,
    window_id: win.id,
    tab_id: tab ? tab.id : null,
    url: tab ? tab.url || rawUrl : rawUrl,
    title: tab ? tab.title || "" : "",
    focused: Boolean(win.focused),
    state: win.state || state,
    timed_out: Boolean(loadResult.timed_out),
  };
}

async function handleListTabs(params) {
  const queryOpts = {};
  if (params.window_id !== undefined && params.window_id !== null && params.window_id !== "") {
    const numericWindowId = Number(params.window_id);
    if (!Number.isInteger(numericWindowId)) {
      return { ok: false, error: `Invalid window_id: ${params.window_id}` };
    }
    queryOpts.windowId = numericWindowId;
  }

  const tabs = await chrome.tabs.query(queryOpts);
  return {
    ok: true,
    count: tabs.length,
    tabs: tabs.map((t) => ({
      tab_id: t.id,
      window_id: t.windowId,
      index: t.index,
      active: Boolean(t.active),
      title: t.title || "",
      url: t.url || "",
      status: t.status || "",
    })),
  };
}

async function handleCloseTab(params) {
  const numericId = Number(params.tab_id);
  if (
    params.tab_id === undefined ||
    params.tab_id === null ||
    params.tab_id === "" ||
    !Number.isInteger(numericId)
  ) {
    return { ok: false, error: `Invalid tab_id: ${params.tab_id}` };
  }

  await chrome.tabs.remove(numericId);
  return { ok: true, closed_tab_id: numericId };
}

async function handleGetBookmarks(params) {
  const query = String(params.query || "").trim().toLowerCase();
  const limit = Math.max(1, Math.min(Number(params.limit) || 100, 500));

  const tree = await chrome.bookmarks.getTree();
  const all = flattenBookmarks(tree);
  const matched = query
    ? all.filter(
        (b) =>
          b.title.toLowerCase().includes(query) ||
          b.url.toLowerCase().includes(query) ||
          b.folder.toLowerCase().includes(query)
      )
    : all;

  const sliced = matched.slice(0, limit);
  return {
    ok: true,
    total: matched.length,
    returned: sliced.length,
    bookmarks: sliced,
  };
}

async function handleOpenBookmark(params) {
  const bookmarkId =
    params.bookmark_id !== undefined && params.bookmark_id !== null
      ? String(params.bookmark_id).trim()
      : "";
  const query = String(params.query || "").trim();
  const newTab = Boolean(params.new_tab);
  const active = params.active !== false;
  const waitUntilLoaded = params.wait_until_loaded !== false;

  const tree = await chrome.bookmarks.getTree();
  const all = flattenBookmarks(tree);
  let target = null;

  if (bookmarkId) {
    target = all.find((b) => String(b.id) === bookmarkId) || null;
    if (!target) {
      return { ok: false, error: `Bookmark with id '${bookmarkId}' not found.` };
    }
  } else if (query) {
    const q = query.toLowerCase();
    const matches = all.filter(
      (b) =>
        b.title.toLowerCase().includes(q) ||
        b.url.toLowerCase().includes(q) ||
        b.folder.toLowerCase().includes(q)
    );
    if (matches.length === 0) {
      return { ok: false, error: `No bookmarks matched query '${query}'.` };
    }
    if (matches.length === 1) {
      target = matches[0];
    } else {
      const exactTitleMatches = matches.filter((b) => b.title.toLowerCase() === q);
      if (exactTitleMatches.length === 1) {
        target = exactTitleMatches[0];
      } else {
        return {
          ok: false,
          ambiguous: true,
          matches: matches.slice(0, 20),
          error: "Multiple bookmarks matched. Specify bookmark_id from matches.",
        };
      }
    }
  } else {
    return { ok: false, error: "Provide either bookmark_id or query." };
  }

  if (!isAllowedHttpUrl(target.url)) {
    return {
      ok: false,
      error: `Bookmark URL is not allowed (only http/https): ${target.url}`,
      bookmark: target,
    };
  }

  const navResult = newTab
    ? await handleOpenNewTab({
        url: target.url,
        active,
        wait_until_loaded: waitUntilLoaded,
      })
    : await handleNavigate({
        url: target.url,
        tab_id: params.tab_id,
        wait_until_loaded: waitUntilLoaded,
      });

  return {
    ...navResult,
    bookmark: target,
  };
}

async function handleCommand(action, params) {
  try {
    if (action === "navigate") {
      return await handleNavigate(params);
    }
    if (action === "open_new_tab") {
      return await handleOpenNewTab(params);
    }
    if (action === "open_new_window") {
      return await handleOpenNewWindow(params);
    }
    if (action === "list_tabs") {
      return await handleListTabs(params);
    }
    if (action === "close_tab") {
      return await handleCloseTab(params);
    }
    if (action === "get_bookmarks") {
      return await handleGetBookmarks(params);
    }
    if (action === "open_bookmark") {
      return await handleOpenBookmark(params);
    }

    const { tab, error } = await resolveTargetTab(params.tab_id);
    if (!tab || !tab.id) {
      return { ok: false, error: error || "No target tab found." };
    }

    const url = tab.url || "";
    if (/^(chrome|edge|about|internet|brave|whale|vivaldi|arc|chrome-extension):\/\//i.test(url)) {
      return {
        ok: false,
        tab_id: tab.id,
        window_id: tab.windowId,
        error: `Cannot access browser internal page: ${url}`,
      };
    }

    const response = await sendToTab(tab.id, { action, params });
    if (response && typeof response === "object") {
      return {
        ...response,
        tab_id: tab.id,
        window_id: tab.windowId,
      };
    }
    return response;
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  connect();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  connect();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    connect();
  }
});

connect();
