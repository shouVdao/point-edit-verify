import test from "node:test";
import assert from "node:assert/strict";
import { createDomEnvironment, TaskEditorController } from "../src/index.mjs";

test("smoke: applies optimistic title update and commits server result", async () => {
  const { document, shadowRoot } = createDomEnvironment();
  const controller = new TaskEditorController({
    shadowRoot,
    document,
    initialTasks: [{ id: "t-1", title: "Initial", priority: 1 }],
    api: {
      patchTask: async (id, patch) => ({ id, title: patch.title ?? "Initial", priority: patch.priority ?? 1 }),
      createTask: async (draft) => ({ id: "srv-1", ...draft }),
      fetchTask: async () => ({ id: "t-1", title: "Initial", priority: 1 }),
    },
  });

  controller.mount();
  const res = await controller.updateTaskOptimistic("t-1", { title: "Updated" });
  assert.equal(res.ok, true);
  assert.equal(controller.getTask("t-1").title, "Updated");
});
