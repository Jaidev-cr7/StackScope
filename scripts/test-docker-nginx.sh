#!/usr/bin/env bash
# Smoke-test the production Docker Compose configuration, container images,
# unprivileged runtime, absence of devDependencies/source maps, and live
# Nginx security headers on both `/` and `/assets/*`.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "[1/4] Validating docker-compose.yml syntax..."
docker compose config --quiet
echo "      docker-compose.yml is valid."

echo "[2/4] Verifying static container & Nginx hardening invariants..."
grep -q 'npm --prefix backend ci --omit=dev' Dockerfile
grep -q 'nginxinc/nginx-unprivileged:1.27-alpine' frontend/Dockerfile
grep -q 'EXPOSE 8080' frontend/Dockerfile
grep -q 'listen 8080;' deploy/nginx.conf
grep -q 'Content-Security-Policy' deploy/nginx.conf
grep -q 'X-Frame-Options "DENY" always' deploy/nginx.conf
grep -q 'Permissions-Policy' deploy/nginx.conf
grep -q 'no-new-privileges:true' docker-compose.yml
if [ -d frontend/dist ]; then
  MAP_COUNT="$(find frontend/dist -name '*.map' | wc -l | tr -d ' ')"
  if [ "$MAP_COUNT" != "0" ]; then
    echo "FAIL: found $MAP_COUNT source map file(s) in frontend/dist" >&2
    exit 1
  fi
fi
echo "      Static hardening invariants passed."

if ! docker info >/dev/null 2>&1; then
  echo "[3/4] Docker daemon is not running on this host; skipping live container build & HTTP header probe."
  echo "      Start Docker (or Docker Desktop) and re-run ./scripts/test-docker-nginx.sh to execute live runtime checks."
  exit 0
fi

PROJECT_NAME="stackscope-smoke-$$"
SMOKE_PORT="${SMOKE_PORT:-18080}"
ENV_FILE="$(mktemp)"
cleanup() {
  FRONTEND_PORT="$SMOKE_PORT" BACKEND_ENV_FILE="$ENV_FILE" \
    docker compose -p "$PROJECT_NAME" down -v --remove-orphans >/dev/null 2>&1 || true
  rm -f "$ENV_FILE"
}
trap cleanup EXIT

cat > "$ENV_FILE" <<EOF
JWT_SECRET=smoke-test-secret-key-at-least-32-characters-long-0123456789
LLM_MODE=replay
GITHUB_MODE=replay
ALLOW_REPO_EXECUTION=false
EOF

echo "[3/4] Building and starting Docker Compose stack on 127.0.0.1:${SMOKE_PORT}..."
FRONTEND_PORT="$SMOKE_PORT" FRONTEND_ORIGIN="http://localhost:${SMOKE_PORT}" BACKEND_ENV_FILE="$ENV_FILE" \
  docker compose -p "$PROJECT_NAME" up -d --build --wait

echo "[4/4] Probing live Nginx headers, unprivileged runtime, and image contents..."
check_headers() {
  local path="$1"
  local headers
  headers="$(curl -fsSI "http://127.0.0.1:${SMOKE_PORT}${path}")"
  for expected in \
    "content-security-policy:" \
    "x-frame-options: DENY" \
    "x-content-type-options: nosniff" \
    "referrer-policy: same-origin" \
    "permissions-policy:"
  do
    if ! printf '%s\n' "$headers" | grep -iq "$expected"; then
      echo "FAIL: missing header '$expected' on ${path}" >&2
      printf '%s\n' "$headers" >&2
      exit 1
    fi
  done
  echo "      OK headers on ${path}"
}

check_headers "/"
ASSET_PATH="$(curl -fsS "http://127.0.0.1:${SMOKE_PORT}/" | grep -oE '/assets/[^"'\'']+\.js' | head -n 1)"
if [ -n "$ASSET_PATH" ]; then
  check_headers "$ASSET_PATH"
fi

curl -fsS "http://127.0.0.1:${SMOKE_PORT}/api/health" | grep -q '"ok":true'
echo "      OK /api/health proxy"

# Verify frontend runs non-root and ships zero .map files.
FE_UID="$(FRONTEND_PORT="$SMOKE_PORT" BACKEND_ENV_FILE="$ENV_FILE" docker compose -p "$PROJECT_NAME" exec -T frontend id -u)"
if [ "$FE_UID" = "0" ]; then
  echo "FAIL: frontend container is running as root (uid=0)" >&2
  exit 1
fi
FE_MAPS="$(FRONTEND_PORT="$SMOKE_PORT" BACKEND_ENV_FILE="$ENV_FILE" docker compose -p "$PROJECT_NAME" exec -T frontend sh -c 'find /usr/share/nginx/html -name "*.map" | wc -l' | tr -d ' ')"
if [ "$FE_MAPS" != "0" ]; then
  echo "FAIL: found $FE_MAPS .map files inside frontend container" >&2
  exit 1
fi

# Verify backend runtime has no devDependencies (vitest/supertest).
if FRONTEND_PORT="$SMOKE_PORT" BACKEND_ENV_FILE="$ENV_FILE" docker compose -p "$PROJECT_NAME" exec -T backend test -d /app/backend/node_modules/vitest; then
  echo "FAIL: vitest devDependency found in backend runtime image" >&2
  exit 1
fi

echo "PASS: Live Docker/Nginx runtime smoke test succeeded."
