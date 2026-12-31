<script lang="ts">
  /**
   * Events sold on other sites, listed on this one: a venue can move its website here first and its
   * ticket sales later. The page's address is pasted; what our server can read from it fills the
   * boxes, and what it cannot (some sites turn it away) is typed. Kept in the site's settings, so
   * changes go online with Publish.
   */
  import { cleanText } from "@woco/shared/ai/link-text";
  import { isOutsideStart, OUTSIDE_EVENT_LIMITS, OUTSIDE_EVENTS_MAX, outsideHref, outsideStartsAt, type OutsideEvent } from "@woco/shared";
  import { authPost } from "../../../api/client.js";
  import { retrySameImageUrl } from "../../../components/site/image-fallback.js";
  import { builderImageUrl } from "../held-photos.svelte.js";
  import { addressTyped, anotherDate, changeOutside, dayTyped, putPicture, timeTyped } from "../outside-list.js";

  interface Props {
    /** Which design is on screen: another may be open by the time a page is read. */
    design: number;
    events: OutsideEvent[];
    /** Signed in: our server reads pages for organisers only. */
    canRead: boolean;
    gateway: string;
    addPhoto: (file: File) => Promise<string>;
    onchange: (events: OutsideEvent[], begunOn: number) => void;
  }
  let { design, events, canRead, gateway, addPhoto, onchange }: Props = $props();

  let address = $state("");
  let reading = $state(false);
  let note = $state("");
  let open = $state<number | null>(null);
  let photoError = $state<{ at: number; text: string } | null>(null);
  /**
   * The list before the last removal, while what is on screen is still what that left: another tab
   * may have changed it since. The builder's own undo is for the pages.
   */
  let before = $state.raw<{ design: number; events: OutsideEvent[]; left: string } | null>(null);
  const canPutBack = $derived(before !== null && before.design === design && before.left === JSON.stringify(events));
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  const full = $derived(events.length >= OUTSIDE_EVENTS_MAX);
  const over = (e: OutsideEvent): boolean => Date.parse(outsideStartsAt(e.starts) ?? "") < Date.now();
  const past = $derived(events.filter(over).length);
  const missing = (e: OutsideEvent): string =>
    [!e.title.trim() && "a name", !isOutsideStart(e.starts) && "a date", !outsideHref(e.href) && "an https:// address"].filter(Boolean).join(", ");

  function set(next: OutsideEvent[], begunOn = design) {
    before = null;
    onchange(next, begunOn);
  }
  const patch = (i: number, change: Partial<OutsideEvent> | null) => { if (change) set(changeOutside(events, i, change)); };

  async function add() {
    const typed = address.trim(), begunOn = design;
    if (!typed || reading || full) return;
    const to = outsideHref(/^[a-z][a-z0-9+.-]*:/i.test(typed) ? typed : `https://${typed}`);
    note = "";
    if (!to) { note = "Paste the full address of the event's page, starting with https://"; return; }
    const again = anotherDate(events, to.href);
    if (again) {
      open = events.length;
      set([...events, again]);
      address = "";
      note = "That address is already in the list, so this is another date for it. Choose the date.";
      return;
    }
    let read: { name?: unknown; startDate?: unknown; location?: unknown } = {};
    if (canRead) {
      reading = true;
      try {
        const res = await authPost<typeof read>("/api/events/import-url", { url: to.href });
        if (res.ok && res.data) read = res.data;
        // Our own limit, not the page's answer: the address stays in the box to try again.
        else if (res.status === 429) { note = res.error ?? "Too many at once. Try again in a minute."; return; }
      } catch { /* typed by hand instead */ } finally { reading = false; }
    }
    const words = (v: unknown, max: number) => (typeof v === "string" ? cleanText(v, max).text : "");
    const starts = isOutsideStart(read.startDate) ? read.startDate : "";
    // A page with no event on it still has a title, and it is not the event's.
    const title = starts ? words(read.name, OUTSIDE_EVENT_LIMITS.title) : "";
    const place = starts ? words(read.location, OUTSIDE_EVENT_LIMITS.place) : "";
    // Read again: the list may have changed while the page was being fetched.
    open = events.length;
    set([...events, { title, starts, ...(starts ? { at: outsideStartsAt(starts) ?? undefined } : {}), ...(place ? { place } : {}), href: to.href }], begunOn);
    address = "";
    note = title ? "Check the name, date and time against the event's own page." : `Nothing could be read from ${to.host}, so type the name and date.`;
  }

  function removeWhere(gone: (e: OutsideEvent, i: number) => boolean) {
    const was = events, left = events.filter((e, i) => !gone(e, i));
    open = null;
    note = "";
    set(left);
    before = { design, events: was, left: JSON.stringify(left) };
  }

  async function pick(i: number, e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    photoError = null;
    const { href } = events[i]!, begunOn = design;
    try {
      const imageRef = await addPhoto(file);
      set(putPicture(events, i, href, imageRef), begunOn);
    } catch (err) {
      photoError = { at: i, text: err instanceof Error && err.message ? err.message : "That picture could not be added." };
    }
  }
</script>

<section class="outside" aria-labelledby="outside-heading">
  <h3 id="outside-heading">Events on other sites</h3>
  <p class="about">
    Selling on Skiddle or somewhere else? Paste each event's address. It shows beside your WoCo events, visitors go
    straight to that page, and it leaves your upcoming list once it has started. Press Publish to put changes online.
  </p>

  <form class="add" onsubmit={(e) => { e.preventDefault(); void add(); }}>
    <input class="box" type="text" inputmode="url" autocomplete="off" placeholder="https://www.skiddle.com/e/..." aria-label="Address of an event on another site"
      bind:value={address} disabled={reading || full} />
    <button class="press" type="submit" disabled={reading || full || !address.trim()}>{reading ? "Reading…" : "Add"}</button>
  </form>
  {#if full}<p class="said">A website can list {OUTSIDE_EVENTS_MAX} events from other sites. Remove one to add another.</p>
  {:else if note}<p class="said" role="status">{note}</p>{/if}
  {#if canPutBack}
    <p class="said" role="status">Removed. <button type="button" class="text" onclick={() => set(before!.events)}>Put back</button></p>
  {/if}

  {#if events.length > 0}
    <ul>
      {#each events as e, i (i)}
        {@const lacks = missing(e)}
        <li class:past={!lacks && over(e)}>
          <button type="button" class="head" aria-expanded={open === i} onclick={() => { open = open === i ? null : i; }}>
            <span class="name">{e.title.trim() || "New event"}</span>
            <span class="meta">
              {e.starts.replace("T", " ") || "No date yet"} · {outsideHref(e.href)?.host ?? "no address"}
              {#if lacks}<strong>Not shown: needs {lacks}</strong>{:else if over(e)}<strong>Over</strong>{:else if !e.imageRef}<span>No picture</span>{/if}
            </span>
          </button>
          {#if open === i}
            <div class="edit">
              <label>Name<input class="box" type="text" maxlength={OUTSIDE_EVENT_LIMITS.title} value={e.title} oninput={(ev) => patch(i, { title: ev.currentTarget.value })} /></label>
              <div class="two">
                <label>Date<input class="box" type="date" value={e.starts.slice(0, 10)} onchange={(ev) => patch(i, dayTyped(e, ev.currentTarget.value))} onblur={(ev) => { ev.currentTarget.value = e.starts.slice(0, 10); }} /></label>
                <label>Time at the venue<input class="box" type="time" value={e.starts.slice(11)} disabled={!e.starts} onchange={(ev) => patch(i, timeTyped(e, ev.currentTarget.value))} /></label>
              </div>
              <label>Place<input class="box" type="text" maxlength={OUTSIDE_EVENT_LIMITS.place} value={e.place ?? ""} oninput={(ev) => patch(i, { place: ev.currentTarget.value || undefined })} /></label>
              <label>Address of its page<input class="box" type="text" inputmode="url" maxlength={OUTSIDE_EVENT_LIMITS.href} value={e.href} onchange={(ev) => patch(i, addressTyped(ev.currentTarget.value))} /></label>
              <div class="picture">
                {#if e.imageRef}<img src={builderImageUrl(gateway, e.imageRef)} alt="" onerror={retrySameImageUrl} />{/if}
                <label class="press">{e.imageRef ? "Change picture" : "Add a picture"}<input class="visually-hidden" type="file" accept="image/*" onchange={(ev) => pick(i, ev)} /></label>
                {#if e.imageRef}<button type="button" class="text" onclick={() => patch(i, { imageRef: undefined })}>Remove picture</button>{/if}
              </div>
              {#if photoError?.at === i}<p class="said" role="alert">{photoError.text}</p>{/if}
              <button type="button" class="text" onclick={() => removeWhere((_e, at) => at === i)}>Remove this event</button>
            </div>
          {/if}
        </li>
      {/each}
    </ul>
    {#if past > 0}<button type="button" class="text" onclick={() => removeWhere(over)}>Remove the {past === 1 ? "one that is" : `${past} that are`} over</button>{/if}
    <p class="said">When an event leaves the list is worked out in this device's time zone, {zone}.</p>
  {/if}
</section>

<style>
  .outside { display: flex; flex-direction: column; gap: 0.75rem; padding-top: 1.25rem; border-top: 1px solid var(--border); font-size: 0.875rem; }
  h3 { margin: 0; font-size: 1rem; font-weight: 700; color: var(--text); }
  p { margin: 0; line-height: 1.5; color: var(--text-secondary); }
  .add { display: flex; gap: 0.5rem; }
  .box {
    width: 100%; min-width: 0; box-sizing: border-box; padding: 0.5rem 0.625rem; font: inherit; color: var(--text);
    background: var(--bg-input); border: 1px solid var(--border); border-radius: var(--radius-sm);
  }
  .press { flex: none; padding: 0.5rem 0.875rem; font-weight: 600; color: var(--text); border: 1px solid var(--border-hover); border-radius: var(--radius-sm); cursor: pointer; }
  .press:disabled { opacity: 0.5; cursor: default; }
  .press:focus-within { outline: 2px solid var(--accent); outline-offset: 2px; }
  ul { display: flex; flex-direction: column; gap: 0.375rem; margin: 0; padding: 0; list-style: none; }
  li { border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg-surface); }
  .past .head { opacity: 0.6; }
  .head { display: flex; flex-direction: column; gap: 0.125rem; width: 100%; padding: 0.625rem 0.875rem; text-align: left; }
  .name { font-weight: 600; color: var(--text); overflow-wrap: anywhere; }
  .meta { display: flex; flex-wrap: wrap; gap: 0 0.5rem; font-size: 0.8125rem; color: var(--text-muted); }
  .meta strong { font-weight: 600; color: var(--warning); }
  .edit { display: flex; flex-direction: column; align-items: flex-start; gap: 0.75rem; padding: 0.25rem 0.875rem 0.875rem; }
  .edit > label, .two, .two label { display: flex; flex-direction: column; gap: 0.25rem; width: 100%; color: var(--text-secondary); }
  .two { flex-direction: row; gap: 0.75rem; }
  .picture { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; }
  .picture img { width: 5rem; height: 3.5rem; object-fit: cover; border-radius: var(--radius-sm); }
  .visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .text { padding: 0; align-self: flex-start; color: var(--accent-text); text-decoration: underline; text-underline-offset: 2px; }
</style>
