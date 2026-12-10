# Night Watch — Real-Time Bank Fraud Rule Engine

JavaScript (Node.js + Express) implementation of **Night Watch** (BYTE CITY AI Hackathon · RUET CSE Fest 2K27, Mission 01), built strictly from `Night_Watch_Problem_Statement.pdf`, `Night_Watch_Rule_Language.pdf`, and verified 100% against `Night_Watch_Night_0.json` (Night P-03).

## Project Structure

```text
night-watch/
├── src/
│   ├── app.js                 # Express app, routes (/health, /decide), error handler
│   ├── engine/
│   │   ├── sessionManager.js  # Per-session isolated state & async mutex/lock
│   │   ├── orderingBuffer.js  # seq ordering, duplicate idempotency, 409 checks & 1500ms gap_timeout
│   │   ├── ruleCompiler.js    # Spoken English (§1.7 & §2) -> executable AST + optional Gemini fallback
│   │   ├── ruleEvaluator.js   # Full §2 keyword table (8 built-in facts + 39 features) & strict §1.4 eval
│   │   └── bankPipeline.js    # Problem Statement §10.2 7-step decision pipeline & ledger updates
│   ├── validation/
│   │   └── eventValidator.js  # Problem Statement §7 & §8.4 HTTP 400 validation checks
│   └── utils/
│       └── time.js            # Dhaka time (+06:00), calendar day diff, hourly hold bucket helper
├── package.json
└── README.md
```

## Quick Start

```bash
npm install
npm start
```

Optional environment variables:

- `PORT` (default `3000`)
- `GEMINI_API_KEY` (optional: enables automatic Gemini LLM fallback in `ruleCompiler.js` for unseen creative English phrasings on hidden nights; deterministic §1.7 parser handles standard phrasings in <1ms with zero network calls)
- `RULE_COMPILER_MODE`: `hybrid` (default), `deterministic`, or `llm`
- `LLM_MODEL`: default `gemini-2.5-flash`

## API Contract

- `GET /health` → `200 {"status":"ok"}`
- `POST /decide` → Synchronous JSON decision (`200`, `400`, `409`, or `422`)

## Specification Coverage

- **Validation (§7 & §8.4)**: All 15 event types, `default: { decision, reason }` rulesets, strict Dhaka timestamps (`+06:00`), `counterparty.first_seen` key presence, `UNKNOWN_SESSION`, `UNKNOWN_ACCOUNT`. Invalid `400` events never mutate state or consume a `seq` turn.
- **Ordering, Idempotency & Concurrency (§6, §8.4)**: Out-of-order buffering with `gap_timeout_ms` (`1500ms`), canonical payload comparison for exact duplicate replay & `409 PAYLOAD_MISMATCH`, `409 STALE_SEQ`, and per-session `AsyncMutex`.
- **Full §2 Keyword Table (`ruleEvaluator.js`)**: All 8 built-in facts (`account.balance`, `txn.hour`, `txn.geo_is_home`, `txn.amount_pct_of_monthly_avg`, `counterparty.is_new`, `counterparty.first_seen_days`, `counterparty.confirmed_fraud`, `counterparty.mins_since_beneficiary_add`) and all 39 historical features (`f.*`), exact `[t - W, t]` inclusive windows, strict §1.4 type & missing-fact semantics (including Unicode NFC lowercase `contains_any`).
- **7-Step Bank Pipeline (§10.1–§10.5)**: Money-in credits (even on frozen accounts), frozen-account decline, insufficient-funds check, live rule engine, Dhaka-hour `HOLD` capacity (`HOLD_CAPACITY_EXCEEDED`), permanent `FREEZE`, `INTERNAL` transfer credits, and `ANALYST_VERDICT` hold release/capture + `counterparty.confirmed_fraud`.
