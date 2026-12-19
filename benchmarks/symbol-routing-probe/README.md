# PEV Symbol-Level Context Routing Probe (M2-5)

A deterministic, zero-LLM, zero-embedding prototype that answers:

> Given a file, route, invariant, component or free-text request on the S0
> `midsize-commerce-probe`, return a **compact symbol-level context** — relevant
> symbols with exact line spans and source signatures, linked contract types /
> OpenAPI fields, matching public tests, and the 1-hop static import graph —
> instead of whole files.

It is a **probe**, not a product change. Nothing in `packages/`, S0,
`benchmarks/m2-harness/**`, root configuration, the checklist or the audit is
touched. No FeatureMap schema change, no new dependency in any package.json,
no commit.

## Run

Prerequisites: repository dependencies installed, `packages/core/dist` built
(`@pev/core` already exports `StaticImportGraph`), Node.js >= 22 (verified on
26.9). The probe has **no dependencies of its own**: it imports
`packages/core/dist/index.js` directly and resolves `oxc-parser` from
`packages/core`'s dependency tree with `createRequire`.

```bash
# one query (auto-detects kind)
node benchmarks/symbol-routing-probe/cli.mjs \
  --repo benchmarks/midsize-commerce-probe \
  --query "server/domains/inventory/service.ts"

# route / invariant / component / text queries
node benchmarks/symbol-routing-probe/cli.mjs --repo benchmarks/midsize-commerce-probe \
  --query "/api/refunds/rf-0001/complete" --method POST
node benchmarks/symbol-routing-probe/cli.mjs --repo benchmarks/midsize-commerce-probe \
  --query "refund.transaction-boundary"
node benchmarks/symbol-routing-probe/cli.mjs --repo benchmarks/midsize-commerce-probe \
  --query "OrderSummary component" --domain checkout
node benchmarks/symbol-routing-probe/cli.mjs --repo benchmarks/midsize-commerce-probe \
  --query "Inventory reservations are idempotent per (orderId, sku)..." --json

# whole gold set -> raw JSON + summary; then verify
node benchmarks/symbol-routing-probe/evaluate.mjs
node benchmarks/symbol-routing-probe/verify.mjs
```

`cli.mjs` flags: `--query <text>` (or `--batch <queries.json>` with optional
`--out out.jsonl`), `--kind file|route|invariant|component|text`, `--domain`,
`--method`, `--json`. The probe resolves `--repo` relative to the current
directory; default is `benchmarks/midsize-commerce-probe`.

## What is in the box

| Path | Purpose |
|---|---|
| `cli.mjs` | single/batch query CLI; prints compact text or JSON |
| `evaluate.mjs` | runs `queries.json` (20 queries) → `results/result.json` (raw contexts, gold, evaluations, metrics) and `results/summary.json` (metrics + per-query table) |
| `verify.mjs` | re-builds the index, re-routes, re-renders, recomputes every evaluation/metric, checks every symbol/test/contract against fresh Oxc/OpenAPI extraction, and byte-compares two fresh `evaluate.mjs` runs against `results/result.json` |
| `queries.json` | 20 queries + gold + gold basis/sources + stated gold limitations |
| `results/result.json` | raw results: query, gold, full returned context, rendered text, diagnostics, measurements, evaluation, aggregate metrics, determinism digests |
| `results/summary.json` | compact metrics + per-query table derived from the same run |
| `lib/load.mjs` | S0 scan, real `oxc-parser` + `@pev/core` `StaticImportGraph` loading, FeatureMap v1 structural validation, OpenAPI loading, full index, source digest |
| `lib/extract.mjs` | Oxc AST → symbols (functions/classes/methods/interfaces/types/enums/consts), imports, route literals (method/path/handler identifiers), test case titles; all spans are real source spans |
| `lib/contracts.mjs` | OpenAPI → operations, request/response schema references, schema field lists (`field*` = required) |
| `lib/tokens.mjs` | dependency-free lexical tokeniser + light stemming, canonical dedupe, generic-name token weights |
| `lib/router.mjs` | deterministic routing: query kind → rule/target resolution → ranked files → global symbol pool → contracts → tests → 1-hop graph |
| `lib/render.mjs` | compact prompt-ready text used for both human review and token measurement |
| `lib/measure.mjs` | baselines, byte/4 token estimate, gold checks, noise, aggregate metrics |

## How routing works (no LLM, no vector, no network, no randomness)

1. **Index (`lib/load.mjs`)**: scans `server/ shared/ src/ test/ contracts/ .agent/skill/`
   (79 TS/TSX files: 63 source, 16 test + 1 helper; 5 contracts), parses all
   code with real `oxc-parser@0.163.0`, builds the import graph with the real
   `@pev/core` `StaticImportGraph` from `packages/core/dist`, validates the
   FeatureMap v1 structurally (rules/files/tests/invariant testIds/skills/contracts),
   parses the five OpenAPI files. The index is rebuilt on every invocation;
   there is no cache and nothing persisted besides `results/`.
2. **Query kind**: explicit `kind`, else route (starts with `/` or URL), invariant
   id, component name, existing file path / file extension, otherwise text.
3. **Rule/target resolution** (`lib/router.mjs`):
   - **file**: path-qualified resolves directly; a **bare basename** with >1
     directory candidate → `ambiguous` with every candidate listed, **no domain
     chosen**. A domain hint (`--domain`) narrows it. A test file → `test_only`
     (only its own test cases, no production symbols). A contract file →
     contract-focused context. Files not owned by a rule fall back to 1-hop
     graph ownership or `unmapped`.
   - **route**: FeatureMap route templates (params `{x}`/`:x`) + route literals
     extracted from Oxc AST (`method/path/handler` object literals). Handler
     identifiers give a direct route → handler → service-method link. No match
     → `not_found`.
   - **invariant**: declared invariant id / testId exact → owning rule. Unknown
     id → `not_found`.
   - **component**: FeatureMap declared components mapped to real files. A
     component declared by >1 rule → `ambiguous`; a domain word in the text or
     `--domain` disambiguates.
   - **text**: lexical rule scoring over the 5 FeatureMap rule documents
     (id, description, invariant id/description, components, routes, file-path
     tokens; IDF weighted; exact invariant-id, component-name and unique
     symbol-name mentions add bonuses). `top score < 3.0` → `not_found`; top
     not ≥ 1.25× second → `ambiguous` with tied candidates and no context.
     There are no embeddings and no learned parameters.
4. **Files**: rule source files ranked by role (service/outbox/pricing/unit-of-work
   higher than type hub/routes/repository/frontend), query path/name hits, route
   literal and handler hits. `files.primary` = top 5 (or the exact target file
   only for a path query); `files.related` = remaining rule files.
5. **Symbols**: target file → its full public surface (main function/class first,
   then methods, then supporting interfaces; non-exported only when they are
   strongly implied); route literal file → its exported route factory; other
   files → one **globally ranked, capped pool** (20 non-target max, ≤6 per
   primary file, ≤2 per related file). Score = query evidence (2.4/3.2 × weighted
   name-token overlap + 1.5 × signature overlap + 1.0 × path overlap + 0.8
   exported + 6 explicit symbol-name mention + 8 route-handler ref) + small rule
   vocabulary evidence. A related file only enters the pool on strong query
   evidence (≥6.5); non-target `src/features/**` files require a UI cue word
   (button/component/page/px/receipt/...) in the query. `*Deps`, `*Props`,
   `*State` bags are suppressed outside the target file. Every symbol keeps
   its `file`, `startLine`, `endLine`, `kind`, `signature` and a `source` string.
6. **1-hop graph**: computed with `graph.getDependencies` / `getReferrers` for
   the target/route file plus the first primary files (max 3). Shared type hubs
   with >25 referrers (e.g. `shared/domain-types.ts`) are listed in
   `excludedHubFiles` instead of exploding the referrer list. Import edges carry
   imported names; `importedSymbols` adds signatures of up to 14 imported
   symbols that are not already listed.
7. **Contracts**: the rule's OpenAPI contract(s). Route queries select the
   matching operation; other queries select up to 3 operations by token overlap
   (or all rule operations for a contract-file query), then emit only those
   operations plus the schema closure of their request/response refs (max 12
   schemas, `ErrorResponse` skipped). Schemas render field names, required `*`
   and types, not the verbose contract descriptions.
8. **Tests**: declared invariant test files first, plus test files whose path
   contains the rule's domain word, foreign invariant tests whose title matches
   the query, and contract-test cases whose title names the domain; top 10
   cases by query/title overlap + declared/path bonuses. Every case is a real
   `it`/`test` title from Oxc with file + line.
9. **Determinism**: every list has a total order (score, then path, then source
   offset). No timestamps, timings, randomness or Date are stored. `verify.mjs`
   runs `evaluate.mjs` twice in fresh processes and byte-compares.

### Boundaries and safety

- Only reads the S0 repo + `packages/core/dist` + the repository's existing
  `oxc-parser`; writes only `benchmarks/symbol-routing-probe/results/*`.
- Never modifies S0, `packages/`, `benchmarks/m2-harness/`, root config,
  checklist/audit; never commits.
- Returns empty/ambiguous/not_found with a message instead of guessing. No
  symbol is fabricated: all source spans/signatures are AST/source slices.

## Query set, gold and metrics

`queries.json` holds 20 queries: **10 primary** and **10 adversarial**
(3 bare same-name files `OrderSummary.tsx` / `service.ts` / `api.ts`, 1
ambiguous text `OrderSummary component`, 1 test-only invariant test file, 2
cross-domain routes `/api/inventory/restocks` and
`/api/notifications/dispatch`, 1 nonexistent file, 1 out-of-vocabulary text,
1 domain-disambiguated `checkout OrderSummary component`). Primary queries cover
T1–T6 plus a concrete refund-complete route, the refund invariant id, the
notifications outbox dedupe rule, and a path-qualified same-name file.

Gold is *not* produced by the router. It comes from:

- **rules/files**: FeatureMap v1 declared files/invariantFiles/routes + M2
  primaryFocusFiles;
- **symbols**: Oxc exported declarations/public methods of the named files, plus
  symbols the public business rules (BR-1…BR-8) and invariant descriptions
  require (e.g. `RefundService.completeRefund`, `InventoryService.restock`,
  `createUnitOfWork`); P10's gold is mechanistically *all* exported declarations
  of the target file;
- **contracts**: operations and schema field names read from
  `contracts/*.openapi.json`;
- **tests**: FeatureMap `testId`/`testFile` + public test titles read from the
  test files;
- **imports**: Oxc import specifiers of the focus files, checked to exist;
- **adversarial**: the expected honest outcome (ambiguous candidates / test-only
  / own-domain / not_found) is fixed before running.

`evaluate.mjs` validates every gold expectation against real source/tests/
contracts before running (unknown symbol/test/operation/field aborts the run).

### Metrics (precise definitions)

- **Token/char estimates**: `chars` = JS string length (UTF-16 code units);
  `estTokens = ceil(UTF-8 bytes / 4)`. This is a heuristic, **not** a tokenizer
  count. Rendered symbol text (what would be injected) and baseline text are
  measured with the same estimator.
- **File-level baseline A (`ruleFileBaseline`)**: full text of every file the
  matched FeatureMap rule declares (`invariantFiles` + `files`), its skill
  markdown notes, and its declared invariant test files — i.e. what a file-level
  FeatureMap router points an agent at. For fairness it is built from the
  **gold** rule, so the baseline gets the rule match right.
- **File-level baseline B (`matchedFilesBaseline`)**: full text of exactly the
  files the symbol output cites (symbol files, imported-symbol files, contract
  files, test files). Isolates symbol compression from file selection.
- **Compression ratio** = baseline estTokens / symbol-output estTokens; savings
  = 1 − symbol/baseline. Reported weighted (sum/sum), median, mean, min/max.
- **Symbol recall@k** = fraction of gold must-symbols that appear in the first k
  entries of `result.symbols` (k = 5, 10, 20; target file order is public
  surface, other files by score). **Contract recall@10** and **test recall@10**
  use the first 10 flattened contract items (operations then schemas) / first 10
  test cases. **Import recall** = fraction of gold `{from,to,names}` import
  edges present in `oneHop.imports`. **Gold item coverage** pools all four must
  kinds over the whole returned context.
- **First localization (static)**: `first file @1`, `focus file in top3`,
  `focusFileRecall@3/@5` (gold primary focus files present in top 3/5 primary
  files), `first symbol @1` (first returned symbol is a must symbol),
  `first symbol in top3`. This is **not** agent first-location accuracy.
- **Noise**: a returned symbol is relevant iff it is a must symbol, or an
  exported symbol of a gold focus file. `noiseRatio = 1 − relevant/returned`;
  `mustPurity = must/returned`; `focusSymbolShare` = returned symbols located in
  focus files. The file baseline's equivalent is a **gold-span share proxy**:
  tokens of the full source spans of the must symbols / baseline estTokens;
  `1 − share` is a rough upper-bound noise proxy (other content may still be
  useful).
- **Adversarial pass rate**: every predefined check for a query passes (status,
  exact candidate sets, emptiness, own-domain symbols/contracts/tests, and no
  forbidden rule/file prefix/test prefix; 1-hop graph edges are factual and not
  treated as leakage — e.g. `refund/service.ts` is a true referrer of
  `inventory/service.ts` on a restock route query).
- **Usable context / localization coverage** (replaces completion rate):
  `corePass` = correct rule + focus file in top 3 + all must symbols/contracts/
  tests/imports present; `strictPass` adds first symbol in top 3.
- **Not measured**: worker/LLM completion rate, agent first-location accuracy,
  downstream task success, real tokenizer tokens, wall-clock latency targets,
  multi-turn context savings. The probe made **zero worker/LLM calls**;
  `meta.workerPilot.status = "not_run"`.

## Reproducibility

`results/result.json` and `results/summary.json` are the raw outcome of the
last `node evaluate.mjs` run. `verify.mjs` checks:

- source digest, query-file hash, query count and adversarial-type coverage;
- re-routing + re-rendering every query equals the stored context and render;
- every returned symbol (including imported symbols) matches a **fresh** Oxc
  extraction on file, line span, kind and signature; every test matches a fresh
  Oxc test extraction; every contract operation/schema field matches a fresh
  OpenAPI projection;
- recomputed evaluations and aggregate metrics equal the stored ones;
- two fresh `evaluate.mjs` processes produce byte-identical output equal to
  `results/result.json`;
- `workerPilot.status === "not_run"` and no fabricated completion fields exist.

## Known limitations (see `docs/v0.3-m2-5-symbol-routing.md` for analysis)

- 20 self-authored queries on one self-built 79-file repo, written by the same
  agent as the router; not held out; no confidence intervals.
- Gold rules/files/contracts/tests come from the same FeatureMap/OpenAPI/test
  files the router reads → fidelity to the declared map, not independent truth.
- `estTokens` is byte/4, not a tokenizer count.
- Narrow single-file edits (T1) still receive a whole rule-domain symbol pool:
  high noise (17 symbols, ~2.6k est tokens, 0.88 noise) — the router currently
  over-retrieves on narrow tasks and under-ranks some constants/helpers.
- No worker pilot; nothing here measures task completion or whether an agent
  actually succeeds with the returned context.
