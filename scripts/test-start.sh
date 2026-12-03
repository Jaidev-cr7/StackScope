#!/usr/bin/env bash
#
# The tests for start.sh.
#
# They run the real script against a temporary copy of the project, so the
# developer's own runtime state, logs and environment files are never
# touched. Nothing here talks to GitHub, to a model provider or to a
# container runtime.
#
#   ./scripts/test-start.sh
#
# Every case is reported as PASS or FAIL, and the script exits non-zero if
# any case fails.
set -uo pipefail

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -P "$SCRIPT_DIR/.." && pwd)"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/stackscope-start-test.XXXXXX")"
PASSED=0
FAILED=0

cleanup() {
  # Stop anything the tests started, using the script's own stop command.
  if [ -x "$WORK/project/start.sh" ]; then
    "$WORK/project/start.sh" stop >/dev/null 2>&1 || true
  fi
  # The copied project holds symlinks into the real dependency tree; `rm -rf`
  # follows them out of the tree, so the copies are removed first.
  find "$WORK" -maxdepth 3 -type l -delete 2>/dev/null || true
  rm -rf "$WORK" 2>/dev/null || true
}
trap cleanup EXIT

pass() { PASSED=$(( PASSED + 1 )); printf 'PASS  %s\n' "$1"; }
fail() { FAILED=$(( FAILED + 1 )); printf 'FAIL  %s\n' "$1"; [ $# -gt 1 ] && printf '      %s\n' "$2"; }
check() { if [ "$1" = "0" ]; then pass "$2"; else fail "$2" "${3:-}"; fi; }

# A copy of the project with the parts that are slow or machine-specific
# left out. The copy is what the tests run against.
make_project() {
  local target="$WORK/project"
  mkdir -p "$target"
  for item in start.sh package.json scripts fixtures; do
    [ -e "$ROOT/$item" ] || continue
    # `cp -r` would follow the node_modules symlink and copy a whole
    # dependency tree, so the copy is made without dereferencing.
    cp -r --no-dereference "$ROOT/$item" "$target/" 2>/dev/null || true
  done
  mkdir -p "$target/backend" "$target/frontend"
  cp -r "$ROOT/backend/src" "$ROOT/backend/package.json" "$ROOT/backend/package-lock.json" "$ROOT/backend/.env.example" "$target/backend/"
  cp -r "$ROOT/frontend/src" "$ROOT/frontend/index.html" "$ROOT/frontend/vite.config.js" "$ROOT/frontend/package.json" "$ROOT/frontend/package-lock.json" "$ROOT/frontend/.env.example" "$target/frontend/"
  # The dependencies are shared rather than copied: they are large, and the
  # tests are about the script, not about npm.
  [ -d "$ROOT/backend/node_modules" ] && ln -s "$ROOT/backend/node_modules" "$target/backend/node_modules"
  [ -d "$ROOT/frontend/node_modules" ] && ln -s "$ROOT/frontend/node_modules" "$target/frontend/node_modules"
  chmod +x "$target/start.sh" 2>/dev/null || true
  echo "$target"
}

PROJECT="$(make_project)"

# Ask the kernel for two free, distinct loopback ports so another harness
# or an existing development session can run beside this one.
if ! test_ports="$(node --input-type=module -e '
  import net from "node:net";
  import { once } from "node:events";
  const servers = [net.createServer(), net.createServer()];
  try {
    await Promise.all(servers.map((server) => {
      server.listen(0, "127.0.0.1");
      return once(server, "listening");
    }));
    console.log(servers.map((server) => server.address().port).join(" "));
  } finally {
    for (const server of servers) server.close();
  }
')"; then
  fail "chooses available test ports"
  exit 1
fi
read -r STACKSCOPE_BACKEND_PORT STACKSCOPE_FRONTEND_PORT <<< "$test_ports"
export STACKSCOPE_BACKEND_PORT STACKSCOPE_FRONTEND_PORT

# Make runtime discovery deterministic and keep the harness offline even on
# a machine that has Docker configured.
mkdir -p "$WORK/bin"
printf '#!/usr/bin/env bash\nexit 1\n' > "$WORK/bin/docker"
chmod +x "$WORK/bin/docker"
export PATH="$WORK/bin:$PATH"
export NODE_ENV=development GITHUB_MODE=replay LLM_MODE=replay ALLOW_REPO_EXECUTION=false
unset GITHUB_TOKEN GITHUB_INSTANCE_TOKENS GITHUB_WEBHOOK_SECRET GEMINI_API_KEY

echo "Testing start.sh in $PROJECT"
echo

# --- the script is runnable ---------------------------------------------------
if [ -x "$PROJECT/start.sh" ]; then pass "start.sh is executable"; else fail "start.sh is executable"; fi

# --- it runs from any working directory ---------------------------------------
output="$(cd / && "$PROJECT/start.sh" status 2>&1)"
if printf '%s' "$output" | grep -q "StackScope"; then
  pass "runs from another working directory"
else
  fail "runs from another working directory" "$output"
fi

# --- an unknown command is refused --------------------------------------------
if "$PROJECT/start.sh" nonsense >/dev/null 2>&1; then
  fail "refuses an unknown command"
else
  pass "refuses an unknown command"
fi

# --- status reports stopped when nothing is running ----------------------------
if "$PROJECT/start.sh" status >/dev/null 2>&1; then
  fail "status reports stopped when nothing is running"
else
  pass "status reports stopped when nothing is running"
fi

# --- start, status, stop -------------------------------------------------------
start_output="$("$PROJECT/start.sh" 2>&1)"
start_code=$?
if [ "$start_code" -eq 0 ]; then
  pass "starts the application"
else
  fail "starts the application" "$start_output"
fi

if printf '%s' "$start_output" | grep -q "Backend:  Running http://localhost:$STACKSCOPE_BACKEND_PORT"; then
  pass "reports the backend URL"
else
  fail "reports the backend URL" "$start_output"
fi
if printf '%s' "$start_output" | grep -q "Frontend: Running http://localhost:$STACKSCOPE_FRONTEND_PORT"; then
  pass "reports the frontend URL"
else
  fail "reports the frontend URL" "$start_output"
fi
if printf '%s' "$start_output" | grep -q "Repository Mode: Offline"; then
  pass "reports that Repository Mode is available"
else
  fail "reports that Repository Mode is available" "$start_output"
fi
if printf '%s' "$start_output" | grep -q "Sandboxed repository execution is unavailable"; then
  pass "reports the sandbox state"
else
  fail "reports the sandbox state" "$start_output"
fi
if printf '%s' "$start_output" | grep -q "\.logs/backend.log"; then
  pass "reports where the logs are"
else
  fail "reports where the logs are" "$start_output"
fi

# --- the application actually answers -----------------------------------------
if command -v node >/dev/null 2>&1; then
  health="$(node -e '
    const http = require("node:http");
    http.get(`http://127.0.0.1:${process.env.STACKSCOPE_BACKEND_PORT}/api/health`, (response) => {
      let body = "";
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () => process.exit(response.statusCode === 200 ? 0 : 1));
    }).on("error", () => process.exit(1));
  ' 2>/dev/null)"
  check $? "the backend answers its health check"

  frontend_code="$(node -e '
    const http = require("node:http");
    http.get(`http://127.0.0.1:${process.env.STACKSCOPE_FRONTEND_PORT}/`, (response) => {
      response.resume();
      process.exit(response.statusCode === 200 ? 0 : 1);
    }).on("error", () => process.exit(1));
  ' 2>/dev/null)"
  check $? "the frontend serves a page"
else
  echo "SKIP  the application answers (node is not available)"
fi

# --- a second start is refused -------------------------------------------------
second="$("$PROJECT/start.sh" start 2>&1)"
if printf '%s' "$second" | grep -qi "already running"; then
  pass "refuses to start twice"
else
  fail "refuses to start twice" "$second"
fi

# --- the pid files are in the runtime directory --------------------------------
if [ -f "$PROJECT/.runtime/run/backend.pid" ] && [ -f "$PROJECT/.runtime/run/frontend.pid" ]; then
  pass "records the pids in the runtime directory"
else
  fail "records the pids in the runtime directory"
fi

# --- the logs are in the log directory ------------------------------------------
if [ -f "$PROJECT/.logs/backend.log" ] && [ -f "$PROJECT/.logs/frontend.log" ]; then
  pass "writes the logs to the log directory"
else
  fail "writes the logs to the log directory"
fi

# --- status while running ------------------------------------------------------
if "$PROJECT/start.sh" status >/dev/null 2>&1; then
  pass "status reports running"
else
  fail "status reports running"
fi

# --- stop -----------------------------------------------------------------------
"$PROJECT/start.sh" stop >/dev/null 2>&1
if "$PROJECT/start.sh" status >/dev/null 2>&1; then
  fail "stop stops the application"
else
  pass "stop stops the application"
fi

sleep 2
if command -v node >/dev/null 2>&1; then
  node -e '
    const net = require("node:net");
    const server = net.createServer();
    server.once("error", () => process.exit(1));
    server.once("listening", () => server.close(() => process.exit(0)));
    server.listen(Number(process.argv[1]), "0.0.0.0");
  ' "$STACKSCOPE_BACKEND_PORT" >/dev/null 2>&1
  check $? "the backend port is released after stop"
fi

# --- a stale pid file does not stop an unrelated process -----------------------
mkdir -p "$PROJECT/.runtime/run"
# A PID that is alive but is not ours: the shell's own PID.
printf '%s\n%s\n%s\n' "$$" "not a start time" "src/server.js" > "$PROJECT/.runtime/run/backend.pid"
stop_output="$("$PROJECT/start.sh" stop 2>&1)"
if kill -0 "$$" 2>/dev/null; then
  pass "does not kill a process it did not start"
else
  fail "does not kill a process it did not start"
fi
if printf '%s' "$stop_output" | grep -qi "not a StackScope process"; then
  pass "says why it left a process alone"
else
  fail "says why it left a process alone" "$stop_output"
fi

# --- an occupied port is reported and nothing is killed ------------------------
node -e '
  const net = require("node:net");
  const server = net.createServer(() => {});
  server.listen(Number(process.argv[1]), "0.0.0.0");
  setTimeout(() => process.exit(0), 20000);
' "$STACKSCOPE_BACKEND_PORT" >/dev/null 2>&1 &
squatter=$!
sleep 1
occupied="$("$PROJECT/start.sh" start 2>&1)"
if printf '%s' "$occupied" | grep -q "already in use"; then
  pass "reports an occupied port"
else
  fail "reports an occupied port" "$occupied"
fi
if kill -0 "$squatter" 2>/dev/null; then
  pass "does not kill the process holding the port"
else
  fail "does not kill the process holding the port"
fi
kill -TERM "$squatter" 2>/dev/null || true
wait "$squatter" 2>/dev/null || true

# --- restart ---------------------------------------------------------------------
"$PROJECT/start.sh" start >/dev/null 2>&1
restart_output="$("$PROJECT/start.sh" restart 2>&1)"
if [ $? -eq 0 ] && printf '%s' "$restart_output" | grep -q "Backend:  Running"; then
  pass "restart brings the application back"
else
  fail "restart brings the application back" "$restart_output"
fi
"$PROJECT/start.sh" stop >/dev/null 2>&1

# --- a path with spaces ----------------------------------------------------------
SPACED="$WORK/a directory with spaces"
mkdir -p "$SPACED"
cp "$PROJECT/start.sh" "$SPACED/start.sh"
cp -r --no-dereference "$PROJECT/backend" "$SPACED/backend" 2>/dev/null || true
cp -r --no-dereference "$PROJECT/frontend" "$SPACED/frontend" 2>/dev/null || true
chmod +x "$SPACED/start.sh"
spaced_output="$(cd / && "$SPACED/start.sh" status 2>&1)"
if printf '%s' "$spaced_output" | grep -q "StackScope"; then
  pass "works in a path containing spaces"
else
  fail "works in a path containing spaces" "$spaced_output"
fi

# --- missing dependencies are installed from the lockfile -----------------------
#
# The installation itself is pointed at an unreachable registry, so it fails
# immediately instead of downloading a whole dependency tree. What is being
# checked is that the script notices the missing dependencies and says so.
NODEMOD="$WORK/no-modules"
mkdir -p "$NODEMOD"
cp "$PROJECT/start.sh" "$NODEMOD/start.sh"
cp -r --no-dereference "$PROJECT/backend" "$NODEMOD/backend" 2>/dev/null || true
cp -r --no-dereference "$PROJECT/frontend" "$NODEMOD/frontend" 2>/dev/null || true
rm -rf "$NODEMOD/backend/node_modules" "$NODEMOD/frontend/node_modules"
chmod +x "$NODEMOD/start.sh"
missing_output="$(npm_config_registry="http://127.0.0.1:1/" npm_config_fetch_retries=0 npm_config_offline=true \
  "$NODEMOD/start.sh" start 2>&1 || true)"
if printf '%s' "$missing_output" | grep -qi "Dependencies Missing"; then
  pass "notices missing dependencies"
else
  fail "notices missing dependencies" "$missing_output"
fi
if printf '%s' "$missing_output" | grep -qi "installing from the lockfile"; then
  pass "installs from the lockfile"
else
  fail "installs from the lockfile" "$missing_output"
fi

# --- logs, existing configuration, and partial startup cleanup ----------------
timeout 2 "$PROJECT/start.sh" logs > "$WORK/follow.log" 2>&1
if rg -q 'Following the logs' "$WORK/follow.log" && rg -q 'backend.log' "$WORK/follow.log"; then
  pass "logs follows both application logs"
else
  fail "logs follows both application logs"
fi

if STACKSCOPE_FRONTEND_PORT="$STACKSCOPE_BACKEND_PORT" "$PROJECT/start.sh" start > "$WORK/same-ports.log" 2>&1 ||
  ! rg -q 'ports must differ' "$WORK/same-ports.log"; then
  fail "refuses identical service ports"
else
  pass "refuses identical service ports"
fi

cp "$PROJECT/backend/.env" "$WORK/backend.env"
cp "$PROJECT/frontend/.env" "$WORK/frontend.env"
mv "$PROJECT/frontend/index.html" "$WORK/index.html"
partial="$("$PROJECT/start.sh" start 2>&1)"
partial_status=$?
mv "$WORK/index.html" "$PROJECT/frontend/index.html"
if [ "$partial_status" -ne 0 ] && printf '%s' "$partial" | rg -q 'frontend did not become ready' &&
  ! "$PROJECT/start.sh" status >/dev/null 2>&1 &&
  [ ! -e "$PROJECT/.runtime/run/backend.pid" ] && [ ! -e "$PROJECT/.runtime/run/frontend.pid" ]; then
  pass "cleans up both services when one fails readiness"
else
  fail "cleans up both services when one fails readiness" "$partial"
fi
if cmp -s "$PROJECT/backend/.env" "$WORK/backend.env" && cmp -s "$PROJECT/frontend/.env" "$WORK/frontend.env"; then
  pass "preserves both existing environment files"
else
  fail "preserves both existing environment files"
fi

# Terminate startup after the launcher is invoked and before it reports
# its process ID. A delayed local wrapper makes the timing deterministic.
export STACKSCOPE_TEST_SETSID="$(command -v setsid)"
export STACKSCOPE_TEST_LAUNCH="$WORK/launching"
cat > "$WORK/bin/setsid" <<'SH'
#!/usr/bin/env bash
touch "$STACKSCOPE_TEST_LAUNCH"
sleep 0.6
exec "$STACKSCOPE_TEST_SETSID" "$@"
SH
chmod +x "$WORK/bin/setsid"
"$PROJECT/start.sh" start > "$WORK/interrupted-start.log" 2>&1 &
starter=$!
deadline=$(( SECONDS + 10 ))
while [ ! -f "$STACKSCOPE_TEST_LAUNCH" ] && [ "$SECONDS" -lt "$deadline" ]; do sleep 0.1; done
if [ -f "$STACKSCOPE_TEST_LAUNCH" ] && kill -TERM "$starter"; then
  wait "$starter"
  interrupted_status=$?
  if [ "$interrupted_status" -eq 143 ] &&
    [ ! -e "$PROJECT/.runtime/run/backend.pid" ] &&
    [ ! -e "$PROJECT/.runtime/run/frontend.pid" ] &&
    ! "$PROJECT/start.sh" status >/dev/null 2>&1; then
    pass "termination during PID registration cleans up the service"
  else
    fail "termination during PID registration cleans up the service" "$(cat "$WORK/interrupted-start.log")"
  fi
else
  wait "$starter"
  fail "reaches the interrupted launch test" "$(cat "$WORK/interrupted-start.log")"
fi

# --- the summary -----------------------------------------------------------------
echo
printf '%s passed, %s failed\n' "$PASSED" "$FAILED"
[ "$FAILED" -eq 0 ]
