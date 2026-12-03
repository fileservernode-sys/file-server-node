#!/bin/sh
set -eu
umask 077

# ==============================================================================
# ZdexCloud Camera — Coturn Fail-Closed Entrypoint (Phase 22.3)
# Never prints TURN_SHARED_SECRET or private keys to logs.
# ==============================================================================

TEMPLATE_PATH="${COTURN_TEMPLATE_PATH:-/etc/coturn/turnserver.conf.template}"
RUNTIME_DIR="/run/coturn"
if [ ! -d "$RUNTIME_DIR" ] && ! mkdir -p "$RUNTIME_DIR" 2>/dev/null; then
  RUNTIME_DIR="/tmp/coturn"
  mkdir -p "$RUNTIME_DIR"
fi
RUNTIME_CONF="${RUNTIME_DIR}/turnserver.conf"

fail() {
  echo "FATAL: coturn configuration error: $1" >&2
  exit 1
}

is_uint() {
  case "${1:-}" in
    ""|*[!0-9]*) return 1 ;;
    *) return 0 ;;
  esac
}

reject_placeholder() {
  val="${1:-}"
  lower=$(printf '%s' "$val" | tr '[:upper:]' '[:lower:]')
  case "$lower" in
    ""|*replace_with*|*change_me*|*placeholder*|*your_*|*example_secret*|*dev-secret*|*test-secret*)
      return 0
      ;;
  esac
  return 1
}

escape_sed() {
  printf '%s' "$1" | sed -e 's/[\/&|]/\\&/g'
}

[ -f "$TEMPLATE_PATH" ] || fail "Template not found at $TEMPLATE_PATH"

TURN_REALM="${TURN_REALM:-}"
TURN_SERVER_NAME="${TURN_SERVER_NAME:-$TURN_REALM}"
TURN_SHARED_SECRET="${TURN_SHARED_SECRET:-}"
COTURN_EXTERNAL_IP="${COTURN_EXTERNAL_IP:-}"
COTURN_LISTENING_IP="${COTURN_LISTENING_IP:-0.0.0.0}"
COTURN_RELAY_IP="${COTURN_RELAY_IP:-}"
TURN_UDP_PORT="${TURN_UDP_PORT:-3478}"
TURN_TLS_ENABLED="${TURN_TLS_ENABLED:-false}"
TURNS_PORT="${TURNS_PORT:-5349}"
TURN_TLS_CERT_PATH="${TURN_TLS_CERT_PATH:-}"
TURN_TLS_KEY_PATH="${TURN_TLS_KEY_PATH:-}"
TURN_RELAY_MIN_PORT="${TURN_RELAY_MIN_PORT:-49152}"
TURN_RELAY_MAX_PORT="${TURN_RELAY_MAX_PORT:-65535}"
TURN_USER_QUOTA="${TURN_USER_QUOTA:-5}"
TURN_TOTAL_QUOTA="${TURN_TOTAL_QUOTA:-1000}"

[ -n "$TURN_REALM" ] || fail "TURN_REALM is required."
if reject_placeholder "$TURN_SHARED_SECRET"; then
  fail "TURN_SHARED_SECRET is missing or contains a placeholder."
fi
if [ "${#TURN_SHARED_SECRET}" -lt 32 ]; then
  fail "TURN_SHARED_SECRET must be at least 32 characters."
fi
if [ -z "$COTURN_EXTERNAL_IP" ] || reject_placeholder "$COTURN_EXTERNAL_IP"; then
  fail "COTURN_EXTERNAL_IP must be configured to the node's public IPv4 (or public/private mapping)."
fi

is_uint "$TURN_UDP_PORT" && [ "$TURN_UDP_PORT" -ge 1 ] && [ "$TURN_UDP_PORT" -le 65535 ] || fail "Invalid TURN_UDP_PORT."
is_uint "$TURN_RELAY_MIN_PORT" && [ "$TURN_RELAY_MIN_PORT" -ge 1024 ] && [ "$TURN_RELAY_MIN_PORT" -le 65535 ] || fail "Invalid TURN_RELAY_MIN_PORT."
is_uint "$TURN_RELAY_MAX_PORT" && [ "$TURN_RELAY_MAX_PORT" -ge 1024 ] && [ "$TURN_RELAY_MAX_PORT" -le 65535 ] || fail "Invalid TURN_RELAY_MAX_PORT."
[ "$TURN_RELAY_MIN_PORT" -lt "$TURN_RELAY_MAX_PORT" ] || fail "TURN_RELAY_MIN_PORT must be less than TURN_RELAY_MAX_PORT."
is_uint "$TURN_USER_QUOTA" && [ "$TURN_USER_QUOTA" -ge 1 ] || fail "Invalid TURN_USER_QUOTA."
is_uint "$TURN_TOTAL_QUOTA" && [ "$TURN_TOTAL_QUOTA" -ge 1 ] || fail "Invalid TURN_TOTAL_QUOTA."

RELAY_IP_LINE=""
if [ -n "$COTURN_RELAY_IP" ]; then
  RELAY_IP_LINE="relay-ip=${COTURN_RELAY_IP}"
fi

TLS_BLOCK="no-tls\nno-dtls"
if [ "$TURN_TLS_ENABLED" = "true" ] || [ "$TURN_TLS_ENABLED" = "1" ]; then
  is_uint "$TURNS_PORT" && [ "$TURNS_PORT" -ge 1 ] && [ "$TURNS_PORT" -le 65535 ] || fail "Invalid TURNS_PORT."
  [ -n "$TURN_TLS_CERT_PATH" ] || fail "TURN_TLS_CERT_PATH is required when TURN_TLS_ENABLED=true."
  [ -n "$TURN_TLS_KEY_PATH" ] || fail "TURN_TLS_KEY_PATH is required when TURN_TLS_ENABLED=true."
  [ -r "$TURN_TLS_CERT_PATH" ] || fail "TLS certificate not readable at $TURN_TLS_CERT_PATH."
  [ -r "$TURN_TLS_KEY_PATH" ] || fail "TLS private key not readable at $TURN_TLS_KEY_PATH."
  TLS_BLOCK=$(printf 'tls-listening-port=%s\ncert=%s\npkey=%s\nno-sslv2\nno-sslv3\ncipher-list=ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384' \
    "$TURNS_PORT" "$TURN_TLS_CERT_PATH" "$TURN_TLS_KEY_PATH")
fi

# Safely materialize configuration with chmod 600 using literal index/substr replacement
# (immune to '&' or '\' characters inside TURN_SHARED_SECRET or multiline TLS blocks).
awk \
  -v udp_port="$TURN_UDP_PORT" \
  -v listen_ip="$COTURN_LISTENING_IP" \
  -v ext_ip="$COTURN_EXTERNAL_IP" \
  -v relay_line="$RELAY_IP_LINE" \
  -v tls_block="$TLS_BLOCK" \
  -v realm="$TURN_REALM" \
  -v server_name="$TURN_SERVER_NAME" \
  -v secret="$TURN_SHARED_SECRET" \
  -v min_port="$TURN_RELAY_MIN_PORT" \
  -v max_port="$TURN_RELAY_MAX_PORT" \
  -v u_quota="$TURN_USER_QUOTA" \
  -v t_quota="$TURN_TOTAL_QUOTA" '
function rep(str, key, val,   pos) {
  while ((pos = index(str, key)) > 0) {
    str = substr(str, 1, pos - 1) val substr(str, pos + length(key))
  }
  return str
}
{
  line = $0
  line = rep(line, "__TURN_UDP_PORT__", udp_port)
  line = rep(line, "__COTURN_LISTENING_IP__", listen_ip)
  line = rep(line, "__COTURN_EXTERNAL_IP__", ext_ip)
  line = rep(line, "__COTURN_RELAY_IP_LINE__", relay_line)
  line = rep(line, "__COTURN_TLS_BLOCK__", tls_block)
  line = rep(line, "__TURN_REALM__", realm)
  line = rep(line, "__TURN_SERVER_NAME__", server_name)
  line = rep(line, "__TURN_SHARED_SECRET__", secret)
  line = rep(line, "__TURN_RELAY_MIN_PORT__", min_port)
  line = rep(line, "__TURN_RELAY_MAX_PORT__", max_port)
  line = rep(line, "__TURN_USER_QUOTA__", u_quota)
  line = rep(line, "__TURN_TOTAL_QUOTA__", t_quota)
  print line
}' "$TEMPLATE_PATH" > "$RUNTIME_CONF"

chmod 600 "$RUNTIME_CONF"

echo "Starting Coturn STUN/TURN node for realm=${TURN_REALM} udpPort=${TURN_UDP_PORT} tlsEnabled=${TURN_TLS_ENABLED} relayRange=${TURN_RELAY_MIN_PORT}-${TURN_RELAY_MAX_PORT}"
exec turnserver -c "$RUNTIME_CONF"
