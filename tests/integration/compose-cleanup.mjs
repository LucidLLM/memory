export function cleanupComposeFixture(owned, { down, untag, verifyEmpty, discardScratch }, primary) {
  const projects = [...owned].reverse();
  const errors = [];
  for (const operation of [down, untag, verifyEmpty]) {
    for (const project of projects) {
      try {
        operation(project);
      } catch (error) {
        errors.push(error);
      }
    }
  }
  try {
    discardScratch();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length) {
    throw new AggregateError(primary ? [primary, ...errors] : errors, "Clean only the named fixture projects before retrying.");
  }
}
