// scripts/deploy-testnet.sh is the evidence-generating demo a judge
// re-runs: it claims over-cap/stranger/self-dealing/window/revoked
// spends are denied by the contract. Before this, six of the seven
// denial steps were `invoke ... || echo "denied as expected"` — a
// spend that SUCCEEDED on-chain (stale wasm, misconfigured policy)
// and an invoke that failed for any other reason (RPC down, auth)
// both counted as "denied", the script exited 0 and wrote
// demo/vault-deployment.json. It was also the only deploy script
// that reused a pre-existing wasm instead of always rebuilding
// (the other three state the stale-wasm rule in their headers),
// and TOLLGATE_KEEP_LIVE junk ("true") silently meant 0: window
// filled, vault revoked, opposite the operator's intent, exit 0.
// And lib-endpoints accepted a friendbot base with ?query/#frag,
// so the scripts' `curl "$FB?addr=..."` put addr inside the
// fragment — funding silently never happened (curl || true).
// All probes below run offline against stub stellar/curl binaries.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  writeFileSync, chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STELLAR_STUB = `#!/usr/bin/env bash
echo "stellar $*" >> "$STUB_LOG"
case "$1 $2" in
  "keys generate") exit 0;;
  "keys address") printf 'G%s\\n' "$(printf '%s' "$3" | tr -cd 'A-Z' | head -c 55)AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" | cut -c1-56; exit 0;;
  "contract build") echo BUILD >> "$STUB_LOG"; exit 0;;
  "contract id") echo "CTOKENAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"; exit 0;;
  "contract deploy") echo "CVAULTAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"; exit 0;;
  "contract invoke")
    amt=""; prev=""
    for a in "$@"; do [ "$prev" = "--amount" ] && amt="$a"; prev="$a"; done
    case " $* " in *" revoke "*) touch "$STUB_LOG.revoked"; echo ok; exit 0;; esac
    deny() { echo "error: transaction simulation failed: HostError: Error(Contract, #$1)" >&2; exit 1; }
    if [ "$STUB_MODE" = "denials-succeed" ]; then
      [ "$amt" = "10000000" ] && deny 14
      echo ok; exit 0
    fi
    if [ "$STUB_MODE" = "denials-rpc-error" ]; then
      case "$amt" in 30000000|5000000|1000000|10000000)
        echo "error: RPC connection refused" >&2; exit 1;; esac
      case " $* " in *" set_allowlist "*)
        echo "error: RPC connection refused" >&2; exit 1;; esac
      echo ok; exit 0
    fi
    # correct: each denial step fails with its contract error code
    case "$amt" in
      30000000) deny 5;; 5000000) deny 6;; 10000000) deny 14;; 1) deny 7;;
      1000000) [ -f "$STUB_LOG.revoked" ] && deny 1 || deny 13;;
    esac
    case " $* " in *" set_allowlist "*) deny 13;; esac
    echo ok; exit 0;;
esac
exit 0
`;

function runDeploy({ mode = "correct", keepLive } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tollgate-deploy-"));
  for (const d of ["scripts", "demo", "bin", "home",
    "contracts/policy-vault/target/wasm32v1-none/release"]) {
    mkdirSync(join(root, d), { recursive: true });
  }
  for (const f of ["deploy-testnet.sh", "lib-endpoints.sh"]) {
    copyFileSync(join("scripts", f), join(root, "scripts", f));
  }
  // Evidence write goes through src/safe-write.js (anchored
  // no-follow); the sandbox must carry it like the tarball.
  mkdirSync(join(root, "src"), { recursive: true });
  copyFileSync(join("src", "safe-write.js"), join(root, "src", "safe-write.js"));
  // Pre-existing (stale) wasm: must not be deployed as-is.
  writeFileSync(join(root,
    "contracts/policy-vault/target/wasm32v1-none/release/policy_vault.wasm"), "stale");
  writeFileSync(join(root, "bin/stellar"), STELLAR_STUB);
  writeFileSync(join(root, "bin/curl"), "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(join(root, "bin/stellar"), 0o755);
  chmodSync(join(root, "bin/curl"), 0o755);
  const env = {
    HOME: join(root, "home"),
    PATH: `${join(root, "bin")}:/usr/bin:/bin`,
    STUB_LOG: join(root, "log"),
    STUB_MODE: mode,
  };
  if (keepLive !== undefined) env.TOLLGATE_KEEP_LIVE = keepLive;
  const r = spawnSync("bash", ["scripts/deploy-testnet.sh"],
    { cwd: root, encoding: "utf8", env });
  return {
    ...r,
    log: existsSync(join(root, "log")) ? readFileSync(join(root, "log"), "utf8") : "",
    deployment: existsSync(join(root, "demo/vault-deployment.json")),
  };
}

test("deploy-testnet: a denial step that succeeds on-chain fails the script, no deployment written", () => {
  const r = runDeploy({ mode: "denials-succeed", keepLive: "0" });
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /ERROR.*#5|ERROR.*denied/i);
  assert.equal(r.deployment, false);
});

test("deploy-testnet: a denial step failing without the contract error code fails named, not 'denied as expected'", () => {
  const r = runDeploy({ mode: "denials-rpc-error", keepLive: "1" });
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /ERROR/);
  assert.equal(r.deployment, false);
});

test("deploy-testnet: TOLLGATE_KEEP_LIVE junk refuses named before any stellar call", () => {
  const r = runDeploy({ mode: "correct", keepLive: "true" });
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /TOLLGATE_KEEP_LIVE/);
  assert.equal(r.log, "", "no deploy/spend/revoke on junk env");
  assert.equal(r.deployment, false);
});

test("deploy-testnet: correct denials pass, wasm always rebuilt, keep-live honored; friendbot query/fragment refused", () => {
  for (const keepLive of ["1", "0", undefined]) {
    const r = runDeploy({ mode: "correct", keepLive });
    assert.equal(r.status, 0, `keepLive=${keepLive}: ${r.stdout}${r.stderr}`);
    assert.equal(r.deployment, true);
    assert.match(r.log, /^BUILD$/m, "stale wasm must be rebuilt");
    if (keepLive === "1") assert.ok(!/ revoke/.test(r.log), "no revoke when kept live");
    else assert.match(r.log, / revoke/, "revoke runs when not kept live");
  }
  for (const bad of ["https://fb.example.com/?key=1", "https://fb.example.com/#frag"]) {
    const r = spawnSync("bash", ["-c", "source scripts/lib-endpoints.sh"],
      { encoding: "utf8", env: { ...process.env, TOLLGATE_FRIENDBOT_URL: bad } });
    assert.notEqual(r.status, 0, bad);
    assert.match(r.stderr, /TOLLGATE_FRIENDBOT_URL/);
  }
});
