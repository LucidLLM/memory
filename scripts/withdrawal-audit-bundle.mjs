import { createAuditBundle, parseAuditArgs, readStartingCheckpoint, verifyAuditBundle } from "./withdrawal-audit.mjs";

const [mode, ...args] = process.argv.slice(2);
const { values, positionals } = parseAuditArgs(args, { "public-key": { type: "string" } });
if ((mode !== "create" && mode !== "verify") || !values.from || positionals.length !== 2) {
  process.stderr.write("Usage: node scripts/withdrawal-audit-bundle.mjs create|verify --from START.json [--from-public-key START-SPKI.pem] [--public-key END-SPKI.pem] END.json EVENTS-OR-BUNDLE.json\n");
  process.exitCode = 1;
} else {
  try {
    const [endPath, dataPath] = positionals;
    const from = readStartingCheckpoint(values.from, values["from-public-key"]);
    const through = readStartingCheckpoint(endPath, values["public-key"]);
    if (mode === "create") {
      process.stdout.write(createAuditBundle(from, through, dataPath));
    } else {
      process.stdout.write(JSON.stringify(verifyAuditBundle(from, through, dataPath)) + "\n");
    }
  } catch {
    process.stderr.write("Audit bundle check failed. Check the independently held checkpoints, keys and complete event range.\n");
    process.exitCode = 1;
  }
}
