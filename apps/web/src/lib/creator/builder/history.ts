/** Undo and redo over whole designs, as text: any change made anywhere in the builder can be taken back. */
export class History {
  #past: string[] = [];
  #next: string[] = [];
  #now: string | null = null;
  readonly #cap: number;
  constructor(cap = 60) { this.#cap = cap; }

  /** Forgets everything and starts from here: another site was opened. */
  start(now: string): void { this.#past = []; this.#next = []; this.#now = now; }

  record(now: string): void {
    if (this.#now === null) { this.#now = now; return; }
    if (now === this.#now) return;
    this.#past.push(this.#now);
    if (this.#past.length > this.#cap) this.#past.shift();
    this.#next = [];
    this.#now = now;
  }

  get canUndo(): boolean { return this.#past.length > 0; }
  get canRedo(): boolean { return this.#next.length > 0; }

  /** `now` first counts as a step, so a change made a moment ago is the one taken back. */
  undo(now: string): string | null {
    this.record(now);
    return this.#step(this.#past, this.#next);
  }
  redo(now: string): string | null {
    this.record(now);
    return this.#step(this.#next, this.#past);
  }
  #step(from: string[], to: string[]): string | null {
    const back = from.pop();
    if (back === undefined) return null;
    to.push(this.#now!);
    return (this.#now = back);
  }
}
