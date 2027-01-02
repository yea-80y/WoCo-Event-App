/**
 * Records kept one per file, whose NAME says which event (and Stripe account) each is about:
 * `{eventId}[.{account}].{id}.json`. One that cannot be read then stops only that event and that
 * account, and nobody else.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface About {
  eventId: string;
  account?: string;
}

const NAME_RE = /^([A-Za-z0-9_-]{1,80})(?:\.([A-Za-z0-9_]{1,80}))?\.([0-9a-f]{8}-[0-9a-f-]{27})\.json$/;

/** Null where no name could say it: that record must not be made. */
export function scopedName(id: string, { eventId, account }: About): string | null {
  const name = [eventId, ...(account === undefined ? [] : [account]), id].join(".") + ".json";
  const m = NAME_RE.exec(name);
  return m && m[1] === eventId && m[2] === account && m[3] === id ? name : null;
}

/** What could not be read. */
export class Damage {
  #dir = false;
  #files: Array<About | null> = [];

  get dir(): boolean {
    return this.#dir;
  }
  get files(): number {
    return this.#files.length;
  }

  /** Whether any of it could be about this event, and this account. Asked about neither: whether there is any. */
  touches({ eventId, account }: Partial<About> = {}): boolean {
    return this.#dir || this.#files.some((f) => !f || ((eventId === undefined || f.eventId === eventId) && (account === undefined || f.account === undefined || f.account === account)));
  }

  /** Null = nobody can say what it is about. */
  addFile(about: About | null): void {
    this.#files.push(about);
  }
  addDir(): void {
    this.#dir = true;
  }
  clear(): void {
    this.#dir = false;
    this.#files = [];
  }
}

/** Load a directory of them into `rows`, by id. `read` is null for what is not such a record; `aboutOf` must then agree with the file's name. */
export function loadScoped<T>(o: {
  dir: string;
  tag: string;
  rows: Map<string, T>;
  damage: Damage;
  read(x: unknown, id: string): T | null;
  aboutOf(row: T): About;
}): void {
  if (!existsSync(o.dir)) return;
  let names: string[];
  try {
    // A half-written file has another ending (marketing/persist.ts).
    names = readdirSync(o.dir).filter((n) => n.endsWith(".json"));
  } catch (err) {
    o.damage.addDir();
    console.error(`[${o.tag}] ${o.dir} cannot be listed - all of it is on hold until it is restored:`, err);
    return;
  }
  for (const name of names) {
    const m = NAME_RE.exec(name);
    try {
      if (!m) throw new Error("unrecognised name");
      const row = o.read(JSON.parse(readFileSync(join(o.dir, name), "utf-8")), m[3]!);
      if (!row) throw new Error("unrecognised shape");
      if (scopedName(m[3]!, o.aboutOf(row)) !== name) {
        o.damage.addFile(null);
        console.error(`[${o.tag}] ${name} is not about what its name says and is left untouched`);
        continue;
      }
      o.rows.set(m[3]!, row);
    } catch (err) {
      o.damage.addFile(m ? { eventId: m[1]!, ...(m[2] ? { account: m[2] } : {}) } : null);
      console.error(`[${o.tag}] ${name} is unreadable and left untouched:`, err);
    }
  }
}
