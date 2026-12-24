/**
 * Per-repository serialized write queue.
 * Ensures concurrent git mutations (stage, commit, checkout, pull, push, etc.)
 * never collide on `.git/index.lock`.
 */
export class RepoWriteQueue {
  private tails = new Map<string, Promise<unknown>>();

  enqueue<T>(repoKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(repoKey) ?? Promise.resolve();
    const next = prev.then(
      () => task(),
      () => task(),
    );

    const cleanup = next.finally(() => {
      if (this.tails.get(repoKey) === cleanup) {
        this.tails.delete(repoKey);
      }
    });

    this.tails.set(repoKey, cleanup);
    return next;
  }

  get activeCount(): number {
    return this.tails.size;
  }
}
