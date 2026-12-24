/** Serializes product changes and admits no new tasks while files/processes are replaced. */
export class ProductMaintenance {
  private owner?: symbol;
  private waiters: Array<() => void> = [];
  private committing = false;
  private stopped = false;
  private paused = false;
  private activeTasks: () => number;
  constructor(activeTasks: () => number) { this.activeTasks = activeTasks; }

  get busy(): boolean { return !!this.owner || this.waiters.length > 0; }
  get blocksTasks(): boolean { return this.committing || this.stopped || this.paused; }
  pause(): void { this.paused = true; }
  resume(): void { this.paused = false; }

  stop(): void {
    this.stopped = true;
    for (const wake of this.waiters.splice(0)) wake();
  }

  tryAcquire(): ProductMaintenanceLease | undefined {
    if (this.owner || this.waiters.length || this.stopped || this.paused) return;
    return this.claim();
  }

  async acquire(): Promise<ProductMaintenanceLease> {
    if (this.stopped || this.paused) throw new Error("客户端正在停止，更新未完成");
    if (this.owner || this.waiters.length) await new Promise<void>(resolve => this.waiters.push(resolve));
    if (this.stopped || this.paused) throw new Error("客户端正在停止，更新未完成");
    return this.claim();
  }

  private claim(): ProductMaintenanceLease {
    const token = this.owner = Symbol();
    let released = false;
    return {
      commit: async <T>(action: () => Promise<T> | T, waiting?: () => void): Promise<T> => {
        let notified = false;
        while (this.activeTasks() > 0) {
          if (this.stopped || this.paused) throw new Error("客户端正在停止，更新未完成");
          if (!notified) { waiting?.(); notified = true; }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (this.stopped || this.paused || this.owner !== token) throw new Error("更新已停止");
        // No await between the final idle check and closing task admission.
        this.committing = true;
        try { return await action(); } finally { this.committing = false; }
      },
      release: () => {
        if (released || this.owner !== token) return;
        released = true;
        // Keep ownership reserved until the next queued caller resumes.
        const next = this.waiters.shift();
        if (next) next(); else this.owner = undefined;
      },
    };
  }
}

export interface ProductMaintenanceLease {
  commit<T>(action: () => Promise<T> | T, waiting?: () => void): Promise<T>;
  release(): void;
}
