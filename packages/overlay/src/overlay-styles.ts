/**
 * Shadow-DOM stylesheet for the Point. Edit. Verify. browser overlay.
 * Pure browser CSS string: no imports and no Node built-ins.
 */
export const OVERLAY_STYLES = `
:host {
  all: initial;
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 2147483640;
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  color: #e2e8f0;
  font-size: 13px;
  line-height: 1.45;
}

* {
  box-sizing: border-box;
}

.hover-box {
  position: fixed;
  pointer-events: none;
  border: 2px solid #6366f1;
  background: rgba(99, 102, 241, 0.14);
  border-radius: 4px;
  transition: transform 40ms ease, width 40ms ease, height 40ms ease;
  z-index: 2147483641;
}

.hover-label {
  position: absolute;
  top: -24px;
  left: -2px;
  padding: 2px 7px;
  border-radius: 4px;
  background: #312e81;
  color: #e0e7ff;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
}

.pill {
  position: fixed;
  right: 18px;
  bottom: 18px;
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.94);
  border: 1px solid rgba(148, 163, 184, 0.28);
  box-shadow: 0 12px 32px rgba(2, 6, 23, 0.55);
  backdrop-filter: blur(10px);
  z-index: 2147483645;
}

.conn-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  margin-left: 4px;
  background: #22c55e;
}

.conn-dot[data-connection="disconnected"] {
  background: #f59e0b;
}

.pill-btn {
  appearance: none;
  border: 1px solid rgba(99, 102, 241, 0.45);
  background: rgba(79, 70, 229, 0.22);
  color: #e0e7ff;
  font-size: 12px;
  font-weight: 600;
  padding: 5px 11px;
  border-radius: 999px;
  cursor: pointer;
}

.pill-btn:hover {
  background: rgba(79, 70, 229, 0.38);
}

.pill-btn[aria-pressed="true"] {
  background: #4f46e5;
  color: #ffffff;
  border-color: #818cf8;
}

.pill-btn-secondary {
  border-color: rgba(148, 163, 184, 0.28);
  background: rgba(30, 41, 59, 0.7);
  color: #cbd5e1;
}

.drawer {
  position: fixed;
  top: 16px;
  right: 16px;
  bottom: 68px;
  width: 390px;
  max-width: calc(100vw - 32px);
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  background: rgba(15, 23, 42, 0.96);
  border: 1px solid rgba(148, 163, 184, 0.24);
  border-radius: 12px;
  box-shadow: 0 20px 50px rgba(2, 6, 23, 0.65);
  overflow: hidden;
  z-index: 2147483644;
}

.drawer[hidden] {
  display: none !important;
}

.drawer-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 14px;
  border-bottom: 1px solid rgba(148, 163, 184, 0.16);
  background: rgba(30, 41, 59, 0.55);
}

.drawer-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 700;
  font-size: 13px;
  color: #f8fafc;
}

.drawer-body {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.card {
  border: 1px solid rgba(148, 163, 184, 0.18);
  background: rgba(30, 41, 59, 0.45);
  border-radius: 9px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.card-title {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: #94a3b8;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}

.badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  background: rgba(51, 65, 85, 0.8);
  color: #e2e8f0;
  border: 1px solid rgba(148, 163, 184, 0.25);
}

.badge[data-tone="success"] {
  background: rgba(16, 185, 129, 0.18);
  border-color: rgba(52, 211, 153, 0.45);
  color: #a7f3d0;
}

.badge[data-tone="warn"] {
  background: rgba(245, 158, 11, 0.18);
  border-color: rgba(251, 191, 36, 0.45);
  color: #fde68a;
}

.badge[data-tone="danger"] {
  background: rgba(239, 68, 68, 0.2);
  border-color: rgba(248, 113, 113, 0.5);
  color: #fecaca;
}

.badge[data-tone="info"] {
  background: rgba(99, 102, 241, 0.2);
  border-color: rgba(129, 140, 248, 0.5);
  color: #c7d2fe;
}

.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
  word-break: break-all;
  color: #cbd5e1;
}

.metrics-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.metric-box {
  padding: 8px;
  border-radius: 7px;
  background: rgba(15, 23, 42, 0.65);
  border: 1px solid rgba(148, 163, 184, 0.16);
}

.metric-label {
  font-size: 10.5px;
  color: #94a3b8;
}

.metric-value {
  margin-top: 2px;
  font-size: 13px;
  font-weight: 700;
  color: #f8fafc;
}

.gate-banner {
  padding: 10px;
  border-radius: 8px;
  background: rgba(245, 158, 11, 0.15);
  border: 1px solid rgba(251, 191, 36, 0.55);
  color: #fef3c7;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.gate-checkbox {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 12px;
  cursor: pointer;
}

.handoff-box {
  padding: 10px;
  border-radius: 8px;
  background: rgba(99, 102, 241, 0.14);
  border: 1px solid rgba(129, 140, 248, 0.45);
  color: #e0e7ff;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.approx-banner {
  padding: 7px 9px;
  border-radius: 7px;
  background: rgba(245, 158, 11, 0.18);
  border: 1px solid rgba(251, 191, 36, 0.55);
  color: #fde68a;
  font-size: 11.5px;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.field-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.field-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.label {
  font-size: 11px;
  color: #94a3b8;
  font-weight: 600;
}

input[type="text"],
select {
  width: 100%;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid rgba(148, 163, 184, 0.3);
  background: rgba(15, 23, 42, 0.85);
  color: #f8fafc;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

input[type="range"] {
  width: 100%;
  accent-color: #6366f1;
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.chip {
  appearance: none;
  border: 1px solid rgba(148, 163, 184, 0.28);
  background: rgba(15, 23, 42, 0.8);
  color: #cbd5e1;
  padding: 2px 6px;
  border-radius: 5px;
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  cursor: pointer;
}

.chip:hover {
  border-color: #818cf8;
  color: #ffffff;
}

.btn-row {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}

.btn {
  appearance: none;
  border: 1px solid rgba(129, 140, 248, 0.5);
  background: #4f46e5;
  color: #ffffff;
  font-size: 12px;
  font-weight: 600;
  padding: 6px 11px;
  border-radius: 6px;
  cursor: pointer;
}

.btn:hover:not(:disabled) {
  background: #4338ca;
}

.btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.btn-ghost {
  background: rgba(30, 41, 59, 0.85);
  border-color: rgba(148, 163, 184, 0.32);
  color: #e2e8f0;
}

.btn-ghost:hover:not(:disabled) {
  background: rgba(51, 65, 85, 0.9);
}

.btn-danger {
  background: rgba(220, 38, 38, 0.22);
  border-color: rgba(248, 113, 113, 0.55);
  color: #fecaca;
}

.btn-danger:hover:not(:disabled) {
  background: rgba(220, 38, 38, 0.38);
}

.alert {
  padding: 8px 10px;
  border-radius: 7px;
  font-size: 12px;
  border: 1px solid rgba(248, 113, 113, 0.5);
  background: rgba(127, 29, 29, 0.35);
  color: #fecaca;
}

.alert[data-kind="conflict"],
.alert[data-kind="warning"] {
  border-color: rgba(251, 191, 36, 0.6);
  background: rgba(120, 53, 15, 0.4);
  color: #fde68a;
}

.honesty-note {
  padding: 7px 9px;
  border-radius: 7px;
  background: rgba(16, 185, 129, 0.14);
  border: 1px solid rgba(52, 211, 153, 0.4);
  color: #a7f3d0;
  font-size: 11.5px;
}

.ev-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ev-item {
  padding: 6px 8px;
  border-radius: 6px;
  background: rgba(15, 23, 42, 0.72);
  border: 1px solid rgba(148, 163, 184, 0.18);
  font-size: 11.5px;
}

.ev-item[data-kind="error"] {
  border-color: rgba(248, 113, 113, 0.45);
  color: #fecaca;
}

.ev-item[data-kind="layout"] {
  border-color: rgba(251, 191, 36, 0.45);
  color: #fde68a;
}

.journal-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 8px;
  border-radius: 6px;
  background: rgba(15, 23, 42, 0.72);
  border: 1px solid rgba(148, 163, 184, 0.18);
}

.journal-info {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.empty-muted {
  font-size: 12px;
  color: #94a3b8;
}
`;
