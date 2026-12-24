/**
 * Shares one run between identical calls that overlap. Nothing is kept once
 * the run finishes, so a later call always starts a new one.
 */
export class InFlight<T> {
  private readonly runs = new Map<string, Promise<T>>();

  run(key: string, start: () => Promise<T>): Promise<T> {
    const existing = this.runs.get(key);
    if (existing) {
      return existing;
    }
    const run = start().finally(() => this.runs.delete(key));
    this.runs.set(key, run);
    return run;
  }
}
