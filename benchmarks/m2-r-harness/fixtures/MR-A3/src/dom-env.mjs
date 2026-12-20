/**
 * Realistic zero-dependency DOM + Shadow DOM environment for testing
 * focus management, ARIA wiring, event propagation, and Shadow DOM boundaries.
 *
 * Key browser invariant faithfully enforced here:
 * - `document.getElementById()` and `document.querySelector()` CANNOT see inside
 *   an element's `shadowRoot`. Only `shadowRoot.getElementById()` and
 *   `shadowRoot.querySelector()` can resolve nodes inside that shadow tree.
 */

const NATIVELY_FOCUSABLE = new Set(["INPUT", "BUTTON", "A", "TEXTAREA", "SELECT"]);

export class MockEvent {
  constructor(type, { bubbles = true, cancelable = true } = {}) {
    this.type = type;
    this.bubbles = bubbles;
    this.cancelable = cancelable;
    this.defaultPrevented = false;
    this.propagationStopped = false;
    this.target = null;
    this.currentTarget = null;
  }

  preventDefault() {
    if (this.cancelable) {
      this.defaultPrevented = true;
    }
  }

  stopPropagation() {
    this.propagationStopped = true;
  }
}

function matchesSimpleSelector(el, token) {
  if (!el || !el.tagName) return false;
  let rest = token.trim();
  if (!rest) return false;

  // Attribute predicates: [attr] or [attr="val"] or [attr='val']
  const attrs = [];
  rest = rest.replace(/\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g, (_, name, v1, v2, v3) => {
    attrs.push({ name: name.trim(), value: v1 ?? v2 ?? v3 ?? null });
    return "";
  });

  // Extract #id
  let idReq = null;
  rest = rest.replace(/#([A-Za-z0-9_-]+)/g, (_, id) => {
    idReq = id;
    return "";
  });

  // Extract .class
  const classes = [];
  rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => {
    classes.push(cls);
    return "";
  });

  const tagReq = rest.trim();
  if (tagReq && tagReq !== "*" && el.tagName.toLowerCase() !== tagReq.toLowerCase()) {
    return false;
  }
  if (idReq !== null && el.id !== idReq) {
    return false;
  }
  if (classes.length > 0) {
    const elClasses = new Set((el.className || "").split(/\s+/).filter(Boolean));
    for (const c of classes) {
      if (!elClasses.has(c)) return false;
    }
  }
  for (const attr of attrs) {
    if (!el.hasAttribute(attr.name)) return false;
    if (attr.value !== null && el.getAttribute(attr.name) !== attr.value) return false;
  }
  return true;
}

function matchesSelectorChain(el, chainParts) {
  if (chainParts.length === 0) return false;
  if (!matchesSimpleSelector(el, chainParts[chainParts.length - 1])) {
    return false;
  }
  let idx = chainParts.length - 2;
  let cursor = el.parentNode;
  while (idx >= 0 && cursor) {
    if (cursor.tagName && matchesSimpleSelector(cursor, chainParts[idx])) {
      idx -= 1;
    }
    cursor = cursor.parentNode;
  }
  return idx < 0;
}

function matchesSelector(el, selector) {
  const groups = selector.split(",").map((s) => s.trim()).filter(Boolean);
  for (const g of groups) {
    const parts = g.split(/\s+/).filter(Boolean);
    if (matchesSelectorChain(el, parts)) return true;
  }
  return false;
}

function walkSubtree(root, visitor) {
  for (const child of root.children) {
    visitor(child);
    walkSubtree(child, visitor);
  }
}

export class MockElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    /** @type {MockElement[]} */
    this.children = [];
    /** @type {Map<string, string>} */
    this._attrs = new Map();
    /** @type {Map<string, Array<(e: MockEvent) => void>>} */
    this._listeners = new Map();
    this._textContent = "";
    this._value = "";
    this.shadowRoot = null;
    this.focusCount = 0;
    this.scrollIntoViewCalls = 0;
  }

  get id() {
    return this._attrs.get("id") ?? "";
  }

  set id(val) {
    if (val === "" || val == null) this._attrs.delete("id");
    else this._attrs.set("id", String(val));
  }

  get className() {
    return this._attrs.get("class") ?? "";
  }

  set className(val) {
    if (val === "" || val == null) this._attrs.delete("class");
    else this._attrs.set("class", String(val));
  }

  get href() {
    return this._attrs.get("href") ?? "";
  }

  set href(val) {
    this._attrs.set("href", String(val));
  }

  get type() {
    return this._attrs.get("type") ?? "";
  }

  set type(val) {
    this._attrs.set("type", String(val));
  }

  get value() {
    return this._value;
  }

  set value(val) {
    this._value = String(val ?? "");
  }

  get disabled() {
    return this._attrs.has("disabled");
  }

  set disabled(flag) {
    if (flag) {
      this._attrs.set("disabled", "");
      // Real browsers drop focus to document.body when the focused element becomes disabled
      const root = this.getRootNode();
      if (root && root.activeElement === this) {
        root.activeElement = null;
        if (this.ownerDocument) {
          this.ownerDocument.activeElement = this.ownerDocument.body;
        }
      }
    } else {
      this._attrs.delete("disabled");
    }
  }

  get tabIndex() {
    if (this._attrs.has("tabindex")) {
      const parsed = Number.parseInt(this._attrs.get("tabindex"), 10);
      return Number.isNaN(parsed) ? -1 : parsed;
    }
    return NATIVELY_FOCUSABLE.has(this.tagName) ? 0 : -1;
  }

  set tabIndex(val) {
    this._attrs.set("tabindex", String(val));
  }

  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join("");
  }

  set textContent(val) {
    this.children = [];
    this._textContent = String(val ?? "");
  }

  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    if (key === "disabled") {
      this.disabled = true;
      return;
    }
    this._attrs.set(key, String(value));
  }

  getAttribute(name) {
    const key = String(name).toLowerCase();
    return this._attrs.has(key) ? this._attrs.get(key) : null;
  }

  hasAttribute(name) {
    return this._attrs.has(String(name).toLowerCase());
  }

  removeAttribute(name) {
    const key = String(name).toLowerCase();
    if (key === "disabled") {
      this.disabled = false;
      return;
    }
    this._attrs.delete(key);
  }

  appendChild(child) {
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      const root = this.getRootNode();
      this.children.splice(idx, 1);
      child.parentNode = null;
      if (root && root.activeElement && !root.activeElement.isConnectedTo(root)) {
        root.activeElement = null;
        if (this.ownerDocument) {
          this.ownerDocument.activeElement = this.ownerDocument.body;
        }
      }
    }
    return child;
  }

  replaceChildren(...nodes) {
    const root = this.getRootNode();
    for (const c of this.children) {
      c.parentNode = null;
    }
    this.children = [];
    this._textContent = "";
    for (const n of nodes) {
      if (typeof n === "string") {
        this._textContent += n;
      } else if (n) {
        this.appendChild(n);
      }
    }
    if (root && root.activeElement && !root.activeElement.isConnectedTo(root)) {
      root.activeElement = null;
      if (this.ownerDocument) {
        this.ownerDocument.activeElement = this.ownerDocument.body;
      }
    }
  }

  attachShadow({ mode = "open" } = {}) {
    if (this.shadowRoot) {
      throw new Error("Shadow root already attached.");
    }
    const root = new MockShadowRoot(this, this.ownerDocument, mode);
    this.shadowRoot = root;
    return root;
  }

  getRootNode() {
    let cur = this;
    while (cur.parentNode) {
      cur = cur.parentNode;
    }
    return cur;
  }

  isConnectedTo(root) {
    return this.getRootNode() === root;
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) {
      this._listeners.set(type, []);
    }
    this._listeners.get(type).push(fn);
  }

  removeEventListener(type, fn) {
    const list = this._listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }

  dispatchEvent(event) {
    event.target = this;
    let cur = this;
    while (cur) {
      event.currentTarget = cur;
      const list = cur._listeners?.get(event.type);
      if (list) {
        for (const fn of [...list]) {
          fn(event);
        }
      }
      if (!event.bubbles || event.propagationStopped) break;
      cur = cur.parentNode;
    }
    return !event.defaultPrevented;
  }

  click() {
    if (this.disabled) return;
    const evt = new MockEvent("click", { bubbles: true, cancelable: true });
    this.dispatchEvent(evt);
    return evt;
  }

  _isFocusable() {
    if (this.disabled) return false;
    if (this._attrs.has("tabindex")) return true;
    return NATIVELY_FOCUSABLE.has(this.tagName);
  }

  focus() {
    if (!this._isFocusable()) return false;
    const root = this.getRootNode();
    const prev = root?.activeElement ?? null;
    if (prev && prev !== this && typeof prev.blur === "function") {
      prev._blurWithoutClearingDocument();
    }
    if (root instanceof MockShadowRoot) {
      root.activeElement = this;
      this.ownerDocument.activeElement = root.host;
    } else if (this.ownerDocument) {
      this.ownerDocument.activeElement = this;
    }
    this.focusCount += 1;
    this.ownerDocument?.focusLog.push({
      id: this.id,
      tagName: this.tagName,
      role: this.getAttribute("role"),
      element: this,
    });
    this.dispatchEvent(new MockEvent("focus", { bubbles: false, cancelable: false }));
    return true;
  }

  _blurWithoutClearingDocument() {
    this.dispatchEvent(new MockEvent("blur", { bubbles: false, cancelable: false }));
  }

  blur() {
    const root = this.getRootNode();
    if (root && root.activeElement === this) {
      root.activeElement = null;
      if (this.ownerDocument) {
        this.ownerDocument.activeElement = this.ownerDocument.body;
      }
    }
    this.dispatchEvent(new MockEvent("blur", { bubbles: false, cancelable: false }));
  }

  scrollIntoView() {
    this.scrollIntoViewCalls += 1;
  }

  querySelector(selector) {
    let found = null;
    walkSubtree(this, (node) => {
      if (!found && matchesSelector(node, selector)) found = node;
    });
    return found;
  }

  querySelectorAll(selector) {
    const out = [];
    walkSubtree(this, (node) => {
      if (matchesSelector(node, selector)) out.push(node);
    });
    return out;
  }
}

export class MockShadowRoot {
  constructor(host, ownerDocument, mode = "open") {
    this.host = host;
    this.ownerDocument = ownerDocument;
    this.mode = mode;
    this.parentNode = null;
    /** @type {MockElement[]} */
    this.children = [];
    this.activeElement = null;
    /** @type {Map<string, Array<(e: MockEvent) => void>>} */
    this._listeners = new Map();
  }

  appendChild(child) {
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentNode = null;
      if (this.activeElement && !this.activeElement.isConnectedTo(this)) {
        this.activeElement = null;
        if (this.ownerDocument) {
          this.ownerDocument.activeElement = this.ownerDocument.body;
        }
      }
    }
    return child;
  }

  replaceChildren(...nodes) {
    for (const c of this.children) {
      c.parentNode = null;
    }
    this.children = [];
    for (const n of nodes) {
      if (n) this.appendChild(n);
    }
    if (this.activeElement && !this.activeElement.isConnectedTo(this)) {
      this.activeElement = null;
      if (this.ownerDocument) {
        this.ownerDocument.activeElement = this.ownerDocument.body;
      }
    }
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) {
      this._listeners.set(type, []);
    }
    this._listeners.get(type).push(fn);
  }

  getElementById(id) {
    let found = null;
    walkSubtree(this, (node) => {
      if (!found && node.id === id) found = node;
    });
    return found;
  }

  querySelector(selector) {
    let found = null;
    walkSubtree(this, (node) => {
      if (!found && matchesSelector(node, selector)) found = node;
    });
    return found;
  }

  querySelectorAll(selector) {
    const out = [];
    walkSubtree(this, (node) => {
      if (matchesSelector(node, selector)) out.push(node);
    });
    return out;
  }
}

export class MockDocument {
  constructor() {
    this.body = new MockElement("body", this);
    this.body.parentNode = this;
    this.activeElement = this.body;
    /** @type {Array<{ id: string, tagName: string, role: string | null, element: MockElement }>} */
    this.focusLog = [];
  }

  createElement(tagName) {
    return new MockElement(tagName, this);
  }

  /**
   * Light-DOM lookup ONLY — intentionally CANNOT traverse into any shadowRoot.
   */
  getElementById(id) {
    let found = null;
    walkSubtree(this.body, (node) => {
      if (!found && node.id === id) found = node;
    });
    return found;
  }

  /**
   * Light-DOM querySelector ONLY — intentionally CANNOT traverse into any shadowRoot.
   */
  querySelector(selector) {
    return this.body.querySelector(selector);
  }

  querySelectorAll(selector) {
    return this.body.querySelectorAll(selector);
  }
}

export function createDomEnvironment() {
  const document = new MockDocument();
  const host = document.createElement("div");
  host.id = "pev-widget-host";
  document.body.appendChild(host);
  const shadowRoot = host.attachShadow({ mode: "open" });
  return { document, host, shadowRoot };
}
