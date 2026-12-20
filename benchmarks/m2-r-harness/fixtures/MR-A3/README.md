# Shadow DOM Form Feedback Controller (`MR-A3`)

Zero-dependency Shadow DOM form controller with validation feedback, focus management, and submission guard.

## Structure
- `src/dom-env.mjs`: lightweight realistic DOM & Shadow DOM implementation:
  - `document.getElementById(id)` / `document.querySelector(sel)` search ONLY light DOM (cannot pierce into `shadowRoot`).
  - `shadowRoot.getElementById(id)` / `shadowRoot.querySelector(sel)` search inside the shadow tree.
  - Supports `activeElement` (on both `shadowRoot` and `document`), `focus()`, `blur()`, `disabled` (disabling a focused element drops focus to `document.body`), `tabIndex` / `tabindex`, `addEventListener`, `dispatchEvent`, `click()`, `scrollIntoView()`, and `document.focusLog`.
- `src/form-controller.mjs`: `FormFeedbackController` mounted inside a `shadowRoot` managing `email` (`#field-email`), `amount` (`#field-amount`), and submit button (`#submit-btn`).
- `src/index.mjs`: re-exports all public symbols.
- `test/smoke.test.mjs`: baseline happy-path smoke test.

## Running Tests
```bash
node --test
```

## Public Contract
- `new FormFeedbackController({ shadowRoot, document, submitApi, clock? })`:
  - `mount()` renders the form into `shadowRoot` and wires event listeners.
  - `render()` updates the DOM inside `shadowRoot` (may be invoked repeatedly during typing or state changes).
  - `setFieldValue(name, value)` updates `"email"` or `"amount"` and re-renders.
  - `submit()` validates fields (`email` must contain `"@"`, `amount` must be a positive number) and calls `submitApi({ email, amount }, { intentKey })`.
- `submitApi` returns `{ ok: true, id }` or `{ ok: false, errors: { email?: string, amount?: string } }`.
