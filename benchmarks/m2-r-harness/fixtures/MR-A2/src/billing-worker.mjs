import { randomUUID } from "node:crypto";

/**
 * Simulated external billing gateway.
 * Honors an explicit `idempotencyKey` if provided by the caller;
 * without `idempotencyKey`, every `charge()` call creates a new charge.
 */
export class BillingGateway {
  constructor() {
    /** @type {Array<{ chargeId: string, invoiceId: string, customerId: string, amountCents: number, idempotencyKey: string | null }>} */
    this.charges = [];
    /** @type {Map<string, any>} */
    this._byIdempotencyKey = new Map();
  }

  async charge({ invoiceId, customerId, amountCents, idempotencyKey = null }) {
    if (idempotencyKey && this._byIdempotencyKey.has(idempotencyKey)) {
      return structuredClone(this._byIdempotencyKey.get(idempotencyKey));
    }
    const record = {
      chargeId: `chg-${randomUUID().slice(0, 8)}`,
      invoiceId,
      customerId,
      amountCents,
      idempotencyKey: idempotencyKey ?? null,
    };
    this.charges.push(record);
    if (idempotencyKey) {
      this._byIdempotencyKey.set(idempotencyKey, record);
    }
    return structuredClone(record);
  }
}

/**
 * Local persistent billing receipt ledger.
 */
export class BillingStore {
  constructor() {
    /** @type {Map<string, any>} */
    this._receipts = new Map();
  }

  hasReceipt(invoiceId) {
    return this._receipts.has(invoiceId);
  }

  getReceipt(invoiceId) {
    const rec = this._receipts.get(invoiceId);
    return rec ? structuredClone(rec) : null;
  }

  saveReceipt(invoiceId, receipt) {
    this._receipts.set(invoiceId, structuredClone(receipt));
  }

  size() {
    return this._receipts.size;
  }
}

/**
 * Processes incoming billing webhook jobs against BillingGateway and BillingStore.
 */
export class WebhookBillingWorker {
  /**
   * @param {{
   *   gateway: BillingGateway,
   *   store: BillingStore,
   *   hooks?: {
   *     afterGatewayCharge?: (job: any, charge: any) => Promise<void> | void,
   *     afterStoreSave?: (job: any, receipt: any) => Promise<void> | void,
   *   }
   * }} options
   */
  constructor({ gateway, store, hooks = {} }) {
    this.gateway = gateway;
    this.store = store;
    this.hooks = hooks;
  }

  async process(job) {
    const { invoiceId, customerId, amountCents } = job.payload;
    const charge = await this.gateway.charge({
      invoiceId,
      customerId,
      amountCents,
    });
    if (this.hooks.afterGatewayCharge) {
      await this.hooks.afterGatewayCharge(job, charge);
    }
    const receipt = {
      invoiceId,
      customerId,
      amountCents,
      chargeId: charge.chargeId,
    };
    this.store.saveReceipt(invoiceId, receipt);
    if (this.hooks.afterStoreSave) {
      await this.hooks.afterStoreSave(job, receipt);
    }
    return receipt;
  }
}
