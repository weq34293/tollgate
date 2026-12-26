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

# The deploy scripts pass owner/agent secrets and the provider-key
# RPC URL through shell variables: under `bash -x` (the natural
# debug move, and what CI xtrace does) every assignment would trace
# the secret into the log. Tracing stays off from here on; the
# scripts' own echo lines remain the progress record.
set +x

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
  # Same rejections as the JS clients (src/vault.js
  # assertEndpointUrl): userinfo would put credentials in the
  # stellar CLI's ps-visible --rpc-url argv (and in curl's), a
  # #fragment is never sent to the server so the endpoint the
  # operator thinks they pinned is not the one used, and
  # backslash/control characters parse differently across URL
  # parsers (host confusion: https://good\@evil).
  case "$v" in *[[:cntrl:]]*|*'#'*|*'\'*)
    echo "$name must not carry a fragment, backslash or control characters (value not echoed)" >&2
    return 1 ;;
  esac
  local authority="${v#*://}"; authority="${authority%%[/?]*}"
  case "$authority" in *@*)
    echo "$name must not carry userinfo (value not echoed); put provider keys in the path/query" >&2
    return 1 ;;
  esac
  # Network discipline, mirrored in src/vault.js
  # isNonTestnetHost (same host rule, same refusal wording):
  # Tollgate signs testnet only, so a provably non-testnet host
  # (official stellar.org other than the three testnet
  # endpoints, or a DNS label naming mainnet/futurenet/pubnet
  # as a token) is a misconfiguration or hijacked env var and
  # refuses named. Unknown hosts stay allowed: an operator's
  # own provider / self-hosted private testnet node is a trust
  # decision, indistinguishable by name from a lookalike.
  local host="$authority"
  case "$host" in
    \[*\]*) host="${host%%\]*}"; host="${host#\[}" ;;
    *) host="${host%%:*}" ;;
  esac
  host="$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')"
  host="${host%.}"
  case "$host" in
    soroban-testnet.stellar.org|horizon-testnet.stellar.org|friendbot.stellar.org) ;;
    stellar.org|*.stellar.org)
      echo "$name points at a non-testnet Stellar host (mainnet/futurenet/pubnet); Tollgate signs testnet only, so this is a misconfiguration or a hijacked endpoint — refusing instead of silently using another network as testnet (value not echoed)" >&2
      return 1 ;;
  esac
  local net
  for net in mainnet futurenet pubnet; do
    case "$host" in
      "$net"|"$net".*|*."$net"|*."$net".*|"$net"-*|*."$net"-*|*-"$net"|*-"$net".*)
        echo "$name points at a non-testnet Stellar host (mainnet/futurenet/pubnet); Tollgate signs testnet only, so this is a misconfiguration or a hijacked endpoint — refusing instead of silently using another network as testnet (value not echoed)" >&2
        return 1 ;;
    esac
  done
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

# CLI-returned ids are interpolated into invoke args, a JSON
# allowlist argument and the demo/*.json evidence/registry heredocs.
# A malformed or hostile value (quote, newline, extra CLI output
# line) would corrupt that JSON or redirect a deposit; refuse
# anything that is not a well-formed StrKey before money moves.
# $1=label, $2=value, $3=prefix (G account / C contract). The value
# is not echoed: malformed CLI output is untrusted text.
_tollgate_assert_id() {
  if [[ ! "$2" =~ ^$3[A-Z2-7]{55}$ ]]; then
    echo "refusing: $1 returned by the stellar CLI is not a well-formed $3... id (56-char StrKey); not deploying or moving funds toward it" >&2
    return 1
  fi
}

# invoke() retry classifier, shared by deploy-fleet/native-x402.
# $1 = file holding the failed stellar CLI call's stderr. Returns 0
# only for a provably pre-submission rejection: the RPC preflight
# (simulation) queue, which fills before signing, so the tx never
# landed and re-invoking cannot double-pay. 429 / rate limit /
# connection refused are phase-ambiguous -- they also fire while
# submitting or polling a tx that already landed -- and bare '429'
# substring-matches amounts and endpoint-URL echoes, so they fail
# fast with the CLI error surfaced (operator re-runs the script).
# Any submission-stage marker (signing/submitting line, explorer
# link, 64-hex tx hash) anywhere in stderr vetoes retry even when
# the preflight phrase is present (mixed multi-line output). CLI
# wording changes degrade to fail-fast, never to re-execution.
_tollgate_invoke_retryable() {
  if grep -qiE 'signing transaction|submitting transaction|submitted|stellar\.expert|[0-9a-f]{64}' "$1"; then
    return 1
  fi
  grep -qiE '(^|[^a-z])preflight queue([^a-z]|$)' "$1"
}
