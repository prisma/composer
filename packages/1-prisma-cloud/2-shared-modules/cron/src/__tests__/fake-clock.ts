interface Timer {
  readonly dueElapsed: number;
  readonly fn: () => void;
}

/** A process's view of a `FakeClock`; `stop()` drops its timers, as ending the process does. */
export interface FakeProcess {
  readonly now: () => number;
  readonly setTimer: (fn: () => void, ms: number) => void;
  readonly stop: () => void;
}

/** Timers wait for elapsed time; `now` is the wall clock, which can be set to another time. */
export class FakeClock {
  readonly waits: number[] = [];
  private timers: Timer[] = [];
  private elapsed = 0;

  constructor(private wallClockAtZero: number) {}

  get now(): number {
    return this.wallClockAtZero + this.elapsed;
  }

  setWallClock(instant: number): void {
    this.wallClockAtZero = instant - this.elapsed;
  }

  startProcess(): FakeProcess {
    const own = new Set<Timer>();
    return {
      now: () => this.now,
      setTimer: (fn, ms) => {
        const timer = { dueElapsed: this.elapsed + ms, fn };
        own.add(timer);
        this.waits.push(ms);
        this.timers.push(timer);
      },
      stop: () => {
        this.timers = this.timers.filter((timer) => !own.has(timer));
      },
    };
  }

  /** Lets time pass, firing each timer when it is due. */
  elapse(ms: number): void {
    const end = this.elapsed + ms;
    for (;;) {
      const [first] = this.timers
        .filter((timer) => timer.dueElapsed <= end)
        .sort((a, b) => a.dueElapsed - b.dueElapsed);
      if (first === undefined) break;
      this.elapsed = Math.max(this.elapsed, first.dueElapsed);
      this.fire(first);
    }
    this.elapsed = end;
  }

  advanceTo(instant: number): void {
    this.elapse(instant - this.now);
  }

  /** Time passes while nothing runs; overdue timers fire at the end. */
  pauseUntil(instant: number): void {
    this.elapsed += instant - this.now;
    this.elapse(0);
  }

  fireTimersEarly(): void {
    for (const timer of [...this.timers]) this.fire(timer);
  }

  private fire(timer: Timer): void {
    this.timers = this.timers.filter((t) => t !== timer);
    timer.fn();
  }
}
