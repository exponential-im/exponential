/**
 * Emit a log line once per process for each key.
 *
 * For "not configured, skipping" lines from crons and sweeps: the scheduler
 * calls them every minute, so logging each skip buries the lines an operator
 * actually needs (a self-host admin's sign-in codes, real errors) under
 * thousands of identical ones. Configuration only changes on a restart, which
 * starts a new process and so logs the line again — exactly when it is useful.
 */

const emitted = new Set<string>();

/** Run `emit` the first time `key` is seen in this process; returns whether it ran. */
export function logOnce(key: string, emit: () => void): boolean {
  if (emitted.has(key)) return false;
  emitted.add(key);
  emit();
  return true;
}

/** Forget every key, so tests can assert the first emission again. */
export function resetLogOnceForTests(): void {
  emitted.clear();
}
