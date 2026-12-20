import { randomUUID } from "node:crypto";

/**
 * TaskEditorController managing optimistic task updates, task creation,
 * and Shadow DOM auto-save feedback.
 */
export class TaskEditorController {
  /**
   * @param {{
   *   shadowRoot: import('./dom-env.mjs').MockShadowRoot,
   *   document: import('./dom-env.mjs').MockDocument,
   *   api: {
   *     patchTask: (id: string, patch: Partial<{ title: string, priority: number }>) => Promise<{ id: string, title: string, priority: number }>,
   *     createTask: (draft: { title: string, priority: number }) => Promise<{ id: string, title: string, priority: number }>,
   *     fetchTask?: (id: string) => Promise<{ id: string, title: string, priority: number }>,
   *   },
   *   initialTasks?: Array<{ id: string, title: string, priority: number }>,
   * }} options
   */
  constructor({ shadowRoot, document, api, initialTasks = [] }) {
    this.shadowRoot = shadowRoot;
    this.document = document;
    this.api = api;

    /** @type {Map<string, { id: string, title: string, priority: number }>} */
    this._tasks = new Map();
    for (const t of initialTasks) {
      this._tasks.set(t.id, structuredClone(t));
    }
    this.activeTaskId = initialTasks[0]?.id ?? null;
    this.autoSaveMessage = "";
    this._mounted = false;
  }

  mount() {
    this._mounted = true;
    const doc = this.document;
    const container = doc.createElement("div");
    container.id = "task-editor";

    const label = doc.createElement("label");
    label.setAttribute("for", "task-title-input");
    label.textContent = "Task Title";

    const input = doc.createElement("input");
    input.id = "task-title-input";
    input.type = "text";
    input.value = this.activeTaskId ? this._tasks.get(this.activeTaskId)?.title ?? "" : "";

    const banner = doc.createElement("div");
    banner.id = "autosave-banner";
    banner.setAttribute("role", "alert");
    banner.setAttribute("tabindex", "-1");
    banner.textContent = this.autoSaveMessage;

    container.appendChild(label);
    container.appendChild(input);
    container.appendChild(banner);
    this.shadowRoot.replaceChildren(container);
  }

  render() {
    if (!this._mounted) {
      this.mount();
      return;
    }
    const input = this.shadowRoot.getElementById("task-title-input");
    if (input && this.activeTaskId && this._tasks.has(this.activeTaskId)) {
      input.value = this._tasks.get(this.activeTaskId).title;
    }
    const banner = this.shadowRoot.getElementById("autosave-banner");
    if (banner) {
      banner.textContent = this.autoSaveMessage;
    }
  }

  getTask(id) {
    const t = this._tasks.get(id);
    return t ? structuredClone(t) : null;
  }

  getTasks() {
    return [...this._tasks.values()].map((t) => structuredClone(t));
  }

  /**
   * Updates the auto-save status banner inside Shadow DOM.
   */
  triggerAutoSaveStatus(message) {
    this.autoSaveMessage = String(message ?? "");
    if (!this._mounted) this.mount();
    const banner = this.shadowRoot.getElementById("autosave-banner");
    if (banner) {
      banner.setAttribute("role", "alert");
      banner.setAttribute("tabindex", "-1");
      banner.textContent = this.autoSaveMessage;
      banner.focus();
    }
  }

  /**
   * Optimistically updates a task and reconciles with server response.
   */
  async updateTaskOptimistic(id, patch) {
    const existing = this._tasks.get(id);
    if (!existing) {
      throw new Error(`Task not found: ${id}`);
    }
    const snapshot = structuredClone(existing);
    this._tasks.set(id, { ...existing, ...patch });
    if (this._mounted) this.render();

    try {
      const updated = await this.api.patchTask(id, patch);
      this._tasks.set(id, structuredClone(updated));
      if (this._mounted) this.render();
      this.triggerAutoSaveStatus("Saved");
      return { ok: true, task: this.getTask(id) };
    } catch (err) {
      this._tasks.set(id, snapshot);
      if (typeof this.api.fetchTask === "function") {
        try {
          const fresh = await this.api.fetchTask(id);
          if (fresh) this._tasks.set(id, structuredClone(fresh));
        } catch {
          // offline
        }
      }
      if (this._mounted) this.render();
      return { ok: false, error: err instanceof Error ? err.message : String(err), task: this.getTask(id) };
    }
  }

  /**
   * Optimistically creates a task and reconciles with the created server record.
   */
  async createTaskOptimistic(draft) {
    const tempId = `tmp-${randomUUID().slice(0, 8)}`;
    const tempTask = { id: tempId, title: draft.title, priority: draft.priority };
    this._tasks.set(tempId, tempTask);
    if (this._mounted) this.render();

    try {
      const created = await this.api.createTask(draft);
      this._tasks.set(created.id, structuredClone(created));
      if (this._mounted) this.render();
      return { ok: true, task: structuredClone(created) };
    } catch (err) {
      this._tasks.delete(tempId);
      if (this._mounted) this.render();
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
