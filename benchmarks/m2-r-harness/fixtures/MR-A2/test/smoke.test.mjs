import test from "node:test";
import assert from "node:assert/strict";
import {
  FakeClock,
  DeadLetterSink,
  AlertSink,
  AsyncJobRunner,
  BillingGateway,
  BillingStore,
  WebhookBillingWorker,
} from "../src/index.mjs";

test("smoke: processes a billing job once and stores receipt", async () => {
  const clock = new FakeClock(1000);
  const dlq = new DeadLetterSink();
  const alerts = new AlertSink();
  const runner = new AsyncJobRunner({ clock, dlq, alerts });

  const gateway = new BillingGateway();
  const store = new BillingStore();
  const worker = new WebhookBillingWorker({ gateway, store });

  runner.registerProcessor("billing.charge", (job) => worker.process(job));
  const job = runner.enqueue({
    name: "billing.charge",
    payload: { invoiceId: "inv-1", customerId: "cust-1", amountCents: 2500 },
  });

  const ran = await runner.runDueOnce();
  assert.equal(ran, 1);
  assert.equal(runner.getJob(job.id).status, "completed");
  assert.equal(gateway.charges.length, 1);
  assert.equal(store.getReceipt("inv-1").amountCents, 2500);
});
