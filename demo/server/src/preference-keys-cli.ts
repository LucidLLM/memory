import { preferenceKeyCommand } from "./preference-keys.js";

const result = preferenceKeyCommand(process.argv.slice(2));
process[result.output].write(result.message + "\n");
process.exitCode = result.status;
