# Testing StackScope

Run the offline checks from the project root.

```bash
npm run seed
npm run fixtures:capture
npm run test:backend
npm run test:frontend
npm run build
npm run check:all
./scripts/test-start.sh
```

The full npm check seeds fixtures, checks their expected failures, captures their logs, runs both suites, builds the frontend and runs the fixture evaluator. Run the startup harness separately. Shell scripts can be checked with `bash -n start.sh scripts/test-start.sh` and `shellcheck start.sh scripts/test-start.sh` where ShellCheck is installed.

| Area | Local evidence |
|---|---|
| Repository Mode | Mocked GitHub transport, Express requests with user sessions, persisted imports, candidate pages, and frontend candidate selection |
| Enterprise and private access | Mocked API prefixes, API version selection, storage redirects, SSO errors, permissions and cross-account access |
| Replay | Content fingerprint tests, cache-key tests, replay tests and recorded fixture data |
| Sandbox | Runtime selection, Docker argument checks, proxy policy, package-manager command tests and fixture process results |
| Boundaries | Archive extraction, patch validation, synthetic secret redaction, worker leases, locally signed notifications, independent tracking checks and SSE resumption |

Backend tests use temporary SQLite and fixture workspaces. Fixture verification tests inject a local runner for the fixture sources and observe actual baseline and patched exit codes. The application uses Docker for repository verification.

Sandbox runtime checks require the configured image and daemon-visible bind paths for the backend source and sandbox root. For Desktop or remote daemon setups, these paths must be shared with the daemon. Proxy TLS files are staged under the sandbox root beside the checkout, and the installer receives only the public certificate. Exact Corepack downloads need a sandbox Node runtime with `NODE_USE_ENV_PROXY` support. The bundled Compose setup serves the application with repository execution disabled. Verify that installation can reach the intended registry through the proxy, that dependencies persist into both test copies, and that tests run without networking.

For gVisor, [install and register `runsc`](https://gvisor.dev/docs/user_guide/quick_start/docker/) on the Linux host of the Docker daemon used by StackScope. Docker Desktop for Linux has its own daemon inside a VM, so installing the binary on the workstation alone leaves that daemon unchanged. Check `docker info` in the same context as the backend, set `SANDBOX_RUNTIME=auto` and `SANDBOX_STRICT_ISOLATION=true` for the test, and confirm `gvisor` in patch-verification evidence. An installation without `runsc` should refuse strict execution with `ISOLATION_UNAVAILABLE` when no dependency setup is needed.

For Maven and Gradle, exercise patch applicability and check for `DEPENDENCY_SETUP_UNSAFE`, with no dependency setup or test results. A JVM adapter would need to contain repository-controlled plugins and wrappers behind its own controlled provisioning policy and run tests offline.

Use authorized GitHub repositories with Actions history for live imports. Check private repository resolution with a granted account and denial with an ungranted account, then select a failed attempt and confirm its job, commit and import history. For Enterprise Server, also test that the worker can fetch the real job log from the installation's configured storage origin.

For a live webhook test, expose the webhook route through the deployment's HTTPS receiver and set its signing secret locally. Configure a GitHub repository webhook with JSON and TLS verification enabled, then check for a successful `ping` delivery in GitHub. Select an in-progress workflow in StackScope and observe its `workflow_run.completed` delivery. Check the notification response, matching tracking job availability and the worker's independently fetched GitHub conclusion. Redeliver the same delivery and confirm that it creates no extra jobs. Treat a ping as evidence of connectivity and signature acceptance only.

Live Gemini testing requires `LLM_MODE=live` and a valid model key.


Regression cases cover logout revocation of copied cookies, lease recovery after the worker has already started polling, canary redaction in repository metadata, a sandbox baseline that differs from GitHub CI, and test changes acknowledged independently of execution consent. The startup harness also checks log following, partial readiness cleanup and preservation of existing environment files.
