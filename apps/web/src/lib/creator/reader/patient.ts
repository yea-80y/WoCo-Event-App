/** Its words are for the person: which website did not answer, or that they asked for too much at once. */
export class OldWebsiteError extends Error {
  constructor(message: string, readonly busy: boolean) {
    super(message);
    this.name = "OldWebsiteError";
  }
}

/** Many pictures are asked for one after another, so a busy moment of ours is waited out. */
export async function patient<T>(get: () => Promise<T>, wanted: () => boolean, waits: readonly number[] = [2_000, 5_000, 15_000, 45_000]): Promise<T> {
  for (const wait of waits) {
    try { return await get(); } catch (err) {
      if (!(err instanceof OldWebsiteError && err.busy) || !wanted()) throw err;
    }
    await new Promise((r) => setTimeout(r, wait));
  }
  return get();
}
