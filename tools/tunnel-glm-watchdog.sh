#!/bin/bash
# tunnel-glm watchdog v2 — keep the GLM SSH tunnels alive AND honest.
#
#   18001 -> chenzhuang@106.54.195.163:8001  (SGLang co-tenant, active)
#   18002 -> chenzhuang@106.54.195.163:8002  (vLLM, original — may be dead upstream)
#
# v2 hardening (2026-12-18 half-open incident, /tmp/tunnel-glm.log):
#   1. Before ANY restart: find the port OWNER via lsof and kill stale ssh
#      processes bound to the managed ports, wait, VERIFY the port is freed.
#      Only then spawn a fresh tunnel. (The old script pkill'ed by cmdline
#      pattern and missed tunnels spawned with a different -L spelling, so
#      every restart died with 'bind: Address already in use'.)
#   2. Health verdict comes from curl (--noproxy '*', hard timeout) against
#      http://127.0.0.1:<port>/v1/models with the Bearer lingxin-model-api
#      header: success = HTTP 200 AND non-empty body. nc never decides health
#      (a half-open listener false-passes nc -z).
#   3. A failed probe after a restart logs '[watchdog] tunnel UNHEALTHY after
#      restart' with a curl output snippet and exits nonzero. 'up' is NEVER
#      logged on a failed probe.
#   4. Multi-tunnel support kept via the shared ensure_tunnel().
#   5. Log lines keep the 'YYYY-MM-DD HH:MM:SS action' format; health lines
#      carry a probe=curl marker.
#
# Test hook: WATCHDOG_LIB_ONLY=1 sources this file for the function library
# (guard enforced at the bottom, after all definitions) and never runs.

LOG=/tmp/tunnel-glm.log
HOST=106.54.195.163
USER_AT_HOST=chenzhuang@$HOST
CURL="${CURL_BIN:-curl}"
LSOF="${LSOF_BIN:-lsof}"
PROBE_PATH=/v1/models
PROBE_TOKEN=lingxin-model-api
PROBE_TIMEOUT=8          # hard curl timeout (half-open hangs must not stall the run)
PORT_FREE_WAIT=5         # seconds to wait for a killed owner to release the port

log() { echo "$(date '+%F %T') $*" >> "$LOG"; }

# ---------- health probe (curl ONLY — nc is banned from the decision path) ----------
# probe_health <port>  -> rc 0 healthy, 1 unhealthy; sets PROBE_CODE, PROBE_SNIPPET.
probe_health() {
  local port="$1" body code rc
  body=$(mktemp /tmp/tglm-probe.XXXXXX)
  code=$("$CURL" --noproxy '*' -sS -m "$PROBE_TIMEOUT" -o "$body" -w '%{http_code}' \
    -H "Authorization: Bearer $PROBE_TOKEN" "http://127.0.0.1:${port}${PROBE_PATH}" 2>&1)
  rc=$?
  local size=0
  [ -f "$body" ] && size=$(wc -c < "$body" | tr -d ' ')
  PROBE_CODE="$code"
  if [ "$rc" -eq 0 ] && [ "$code" = "200" ] && [ "$size" -gt 0 ]; then
    PROBE_SNIPPET="200, ${size}B"
    rm -f "$body"
    return 0
  fi
  # Snippet: stderr/error text, else the first bytes of the body.
  local err
  if [ "$rc" -ne 0 ]; then
    err="$code"
  elif [ "$size" -eq 0 ]; then
    err="HTTP $code with EMPTY body"
  else
    err="HTTP $code body: $(head -c 160 "$body" | tr '\n' ' ')"
  fi
  PROBE_SNIPPET="$(printf %.180s "$err" | tr '\n' ' ')"
  rm -f "$body"
  return 1
}

# ---------- port owner reclamation ----------
# free_port <port> -> rc 0 port is free, 1 still occupied.
# Kills stale ssh listeners on the managed port FIRST (cmdline contains ssh),
# waits, verifies with lsof; falls back to any remaining owner (these ports are
# exclusively managed by this watchdog — a non-ssh squatter would break the
# bind exactly the same way). Verifies the port is actually FREED before
# returning success; 'Address already in use' must never happen again.
free_port() {
  local port="$1" pids pid waited
  pids=$("$LSOF" -nP -t -iTCP:"$port" -sTCP:LISTEN 2>/dev/null)
  [ -z "$pids" ] && return 0
  for pid in $pids; do
    if ps -p "$pid" -o command= 2>/dev/null | grep -q ssh; then
      log "killing stale ssh port owner pid=$pid port=$port"
      kill "$pid" 2>/dev/null
    fi
  done
  waited=0
  while [ "$waited" -lt "$PORT_FREE_WAIT" ]; do
    pids=$("$LSOF" -nP -t -iTCP:"$port" -sTCP:LISTEN 2>/dev/null)
    [ -z "$pids" ] && return 0
    sleep 1
    waited=$((waited + 1))
  done
  # Escalate: whatever still holds the managed port (stale ssh that ignored
  # TERM, or a squatter) gets KILL — the port MUST be free before we rebind.
  pids=$("$LSOF" -nP -t -iTCP:"$port" -sTCP:LISTEN 2>/dev/null)
  for pid in $pids; do
    log "force-killing port owner pid=$pid port=$port"
    kill -9 "$pid" 2>/dev/null
  done
  sleep 1
  pids=$("$LSOF" -nP -t -iTCP:"$port" -sTCP:LISTEN 2>/dev/null)
  [ -z "$pids" ] && return 0
  log "port $port STILL occupied by pid(s): $(echo $pids | tr '\n' ' ')"
  return 1
}

# ---------- per-tunnel ensure (shared structure, multi-tunnel safe) ----------
# ensure_tunnel <localport> <remoteport> <label>
# Sets RESULT_RC (1 when this tunnel ended unhealthy) — the caller aggregates.
RESULT_RC=0
ensure_tunnel() {
  local lport="$1" rport="$2" label="$3" rc
  local spec="${lport}:127.0.0.1:${rport}"
  RESULT_RC=0
  if pgrep -f "ssh.*${lport}.*${HOST}" >/dev/null 2>&1 && probe_health "$lport"; then
    return 0   # healthy: untouched, silent (no log spam at 60s cadence)
  fi
  log "restarting tunnel $spec ($3)"
  pkill -f "ssh.*${lport}.*${HOST}" 2>/dev/null
  if ! free_port "$lport"; then
    log "tunnel $lport FAILED — port owner could not be freed, no spawn attempted (probe=curl skipped)"
    RESULT_RC=1
    return 1
  fi
  ssh -f -n -N -T \
    -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
    -o ForwardAgent=no -o ForwardX11=no -o ControlMaster=no -o ControlPath=none \
    -L 127.0.0.1:"$spec" "$USER_AT_HOST" >> "$LOG" 2>&1
  rc=$?
  sleep 3
  if probe_health "$lport"; then
    log "tunnel $lport up (rc=$rc probe=curl $PROBE_CODE)"
  else
    log "[watchdog] tunnel UNHEALTHY after restart port=$lport rc=$rc probe=curl: $PROBE_SNIPPET"
    RESULT_RC=1
    return 1
  fi
}

# ---------- library/run boundary ----------
# Tests source this file with WATCHDOG_LIB_ONLY=1 and stop here; a real run
# falls through to the tunnel ensures.
if [ "${WATCHDOG_LIB_ONLY:-0}" = "1" ]; then return 0 2>/dev/null || exit 0; fi

ensure_tunnel 18001 8001 "sglang-glm active"
RC1=$RESULT_RC
ensure_tunnel 18002 8002 "vllm original"
RC2=$RESULT_RC
[ "$RC1" -ne 0 ] || [ "$RC2" -ne 0 ] && exit 1
exit 0
