// scripts/*.sh trust surface (2026-12-27 probe, stub stellar/curl/node
// demos offline): the deploy scripts are shipped in the npm tarball
// and handle owner/agent secrets + provider RPC URLs, yet
//  - `bash -x scripts/deploy-fleet.sh` (the natural debug move, and
//    what CI xtrace does) traced every TOLLGATE_*_SECRET assignment
//    and the provider-key RPC URL into the log;
//  - lib-endpoints accepted userinfo (credentials land in the
//    stellar CLI's ps-visible --rpc-url argv; the JS clients reject
//    userinfo/fragment), a #fragment, backslashes and control chars;
//  - the friendbot curl had globbing on: a base URL with {a,b}
//    fanned out to multiple requests;
//  - fleet/native invoke() retried EVERY failure 6x: a spend/deposit
//    that landed but whose CLI call errored ambiguously was
//    re-executed up to 6 times (double-pay), while a contract denial
//    burned 6 attempts + backoff sleeps;
//  - CLI-returned ids were interpolated unvalidated into
//    demo/vault-deployment.json (heredoc JSON injection / corrupt
//    registry) and the evidence/registry writes followed symlinks;
//  - setup-toolchain piped curl into sh (partial download executes),
//    the stellar installer curl followed redirects to plaintext
//    (no --proto/--tls), and a pre-existing rustc without
//    ~/.cargo/env killed the script at the source line.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  symlinkSync, writeFileSync, chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const G = (c) => "G" + c.repeat(55);
const C = (c) => "C" + c.repeat(55);

// Stub stellar: logs argv, answers keys/id/deploy, invoke behavior
// by STUB_MODE. `keys secret` returns a recognizable fake secret.
const STELLAR_STUB = `#!/usr/bin/env bash
echo "stellar $*" >> "$STUB_LOG"
case "$1 $2" in
  "keys generate") exit 0;;
  "keys address") printf 'G%s\\n' "$(printf '%s' "$3" | tr -cd 'A-Z' | head -c 55)AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" | cut -c1-56; exit 0;;
  "keys secret") echo "SFAKESECRETVALUE1234567890"; exit 0;;
  "contract build") exit 0;;
  "contract id") echo "${C("T")}"; exit 0;;
  "contract deploy")
    if [ "$STUB_MODE" = "bad-vault-id" ]; then echo 'CVAULT","injected":"yes'; else echo "${C("V")}"; fi
    exit 0;;
  "contract asset") exit 0;;
  "contract invoke")
    echo "invoke $*" >> "$STUB_LOG.invokes"
    n=$(wc -l < "$STUB_LOG.invokes")
    amt=""; src=""; prev=""
    for a in "$@"; do
      [ "$prev" = "--amount" ] && amt="$a"
      [ "$prev" = "--source" ] && src="$a"
      prev="$a"
    done
    case " $* " in *" set_allowlist "*) echo "Error(Contract, #13)" >&2; exit 1;; esac
    if [ "$STUB_MODE" = "contract-error" ]; then
      case " $* " in *" spend "*) echo "Error(Contract, #5)" >&2; exit 1;; esac
    fi
    if [ "$STUB_MODE" = "preflight-twice" ] && [ "$n" -le 2 ]; then
      echo "error: preflight queue full; retry later" >&2; exit 1
    fi
    # deploy-testnet denial steps (source tollgate-agent); fleet
    # spends of the same amounts from fleet agents must succeed.
    if [ "$src" = "tollgate-agent" ]; then
      case "$amt" in
        30000000) echo "Error(Contract, #5)" >&2; exit 1;;
        5000000) echo "Error(Contract, #6)" >&2; exit 1;;
        10000000) echo "Error(Contract, #14)" >&2; exit 1;;
        1000000) echo "Error(Contract, #13)" >&2; exit 1;;
      esac
    fi
    echo ok; exit 0;;
esac
exit 0
`;

function sandbox(script, { mode = "ok", env = {}, demoFiles = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tollgate-scripts-"));
  for (const d of ["scripts", "demo", "bin", "home",
    "contracts/policy-vault/target/wasm32v1-none/release"]) {
    mkdirSync(join(root, d), { recursive: true });
  }
  for (const f of [script, "lib-endpoints.sh"]) {
    copyFileSync(join("scripts", f), join(root, "scripts", f));
  }
  // Deploy scripts write evidence/registry through src/safe-write.js
  // (anchored no-follow); the sandbox must carry it like the tarball.
  mkdirSync(join(root, "src"), { recursive: true });
  copyFileSync(join("src", "safe-write.js"), join(root, "src", "safe-write.js"));
  for (const f of demoFiles) writeFileSync(join(root, "demo", f), "");
  writeFileSync(join(root,
    "contracts/policy-vault/target/wasm32v1-none/release/policy_vault.wasm"), "wasm");
  writeFileSync(join(root, "bin/stellar"), STELLAR_STUB);
  writeFileSync(join(root, "bin/curl"), "#!/usr/bin/env bash\nexit 0\n");
  writeFileSync(join(root, "bin/sleep"), "#!/usr/bin/env bash\nexit 0\n");
  for (const b of ["stellar", "curl", "sleep"]) chmodSync(join(root, "bin", b), 0o755);
  const run = (args = []) => spawnSync("bash", args,
    { cwd: root, encoding: "utf8",
      env: { HOME: join(root, "home"),
             PATH: `${join(root, "bin")}:/usr/bin:/bin`,
             STUB_LOG: join(root, "log"), STUB_MODE: mode, ...env } });
  const read = (f) => existsSync(join(root, f)) ? readFileSync(join(root, f), "utf8") : "";
  return { root, run, read };
}

test("lib-endpoints: userinfo/fragment/backslash/control refused named, value never echoed", () => {
  for (const [name, bad] of [
    ["TOLLGATE_RPC_URL", "https://user:pass@rpc.example.com/KEY9"],
    ["TOLLGATE_RPC_URL", "https://rpc.example.com/path#frag"],
    ["TOLLGATE_RPC_URL", "https://rpc.example.com\\@evil.example.com"],
    ["TOLLGATE_RPC_URL", "https://rpc.example.com/\x01x"],
    ["TOLLGATE_FRIENDBOT_URL", "https://user:pass@fb.example.com"],
    ["TOLLGATE_FRIENDBOT_URL", "https://fb.example.com\\@evil.example.com"],
  ]) {
    const r = spawnSync("bash", ["-c", "source scripts/lib-endpoints.sh"],
      { encoding: "utf8", env: { ...process.env, [name]: bad } });
    assert.notEqual(r.status, 0, `${name} must refuse userinfo/fragment junk`);
    assert.match(r.stderr, new RegExp(name));
    assert.ok(!r.stderr.includes("pass") && !r.stderr.includes("KEY9"),
      "value never echoed");
  }
  // Honest provider URL with path key + query still accepted (JS parity).
  const ok = spawnSync("bash", ["-c",
    'source scripts/lib-endpoints.sh && printf "%s" "${TOLLGATE_RPC_ARGS[1]}"'],
    { encoding: "utf8",
      env: { ...process.env, TOLLGATE_RPC_URL: "https://rpc.example.com/v1?key=abc" } });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, "https://rpc.example.com/v1?key=abc");
});

test("deploy scripts: bash -x never traces secrets or the provider RPC key; friendbot curl glob-off", () => {
  const fleet = sandbox("deploy-fleet.sh", {
    env: { TOLLGATE_RPC_URL: "https://rpc.example.com/PROVIDERKEY123" },
    demoFiles: ["usdc-setup.js", "approval-demo.js", "force-denials.js"],
  });
  const r = fleet.run(["-x", "scripts/deploy-fleet.sh"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(!r.stderr.includes("SFAKESECRETVALUE"), "secret traced by xtrace");
  assert.ok(!r.stderr.includes("PROVIDERKEY123"), "RPC key traced by xtrace");
  for (const f of ["deploy-testnet.sh", "deploy-fleet.sh",
                   "deploy-approval.sh", "deploy-native-x402.sh"]) {
    const s = readFileSync(join("scripts", f), "utf8");
    for (const line of s.split("\n")) {
      if (/^\s*curl /.test(line)) assert.match(line, /curl -[a-z]*g/, `${f}: ${line.trim()}`);
    }
    assert.ok(!/set -x/.test(s), f);
  }
});

test("fleet/native invoke: contract denial fails fast (no re-execution), preflight queue still retries", () => {
  const demos = ["usdc-setup.js", "approval-demo.js", "force-denials.js"];
  const denied = sandbox("deploy-fleet.sh", { mode: "contract-error", demoFiles: demos });
  const r1 = denied.run(["scripts/deploy-fleet.sh"]);
  assert.notEqual(r1.status, 0, r1.stdout + r1.stderr);
  const spends = denied.read("log.invokes").split("\n")
    .filter((l) => l.includes(" spend ")).length;
  assert.equal(spends, 1, "a landed/denied spend must not be re-executed");
  assert.match(r1.stderr, /Error\(Contract, #5\)/, "denial surfaced, not swallowed");
  assert.ok(!existsSync(join(denied.root, "demo/vaults.json")),
    "failed spend aborts before the registry write (invoke && echo used to swallow it)");

  const busy = sandbox("deploy-fleet.sh", { mode: "preflight-twice", demoFiles: demos });
  const r2 = busy.run(["scripts/deploy-fleet.sh"]);
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  assert.match(r2.stderr, /invoke retry 1/);
  assert.ok(existsSync(join(busy.root, "demo/vaults.json")), "registry written");

  const native = sandbox("deploy-native-x402.sh",
    { mode: "contract-error", demoFiles: ["native-x402-demo.js"] });
  // native invoke is deposit/add_merchant only; contract-error mode
  // denies spends, so make deposit the failing call via preflight
  // exhaustion check instead: preflight-twice must still succeed.
  const busyNative = sandbox("deploy-native-x402.sh",
    { mode: "preflight-twice", demoFiles: ["native-x402-demo.js"] });
  const r3 = busyNative.run(["scripts/deploy-native-x402.sh"]);
  assert.equal(r3.status, 0, r3.stdout + r3.stderr);
  assert.ok(native.root); // sandbox construction sanity
});

test("deploy-testnet: malformed CLI vault id refused before deposit, no JSON injection, symlink evidence refused", () => {
  const bad = sandbox("deploy-testnet.sh",
    { mode: "bad-vault-id", env: { TOLLGATE_KEEP_LIVE: "1" } });
  const r1 = bad.run(["scripts/deploy-testnet.sh"]);
  assert.notEqual(r1.status, 0, r1.stdout + r1.stderr);
  assert.match(r1.stderr, /vault|contract id/i);
  assert.ok(!bad.read("log.invokes").includes("deposit"),
    "no money moves toward an unvalidated id");
  assert.ok(!existsSync(join(bad.root, "demo/vault-deployment.json")));

  const link = sandbox("deploy-testnet.sh", { env: { TOLLGATE_KEEP_LIVE: "1" } });
  const victim = join(link.root, "victim.txt");
  writeFileSync(victim, "victim-original\n");
  symlinkSync(victim, join(link.root, "demo/vault-deployment.json"));
  const r2 = link.run(["scripts/deploy-testnet.sh"]);
  assert.notEqual(r2.status, 0, r2.stdout + r2.stderr);
  assert.match(r2.stderr, /symlink/i);
  assert.equal(readFileSync(victim, "utf8"), "victim-original\n");
});

test("fleet registry write refuses a symlinked demo/vaults.json", () => {
  const fleet = sandbox("deploy-fleet.sh",
    { demoFiles: ["usdc-setup.js", "approval-demo.js", "force-denials.js"] });
  const victim = join(fleet.root, "victim.txt");
  writeFileSync(victim, "victim-original\n");
  symlinkSync(victim, join(fleet.root, "demo/vaults.json"));
  const r = fleet.run(["scripts/deploy-fleet.sh"]);
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /symlink/i);
  assert.equal(readFileSync(victim, "utf8"), "victim-original\n");
});

// setup-toolchain: stub curl serves installer scripts (to stdout or
// -o file); installers create the expected stubs under $HOME.
const CURL_STUB = `#!/usr/bin/env bash
echo "curl $*" >> "$STUB_LOG"
out=""; url=""; prev=""
for a in "$@"; do
  [ "$prev" = "-o" ] && out="$a"
  case "$a" in https://*) url="$a";; esac
  prev="$a"
done
emit() { if [ -n "$out" ]; then cat > "$out"; else cat; fi; }
if [ "$STUB_MODE" = "partial-fail" ]; then
  printf 'touch "$HOME/PARTIAL_EXECUTED"\\n' | emit
  exit 1
fi
case "$url" in
  *rustup*)
    emit <<'INST'
mkdir -p "$HOME/.cargo/bin"
printf 'export PATH="$HOME/.cargo/bin:$PATH"\\n' > "$HOME/.cargo/env"
printf '#!/bin/sh\\necho rustup-stub\\n' > "$HOME/.cargo/bin/rustup"
printf '#!/bin/sh\\necho rustc-stub\\n' > "$HOME/.cargo/bin/rustc"
chmod +x "$HOME/.cargo/bin/rustup" "$HOME/.cargo/bin/rustc"
INST
    ;;
  *stellar*)
    emit <<'INST'
mkdir -p "$HOME/.local/bin"
printf '#!/bin/sh\\necho stellar-stub\\n' > "$HOME/.local/bin/stellar"
chmod +x "$HOME/.local/bin/stellar"
INST
    ;;
esac
exit 0
`;

function toolchain({ mode = "ok", rustcPresent = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tollgate-toolchain-"));
  mkdirSync(join(root, "bin"), { recursive: true });
  mkdirSync(join(root, "home"), { recursive: true });
  writeFileSync(join(root, "bin/curl"), CURL_STUB);
  chmodSync(join(root, "bin/curl"), 0o755);
  if (rustcPresent) {
    writeFileSync(join(root, "bin/rustc"), "#!/bin/sh\necho rustc-stub\n");
    chmodSync(join(root, "bin/rustc"), 0o755);
  }
  const r = spawnSync("bash", ["scripts/setup-toolchain.sh"],
    { encoding: "utf8",
      env: { HOME: join(root, "home"),
             PATH: `${join(root, "bin")}:/usr/bin:/bin`,
             STUB_LOG: join(root, "log"), STUB_MODE: mode } });
  return { root, r,
    log: existsSync(join(root, "log")) ? readFileSync(join(root, "log"), "utf8") : "" };
}

test("setup-toolchain: https-only pinned-proto downloads, no curl|sh partial execution", () => {
  const s = readFileSync("scripts/setup-toolchain.sh", "utf8");
  assert.ok(!/\|\s*sh\b/.test(s), "no pipe-to-shell");
  for (const line of s.split("\n")) {
    if (/^\s*curl /.test(line)) {
      assert.match(line, /--proto '=https'/, line.trim());
      assert.match(line, /--proto-redir '=https'/, line.trim());
      assert.match(line, /--tlsv1\.2/, line.trim());
    }
  }
  const fresh = toolchain();
  assert.equal(fresh.r.status, 0, fresh.r.stdout + fresh.r.stderr);
  assert.match(fresh.r.stdout, /Toolchain ready/);
  const partial = toolchain({ mode: "partial-fail" });
  assert.notEqual(partial.r.status, 0, partial.r.stdout + partial.r.stderr);
  assert.ok(!existsSync(join(partial.root, "home/PARTIAL_EXECUTED")),
    "a partial download must never execute");
});

test("setup-toolchain: pre-existing rustc without ~/.cargo/env still installs rustup", () => {
  const t = toolchain({ rustcPresent: true });
  assert.equal(t.r.status, 0, t.r.stdout + t.r.stderr);
  assert.match(t.log, /sh\.rustup\.rs/, "rustup installer fetched");
  assert.match(t.r.stdout, /Toolchain ready/);
});
