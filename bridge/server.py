import asyncio
import json
import logging
import os
import re
import subprocess
import sys
import uuid
from typing import Any
from urllib.parse import urlparse

if sys.platform == "win32":
    import winreg

try:
    from mcp.server.mcpserver import MCPServer as _MCPServer
except ImportError:  # mcp 1.x fallback
    from mcp.server.fastmcp import FastMCP as _MCPServer  # type: ignore

try:
    from websockets.asyncio.server import ServerConnection, serve
except ImportError:  # websockets < 13 fallback
    from websockets.server import WebSocketServerProtocol as ServerConnection  # type: ignore
    from websockets import serve  # type: ignore

# MCP stdio uses stdout for JSON-RPC; send all logs to stderr.
logging.basicConfig(
    level=logging.INFO,
    format="[bridge] %(levelname)s: %(message)s",
    stream=sys.stderr,
)
logger = logging.getLogger("samsung-browser-bridge")

WS_HOST = os.getenv("BRIDGE_HOST", "127.0.0.1")
WS_PORT = int(os.getenv("BRIDGE_PORT", "8765"))
COMMAND_TIMEOUT_SEC = 15.0
NAV_TIMEOUT_SEC = 20.0
LAUNCH_WAIT_SEC = 15.0
RECONNECT_WAIT_SEC = 3.5

mcp = _MCPServer("samsung-browser-bridge")

_extension_ws: ServerConnection | None = None
_extension_connected = asyncio.Event()
_launch_lock = asyncio.Lock()
_pending_requests: dict[str, asyncio.Future[dict[str, Any]]] = {}


def _normalize_http_url(url: str) -> tuple[str | None, str | None]:
    raw = (url or "").strip()
    if not raw:
        return None, "URL cannot be empty."
    if "://" not in raw:
        parsed_raw = urlparse(raw)
        if parsed_raw.scheme and not re.match(r"^[A-Za-z0-9.-]+:\d+([/?#]|$)", raw):
            return None, f"Invalid or disallowed URL: {url}. Only http:// and https:// URLs are allowed."
        raw = f"https://{raw}"
    parsed = urlparse(raw)
    if parsed.scheme not in ("http", "https") or not parsed.netloc or not parsed.hostname:
        return None, f"Invalid or disallowed URL: {url}. Only http:// and https:// URLs are allowed."
    return raw, None


KNOWN_BROWSERS: list[tuple[str, str, list[str]]] = [
    (
        "Samsung Internet",
        "samsunginternet.exe",
        [
            r"C:\Program Files\Samsung\Internet\Application\samsunginternet.exe",
            r"C:\Program Files (x86)\Samsung\Internet\Application\samsunginternet.exe",
            r"%LOCALAPPDATA%\Samsung\Internet\Application\samsunginternet.exe",
        ],
    ),
    (
        "Google Chrome",
        "chrome.exe",
        [
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
            r"%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe",
        ],
    ),
    (
        "Microsoft Edge",
        "msedge.exe",
        [
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        ],
    ),
    (
        "Brave",
        "brave.exe",
        [
            r"C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe",
            r"%LOCALAPPDATA%\BraveSoftware\Brave-Browser\Application\brave.exe",
        ],
    ),
    (
        "Naver Whale",
        "whale.exe",
        [
            r"C:\Program Files\Naver\Naver Whale\Application\whale.exe",
            r"%LOCALAPPDATA%\Naver\Naver Whale\Application\whale.exe",
        ],
    ),
]


def _find_browser_exe() -> tuple[str | None, str | None, str | None]:
    """Return (executable_path, image_name, display_name) for the target Chromium browser."""
    for env_key in ("BROWSER_PATH", "SAMSUNG_BROWSER_PATH"):
        env_path = os.getenv(env_key, "").strip()
        if env_path and os.path.isfile(env_path):
            image_name = os.path.basename(env_path)
            return env_path, image_name, image_name

    for display_name, image_name, fallback_templates in KNOWN_BROWSERS:
        if sys.platform == "win32":
            subkey = rf"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{image_name}"
            for hive in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
                try:
                    with winreg.OpenKey(hive, subkey) as key:
                        val, _ = winreg.QueryValueEx(key, "")
                        if val and os.path.isfile(val):
                            return val, image_name, display_name
                except OSError:
                    continue

        for template in fallback_templates:
            path = os.path.expandvars(template)
            if os.path.isfile(path):
                return path, image_name, display_name

    return None, None, None


def _is_browser_running_sync(target_image: str | None = None) -> bool:
    if sys.platform != "win32":
        return False
    target_names = (
        {target_image.lower()}
        if target_image
        else {image_name.lower() for _, image_name, _ in KNOWN_BROWSERS}
    )
    try:
        proc = subprocess.run(
            ["tasklist", "/FO", "CSV", "/NH"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            errors="ignore",
            timeout=5,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        for line in (proc.stdout or "").splitlines():
            if not line.startswith('"'):
                continue
            name = line.split('"', 2)[1].lower()
            if name in target_names:
                return True
        return False
    except Exception as exc:
        logger.warning("Failed to check running processes: %s", exc)
        return False


BACKGROUND_UNTHROTTLE_FLAGS = [
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
]


def _should_disable_bg_throttling() -> bool:
    val = os.getenv("BRIDGE_DISABLE_BG_THROTTLING", "1").strip().lower()
    return val not in ("0", "false", "no", "off")


def _build_launch_command(exe: str, startup_url: str = "") -> list[str]:
    cmd = [exe]
    if _should_disable_bg_throttling():
        cmd.extend(BACKGROUND_UNTHROTTLE_FLAGS)
    if startup_url:
        cmd.append(startup_url)
    return cmd


def _spawn_browser_sync(startup_url: str = "") -> tuple[bool, str, str]:
    exe, _image, display_name = _find_browser_exe()
    if exe:
        cmd = _build_launch_command(exe, startup_url)
        target = exe
        label = display_name or os.path.basename(exe)
    elif sys.platform == "win32":
        cmd = ["explorer.exe", r"shell:AppsFolder\Internet"]
        target = r"shell:AppsFolder\Internet"
        label = "Samsung Internet"
    else:
        return False, "", "Browser auto-launch is only supported on Windows."

    try:
        creationflags = getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(
            subprocess, "CREATE_NEW_PROCESS_GROUP", 0
        )
        subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=True,
            creationflags=creationflags,
        )
        return True, target, label
    except Exception as exc:
        return False, label, str(exc)


async def _ensure_browser_connected(
    auto_launch: bool = True, startup_url: str = ""
) -> tuple[bool, dict[str, Any]]:
    if _extension_ws is not None:
        return True, {"already_running": True}

    async with _launch_lock:
        if _extension_ws is not None:
            return True, {"already_running": True}

        _exe, target_image, target_label = _find_browser_exe()
        running = await asyncio.to_thread(_is_browser_running_sync, target_image)
        if running:
            try:
                await asyncio.wait_for(_extension_connected.wait(), timeout=RECONNECT_WAIT_SEC)
                return True, {"already_running": True}
            except asyncio.TimeoutError:
                return False, {
                    "ok": False,
                    "error": (
                        f"{target_label or 'A Chromium browser'} is running, but the bridge extension "
                        "is not connected. Reload/enable the extension in the browser extensions page."
                    ),
                }

        if not auto_launch:
            return False, {
                "ok": False,
                "error": (
                    "Browser extension is not connected. "
                    "Make sure a Chromium browser is open and the extension is loaded."
                ),
            }

        ok, target, label = await asyncio.to_thread(_spawn_browser_sync, startup_url)
        if not ok:
            return False, {
                "ok": False,
                "error": f"Failed to launch {target or 'browser'}: {label}",
            }

        logger.info("Launched %s (%s); waiting for extension...", label, target)
        try:
            await asyncio.wait_for(_extension_connected.wait(), timeout=LAUNCH_WAIT_SEC)
            return True, {"launched": True, "browser": label, "executable": target}
        except asyncio.TimeoutError:
            return False, {
                "ok": False,
                "launched": True,
                "browser": label,
                "executable": target,
                "error": (
                    f"Launched {label} ({target}), but the bridge extension "
                    f"did not connect within {LAUNCH_WAIT_SEC:.0f}s."
                ),
            }


async def _ws_handler(websocket: ServerConnection) -> None:
    global _extension_ws
    _extension_ws = websocket
    _extension_connected.set()
    logger.info("Browser extension connected.")

    try:
        async for raw_message in websocket:
            try:
                data = json.loads(raw_message)
            except json.JSONDecodeError:
                continue

            if data.get("type") == "ping":
                await websocket.send(json.dumps({"type": "pong"}))
                continue

            request_id = data.get("request_id")
            if request_id and request_id in _pending_requests:
                future = _pending_requests.pop(request_id)
                if not future.done():
                    future.set_result(data.get("result", {}))
    except Exception as exc:
        logger.warning("WebSocket connection closed with error: %s", exc)
    finally:
        if _extension_ws is websocket:
            _extension_ws = None
            _extension_connected.clear()
        for req_id, future in list(_pending_requests.items()):
            if not future.done():
                future.set_exception(ConnectionError("Browser extension disconnected."))
            _pending_requests.pop(req_id, None)
        logger.info("Browser extension disconnected.")


async def _send_command(
    action: str,
    params: dict[str, Any] | None = None,
    timeout: float = COMMAND_TIMEOUT_SEC,
    auto_launch: bool = True,
) -> str:
    if _extension_ws is None:
        connected, info = await _ensure_browser_connected(auto_launch=auto_launch)
        if not connected:
            return json.dumps(info, ensure_ascii=False)

    request_id = str(uuid.uuid4())
    loop = asyncio.get_running_loop()
    future: asyncio.Future[dict[str, Any]] = loop.create_future()
    _pending_requests[request_id] = future

    payload = {
        "request_id": request_id,
        "action": action,
        "params": params or {},
    }

    try:
        await _extension_ws.send(json.dumps(payload, ensure_ascii=False))
        result = await asyncio.wait_for(future, timeout=timeout)
        return json.dumps(result, ensure_ascii=False)
    except asyncio.TimeoutError:
        _pending_requests.pop(request_id, None)
        return json.dumps(
            {"ok": False, "error": f"Timed out waiting for browser response ({timeout}s)."},
            ensure_ascii=False,
        )
    except Exception as exc:
        _pending_requests.pop(request_id, None)
        return json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False)


@mcp.tool()
async def get_page_snapshot(tab_id: int | None = None) -> str:
    """Capture a lightweight JSON snapshot of the target browser tab (defaults to active tab; pass tab_id to read a background tab without switching focus)."""
    params: dict[str, Any] = {"tab_id": tab_id} if tab_id is not None else {}
    return await _send_command("get_snapshot", params)


@mcp.tool()
async def click_element(id: str, confirm: bool = False, tab_id: int | None = None) -> str:
    """Click an interactive element by its snapshot ID (e.g. 'e1'). Pass tab_id to act on a background tab. Set confirm=True only after user confirmation if a sensitive action flag was returned."""
    params: dict[str, Any] = {"id": id, "confirm": confirm}
    if tab_id is not None:
        params["tab_id"] = tab_id
    return await _send_command("click", params)


@mcp.tool()
async def type_text(
    id: str,
    text: str,
    append: bool = False,
    press_enter: bool = False,
    tab_id: int | None = None,
) -> str:
    """Type text into an input, textarea, select, or contenteditable element by its snapshot ID (e.g. 'e2'), or pass id=''/'active' to type into the currently focused element. Supports append=True, press_enter=True, and background tab_id. Uses native insertText events for rich editors like Notion. Password fields are blocked."""
    params: dict[str, Any] = {
        "id": id,
        "text": text,
        "append": append,
        "press_enter": press_enter,
    }
    if tab_id is not None:
        params["tab_id"] = tab_id
    return await _send_command("type", params)


@mcp.tool()
async def press_key(
    key: str,
    id: str = "",
    modifiers: list[str] | None = None,
    confirm: bool = False,
    tab_id: int | None = None,
) -> str:
    """Dispatch a keyboard event (e.g. 'Enter', 'Escape', 'Tab', 'Backspace', 'ArrowDown', 'a') to an element by snapshot ID or the currently focused element (id=''). Supports modifiers like ['Control', 'Shift', 'Alt', 'Meta'] and background tab_id."""
    params: dict[str, Any] = {
        "key": key,
        "id": id,
        "modifiers": modifiers or [],
        "confirm": confirm,
    }
    if tab_id is not None:
        params["tab_id"] = tab_id
    return await _send_command("press_key", params)


@mcp.tool()
async def launch_browser(url: str = "") -> str:
    """Launch Samsung Internet if it is not running and wait for the bridge extension to connect. Optionally open or navigate to an http/https URL."""
    normalized_url = ""
    if url.strip():
        normalized_url, err = _normalize_http_url(url)
        if err or not normalized_url:
            return json.dumps({"ok": False, "error": err}, ensure_ascii=False)

    if _extension_ws is not None:
        if normalized_url:
            return await _send_command(
                "navigate",
                {"url": normalized_url, "wait_until_loaded": True},
                timeout=NAV_TIMEOUT_SEC,
            )
        return json.dumps(
            {"ok": True, "already_running": True, "connected": True},
            ensure_ascii=False,
        )

    connected, info = await _ensure_browser_connected(
        auto_launch=True,
        startup_url=normalized_url,
    )
    if not connected:
        return json.dumps(info, ensure_ascii=False)
    return json.dumps({"ok": True, "connected": True, **info}, ensure_ascii=False)


@mcp.tool()
async def navigate(
    url: str, wait_until_loaded: bool = True, tab_id: int | None = None
) -> str:
    """Navigate the active tab (or specified tab_id in the background) to an http/https URL (auto-prepends https:// if missing). Launches Samsung Internet if closed."""
    normalized_url, err = _normalize_http_url(url)
    if err or not normalized_url:
        return json.dumps({"ok": False, "error": err}, ensure_ascii=False)
    params: dict[str, Any] = {"url": normalized_url, "wait_until_loaded": wait_until_loaded}
    if tab_id is not None:
        params["tab_id"] = tab_id
    return await _send_command("navigate", params, timeout=NAV_TIMEOUT_SEC)


@mcp.tool()
async def open_new_tab(
    url: str = "",
    active: bool = True,
    window_id: int | None = None,
    wait_until_loaded: bool = True,
) -> str:
    """Open a new browser tab (set active=False for a background tab), optionally targeting a window_id and loading an http/https URL. Launches Samsung Internet if closed."""
    normalized_url = ""
    if url.strip():
        normalized_url, err = _normalize_http_url(url)
        if err or not normalized_url:
            return json.dumps({"ok": False, "error": err}, ensure_ascii=False)
    params: dict[str, Any] = {
        "url": normalized_url,
        "active": active,
        "wait_until_loaded": wait_until_loaded,
    }
    if window_id is not None:
        params["window_id"] = window_id
    return await _send_command("open_new_tab", params, timeout=NAV_TIMEOUT_SEC)


@mcp.tool()
async def open_new_window(
    url: str = "",
    focused: bool = True,
    state: str = "normal",
    wait_until_loaded: bool = True,
) -> str:
    """Open a separate browser window (optionally unfocused or minimized for background work) with an optional http/https URL. Launches Samsung Internet if closed."""
    normalized_state = (state or "normal").strip().lower()
    if normalized_state not in ("normal", "minimized", "maximized"):
        return json.dumps(
            {
                "ok": False,
                "error": f"Invalid window state '{state}'. Allowed values: normal, minimized, maximized.",
            },
            ensure_ascii=False,
        )

    normalized_url = ""
    if url.strip():
        normalized_url, err = _normalize_http_url(url)
        if err or not normalized_url:
            return json.dumps({"ok": False, "error": err}, ensure_ascii=False)

    return await _send_command(
        "open_new_window",
        {
            "url": normalized_url,
            "focused": focused,
            "state": normalized_state,
            "wait_until_loaded": wait_until_loaded,
        },
        timeout=NAV_TIMEOUT_SEC,
    )


@mcp.tool()
async def list_tabs(window_id: int | None = None) -> str:
    """List open browser tabs with tab_id, window_id, active status, title, and URL. Optionally filter by window_id."""
    params: dict[str, Any] = {"window_id": window_id} if window_id is not None else {}
    return await _send_command("list_tabs", params)


@mcp.tool()
async def close_tab(tab_id: int) -> str:
    """Close a browser tab by its tab_id."""
    return await _send_command("close_tab", {"tab_id": tab_id})


@mcp.tool()
async def get_bookmarks(query: str = "", limit: int = 100) -> str:
    """List browser bookmarks as a flat JSON array, optionally filtered by a case-insensitive substring query across title, URL, and folder."""
    return await _send_command("get_bookmarks", {"query": query, "limit": limit})


@mcp.tool()
async def open_bookmark(
    bookmark_id: str = "",
    query: str = "",
    new_tab: bool = False,
    active: bool = True,
    tab_id: int | None = None,
    wait_until_loaded: bool = True,
) -> str:
    """Open a bookmark by bookmark_id or unique query match (returns candidates if ambiguous). Set new_tab=True to open in a new tab (active=False for background), or pass tab_id to navigate an existing tab."""
    params: dict[str, Any] = {
        "bookmark_id": bookmark_id,
        "query": query,
        "new_tab": new_tab,
        "active": active,
        "wait_until_loaded": wait_until_loaded,
    }
    if tab_id is not None:
        params["tab_id"] = tab_id
    return await _send_command("open_bookmark", params, timeout=NAV_TIMEOUT_SEC)


async def main() -> None:
    logger.info("Starting WebSocket server on ws://%s:%d", WS_HOST, WS_PORT)
    async with serve(_ws_handler, WS_HOST, WS_PORT):
        await mcp.run_stdio_async()


if __name__ == "__main__":
    asyncio.run(main())
