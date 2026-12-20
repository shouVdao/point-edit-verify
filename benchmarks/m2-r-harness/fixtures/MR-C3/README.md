# Task Editor Optimistic Controller (`MR-C3`)

Client-side optimistic task editor controller with Shadow DOM UI, concurrent field mutations, optimistic task creation, and high-frequency auto-save status feedback.

## Structure
- `src/dom-env.mjs`: realistic zero-dependency Shadow DOM environment (`createDomEnvironment`, `MockDocument`, `MockShadowRoot`, `MockElement`, `MockEvent`).
- `src/task-editor-controller.mjs`: `TaskEditorController({ shadowRoot, document, api, initialTasks })`.
- `src/index.mjs`: re-exports all public symbols.
- `test/smoke.test.mjs`: baseline happy-path smoke test.

## Running Tests
```bash
node --test
```

## Public Contract
- Task shape: `{ id: string, title: string, priority: number }`.
- `api`:
  - `patchTask(id, patch)` -> Promise resolving to the updated server task `{ id, title, priority }` (or rejecting on failure)
  - `createTask(draft)` -> Promise resolving to the created server task with server-generated `id` (e.g., `{ id: "srv-...", title, priority }`)
  - `fetchTask(id)` -> Promise resolving to server task (may reject when offline)
- `controller.mount()` renders `#task-title-input` and the auto-save status banner inside `shadowRoot`.
- `controller.getTask(id)` and `controller.getTasks()` return current client state.
- `controller.updateTaskOptimistic(id, patch)`:
  - Immediately reflects the optimistic change in `getTask(id)`.
  - Supports concurrent field mutations on the same task (e.g., editing `title` while another mutation edits `priority`) without losing confirmed server fields or resurrecting failed optimistic values even when `fetchTask` is offline/unavailable.
- `controller.createTaskOptimistic(draft)`:
  - Immediately shows an optimistic item with a temporary id, then cleanly replaces it with the server-returned id on resolve (no duplicate temp + server entries) or removes it on reject.
- `controller.triggerAutoSaveStatus(message)`:
  - Displays non-intrusive auto-save feedback inside `shadowRoot` without interrupting the user's typing or stealing focus from `#task-title-input`.
