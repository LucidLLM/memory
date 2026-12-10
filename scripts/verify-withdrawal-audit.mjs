import {
  maxEventBytes, maxSignedCheckpointBytes, maxSmallFileBytes, readJson, verifyChain, verifyReceipt, verifySignedCheckpoint,
} from "./withdrawal-audit.mjs";

const args = process.argv.slice(2);
const signed = args[0] === "--public-key";
const publicKeyPath = signed ? args[1] : undefined;
const [checkpointPath, eventsPath, receiptPath, ...extra] = signed ? args.slice(2) : args;
if ((signed && !publicKeyPath) || !checkpointPath || !eventsPath || extra.length > 0) {
  process.stderr.write("Usage: node scripts/verify-withdrawal-audit.mjs [--public-key ED25519-SPKI.pem] CHECKPOINT.json EVENTS.json [RECEIPT.json]\n");
  process.exitCode = 1;
} else {
  try {
    const checkpoint = readJson(checkpointPath, signed ? maxSignedCheckpointBytes : maxSmallFileBytes);
    const events = readJson(eventsPath, maxEventBytes);
    const result = signed ? verifySignedCheckpoint(checkpoint, events, publicKeyPath) : verifyChain(checkpoint, events);
    if (receiptPath !== undefined) {
      result.receipt = verifyReceipt(readJson(receiptPath, maxSmallFileBytes), events, Number(result.anchored_through));
    }
    process.stdout.write(JSON.stringify(result) + "\n");
  } catch {
    process.stderr.write("Withdrawal audit verification failed. Check the trusted checkpoint, event range and optional receipt.\n");
    process.exitCode = 1;
  }
}
