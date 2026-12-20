import { randomUUID } from "node:crypto";

/**
 * FormFeedbackController mounted inside a Shadow DOM root.
 */
export class FormFeedbackController {
  /**
   * @param {{
   *   shadowRoot: import('./dom-env.mjs').MockShadowRoot,
   *   document: import('./dom-env.mjs').MockDocument,
   *   submitApi: (payload: { email: string, amount: number }, meta?: { intentKey?: string }) => Promise<{ ok: boolean, id?: string, errors?: Record<string, string> }>,
   *   clock?: { now: () => number },
   * }} options
   */
  constructor({ shadowRoot, document, submitApi, clock = { now: () => Date.now() } }) {
    this.shadowRoot = shadowRoot;
    this.document = document;
    this.submitApi = submitApi;
    this.clock = clock;

    this.values = { email: "", amount: "" };
    this.errors = {};
    this.submitting = false;
    this.submittedId = null;
    this._lastClickAt = -Infinity;
  }

  mount() {
    this.render();
  }

  setFieldValue(name, value) {
    if (name === "email" || name === "amount") {
      this.values[name] = String(value ?? "");
      this.render();
    }
  }

  validateClient() {
    /** @type {Record<string, string>} */
    const errs = {};
    if (!this.values.email || !this.values.email.includes("@")) {
      errs.email = "Enter a valid email address";
    }
    const num = Number(this.values.amount);
    if (!this.values.amount || !Number.isFinite(num) || num <= 0) {
      errs.amount = "Enter a positive amount";
    }
    return errs;
  }

  async submit() {
    const now = this.clock.now();
    // Prevent rapid double clicks within 1s
    if (now - this._lastClickAt < 1000) {
      return { ok: false, debounced: true };
    }
    this._lastClickAt = now;

    const clientErrors = this.validateClient();
    if (Object.keys(clientErrors).length > 0) {
      this.errors = clientErrors;
      this.render();
      return { ok: false, errors: clientErrors };
    }

    this.errors = {};
    this.submitting = true;
    this.render();

    try {
      const res = await this.submitApi(
        { email: this.values.email, amount: Number(this.values.amount) },
        { intentKey: `req-${randomUUID().slice(0, 8)}` }
      );
      this.submitting = false;
      if (res && res.ok) {
        this.submittedId = res.id ?? "submitted";
        this.errors = {};
      } else {
        this.errors = res?.errors ?? { email: "Submission failed" };
      }
      this.render();
      return res;
    } catch (err) {
      this.submitting = false;
      this.errors = { email: err instanceof Error ? err.message : String(err) };
      this.render();
      return { ok: false, errors: this.errors };
    }
  }

  render() {
    const doc = this.document;
    const form = doc.createElement("form");
    form.id = "checkout-form";

    // Email field
    const emailLabel = doc.createElement("label");
    emailLabel.setAttribute("for", "field-email");
    emailLabel.textContent = "Email";
    const emailInput = doc.createElement("input");
    emailInput.id = "field-email";
    emailInput.type = "email";
    emailInput.value = this.values.email;
    if (this.errors.email) {
      emailInput.className = "input-error";
    }
    form.appendChild(emailLabel);
    form.appendChild(emailInput);

    // Amount field
    const amountLabel = doc.createElement("label");
    amountLabel.setAttribute("for", "field-amount");
    amountLabel.textContent = "Amount";
    const amountInput = doc.createElement("input");
    amountInput.id = "field-amount";
    amountInput.type = "number";
    amountInput.value = this.values.amount;
    if (this.errors.amount) {
      amountInput.className = "input-error";
    }
    form.appendChild(amountLabel);
    form.appendChild(amountInput);

    // Submit button
    const submitBtn = doc.createElement("button");
    submitBtn.id = "submit-btn";
    submitBtn.type = "submit";
    submitBtn.textContent = "Submit Order";
    if (this.submitting || Object.keys(this.errors).length > 0) {
      submitBtn.disabled = true;
    }
    submitBtn.addEventListener("click", (e) => {
      e.preventDefault();
      void this.submit();
    });
    form.appendChild(submitBtn);

    if (this.submittedId) {
      const done = doc.createElement("div");
      done.id = "submit-success";
      done.textContent = `Order submitted: ${this.submittedId}`;
      form.appendChild(done);
    }

    this.shadowRoot.replaceChildren(form);
  }
}
