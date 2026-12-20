import test from "node:test";
import assert from "node:assert/strict";
import { createDomEnvironment, FormFeedbackController } from "../src/index.mjs";

test("smoke: submits valid form and renders success confirmation", async () => {
  const { document, shadowRoot } = createDomEnvironment();
  const calls = [];
  const controller = new FormFeedbackController({
    shadowRoot,
    document,
    submitApi: async (payload, meta) => {
      calls.push({ payload, meta });
      return { ok: true, id: "ord-101" };
    },
  });

  controller.mount();
  controller.setFieldValue("email", "alice@example.com");
  controller.setFieldValue("amount", "45");

  const res = await controller.submit();
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].payload, { email: "alice@example.com", amount: 45 });
  assert.ok(shadowRoot.getElementById("submit-success"));
});
