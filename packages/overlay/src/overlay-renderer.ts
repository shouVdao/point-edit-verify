import type { ConnectionState } from "./crash-rescue.js";
import {
  PEV_OVERLAY_TAG,
  PEV_UI_ATTR,
  inspectDomElement,
} from "./inspector.js";
import { OVERLAY_STYLES } from "./overlay-styles.js";

/** DOM handles for the mounted shadow-DOM shell (created once by mountOverlayChrome). */
export interface OverlayChrome {
  host: HTMLElement;
  shadow: ShadowRoot;
  hoverBoxEl: HTMLElement;
  hoverLabelEl: HTMLElement;
  pickBtn: HTMLButtonElement;
  drawerToggleBtn: HTMLButtonElement;
  connDotEl: HTMLElement;
  drawerEl: HTMLElement;
  drawerBodyEl: HTMLElement;
}

/** Shell-level callbacks wired onto the floating pill buttons. */
export interface OverlayChromeCallbacks {
  onTogglePick(): void;
  onToggleDrawer(): void;
  onCloseDrawer(): void;
}

/**
 * Builds and mounts the shadow-DOM overlay shell (hover box, floating pill,
 * and empty drawer) directly on `document.documentElement`, as a sibling of
 * `document.body` so host app crashes or CSS resets cannot break it.
 */
export function mountOverlayChrome(
  doc: Document,
  connectionState: ConnectionState,
  callbacks: OverlayChromeCallbacks
): OverlayChrome {
  const host = doc.createElement(PEV_OVERLAY_TAG);
  host.setAttribute(PEV_UI_ATTR, "true");
  const shadow = host.attachShadow({ mode: "open" });

  const styleEl = doc.createElement("style");
  styleEl.textContent = OVERLAY_STYLES;
  shadow.appendChild(styleEl);

  // Hover highlight box
  const hoverBox = doc.createElement("div");
  hoverBox.className = "hover-box";
  hoverBox.dataset.pevRole = "hover-box";
  hoverBox.hidden = true;
  const hoverLabel = doc.createElement("div");
  hoverLabel.className = "hover-label";
  hoverBox.appendChild(hoverLabel);
  shadow.appendChild(hoverBox);

  // Floating dock pill
  const pill = doc.createElement("div");
  pill.className = "pill";
  pill.dataset.pevRole = "floating-pill";

  const connDot = doc.createElement("span");
  connDot.className = "conn-dot";
  connDot.dataset.connection = connectionState;
  connDot.title = "Point. Edit. Verify. HMR connection status";

  const pickBtn = doc.createElement("button");
  pickBtn.type = "button";
  pickBtn.className = "pill-btn";
  pickBtn.dataset.pevAction = "toggle-pick";
  pickBtn.setAttribute("aria-pressed", "false");
  pickBtn.textContent = "Point. Edit. Verify. • Pick";
  pickBtn.addEventListener("click", () => {
    callbacks.onTogglePick();
  });

  const drawerBtn = doc.createElement("button");
  drawerBtn.type = "button";
  drawerBtn.className = "pill-btn pill-btn-secondary";
  drawerBtn.dataset.pevAction = "toggle-drawer";
  drawerBtn.textContent = "Drawer";
  drawerBtn.addEventListener("click", () => {
    callbacks.onToggleDrawer();
  });

  pill.appendChild(connDot);
  pill.appendChild(pickBtn);
  pill.appendChild(drawerBtn);
  shadow.appendChild(pill);

  // Main interaction drawer
  const drawer = doc.createElement("aside");
  drawer.className = "drawer";
  drawer.dataset.pevRole = "drawer";
  drawer.hidden = true;

  const drawerHeader = doc.createElement("div");
  drawerHeader.className = "drawer-header";

  const titleWrap = doc.createElement("div");
  titleWrap.className = "drawer-title";
  titleWrap.textContent = "Point. Edit. Verify. Inspector";

  const closeBtn = doc.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "btn btn-ghost";
  closeBtn.dataset.pevAction = "close-drawer";
  closeBtn.textContent = "Close";
  closeBtn.addEventListener("click", () => {
    callbacks.onCloseDrawer();
  });

  drawerHeader.appendChild(titleWrap);
  drawerHeader.appendChild(closeBtn);

  const drawerBody = doc.createElement("div");
  drawerBody.className = "drawer-body";

  drawer.appendChild(drawerHeader);
  drawer.appendChild(drawerBody);
  shadow.appendChild(drawer);

  doc.documentElement.appendChild(host);

  return {
    host,
    shadow,
    hoverBoxEl: hoverBox,
    hoverLabelEl: hoverLabel,
    pickBtn,
    drawerToggleBtn: drawerBtn,
    connDotEl: connDot,
    drawerEl: drawer,
    drawerBodyEl: drawerBody,
  };
}

/** Positions the hover highlight over the currently pointed DOM element. */
export function renderHoverHighlight(
  chrome: OverlayChrome | null,
  element: Element | null,
  ids: { tabId: string; documentId: string }
): void {
  if (!chrome) {
    return;
  }
  const { hoverBoxEl, hoverLabelEl } = chrome;
  if (!element) {
    hoverBoxEl.hidden = true;
    return;
  }
  const rect = element.getBoundingClientRect();
  hoverBoxEl.hidden = false;
  hoverBoxEl.style.left = `${rect.left}px`;
  hoverBoxEl.style.top = `${rect.top}px`;
  hoverBoxEl.style.width = `${Math.max(rect.width, 4)}px`;
  hoverBoxEl.style.height = `${Math.max(rect.height, 4)}px`;

  const inspected = inspectDomElement(element, ids);
  if (inspected) {
    const owner = inspected.instance.ownerChain[0]?.component;
    const parts = [
      `<${inspected.tagName}>`,
      owner ? owner : null,
      `${inspected.observedInstances} inst`,
    ].filter((p): p is string => Boolean(p));
    hoverLabelEl.textContent = parts.join(" • ");
  } else {
    hoverLabelEl.textContent = `<${element.tagName.toLowerCase()}>`;
  }
}

export function syncPickModeChrome(
  chrome: OverlayChrome | null,
  active: boolean
): void {
  if (!chrome) {
    return;
  }
  chrome.pickBtn.setAttribute("aria-pressed", active ? "true" : "false");
  chrome.pickBtn.textContent = active
    ? "Picking… (Esc)"
    : "Point. Edit. Verify. • Pick";
}

export function syncDrawerChrome(
  chrome: OverlayChrome | null,
  open: boolean
): void {
  if (!chrome) {
    return;
  }
  chrome.drawerEl.hidden = !open;
  chrome.drawerToggleBtn.setAttribute("aria-pressed", open ? "true" : "false");
}

export function syncConnectionChrome(
  chrome: OverlayChrome | null,
  state: ConnectionState
): void {
  if (chrome) {
    chrome.connDotEl.dataset.connection = state;
  }
}
