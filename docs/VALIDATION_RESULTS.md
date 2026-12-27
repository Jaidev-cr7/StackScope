# StackScope — Validation Results

Reproducible engineering validation record for the StackScope CI Failure Investigator.

- **Validation date:** 2026-12-27
- **Base engineering commit:** `692d2b229d9c1442efe6be547712a4dd697d3da1`
- **Host environment:** Linux (x86_64), Node.js `v22.23.4`, Docker Desktop `29.7.2` (`runc` runtime; `runsc` / gVisor not installed)

---

## 1. Automated Test Suite & Project Gates

| Command | Scope | Result |
|---|---|---|
| `npm --prefix backend test` | Backend unit & offline integration tests (26 suites) | **614 / 614 passed** |
| `npm --prefix frontend test` | Frontend unit, component & auth tests (7 suites) | **102 / 102 passed** |
| `npm run check:all` | Seed fixtures, verify fixture failures, capture logs, backend tests, frontend tests, production build, fixture evals | **7 / 7 passed, 0 failed, 0 skipped** |
| `npm run eval` | Deterministic fixture evaluation set | **8 / 8 passed** |
| `npm --prefix frontend run build` | Production Vite build (`frontend/dist`) | **Passed**, 0 `.map` source-map files shipped |
| `./scripts/test-docker-nginx.sh` | Live Docker Compose build + Nginx security header probes (`/`, `/assets/...`, `/api/health`) + unprivileged runtime check | **PASS** |
| `bash -n start.sh scripts/test-start.sh scripts/test-docker-nginx.sh` | Shell script syntax check | **PASS** |
| `npm --prefix backend audit --omit=dev` | Backend production dependency audit | **0 vulnerabilities** |
| `npm --prefix frontend audit --omit=dev` | Frontend production dependency audit | **0 vulnerabilities** |

### Qualifications
- **716 automated tests** is the sum of backend (614) and frontend (102) tests executed by Vitest.
- **8/8 fixture evaluations** measures deterministic accuracy across the shipped fixture set (`fixtures/definitions/`), not general real-world diagnostic accuracy.
- **0 vulnerabilities** reflects `npm audit --omit=dev` on backend and frontend production dependency trees at validation time; it does not imply all development dependencies are free of advisories.
- **Docker baseline-vs-patched verification** was validated end-to-end against live GitHub Actions, live Gemini (`HIGH` reasoning), and isolated Docker execution (`runc` runtime, `--network none` for baseline and patched runs).

---

## 2. Known Limitations

- **Ecosystem coverage:** Sandbox verification supports Java/Maven (`pom.xml`) and Node.js (`vitest`, `jest`, `node --test`, `npm/yarn/pnpm test`). Python, Gradle, Go, and Rust verification adapters are not implemented and fail closed.
- **Container runtime:** Tested host used Docker `runc` (`runsc` / gVisor was not installed). Strict gVisor isolation requires installing `runsc` and setting `SANDBOX_STRICT_ISOLATION=true`.
- **No PR write-back:** GitHub integration is read-only; patches are presented for engineer review rather than pushed automatically.
- **Single-node rate limiting:** Express rate limiting uses in-memory stores scoped to a single backend instance.
