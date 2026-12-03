#!/usr/bin/env bash
#
# Start the whole local StackScope application with one command.
#
#   ./start.sh              start it
#   ./start.sh start        start it
#   ./start.sh stop         stop it
#   ./start.sh restart      stop it and start it again
#   ./start.sh status       is it running?
#   ./start.sh logs         follow the logs
#
# What it does:
#
#   - resolves the project root, so it works from any directory
#   - checks Node.js and the package manager
#   - installs missing dependencies from the lockfile, without touching it
#   - creates the local environment files if they are missing
#   - starts the backend and the frontend
#   - waits for each of them to actually answer before saying it is ready
#   - keeps the PIDs and the logs in git-ignored directories
#
# What it deliberately does not do:
#
#   - it does not need Docker. Docker is only needed for *sandboxed
#     repository execution*; without it the application still starts and
#     says so.
#   - it does not generate fake credentials. A local JWT secret is generated
#     only when one is genuinely needed, and only into an ignored file.
#   - it does not enable live API access or repository execution just
#     because it was invoked. Those are configured in backend/.env.
#   - it never uses `pkill` and never kills a process it did not start.
set -euo pipefail
umask 077

# --- the project root ---------------------------------------------------------
#
# The script resolves its own location, so it can be invoked from anywhere -
# including through a symlink.
SOURCE="${BASH_SOURCE[0]}"
while [ -L "$SOURCE" ]; do
  DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
  SOURCE="$(readlink "$SOURCE")"
  [[ $SOURCE != /* ]] && SOURCE="$DIR/$SOURCE"
done
ROOT="$(cd -P "$(dirname "$SOURCE")" && pwd)"

BACKEND_DIR="$ROOT/backend"
FRONTEND_DIR="$ROOT/frontend"
RUNTIME_DIR="$ROOT/.runtime"
LOG_DIR="$ROOT/.logs"
RUN_DIR="$RUNTIME_DIR/run"

BACKEND_PID_FILE="$RUN_DIR/backend.pid"
FRONTEND_PID_FILE="$RUN_DIR/frontend.pid"
BACKEND_LOG="$LOG_DIR/backend.log"
FRONTEND_LOG="$LOG_DIR/frontend.log"

# The ports. They can be overridden by the environment; the frontend's proxy
# target is derived from the backend's port so the two cannot disagree.
BACKEND_PORT="${STACKSCOPE_BACKEND_PORT:-${PORT:-4000}}"
FRONTEND_PORT="${STACKSCOPE_FRONTEND_PORT:-5173}"

MIN_NODE_MAJOR=20
HEALTH_TIMEOUT_SECONDS=20
startup_signal=0

# --- output -------------------------------------------------------------------
if [ -t 1 ]; then
  BOLD=$'\033[1m'; RED=$'\033[31m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; OFF=$'\033[0m'
else
  BOLD=''; RED=''; GREEN=''; YELLOW=''; OFF=''
fi

info()  { printf '%s\n' "$*"; }
warn()  { printf '%s%s%s\n' "$YELLOW" "$*" "$OFF"; }
fail()  { printf '%s%s%s\n' "$RED" "$*" "$OFF" >&2; }
ok()    { printf '%s%s%s\n' "$GREEN" "$*" "$OFF"; }
die()   { fail "$*"; exit 1; }

# --- small helpers -------------------------------------------------------------

# The process start time, as the kernel reports it.
#
# This is what makes a PID safe to act on. A PID on its own is not a
# reference to a process: when the process exits, the number is recycled,
# and a stale PID file would then point at somebody else's program. The
# start time cannot be recycled - a new process has a different one - so a
# PID file that records both identifies exactly one process.
process_start_time() {
  local fields
  fields="$(cat "/proc/$1/stat" 2>/dev/null)" || return 1
  fields="${fields##*) }"
  local -a stat_fields
  read -r -a stat_fields <<< "$fields"
  [ "${stat_fields[0]}" != Z ] && printf '%s\n' "${stat_fields[19]}"
}

# Write a PID file: the PID, the start time, and the command-line fragment
# that identifies which service it is.
write_pid_file() {
  local pid_file="$1" pid="$2" expected="$3"
  {
    printf '%s\n' "$pid"
    printf '%s\n' "$(process_start_time "$pid")"
    printf '%s\n' "$expected"
  } > "$pid_file"
}

# Read the PID a started process wrote for itself.
#
# The process writes its own PID rather than the shell guessing it, because
# `setsid` may fork: the PID the shell sees is then not the PID of the
# server. The process knows its own PID for certain, so it writes it down.
read_reported_pid() {
  local tmp="$1" deadline=$(( SECONDS + 5 ))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if [ -s "$tmp" ]; then
      head -n 1 "$tmp"
      return 0
    fi
    sleep 0.1
  done
  return 1
}

# Is a PID alive, and is it the process we started?
#
# Three things have to hold: the PID exists, its start time is the one that
# was recorded, and its command line contains the fragment that identifies
# the service. Together they mean "this is still our process" - and nothing
# else on the machine can satisfy them.
pid_is_ours() {
  local pid_file="$1"
  [ -f "$pid_file" ] || return 1

  local pid recorded_start expected
  {
    read -r pid || true
    read -r recorded_start || true
    read -r expected || true
  } < "$pid_file"

  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1

  local current_start
  current_start="$(process_start_time "$pid")"
  [ -n "$current_start" ] || return 1
  [ "$current_start" = "$recorded_start" ] || return 1

  local -a argv
  mapfile -d '' -t argv < "/proc/$pid/cmdline" || return 1
  local pgid
  pgid="$(ps -p "$pid" -o pgid=)" || return 1
  [ "${pgid// /}" = "$pid" ] &&
    [ "${argv[1]:-}" = "$ROOT/scripts/local-service.js" ] &&
    [ "${argv[4]:-}" = "$expected" ]

}

remove_stale_pid_file() {
  local pid_file="$1"
  if [ -f "$pid_file" ] && ! pid_is_ours "$pid_file"; then
    rm -f "$pid_file"
  fi
}

# Is anything listening on a port?
#
# The check binds the port itself: if the bind succeeds, nothing is using it.
# It is done on the wildcard address, which is the stricter test - a server
# bound to every interface also blocks a bind to a specific one.
#
# It never kills anything: an occupied port is reported and the startup
# stops.
port_in_use() {
  local port="$1"
  if command -v node >/dev/null 2>&1; then
    node -e '
      const net = require("node:net");
      const server = net.createServer();
      server.once("error", () => process.exit(0));
      server.once("listening", () => server.close(() => process.exit(1)));
      server.listen(Number(process.argv[1]), "0.0.0.0");
    ' "$port" >/dev/null 2>&1
    return $?
  fi
  return 1
}

# Wait for a URL to answer, with a bound.
wait_for_http() {
  local url="$1" pid_file="$2" deadline=$(( SECONDS + HEALTH_TIMEOUT_SECONDS ))
  while [ "$SECONDS" -lt "$deadline" ]; do
    [ "$startup_signal" -eq 0 ] || exit "$startup_signal"
    pid_is_ours "$pid_file" || return 1
    if command -v node >/dev/null 2>&1; then
      if node -e '
        const http = require("node:http");
        const request = http.get(process.argv[1], { timeout: 2000 }, (response) => {
          response.resume();
          process.exit(response.statusCode === 200 ? 0 : 1);
        });
        request.on("error", () => process.exit(1));
        request.on("timeout", () => { request.destroy(); process.exit(1); });
      ' "$url" >/dev/null 2>&1; then
        return 0
      fi
    fi
    sleep 1
  done
  return 1
}

# --- prerequisites -------------------------------------------------------------

check_node() {
  if ! command -v node >/dev/null 2>&1; then
    die "Node.js is not installed. This project needs Node.js ${MIN_NODE_MAJOR} or newer."
  fi
  local version major
  version="$(node --version)"
  major="${version#v}"; major="${major%%.*}"
  if [ "$major" -lt "$MIN_NODE_MAJOR" ] 2>/dev/null; then
    die "Node.js ${version} is too old. This project needs Node.js ${MIN_NODE_MAJOR} or newer."
  fi
  info "Node.js      $version"
}

# The package manager is npm unless the project says otherwise. The lockfile
# decides, and the lockfile is never modified.
check_dependencies() {
  command -v npm >/dev/null 2>&1 || die "npm is required."
  local version
  version="$(npm --version)"
  [[ "$version" =~ ^([0-9]+)\. ]] && [ "${BASH_REMATCH[1]}" -ge 9 ] ||
    die "npm 9 or later is required."
  info "npm          $version"

  local project_dir
  for project_dir in "$BACKEND_DIR" "$FRONTEND_DIR"; do
    [ -f "$project_dir/package-lock.json" ] || die "A package-lock.json is missing."
    if ( cd "$project_dir" && npm ls --depth=0 --offline >/dev/null 2>&1 ); then
      continue
    fi
    info "Dependencies Missing - installing from the lockfile"
    ( cd "$project_dir" && npm ci --no-audit --no-fund ) || die "Dependencies could not be installed for ${project_dir##*/}."
  done
  ok "Dependencies Installed"
}

# The environment files.
#
# An existing file is left exactly as it is. A missing one is created from
# the template, with a local JWT secret generated because the development
# server needs one. No GitHub token and no model key is invented.
check_environment() {
  if [ ! -f "$BACKEND_DIR/.env" ]; then
    if [ -f "$BACKEND_DIR/.env.example" ]; then
      cp "$BACKEND_DIR/.env.example" "$BACKEND_DIR/.env"
      # The secret is written to the git-ignored file and never printed.
      node -e '
        const fs = require("node:fs");
        const file = process.argv[1];
        const secret = require("node:crypto").randomBytes(32).toString("hex");
        const text = fs.readFileSync(file, "utf8").replace(/^JWT_SECRET=.*$/m, `JWT_SECRET=${secret}`);
        fs.writeFileSync(file, text, "utf8");
      ' "$BACKEND_DIR/.env"
      ok "Configuration  backend/.env created (with a local JWT secret)"
    else
      die "backend/.env.example is missing, so the configuration cannot be created."
    fi
  else
    ok "Configuration  backend/.env present"
  fi

  if [ ! -f "$FRONTEND_DIR/.env" ]; then
    if [ -f "$FRONTEND_DIR/.env.example" ]; then
      cp "$FRONTEND_DIR/.env.example" "$FRONTEND_DIR/.env"
      ok "Configuration  frontend/.env created"
    fi
  fi


}

read_configured_backend_port() {
  if [ -n "${STACKSCOPE_BACKEND_PORT:-}" ] || [ -n "${PORT:-}" ] ||
    [ ! -f "$BACKEND_DIR/.env" ] || [ ! -d "$BACKEND_DIR/node_modules/dotenv" ]; then
    return
  fi
  BACKEND_PORT="$(cd "$BACKEND_DIR" && node -e '
    const dotenv = require("dotenv");
    const fs = require("node:fs");
    const { PORT } = dotenv.parse(fs.readFileSync(".env", "utf8"));
    console.log(PORT ?? "4000");
  ')"
}

# --- the sandbox ---------------------------------------------------------------

# The container runtime is optional for the application, and required for
# sandboxed repository execution. The report says which one it found.
sandbox_report() {
  if (cd "$BACKEND_DIR" && NODE_ENV=development node --input-type=module -e '
    const { selectRuntime } = await import("./src/runner/isolate.js");
    const { runtime } = await selectRuntime();
    console.log("  Configured container runtime available: " + runtime);
  ' 2>/dev/null); then
    return 0
  fi
  printf '  %s\n' "Sandboxed repository execution is unavailable with the configured runtime."
  return 1
}

# --- the commands --------------------------------------------------------------

start_service() {
  local service="$1" directory="$2" pid_file="$3" log_file="$4"
  shift 4
  local tmp="$pid_file.tmp"
  rm -f "$tmp"
  (
    cd "$directory"
    exec 9>&-
    exec setsid node "$ROOT/scripts/local-service.js" "$tmp" "$log_file" "$service" "$@"
  ) </dev/null >/dev/null 2>&1 &
  local launch_pid=$!
  local launched_at
  launched_at="$(process_start_time "$launch_pid" || true)"
  local pid
  if ! pid="$(read_reported_pid "$tmp")"; then
    if [ -n "$launched_at" ] && [ "$(process_start_time "$launch_pid" || true)" = "$launched_at" ]; then
      kill -TERM "$launch_pid" 2>/dev/null || true
    fi
    tail -n 25 "$log_file" >&2 2>/dev/null || true
    die "The $service did not report its process ID."
  fi
  write_pid_file "$pid_file" "$pid" "$service"
  rm -f "$tmp"
  info "$service starting (PID $pid)"
  [ "$startup_signal" -eq 0 ] || exit "$startup_signal"
}

# Stop one process, by its own PID file, and only if it is ours.
stop_one() {
  local pid_file="$1" label="$2"
  [ -f "$pid_file" ] || return 0
  local pid
  pid="$(head -n 1 "$pid_file" 2>/dev/null || true)"
  if [ -z "$pid" ]; then rm -f "$pid_file"; return 0; fi
  if ! [[ "$pid" =~ ^[1-9][0-9]*$ ]] || ! kill -0 "$pid" 2>/dev/null; then
    rm -f "$pid_file"
    return 0
  fi
  if ! pid_is_ours "$pid_file"; then
    warn "${label}: pid ${pid} is not a StackScope process; leaving it alone."
    rm -f "$pid_file"
    return 0
  fi

  # The process leads its own group, so the negative pid addresses the whole
  # group: the launcher and everything it started. Signalling only the
  # launcher would leave the server - and the port - behind.
  local pgid="$pid"
  kill -TERM -- "-${pgid}" 2>/dev/null || true

  local deadline=$(( SECONDS + 32 ))
  while [ "$SECONDS" -lt "$deadline" ]; do
    pid_is_ours "$pid_file" || break
    sleep 1
  done
  if pid_is_ours "$pid_file"; then
    kill -KILL -- "-${pgid}" 2>/dev/null || true
  fi
  rm -f "$pid_file"
  ok "${label}: stopped"
}

cmd_start() {
  remove_stale_pid_file "$BACKEND_PID_FILE"
  remove_stale_pid_file "$FRONTEND_PID_FILE"

  if pid_is_ours "$BACKEND_PID_FILE" || pid_is_ours "$FRONTEND_PID_FILE"; then
    die "StackScope is already running. Use ./start.sh status to see it, or ./start.sh restart."
  fi

  check_node
  check_dependencies
  check_environment
  read_configured_backend_port
  local port
  for port in "$BACKEND_PORT" "$FRONTEND_PORT"; do
    [[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$port" -le 65535 ] || die "Invalid development port."
  done
  [ "$BACKEND_PORT" != "$FRONTEND_PORT" ] || die "Backend and frontend ports must differ."

  # The ports are checked before anything starts, so an occupied port is a
  # clear message rather than a half-started application. Nothing is killed.
  if port_in_use "$BACKEND_PORT"; then
    die "Port ${BACKEND_PORT} is already in use. Stop whatever is using it, or set STACKSCOPE_BACKEND_PORT to another port."
  fi
  if port_in_use "$FRONTEND_PORT"; then
    die "Port ${FRONTEND_PORT} is already in use. Stop whatever is using it, or set STACKSCOPE_FRONTEND_PORT to another port."
  fi

  trap 'cmd_stop' EXIT
  # Finish recording an in-flight launch before cleanup signals its group.
  trap 'startup_signal=130' INT
  trap 'startup_signal=143' TERM
  PORT="$BACKEND_PORT" HOST=127.0.0.1 start_service backend "$BACKEND_DIR" "$BACKEND_PID_FILE" "$BACKEND_LOG" src/server.js
  VITE_API_TARGET="http://127.0.0.1:$BACKEND_PORT" start_service frontend "$FRONTEND_DIR" "$FRONTEND_PID_FILE" "$FRONTEND_LOG" \
    node_modules/vite/bin/vite.js --host 127.0.0.1 --port "$FRONTEND_PORT" --strictPort

  local failed=0
  if ! wait_for_http "http://127.0.0.1:${BACKEND_PORT}/api/health" "$BACKEND_PID_FILE"; then
    warn "The backend did not become ready. The last lines of its log are:"
    tail -n 25 "$BACKEND_LOG" 2>/dev/null || true
    failed=1
  fi
  if ! wait_for_http "http://127.0.0.1:${FRONTEND_PORT}/" "$FRONTEND_PID_FILE"; then
    warn "The frontend did not become ready. The last lines of its log are:"
    tail -n 25 "$FRONTEND_LOG" 2>/dev/null || true
    failed=1
  fi

  if [ "$failed" -ne 0 ]; then
    # A partial startup is cleaned up: nothing is left half-running.
    cmd_stop >/dev/null 2>&1 || true
    fail "StackScope did not start. The logs above say why."
    exit 1
  fi

  [ "$startup_signal" -eq 0 ] || exit "$startup_signal"
  trap - EXIT INT TERM
  print_summary
}

print_summary() {
  read_configured_backend_port
  local backend_state="Stopped" frontend_state="Stopped"
  pid_is_ours "$BACKEND_PID_FILE" && backend_state="Running"
  pid_is_ours "$FRONTEND_PID_FILE" && frontend_state="Running"

  printf '\n%sStackScope%s\n' "$BOLD" "$OFF"
  printf -- '--------------------------------\n'
  printf 'Backend:  %s http://localhost:%s\n' "$backend_state" "$BACKEND_PORT"
  printf 'Frontend: %s http://localhost:%s\n' "$frontend_state" "$FRONTEND_PORT"
  if [ "$backend_state" = Running ]; then
    node -e '
      fetch(process.argv[1], { signal: AbortSignal.timeout(2000) })
        .then((response) => response.json())
        .then(({ github }) => console.log("Repository Mode: " + (github.mode === "live" ? "Live GitHub" : "Offline (GitHub replay mode)")))
        .catch(() => console.log("Repository Mode: Backend health check unavailable"));
    ' "http://127.0.0.1:$BACKEND_PORT/api/system"
  fi
  printf '\nSandbox:\n'
  sandbox_report || true
  printf '\nLogs:\n'
  printf '  %s\n' "$BACKEND_LOG"
  printf '  %s\n' "$FRONTEND_LOG"
  printf '\nCommands:\n'
  printf '  ./start.sh status\n'
  printf '  ./start.sh logs\n'
  printf '  ./start.sh restart\n'
  printf '  ./start.sh stop\n'
  printf -- '--------------------------------\n'
}

cmd_stop() {
  stop_one "$FRONTEND_PID_FILE" "Frontend"
  stop_one "$BACKEND_PID_FILE" "Backend"
}

cmd_status() {
  remove_stale_pid_file "$BACKEND_PID_FILE"
  remove_stale_pid_file "$FRONTEND_PID_FILE"
  local backend_state="Stopped" frontend_state="Stopped"
  pid_is_ours "$BACKEND_PID_FILE" && backend_state="Running"
  pid_is_ours "$FRONTEND_PID_FILE" && frontend_state="Running"
  print_summary
  if [ "$backend_state" = "Stopped" ] || [ "$frontend_state" = "Stopped" ]; then
    exit 1
  fi
}

cmd_logs() {
  mkdir -p "$LOG_DIR"
  touch "$BACKEND_LOG" "$FRONTEND_LOG"
  info "Following the logs. Press Ctrl+C to stop."
  tail -n 40 -F "$BACKEND_LOG" "$FRONTEND_LOG"
}

cmd_restart() {
  cmd_stop
  sleep 1
  cmd_start
}

case "${1:-start}" in
  start|stop|restart|status)
    command -v flock >/dev/null 2>&1 || die "flock is required for process management."
    command -v setsid >/dev/null 2>&1 || die "setsid is required for process management."
    [ -r /proc/self/stat ] || die "Linux procfs is required for process management."
    mkdir -p "$RUN_DIR" "$LOG_DIR"
    exec 9>"$RUN_DIR/control.lock"
    flock -w 30 9 || die "Another StackScope command is in progress."
    ;;
esac

case "${1:-start}" in
  start)   cmd_start ;;
  stop)    cmd_stop ;;
  restart) cmd_restart ;;
  status)  cmd_status ;;
  logs)    cmd_logs ;;
  *)
    fail "Unknown command: $1"
    info "Usage: ./start.sh [start|stop|restart|status|logs]"
    exit 2
    ;;
esac
