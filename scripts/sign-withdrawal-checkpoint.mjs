import { maxEventBytes, maxSmallFileBytes, parseAuditArgs, readJson, readStartingCheckpoint, signCheckpoint } from "./withdrawal-audit.mjs";

const { values, positionals: [checkpointPath, eventsPath, privateKeyPath, ...extra] } = parseAuditArgs(process.argv.slice(2));
if (!checkpointPath || !eventsPath || !privateKeyPath || extra.length > 0) {
  process.stderr.write("Usage: node scripts/sign-withdrawal-checkpoint.mjs [--from START.json [--from-public-key START-SPKI.pem]] CHECKPOINT.json EVENTS.json ED25519-PKCS8.pem\n");
  process.exitCode = 1;
} else {
  try {
    const from = readStartingCheckpoint(values.from, values["from-public-key"]);
    const checkpoint = readJson(checkpointPath, maxSmallFileBytes);
    const events = readJson(eventsPath, maxEventBytes);
    process.stdout.write(JSON.stringify(signCheckpoint(checkpoint, events, privateKeyPath, from)) + "\n");
  } catch {
    process.stderr.write("Withdrawal checkpoint signing failed. Check the scoped checkpoint, complete event range and signing key.\n");
    process.exitCode = 1;
  }
}
