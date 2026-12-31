(() => {
  if (window.__agBridgeInstalled) return;
  window.__agBridgeInstalled = true;

  const INTERACTIVE_SELECTOR = [
    "button",
    "a[href]",
    "input",
    "textarea",
    "select",
    '[role="button"]',
    '[role="link"]',
    '[role="textbox"]',
    '[role="combobox"]',
    '[contenteditable="true"]',
    '[contenteditable=""]',
    '[contenteditable="plaintext-only"]',
    '[data-content-editable-leaf="true"]',
    '[data-content-editable-root="true"]',
  ].join(",");

  const MAX_TEXT_LENGTH = 4000;
  const MAX_ELEMENTS = 150;

  const SENSITIVE_ACTION_PATTERN =
    /결제|주문|구매|송금|이체|제출|삭제|탈퇴|해지|승인|확정|보내기|전송|\b(pay|payment|checkout|purchase|buy|order|submit|delete|remove|transfer|send|confirm|unsubscribe|cancel account)\b/i;

  const elementMap = new Map();

  function cleanText(str, maxLen = 120) {
    if (!str) return "";
    const normalized = String(str).replace(/\s+/g, " ").trim();
    return normalized.length > maxLen ? normalized.slice(0, maxLen) + "…" : normalized;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      parseFloat(style.opacity) === 0
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isPasswordField(el) {
    if (!el) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === "input" && (el.type || "").toLowerCase() === "password") {
      return true;
    }
    const autocomplete = (el.getAttribute("autocomplete") || "").toLowerCase();
    return autocomplete.includes("password");
  }

  function getElementLabel(el) {
    return cleanText(
      el.innerText ||
        el.getAttribute("aria-label") ||
        el.getAttribute("title") ||
        el.getAttribute("placeholder") ||
        (el.tagName.toLowerCase() === "input" && !isPasswordField(el) ? el.value : "")
    );
  }

  function buildElementEntry(el, id, activeEl) {
    const tag = el.tagName.toLowerCase();
    const item = { id, tag };
    if (tag === "input") item.type = (el.type || "text").toLowerCase();

    const role = el.getAttribute("role");
    if (role) item.role = role;

    if (el.isContentEditable) {
      item.contenteditable = true;
    }

    const text = cleanText(el.innerText);
    if (text) item.text = text;

    const ariaLabel = cleanText(el.getAttribute("aria-label"));
    if (ariaLabel && ariaLabel !== text) item.aria_label = ariaLabel;

    const placeholder = cleanText(
      el.getAttribute("placeholder") ||
        el.getAttribute("data-placeholder") ||
        el.getAttribute("aria-placeholder")
    );
    if (placeholder) item.placeholder = placeholder;

    if (tag === "a" && el.href) {
      item.href = cleanText(el.href, 200);
    }

    if ((tag === "input" || tag === "textarea" || tag === "select") && el.value) {
      item.value = isPasswordField(el) ? "[REDACTED]" : cleanText(el.value, 100);
    }

    if (el.disabled) item.disabled = true;
    if (el === activeEl) item.focused = true;

    return item;
  }

  function getSnapshot() {
    elementMap.clear();
    const seen = new Set();
    const activeEl = document.activeElement;
    let activeElementId = null;

    const nodes = document.querySelectorAll(INTERACTIVE_SELECTOR);
    const elements = [];

    for (const el of nodes) {
      if (elements.length >= MAX_ELEMENTS) break;
      if (seen.has(el)) continue;
      const tag = el.tagName.toLowerCase();
      if (tag === "input" && (el.type || "").toLowerCase() === "hidden") continue;
      if (!isVisible(el)) continue;

      seen.add(el);
      const id = `e${elements.length + 1}`;
      elementMap.set(id, el);
      if (el === activeEl) activeElementId = id;

      elements.push(buildElementEntry(el, id, activeEl));
    }

    if (
      activeEl &&
      activeEl.isConnected &&
      !seen.has(activeEl) &&
      (activeEl.isContentEditable ||
        ["input", "textarea", "select"].includes(activeEl.tagName.toLowerCase()))
    ) {
      const id = `e${elements.length + 1}`;
      elementMap.set(id, activeEl);
      activeElementId = id;
      elements.push(buildElementEntry(activeEl, id, activeEl));
    }

    const rawText = document.body ? document.body.innerText || "" : "";
    const normalizedText = rawText
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    const truncated = normalizedText.length > MAX_TEXT_LENGTH;
    const textContent = truncated
      ? normalizedText.slice(0, MAX_TEXT_LENGTH)
      : normalizedText;

    const snapshot = {
      ok: true,
      url: window.location.href,
      title: document.title,
      text: textContent,
      text_truncated: truncated,
      elements,
    };
    if (activeElementId) {
      snapshot.active_element_id = activeElementId;
    }
    return snapshot;
  }

  function clickElement(id, confirm = false) {
    const el = elementMap.get(id);
    if (!el || !el.isConnected) {
      return {
        ok: false,
        error: `Element '${id}' not found or no longer in DOM. Call get_page_snapshot() first.`,
      };
    }

    const label = getElementLabel(el);
    if (!confirm && SENSITIVE_ACTION_PATTERN.test(label)) {
      return {
        ok: false,
        needs_confirmation: true,
        id,
        label,
        reason:
          "Sensitive action detected (payment/submit/delete/etc.). Ask the user for confirmation before retrying with confirm=true.",
      };
    }

    el.scrollIntoView({ block: "center", behavior: "instant" });

    const mouseInit = { bubbles: true, cancelable: true, view: window };
    if (typeof PointerEvent === "function") {
      el.dispatchEvent(new PointerEvent("pointerdown", mouseInit));
    }
    el.dispatchEvent(new MouseEvent("mousedown", mouseInit));
    el.focus();
    if (typeof PointerEvent === "function") {
      el.dispatchEvent(new PointerEvent("pointerup", mouseInit));
    }
    el.dispatchEvent(new MouseEvent("mouseup", mouseInit));
    el.click();

    return {
      ok: true,
      clicked: id,
      label,
    };
  }

  const KEY_ALIASES = {
    enter: { key: "Enter", code: "Enter", keyCode: 13 },
    esc: { key: "Escape", code: "Escape", keyCode: 27 },
    escape: { key: "Escape", code: "Escape", keyCode: 27 },
    tab: { key: "Tab", code: "Tab", keyCode: 9 },
    backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
    delete: { key: "Delete", code: "Delete", keyCode: 46 },
    arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
    arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
    arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
    arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
    space: { key: " ", code: "Space", keyCode: 32 },
  };

  function resolveKeyInfo(rawKey) {
    const str = String(rawKey ?? "");
    if (str === " ") {
      return { key: " ", code: "Space", keyCode: 32 };
    }
    const lower = str.toLowerCase();
    if (KEY_ALIASES[lower]) {
      return KEY_ALIASES[lower];
    }
    if (str.length === 1) {
      const upper = str.toUpperCase();
      let code = "";
      if (upper >= "A" && upper <= "Z") code = `Key${upper}`;
      else if (upper >= "0" && upper <= "9") code = `Digit${upper}`;
      return { key: str, code, keyCode: upper.charCodeAt(0) };
    }
    return { key: str, code: str, keyCode: 0 };
  }

  function dispatchKeyEvents(el, key, modifiers = []) {
    const info = resolveKeyInfo(key);
    const mods = new Set(
      (Array.isArray(modifiers) ? modifiers : []).map((m) => String(m).trim().toLowerCase())
    );
    const ctrlKey = mods.has("control") || mods.has("ctrl");
    const shiftKey = mods.has("shift");
    const altKey = mods.has("alt");
    const metaKey = mods.has("meta") || mods.has("cmd") || mods.has("command");

    const eventInit = {
      key: info.key,
      code: info.code,
      keyCode: info.keyCode,
      which: info.keyCode,
      bubbles: true,
      cancelable: true,
      composed: true,
      ctrlKey,
      shiftKey,
      altKey,
      metaKey,
    };

    const downNotCancelled = el.dispatchEvent(new KeyboardEvent("keydown", eventInit));
    if (info.key === "Enter" || info.key.length === 1) {
      el.dispatchEvent(new KeyboardEvent("keypress", eventInit));
    }
    el.dispatchEvent(new KeyboardEvent("keyup", eventInit));

    return {
      key: info.key,
      default_prevented: !downNotCancelled,
    };
  }

  function setNativeValue(el, value) {
    const proto =
      el.tagName.toLowerCase() === "textarea"
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
    if (descriptor && descriptor.set) {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
  }

  function insertEditableText(el, str, appendMode) {
    const lines = str.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > 0) {
        const beforeText = el.textContent;
        let ok = false;
        try {
          ok = document.execCommand("insertText", false, line);
        } catch {
          ok = false;
        }
        if (!ok && el.textContent === beforeText) {
          if (typeof InputEvent === "function") {
            el.dispatchEvent(
              new InputEvent("beforeinput", {
                bubbles: true,
                cancelable: true,
                inputType: "insertText",
                data: line,
              })
            );
          }
          el.textContent = appendMode || i > 0 ? (el.textContent || "") + line : line;
          if (typeof InputEvent === "function") {
            el.dispatchEvent(
              new InputEvent("input", {
                bubbles: true,
                inputType: "insertText",
                data: line,
              })
            );
          } else {
            el.dispatchEvent(new Event("input", { bubbles: true }));
          }
        }
      }
      if (i < lines.length - 1) {
        dispatchKeyEvents(el, "Enter");
      }
    }
  }

  function typeText(id, text, options = {}) {
    const append = Boolean(options.append);
    const pressEnter = Boolean(options.press_enter);
    const normalizedId = String(id ?? "").trim();

    let el = null;
    if (!normalizedId || normalizedId.toLowerCase() === "active") {
      el = document.activeElement;
      if (!el || el === document.body || el === document.documentElement) {
        return {
          ok: false,
          error: "No focused element found. Click an element or pass a valid snapshot ID.",
        };
      }
    } else {
      el = elementMap.get(normalizedId);
      if (!el || !el.isConnected) {
        return {
          ok: false,
          error: `Element '${normalizedId}' not found or no longer in DOM. Call get_page_snapshot() first.`,
        };
      }
    }

    if (isPasswordField(el)) {
      return {
        ok: false,
        blocked: true,
        error: "Blocked: typing into password fields is not allowed.",
      };
    }

    const tag = el.tagName.toLowerCase();
    el.scrollIntoView({ block: "center", behavior: "instant" });
    el.focus();

    if (tag === "input" || tag === "textarea") {
      const nextValue = append ? `${el.value || ""}${text}` : text;
      setNativeValue(el, nextValue);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      if (pressEnter) {
        dispatchKeyEvents(el, "Enter");
      }
    } else if (tag === "select") {
      const option = Array.from(el.options).find(
        (opt) => opt.value === text || opt.text.trim() === text
      );
      if (!option) {
        return { ok: false, error: `Option '${text}' not found in select '${normalizedId}'.` };
      }
      el.value = option.value;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (el.isContentEditable) {
      const selection = window.getSelection();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(el);
        if (append) {
          range.collapse(false);
        }
        selection.removeAllRanges();
        selection.addRange(range);
      }
      insertEditableText(el, text, append);
      if (pressEnter) {
        dispatchKeyEvents(el, "Enter");
      }
    } else {
      return {
        ok: false,
        error: `Element '${normalizedId || "active"}' (<${tag}>) does not accept text input.`,
      };
    }

    return {
      ok: true,
      typed: normalizedId || "active",
      length: text.length,
      append,
      press_enter: pressEnter,
    };
  }

  function pressKey(key, id = "", modifiers = [], confirm = false) {
    const rawKey = String(key ?? "");
    if (!rawKey) {
      return { ok: false, error: "Key cannot be empty." };
    }

    const normalizedId = String(id ?? "").trim();
    let el = null;
    if (normalizedId) {
      el = elementMap.get(normalizedId);
      if (!el || !el.isConnected) {
        return {
          ok: false,
          error: `Element '${normalizedId}' not found or no longer in DOM. Call get_page_snapshot() first.`,
        };
      }
      el.scrollIntoView({ block: "center", behavior: "instant" });
      el.focus();
    } else {
      el = document.activeElement || document.body;
    }

    const keyInfo = resolveKeyInfo(rawKey);
    const tag = el && el.tagName ? el.tagName.toLowerCase() : "";
    const role = el && el.getAttribute ? (el.getAttribute("role") || "").toLowerCase() : "";
    const isActionable =
      tag === "button" ||
      tag === "a" ||
      role === "button" ||
      role === "link" ||
      (tag === "input" && (el.type || "").toLowerCase() === "submit");

    if (keyInfo.key === "Enter" && isActionable && !confirm) {
      const label = getElementLabel(el);
      if (SENSITIVE_ACTION_PATTERN.test(label)) {
        return {
          ok: false,
          needs_confirmation: true,
          id: normalizedId || "active",
          label,
          reason:
            "Sensitive action detected (payment/submit/delete/etc.). Ask the user for confirmation before retrying with confirm=true.",
        };
      }
    }

    const result = dispatchKeyEvents(el, rawKey, modifiers);
    return {
      ok: true,
      key: result.key,
      target: normalizedId || "active",
      default_prevented: result.default_prevented,
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    const { action, params = {} } = message || {};
    let response;

    if (action === "get_snapshot") {
      response = getSnapshot();
    } else if (action === "click") {
      response = clickElement(params.id, Boolean(params.confirm));
    } else if (action === "type") {
      response = typeText(params.id ?? "", String(params.text ?? ""), {
        append: Boolean(params.append),
        press_enter: Boolean(params.press_enter),
      });
    } else if (action === "press_key") {
      response = pressKey(
        params.key,
        params.id ?? "",
        Array.isArray(params.modifiers) ? params.modifiers : [],
        Boolean(params.confirm)
      );
    } else {
      response = { ok: false, error: `Unknown action: ${action}` };
    }

    sendResponse(response);
    return false;
  });
})();
