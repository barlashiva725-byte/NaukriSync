#!/usr/bin/env bash
set -euo pipefail

readonly REQUIRED_PROJECT_ID="demo-naukrisync"
readonly APP_HOST="127.0.0.1"
readonly APP_PORT="4173"
readonly DEFAULT_APP_URL="http://${APP_HOST}:${APP_PORT}"
readonly RAW_APP_URL="${E2E_APP_URL:-${DEFAULT_APP_URL}}"
readonly APP_URL="${RAW_APP_URL%/}"
readonly VITE_LOG="${VITE_E2E_LOG:-/tmp/vite-e2e.log}"
readonly WAIT_SECONDS=60

if [[ "${VITE_USE_FIREBASE_EMULATOR:-}" != "true" ]]; then
  echo 'Refusing to run emulator E2E: VITE_USE_FIREBASE_EMULATOR must be explicitly set to "true".' >&2
  exit 1
fi

if [[ "${EMULATOR_PROJECT_ID:-}" != "${REQUIRED_PROJECT_ID}" ]]; then
  echo "Refusing to run emulator E2E: EMULATOR_PROJECT_ID must be exact \"${REQUIRED_PROJECT_ID}\" (got \"${EMULATOR_PROJECT_ID:-}\")." >&2
  exit 1
fi

if [[ "${VITE_FIREBASE_EMULATOR_PROJECT_ID:-}" != "${REQUIRED_PROJECT_ID}" ]]; then
  echo "Refusing to run emulator E2E: VITE_FIREBASE_EMULATOR_PROJECT_ID must be exact \"${REQUIRED_PROJECT_ID}\" (got \"${VITE_FIREBASE_EMULATOR_PROJECT_ID:-}\")." >&2
  exit 1
fi

if [[ "${APP_URL}" != "${DEFAULT_APP_URL}" ]]; then
  echo "Refusing to run emulator E2E: E2E_APP_URL must target ${DEFAULT_APP_URL} (got \"${RAW_APP_URL}\")." >&2
  exit 1
fi

VITE_PID=""

cleanup() {
  local exit_code=$?
  if [[ -n "${VITE_PID}" ]]; then
    if kill -0 "${VITE_PID}" >/dev/null 2>&1; then
      kill "${VITE_PID}" >/dev/null 2>&1 || true
    fi
    wait "${VITE_PID}" >/dev/null 2>&1 || true
    VITE_PID=""
  fi
  exit "${exit_code}"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

rm -f "${VITE_LOG}"

if [[ -x "./node_modules/.bin/vite" ]]; then
  ./node_modules/.bin/vite --mode test --host "${APP_HOST}" --port "${APP_PORT}" --strictPort > "${VITE_LOG}" 2>&1 &
else
  npx --no-install vite --mode test --host "${APP_HOST}" --port "${APP_PORT}" --strictPort > "${VITE_LOG}" 2>&1 &
fi
VITE_PID=$!

ready=false
for _ in $(seq 1 "${WAIT_SECONDS}"); do
  if ! kill -0 "${VITE_PID}" >/dev/null 2>&1; then
    echo "Vite server exited unexpectedly before becoming ready at ${APP_URL}/." >&2
    if [[ -f "${VITE_LOG}" ]]; then
      cat "${VITE_LOG}" >&2
    fi
    exit 1
  fi
  if curl -sf --max-time 2 "${APP_URL}/" >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done

if [[ "${ready}" != "true" ]]; then
  echo "Vite server did not become ready at ${APP_URL}/ within ${WAIT_SECONDS}s." >&2
  if [[ -f "${VITE_LOG}" ]]; then
    cat "${VITE_LOG}" >&2
  fi
  exit 1
fi

E2E_APP_URL="${APP_URL}" npx tsx scripts/test-emulator-e2e.ts
