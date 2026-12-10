import {
  maxEventBytes, maxSignedCheckpointBytes, maxSmallFileBytes, parseAuditArgs, readJson, readStartingCheckpoint,
  verifyChain, verifyReceipt, verifySignedCheckpoint,
} from "./withdrawal-audit.mjs";

const { values, positionals: [checkpointPath, eventsPath, receiptPath, ...extra] } = parseAuditArgs(process.argv.slice(2), {
  "public-key": { type: "string" },
});
const publicKeyPath = values["public-key"];
if (!checkpointPath || !eventsPath || extra.length > 0) {
  process.stderr.write("Usage: node scripts/verify-withdrawal-audit.mjs [--from START.json [--from-public-key START-SPKI.pem]] [--public-key END-SPKI.pem] CHECKPOINT.json EVENTS.json [RECEIPT.json]\n");
  process.exitCode = 1;
} else {
  try {
    const from = readStartingCheckpoint(values.from, values["from-public-key"]);
    const checkpoint = readJson(checkpointPath, publicKeyPath ? maxSignedCheckpointBytes : maxSmallFileBytes);
    const events = readJson(eventsPath, maxEventBytes);
    const result = publicKeyPath ? verifySignedCheckpoint(checkpoint, events, publicKeyPath, from) : verifyChain(checkpoint, events, from);
    if (receiptPath !== undefined) {
      result.receipt = verifyReceipt(readJson(receiptPath, maxSmallFileBytes), events, events.length - result.pending_count);
    }
    process.stdout.write(JSON.stringify(result) + "\n");
  } catch {
    process.stderr.write("Withdrawal audit verification failed. Check the trusted checkpoint, event range and optional receipt.\n");
    process.exitCode = 1;
  }
}
