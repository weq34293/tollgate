// Argument guard for the entry points that take no arguments at all
// (dashboard, MCP server, demos, examples): configuration is env-only.
//
// Without this, argv was silently ignored everywhere it was not parsed:
// `node src/dashboard.js --help` started the server and began indexing,
// `node demo/vault-demo.js --dry-run` went straight for the agent secret
// and the on-chain spend, and a typo'd flag on a facilitator demo still
// settled a payment. An argument the operator typed must never be
// silently dropped on a path that starts a server or moves money —
// fail closed, name the argument, and make --help actually help.
//
// Sole --help/-h prints usage and exits 0 before any env is read, any
// secret is touched, or any network call is made. Anything else exits 2.
// io is injectable so the guard is unit-testable without exiting.
import { echoArg, snapshotArgv } from "./lint.js";
export function guardNoArgs(usage, argv = process.argv.slice(2), io = {}) {
  const log = io.log ?? ((s) => console.log(s));
  const error = io.error ?? ((s) => console.error(s));
  const exit = io.exit ?? ((code) => process.exit(code));
  // Snapshot before any length/[0] read (2026-12-26 probe): the
  // bare pre-read crashed unnamed on null, let a fake array-like
  // {length:1,0:"--help"} take the help exit, and threw an
  // accessor's seed bare. A junk argv shape is an unknown
  // argument like any other: exit 2, value not echoed.
  try {
    argv = snapshotArgv(argv, "guardNoArgs argument argv");
  } catch {
    error(`unknown argument: (value not echoed) (this entry point ` +
      `takes no arguments; configuration is via environment)\n${usage}`);
    exit(2);
    return;
  }
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    log(usage);
    exit(0);
    return;
  }
  if (argv.length > 0) {
    error(`unknown argument: ${echoArg(argv[0])} (this entry point takes no ` +
      `arguments; configuration is via environment)\n${usage}`);
    exit(2);
  }
}
