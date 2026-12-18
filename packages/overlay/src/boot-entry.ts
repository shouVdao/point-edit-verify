import { PEV_OVERLAY_TAG } from "./inspector.js";
import { PevOverlayApp } from "./overlay-app.js";

/**
 * Module-private registry preventing duplicate overlay mounts per Document
 * without attaching any properties or tokens to `window` / `globalThis`.
 */
const mountedDocuments = new WeakSet<Document>();

function mountOverlaySafely(): void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return;
  }

  if (mountedDocuments.has(document)) {
    return;
  }

  // Also guard if another copy of boot.js already mounted `<pev-overlay-root>`
  if (document.querySelector(PEV_OVERLAY_TAG) !== null) {
    mountedDocuments.add(document);
    return;
  }

  if (!document.documentElement) {
    document.addEventListener("DOMContentLoaded", mountOverlaySafely, {
      once: true,
    });
    return;
  }

  mountedDocuments.add(document);
  const app = new PevOverlayApp({
    win: window,
    doc: document,
    autoConnect: true,
  });
  app.mount();
}

mountOverlaySafely();
