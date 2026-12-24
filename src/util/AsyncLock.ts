interface LockPromise {
  promise: Promise<void>;
  resolve: () => void;
}

/**
 * Represents an asynchronous task lock used for pending token refreshing or party changes
 * @private
 */
class AsyncLock {
  /**
   * The lock promise
   */
  private lockPromise?: LockPromise;

  // Overlapping operations share one promise until the last holder releases it.
  private holders = 0;

  /**
   * Whether this lock is active
   */
  public get isLocked() {
    return !!this.lockPromise;
  }

  /**
   * Returns a promise that will resolve once the lock is released
   */
  public wait() {
    return this.lockPromise?.promise || Promise.resolve();
  }

  /**
   * Activates this lock
   */
  public lock() {
    this.holders += 1;
    if (this.lockPromise) return;

    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });

    this.lockPromise = { promise, resolve };
  }

  /**
   * Deactivates this lock
   */
  public unlock() {
    if (!this.lockPromise) return;
    this.holders -= 1;
    if (this.holders) return;

    this.lockPromise.resolve();
    this.lockPromise = undefined;
  }
}

export default AsyncLock;
