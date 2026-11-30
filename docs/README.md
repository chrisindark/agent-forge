# Agent Forge Documentation Map

This directory is the comprehensive documentation suite for Agent Forge. The root [`README.md`](../README.md) provides a high-level overview and quickstart; the documents below provide deep dives into architecture, contracts, configuration, and runtime mechanics.

## 🌟 Start Here

| Document | Purpose |
| :--- | :--- |
| **[Project Priorities (`PRIORITIES.md`)](../PRIORITIES.md)** | Active, ordered backlog and P0/P1/P2 priorities for ongoing development. |
| **[Limitations & Known Boundaries](./limitations.md)** | Anti-hallucination reference: intentional architectural boundaries, deferred capabilities, and known gaps. |
| **[Visual Architecture Guide](./visual-architecture-guide.md)** | Visual diagrams, flowcharts, and component interactions across the agent harness. |
| **[Getting Started](./getting-started.md)** | Step-by-step setup guide: environment configuration, dependency installation, and first agent execution. |
| **[Concepts & Core Model](./concepts.md)** | Fundamental models: agents, runtimes, harnesses, tool schemas, token budgets, and loop termination rules. |

---

## 🏛️ Architecture & Specifications

| Document | Purpose |
| :--- | :--- |
| **[ARCHITECTURE.md](./ARCHITECTURE.md)** | System layers, module responsibilities, identifier model, state machine, and invariants. |
| **[API_REFERENCE.md](./API_REFERENCE.md)** | Complete public API reference for symbols exported from `src/index.ts`. |
| **[CONFIGURATION.md](./CONFIGURATION.md)** | Environment variables, defaults, schema validation with Zod, and precedence rules. |
| **[DEVELOPMENT.md](./DEVELOPMENT.md)** | Local development workflows, testing guidelines, strict ESM conventions, and build scripts. |
| **[ROADMAP.md](./ROADMAP.md)** | Milestone map (M0–M6), scope specifications, and historical delivery logs. |
| **[M5 Gateway Mutating Tools](./m5-mutating-tools.md)** | Design and acceptance contract for the deferred gated gateway write tools (`create_api_key`, `revoke_api_key`, `queue_evaluation`, `calculate_costs`). |
| **[Architecture Decision Records (ADRs)](./adr/README.md)** | Records of architectural decisions (ADR 0001–0004). |

---

## 🛡️ Operations, Reliability & Security

| Document | Purpose |
| :--- | :--- |
| **[SECURITY.md](../SECURITY.md)** | Secret management, trust boundaries, tenant isolation, and approval gates. |
| **[Authentication & Identity](./authentication.md)** | API keys, tenant scoping, PostgreSQL RLS interaction, and header management. |
| **[Caching Mechanics](./caching.md)** | Exact and semantic caching via Echo Gate, cache metadata capture, and tool turn bypass rules. |
| **[Token Accounting](./token-accounting.md)** | Token tracking, budget enforcement, and reasoning token caveats. |
| **[Rate Limiting & Quotas](./rate-limiting.md)** | Handling 429 status codes, Retry-After backoff, and execution timeouts. |
| **[Analytics & Tracing](./analytics.md)** | Request-ID tracking, run records, cost accounting, and gateway telemetry. |
| **[Deployment Guide](./deployment.md)** | Production deployment requirements, runtime prerequisites, and artifact packaging. |
| **[Troubleshooting Runbook](./troubleshooting.md)** | Error taxonomy, recovery procedures, and common failure modes. |
| **[FAQ](./faq.md)** | Answers to frequent design and implementation questions. |
