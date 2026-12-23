interface Timer {
  readonly at: number;
  readonly fn: () => void;
}

/** A process's view of a `FakeClock`; `stop()` drops its timers, as ending the process does. */
export interface FakeProcess {
  readonly now: () => number;
  readonly setTimer: (fn: () => void, ms: number) => void;
  readonly stop: () => void;
}

export class FakeClock {
  readonly waits: number[] = [];
  private timers: Timer[] = [];

  constructor(public now: number) {}

  startProcess(): FakeProcess {
    const own = new Set<Timer>();
    return {
      now: () => this.now,
      setTimer: (fn, ms) => {
        const timer = { at: this.now + ms, fn };
        own.add(timer);
        this.waits.push(ms);
        this.timers.push(timer);
      },
      stop: () => {
        this.timers = this.timers.filter((timer) => !own.has(timer));
      },
    };
  }

  /** Runs every timer up to `instant`, each exactly on time. */
  advanceTo(instant: number): void {
    for (;;) {
      const [first] = this.timers.filter((t) => t.at <= instant).sort((a, b) => a.at - b.at);
      if (first === undefined) break;
      this.now = first.at;
      this.fire(first);
    }
    this.now = instant;
  }

  /** Fires every pending timer once, whatever the clock says. */
  fireAll(): void {
    for (const timer of [...this.timers]) this.fire(timer);
  }

  private fire(timer: Timer): void {
    this.timers = this.timers.filter((t) => t !== timer);
    timer.fn();
  }
}
