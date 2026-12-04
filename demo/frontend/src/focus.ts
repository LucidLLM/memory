export function focusControl(control: HTMLElement | null, within?: HTMLElement | null) {
  if (within === null || (within && !within.contains(within.ownerDocument.activeElement))) return;
  control?.focus();
}
