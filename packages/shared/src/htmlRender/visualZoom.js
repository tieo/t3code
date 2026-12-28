import { VISUAL_ZOOM_METHOD } from "./protocol.ts";

// Scale the page in its original layout. The browser still handles hit testing,
// one-finger scrolling and nested scrolling at every magnification.
export function listenForVisualZoom({ move, nested, inline }) {
  let scale = 1;
  const body = document.body;
  const origin = body.style.transformOrigin;
  const initialScale = body.style.scale;

  // An inline WebView must retain vertical drags while its content or an
  // embedded frame can scroll. CSS scale changes don't fire ResizeObserver.
  let previous;
  function reportOverflow() {
    const root = document.documentElement;
    const x = Math.max(root.scrollWidth, body.scrollWidth) > window.innerWidth + 1;
    const y =
      !!document.querySelector("iframe") ||
      Math.max(root.scrollHeight, body.scrollHeight) > window.innerHeight + 1;
    const message = JSON.stringify({ type: "t3-html-render-overflow", x, y });
    if (previous === message) return;
    previous = message;
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
    window.ReactNativeWebView.postMessage(message);
  }
  const nativeInline = nested && window.parent === window && window.ReactNativeWebView;
  if (nativeInline) {
    const observer = new ResizeObserver(reportOverflow);
    observer.observe(document.documentElement);
    observer.observe(body);
    window.addEventListener("resize", reportOverflow);
  }

  function report() {
    if (nativeInline) reportOverflow();
    if (window.parent !== window)
      window.parent.postMessage({ method: VISUAL_ZOOM_METHOD, scale }, "*");
  }
  report();

  // Nested sandboxes receive gestures exclusively. Let the reader switch
  // between operating a prototype and moving the entire comparison.
  let moving = false;
  if (document.querySelector("iframe")) {
    const button = document.createElement("button");
    button.type = "button";
    button.title = move;
    button.setAttribute("aria-label", move);
    button.setAttribute("aria-pressed", "false");
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("width", "20");
    icon.setAttribute("height", "20");
    const path = document.createElementNS(icon.namespaceURI, "path");
    path.setAttribute("d", "M12 2v20M2 12h20M9 5l3-3 3 3M5 9l-3 3 3 3M9 19l3 3 3-3M19 9l3 3-3 3");
    path.setAttribute("stroke", "white");
    path.setAttribute("stroke-width", "1.75");
    path.setAttribute("fill", "none");
    icon.append(path);
    button.append(icon);
    button.style.cssText =
      "all:initial;position:fixed;bottom:8px;right:8px;z-index:2147483647;display:grid;place-items:center;width:40px;height:40px;cursor:pointer;background:#20232b;border-radius:12px;border:1px solid #838894;box-sizing:border-box;";
    const sheet = document.createElement("style");
    button.onclick = () => {
      moving = !moving;
      button.setAttribute("aria-pressed", String(moving));
      button.style.background = moving ? "#226bb6" : "#20232b";
      sheet.textContent = moving
        ? "iframe{pointer-events:none!important}body{cursor:grab!important}"
        : "";
    };
    document.documentElement.append(sheet, button);
  }

  function zoom(next, x, y, dx = 0, dy = 0) {
    const rect = body.getBoundingClientRect();
    const bounded = Math.min(5, Math.max(0.5, next));
    const ratio = bounded / scale;
    scale = bounded;
    body.style.transformOrigin = scale === 1 ? origin : "0 0";
    body.style.scale = scale === 1 ? initialScale : String(scale);
    window.scrollBy({
      left: (x - rect.left) * (ratio - 1) - dx,
      top: (y - rect.top) * (ratio - 1) - dy,
      behavior: "instant",
    });
    report();
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || event.data?.method !== VISUAL_ZOOM_METHOD) return;
    if (Number.isFinite(event.data.scale))
      zoom(event.data.scale, window.innerWidth / 2, window.innerHeight / 2);
  });

  window.addEventListener(
    "wheel",
    (event) => {
      if (event.defaultPrevented || !event.deltaY) return;
      if (!moving && !event.ctrlKey && !event.metaKey) {
        if (inline && scale === 1) return;
        // Preserve wheel scrolling inside the mock's own lists and long pages.
        for (const node of event.composedPath()) {
          if (node === body) break;
          if (
            node.scrollHeight > node.clientHeight &&
            /auto|scroll/.test(getComputedStyle(node).overflowY)
          )
            return;
        }
        if (body.offsetHeight > window.innerHeight) return;
      }
      event.preventDefault();
      const delta = event.deltaY * (event.deltaMode ? 16 : 1);
      zoom(scale * Math.exp(-delta * 0.002), event.clientX, event.clientY);
    },
    { passive: false },
  );

  let drag;
  window.addEventListener("pointerdown", (event) => {
    drag = null;
    if (event.pointerType !== "mouse" || event.button !== 0 || event.defaultPrevented) return;
    if (
      !moving &&
      scale === 1 &&
      (inline ||
        (document.documentElement.scrollWidth <= window.innerWidth &&
          body.offsetHeight <= window.innerHeight))
    )
      return;
    if (event.target.closest("input,textarea,select,button,a,[contenteditable],[draggable=true]"))
      return;
    drag = { x: event.clientX, y: event.clientY, moved: false };
  });
  window.addEventListener("pointermove", (event) => {
    if (!drag || !(event.buttons & 1)) return;
    const dx = drag.x - event.clientX;
    const dy = drag.y - event.clientY;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    if (!drag.moved) {
      document.getSelection()?.removeAllRanges();
      body.setPointerCapture(event.pointerId);
    }
    drag = { x: event.clientX, y: event.clientY, moved: true };
    window.scrollBy({ left: dx, top: dy, behavior: "instant" });
  });
  window.addEventListener("dragstart", (event) => {
    if (drag) event.preventDefault();
  });
  window.addEventListener(
    "click",
    (event) => {
      if (drag?.moved && event.detail) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      drag = null;
    },
    true,
  );

  let pinch;
  function fingers([a, b]) {
    return {
      x: (a.clientX + b.clientX) / 2,
      y: (a.clientY + b.clientY) / 2,
      distance: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
    };
  }
  window.addEventListener(
    "touchstart",
    (event) => {
      if (event.touches.length !== 2) return;
      event.preventDefault();
      pinch = fingers(event.touches);
    },
    { passive: false },
  );
  window.addEventListener(
    "touchmove",
    (event) => {
      if (!pinch || event.touches.length !== 2) return;
      event.preventDefault();
      const next = fingers(event.touches);
      zoom(
        (scale * next.distance) / pinch.distance,
        pinch.x,
        pinch.y,
        next.x - pinch.x,
        next.y - pinch.y,
      );
      pinch = next;
    },
    { passive: false },
  );
  window.addEventListener("touchend", () => {
    pinch = null;
  });
  window.addEventListener("touchcancel", () => {
    pinch = null;
  });
}
