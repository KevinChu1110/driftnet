/**
 * Milliseconds of processor time this process has used. For limits on how much work something takes:
 * unlike a clock, it doesn't run on while a busy machine makes the test wait its turn.
 */
export function cpuMs(): number {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
}
