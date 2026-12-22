# Shared endpoint discipline for the deploy scripts, mirroring the JS
# clients (src/vault.js rpcFromEnv): TOLLGATE_RPC_URL points the
# stellar CLI at the operator's own Soroban RPC provider instead of
# silently deploying/invoking through the rate-limited public testnet
# endpoint; TOLLGATE_FRIENDBOT_URL overrides the testnet faucet (e.g.
# a local quickstart). https only, http loopback only; junk refuses
# named with the value never echoed (provider URLs carry keys).
# Unset/empty keeps the public defaults exactly: no --rpc-url args.
# Sourced after `cd` to the repo root; sets TOLLGATE_RPC_ARGS (array,
# expand as ${TOLLGATE_RPC_ARGS[@]+"${TOLLGATE_RPC_ARGS[@]}"}) and
# TOLLGATE_FRIENDBOT (base URL, no trailing slash).

_tollgate_endpoint() { # $1=env name, $2=raw value; echoes trimmed URL or fails
  local name="$1" v="$2"
  v="${v#"${v%%[![:space:]]*}"}"; v="${v%"${v##*[![:space:]]}"}"
  [ -z "$v" ] && return 0
  case "$v" in
    https://?*) ;;
    http://127.0.0.1|http://127.0.0.1[:/]*|http://localhost|http://localhost[:/]*|http://\[::1\]|http://\[::1\][:/]*) ;;
    *)
      echo "$name must be an https URL (http only for loopback); refusing to fall back to the public endpoint" >&2
      return 1 ;;
  esac
  case "$v" in *[[:space:]]*)
    echo "$name must be a single URL without whitespace" >&2; return 1 ;;
  esac
  # The friendbot base gets "?addr=..." appended by the deploy
  # scripts: a base already carrying ?query/#fragment would put
  # addr inside the fragment, funding would silently never happen
  # (curl ... || true) and the deploy would fail later, unnamed.
  if [ "$name" = "TOLLGATE_FRIENDBOT_URL" ]; then
    case "$v" in *'?'*|*'#'*)
      echo "$name must be a base URL without query or fragment (scripts append ?addr=...)" >&2
      return 1 ;;
    esac
  fi
  printf '%s' "${v%/}"
}

TOLLGATE_RPC_ARGS=()
_rpc="$(_tollgate_endpoint TOLLGATE_RPC_URL "${TOLLGATE_RPC_URL:-}")" || exit 1
[ -n "$_rpc" ] && TOLLGATE_RPC_ARGS=(--rpc-url "$_rpc")
TOLLGATE_FRIENDBOT="$(_tollgate_endpoint TOLLGATE_FRIENDBOT_URL "${TOLLGATE_FRIENDBOT_URL:-}")" || exit 1
[ -n "$TOLLGATE_FRIENDBOT" ] || TOLLGATE_FRIENDBOT="https://friendbot.stellar.org"
unset _rpc
