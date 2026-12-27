# StackScope
### AI-Powered CI Failure Investigation and Patch Verification

![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933?style=flat-square&logo=node.js&logoColor=white)
![React 18](https://img.shields.io/badge/React-18-20232A?style=flat-square&logo=react&logoColor=61DAFB)
![Docker Sandbox](https://img.shields.io/badge/Sandbox-Docker-2496ED?style=flat-square&logo=docker&logoColor=white)
![Gemini](https://img.shields.io/badge/LLM-Gemini%20(High%20Reasoning)-1A73E8?style=flat-square)
![Tests](https://img.shields.io/badge/Tests-716%20Passed-22C55E?style=flat-square)

[Screenshots](#product-screenshots) · [Features](#key-features) · [Pipeline](#how-the-investigation-and-verification-pipeline-works) · [Architecture](#system-architecture) · [Metrics](#engineering-metrics) · [Security](#security-architecture) · [Quick Start](#installation-and-quick-start)

---

## What StackScope Does

StackScope investigates failed GitHub Actions workflows using AI-assisted root-cause analysis, validates every source-code citation against the actual repository checkout, proposes targeted unified diffs, and verifies patches through isolated baseline-versus-patched execution inside Docker.

Unlike a log summarizer or code-suggestion chatbot, **the model never decides whether a fix works**. Every citation is verified verbatim against real files and line numbers, and a patch earns `VERIFIED` only after the backend executes the project's own failing build or test command twice in an isolated container — failing on the unmodified checkout and passing after the patch is applied.

---

## Product Screenshots

### Investigation Results
Root-cause diagnosis, failure classification, confidence calibration, and backend-checked source citations against the checkout.

![StackScope Investigation Results](docs/screenshots/investigation.png)

### Generated Code Diff
Targeted unified diff with line-numbered view, CI log explorer, and persisted investigation timeline.

![StackScope Generated Code Diff](docs/screenshots/proposed-patch.png)

### Verification Interface
Backend-computed `VERIFIED` verdict with sandbox runtime metadata and baseline-versus-patched execution outputs.

![StackScope Verification Interface](docs/screenshots/verification.png)

---

## Key Features

- **GitHub repository & workflow discovery:** Resolves public and configured GitHub Enterprise Server URLs, lists workflow runs, and filters actionable failures from passing, skipped, or cancelled runs.
- **CI log normalization & classification:** Strips ANSI sequences and timestamps, redacts secrets, scores error signals, and classifies failures across 11 categories (`compile_error`, `test_assertion`, `runtime_error`, `syntax_error`, `missing_dependency`, `import_error`, `build_failure`, `lint_failure`, `environment`, `timeout`, `unknown`).
- **Evidence-backed AI investigation:** Runs Gemini in a bounded tool loop (`read_file`, `list_files`, `search`) with checkout-contained reads and verbatim line-range citation validation.
- **Sandboxed baseline-vs-patched verification:** Executes the project's own failing command before and after applying the proposed diff inside isolated, network-disabled Docker containers (supports **Node.js** test runners and **Java/Maven** builds).
- **Real-time SSE progress & replay:** Streams investigation and verification lifecycle events with `Last-Event-ID` replay, per-user stream limits, and clean terminal closure.
- **Multi-user isolation & deterministic evals:** Per-account SQLite scoping, persistent investigation history, and an offline record/replay evaluation harness (`npm run eval`).

---

## How the Investigation and Verification Pipeline Works

1. **Import & source retrieval:** StackScope fetches the failed workflow metadata, job logs, and commit archive via the read-only GitHub REST API and validates the extracted workspace against path traversal and symlink escapes.
2. **Normalization & classification:** Logs are scrubbed of secrets and classified deterministically so environment/infrastructure errors are distinguished from application or compiler bugs.
3. **Bounded AI diagnosis:** Gemini inspects relevant source files through checkout-confined tools using configurable high reasoning (`thinkingLevel: HIGH` for Gemini 3; `thinkingBudget` for Gemini 2.5) and returns a structured diagnosis, citations, and an optional unified diff.
4. **Citation & diff validation:** The backend re-reads every cited file and line verbatim, drops unsupported claims, and dry-runs the unified diff while rejecting test-file or build-config tampering unless explicitly acknowledged.
5. **Isolated dependency provisioning & two-run verification:** When execution is authorized, dependencies are provisioned inside a container on an `--internal` Docker network routed through a registry-allowlisted TLS egress proxy. Baseline and patched commands then run identically with `--network none`.

### Verification Verdict Model

The backend assigns one of three statuses from observed execution results — the LLM cannot set or override them:

| Status | Meaning |
|---|---|
| **`VERIFIED`** | The unmodified checkout failed with the reported CI error, the patch applied cleanly, and the exact same command exited `0` with confirmed success in the same isolated container. |
| **`APPLIES_CLEANLY`** | The diff applies cleanly to the checkout, but full sandbox verification could not be established (execution disabled, unsupported ecosystem, setup failure, or patched run still failing). |
| **`UNVERIFIED`** | No patch was proposed, the diff failed to apply, or the patch violated verification guardrails (such as modifying tests or runner configuration). |

---

## System Architecture

```mermaid
flowchart LR
  GH[GitHub Repository & Actions] --> IMP[StackScope Import API]
  IMP --> LOG[Log Normalization & Failure Classifier]
  LOG --> LLM[Gemini Agent<br/>High Reasoning + Bounded Tools]
  LLM --> CIT[Citation Validator<br/>Checkout Re-read]
  CIT --> DIFF[Unified Diff Validator]
  DIFF --> PROV[Docker Egress Sandbox<br/>TLS Proxy Dependency Setup]
  PROV --> BASE[Offline Docker Container<br/>Baseline Run]
  BASE --> PATCH[Apply Diff &<br/>Patched Run]
  PATCH --> VER[Backend Verdict<br/>VERIFIED / APPLIES_CLEANLY / UNVERIFIED]
  VER --> DB[(SQLite WAL)]
  DB --> SSE[SSE Event Stream] --> UI[React + Vite UI]
```

- **Frontend (`frontend/`):** React 18, Vite 8, React Router 7, and TanStack Query 5 with HttpOnly cookie sessions, cross-account cache clearing, and SSE-driven state updates.
- **Backend (`backend/`):** Node.js and Express 4 serving REST endpoints, auth/CSRF middleware, GitHub REST/webhook handlers, and a lease-fenced SQLite background worker.
- **Persistence & deployment (`backend/src/db/`, `deploy/`):** SQLite in WAL mode with forward-only migrations, multi-stage Dockerfiles, and an unprivileged Nginx reverse proxy.

---

## Technology Stack

| Layer | Technologies |
|---|---|
| **Frontend** | React `18.3`, Vite `8.4`, React Router `7.18`, TanStack Query `5.62`, Vitest `5.1`, Testing Library |
| **Backend** | Node.js `20+`, Express `4.21`, Zod `4.6`, Pino, Helmet, `express-rate-limit`, `jsonwebtoken` (HS256), `crypto.scrypt` |
| **Database** | SQLite (`better-sqlite3` `11.10`) in WAL mode with transactional migrations |
| **AI / LLM** | `@google/genai` `1.30` (Gemini live provider + deterministic replay cache + offline heuristic fallback) |
| **GitHub Integration** | GitHub REST API (read-only), Actions log/archive ingestion, HMAC-SHA256 webhook verification |
| **Execution & Sandbox** | Docker Engine (`runc` / optional `runsc` gVisor), `--network none` execution, TLS egress proxy, `tar` archive validator |
| **Deployment** | Multi-stage Dockerfiles, `docker-compose.yml`, unprivileged Nginx (`nginx:1.27-alpine`) |

---

## Engineering Metrics

Verified directly from the repository test suite and validation gates (detailed commands and environment notes in [docs/VALIDATION_RESULTS.md](docs/VALIDATION_RESULTS.md)):

| Metric | Verified Result |
|---|---:|
| Backend automated tests (`26` suites) | `614` passed |
| Frontend automated tests (`7` suites) | `102` passed |
| Total automated tests | `716` passed |
| Deterministic fixture evaluations (`npm run eval`) | `8 / 8` passed |
| Full project validation (`npm run check:all`) | `7 / 7` gates passed |
| Production dependency vulnerabilities (`npm audit --omit=dev`) | `0` |
| Docker baseline-vs-patched verification | Implemented & verified |

> **Qualifications:** `716` is the sum of backend and frontend automated tests, not 716 production failure scenarios. `8 / 8` measures deterministic accuracy on the shipped fixture evaluation set, not general real-world diagnostic accuracy. `0` vulnerabilities reflects `npm audit --omit=dev` on backend and frontend production dependencies at validation time.

---

## Security Architecture

Repositories, CI logs, archives, and model outputs are treated as untrusted input:

- **Authentication & sessions:** Asynchronous `crypto.scrypt` password hashing (with transparent migration from legacy bcrypt hashes), HS256-pinned JWTs in `HttpOnly` cookies, server-side session revocation, configurable registration (`ALLOW_REGISTRATION`, `REGISTRATION_INVITE_CODE`), and auth rate limiting.
- **CSRF & HTTP hardening:** Explicit `Origin` and `Sec-Fetch-Site` validation on state-changing requests, strict CORS allowlists, and hardened Nginx CSP / `X-Frame-Options: DENY` / `Permissions-Policy` headers with production source maps disabled.
- **Tenant isolation:** Every repository, run, patch, and SSE stream query is scoped to the authenticated `userId`.
- **GitHub & SSRF controls:** Strict host allowlisting, redirect `Authorization` header stripping, HMAC-SHA256 webhook signature verification, and delivery deduplication.
- **Archive & path containment:** Multi-pass tar extraction validation rejecting path traversal, absolute paths, escaping symlinks, and hard links; checkout readers verify resolved real paths before reading.
- **Prompt-injection & secret protection:** Bounded read-only model tools, deterministic backend citation/verification gating, secret redaction before log storage and outbound LLM calls, and explicit subprocess environment allowlists.
- **Container isolation:** Non-root execution, `--cap-drop ALL`, `no-new-privileges`, `--read-only` root filesystem, memory/CPU/PID limits, `--pull=never`, and `--network none` during baseline and patched execution. Dependency provisioning runs on an `--internal` Docker network whose only egress is a DNS/IP-checking TLS proxy restricted to allowed package registries.

> **Runtime note:** Container verification uses the configured Docker runtime (`runc` on hosts without gVisor). Setting `SANDBOX_STRICT_ISOLATION=true` requires `runsc` (gVisor) and fails closed if unavailable.

---

## Installation and Quick Start

### Prerequisites
- **Node.js 20+** and **npm** (required for local startup and offline/replay mode)
- **GitHub token** and **Gemini API key** (required for live GitHub imports and live AI investigations)
- **Docker Engine** with pre-pulled sandbox images (required only when enabling repository execution verification)

### 1. Local Startup (Offline / Replay Mode)

```bash
git clone https://github.com/Jaidev-cr7/StackScope.git
cd StackScope

npm --prefix backend install
npm --prefix frontend install

# Seed local fixtures and start backend + frontend (SQLite migrations run automatically)
npm run seed && npm run fixtures:capture
./start.sh
```

The frontend runs on `http://localhost:5173` and proxies `/api` to the backend on `http://localhost:4000`.

### 2. Live GitHub & Gemini Mode

Copy [backend/.env.example](backend/.env.example) to `backend/.env` (never commit `.env`) and set:

```env
LLM_MODE=live
LLM_MODEL=gemini-3.8-flash
LLM_REASONING_LEVEL=high
GEMINI_API_KEY=<your-gemini-api-key>

GITHUB_MODE=live
GITHUB_TOKEN=<your-github-token>
```

### 3. Sandboxed Patch Verification (Docker)

Pull the sandbox images in advance (the runner enforces `--pull=never`):

```bash
docker pull node:22-bookworm-slim
docker pull maven:3.9-eclipse-temurin-21
```

Enable execution in `backend/.env`:

```env
ALLOW_REPO_EXECUTION=true
SANDBOX_RUNTIME=auto   # auto | docker | gvisor
```

On Docker Desktop, keep `SANDBOX_ROOT` inside a file-shared host path (default `backend/.tmp`) and set `DOCKER_CONTEXT=desktop-linux` if needed. For production deployments, see [backend/.env.production.example](backend/.env.production.example) and [docker-compose.yml](docker-compose.yml).

### 4. Running Validation

```bash
npm run check:all            # Full 7-gate project check
npm --prefix backend test    # 614 backend tests
npm --prefix frontend test   # 102 frontend tests
npm run eval                 # 8 deterministic fixture evaluations
```

---

## Known Limitations

- **Supported verification ecosystems:** Sandbox verification currently supports **Node.js** (`vitest`, `jest`, `node --test`, `npm`/`yarn`/`pnpm` test scripts) and **Java/Maven** (`pom.xml`). Python, Gradle, Go, and Rust adapters are not yet implemented and fail closed.
- **Container runtime:** gVisor (`runsc`) syscall isolation is supported via configuration (`SANDBOX_RUNTIME=gvisor`), but depends on host `runsc` availability; hosts without `runsc` run under standard Docker `runc`.
- **Read-only GitHub integration:** No automated pull-request or branch write-back; patches are presented for engineer review.
- **No mid-run cancellation UI:** Workers handle shutdown and abort signals internally, but an end-user cancel control is not exposed.
- **Single-node rate limiting:** API rate limits use in-memory stores scoped to a single backend instance.
- **LLM output variability:** Live model responses can vary across runs; deterministic citation checks and sandboxed execution guard against unverified claims rather than guaranteeing a fix for every failure.

---

## License

MIT
