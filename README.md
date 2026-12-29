# Vortyx-T-0

**A standalone, event-driven foundation for autonomous proactivity.**

Vortyx-T-0 explores how a system can decide whether an event merits an interaction, a bounded wait or silence. It is one standalone project within the broader Vortyx direction, not the complete ecosystem.

## Current implementation

- Event validation and user-state evolution.
- Deterministic preference, duplicate-event, cooldown and intelligence-need gates.
- Rule-based default intelligence provider; no external model required for the core decision path.
- Recommendation validation, bounded waits, reconsideration and expiry.
- Interaction preparation, delivery interfaces, decision logging and feedback.
- Next.js event/state API routes and a local application surface.

```mermaid
flowchart LR
    E[Incoming event] --> V[Validate and evaluate]
    V --> G[Preferences and policy gates]
    G --> R[Rule-based or optional provider]
    R --> D[Validated decision]
    D --> I[Interaction path]
    D --> W[Bounded wait]
    D --> S[Silence]
    W --> V
```

The current runtime uses file-backed user state and in-memory interaction delivery, history, decision log and wait queue. It is not a distributed or production-ready autonomous agent; persistence, delivery, authorization and reliability require separate acceptance.

## Verification

- [Main CI](https://github.com/JJTGG/Vortyx-T-0/actions/runs/38415082191) passed the configured tests at commit `5a9a2c3`.
- [Hardening branch CI](https://github.com/JJTGG/Vortyx-T-0/actions/runs/51060529675) passed tests, type checking and production build at `a212ae8` on `hardening/t-0.1`. That branch is not treated as released on main.

## Development

Next.js, React, TypeScript and Vitest. From the repository root:

```sh
npm ci
npm test
npm run dev
```

Use `npm run lint` and `npm run build` for additional checks. Run locally with synthetic input and no confidential user data.

## Direction

The broader Vortyx direction distinguishes Conversational, Awareness and Action families. The T-0 core remains an independent proactivity foundation. External models, user-facing integrations, durable infrastructure and wider automation are separate development questions, not current release promises.

See [LICENSE](./LICENSE) for repository licensing.
