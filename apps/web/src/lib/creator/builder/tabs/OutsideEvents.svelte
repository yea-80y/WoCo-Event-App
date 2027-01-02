<script lang="ts">
  /**
   * Events sold on other sites, listed on this one: a venue can move its website here first and its
   * ticket sales later. An address is pasted: of one event, or of the website that lists them all.
   * Our server fetches the page, this browser reads it, and what cannot be read is typed. Kept in the
   * site's settings, so changes go online with Publish.
   */
  import { cleanText } from "@woco/shared/ai/link-text";
  import { isOutsideStart, OUTSIDE_EVENT_LIMITS, OUTSIDE_EVENTS_MAX, outsideHref, outsideStartsAt, outsideWhen, type OutsideEvent } from "@woco/shared";
  import { authPost } from "../../../api/client.js";
  import { retrySameImageUrl } from "../../../components/site/image-fallback.js";
  import { builderImageUrl } from "../held-photos.svelte.js";
  import { findEvents, type PageEvent, type PageEvents } from "../../reader/events-on-page.js";
  import { fetchOldPage, fetchOldPicture } from "../../reader/fetch-old.js";
  import { OldWebsiteError } from "../../reader/patient.js";
  import { addressTyped, alsoOnWoco, anotherDate, changeOutside, dayTyped, putFoundPicture, putPicture, timeTyped } from "../outside-list.js";
  import FoundEvents from "./FoundEvents.svelte";

  interface Props {
    /** Which design is on screen: another may be open by the time a page is read. */
    design: number;
    events: OutsideEvent[];
    /** The WoCo events on this website. */
    own: readonly { title: string; startDate: string }[];
    /** Opens WoCo's event form with what is known of this one. */
    onsell: (e: OutsideEvent) => void;
    /** Signed in: our server reads pages for organisers only. */
    canRead: boolean;
    signIn: () => Promise<boolean>;
    gateway: string;
    addPhoto: (file: File) => Promise<string>;
    onchange: (events: OutsideEvent[], begunOn: number) => void;
  }
  let { design, events, own, onsell, canRead, signIn, gateway, addPhoto, onchange }: Props = $props();

  let address = $state("");
  let reading = $state(false);
  let note = $state("");
  let open = $state<number | null>(null);
  /** Read from a website and not added yet; the pictures still on their way for those that were. */
  let found = $state.raw<(PageEvents & { from: string; design: number }) | null>(null);
  let pictures = $state.raw<{ done: number; of: number; missing: number; design: number } | null>(null);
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
    const typed = address.trim();
    if (!typed || reading || full) return;
    // Refused, it is typed in by hand, below.
    if (!canRead) await signIn();
    const begunOn = design;
    const to = outsideHref(/^[a-z][a-z0-9+.-]*:/i.test(typed) ? typed : `https://${typed}`);
    note = "";
    found = null;
    pictures = null;
    if (!to) { note = "Paste the full address, starting with https://"; return; }
    const again = anotherDate(events, to.href);
    if (again) {
      open = events.length;
      set([...events, again]);
      address = "";
      note = "That address is already in the list, so this is another date for it. Choose the date.";
      return;
    }
    let read: Partial<PageEvent> = {}, off: PageEvent["off"];
    if (canRead) {
      reading = true;
      try {
        const got = await findEvents(to.href, fetchOldPage, today(), Date.now());
        if (design !== begunOn) return;
        // Even one: it may be another event than the page pasted, which only its own page can say.
        if (!got.single && got.events.length + got.unsure.length > 0) { found = { ...got, design }; return; }
        off = got.events[0]?.off;
        read = got.events[0] ?? {};
      } catch (err) {
        // Our own limit, not the page's answer: the address stays in the box to try again.
        if (err instanceof OldWebsiteError && err.busy) { note = err.message; return; }
        read = await readOne(to.href);
      } finally { reading = false; }
    }
    const { title = "", starts = "", place = "", picture } = read;
    // The page pasted, unless it is only where the seller's is named.
    const href = read.host && read.host !== to.host ? read.href! : to.href;
    // Read again: the list may have changed while the page was being fetched.
    open = events.length;
    set([...events, { title, starts, ...(starts ? { at: outsideStartsAt(starts) ?? undefined } : {}), ...(place ? { place } : {}), href }], begunOn);
    address = "";
    note = title ? `${off ? `Its page says this event is ${off}. ` : ""}Check the name, date and time against the event's own page.`
      : canRead ? `No event could be read from ${to.host}. If this is one event's page, type its name and date.`
      : "You are not signed in, so WoCo did not read that page. Type the event's name and date, or remove it, sign in and try again.";
    if (title && picture) void bringPictures([{ title, starts, href, picture }], begunOn);
  }

  /** This device's day: the same clock that takes an event off the list. */
  function today(): string {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  /** A page that turns our reader away may still be read the server's own way (ra.co). */
  async function readOne(url: string): Promise<Partial<PageEvent>> {
    const res = await authPost<{ name?: unknown; startDate?: unknown; location?: unknown }>("/api/events/import-url", { url });
    const starts = res.data?.startDate;
    // A page with no event on it still has a title, and it is not the event's.
    if (!res.ok || !res.data || !isOutsideStart(starts)) return {};
    const words = (v: unknown, max: number) => (typeof v === "string" ? cleanText(v, max).text : "");
    return { title: words(res.data.name, OUTSIDE_EVENT_LIMITS.title), starts, place: words(res.data.location, OUTSIDE_EVENT_LIMITS.place) };
  }

  const inList = (e: PageEvent): boolean => events.some((x) => x.starts.slice(0, 10) === e.starts.slice(0, 10) && (x.title === e.title || (e.href !== "" && x.href === e.href)));

  function addFound(chosen: PageEvent[]) {
    const begunOn = design;
    found = null;
    address = "";
    open = null;
    set([...events, ...chosen.map(({ title, starts, place, href }) => ({ title, starts, at: outsideStartsAt(starts) ?? undefined, ...(place ? { place } : {}), href }))]);
    const coming = chosen.filter((e) => e.picture).length;
    note = `Added ${chosen.length === 1 ? "one event" : `${chosen.length} events`}. Press Publish to put ${chosen.length === 1 ? "it" : "them"} online${coming === 0 ? "" : `, once the ${coming === 1 ? "picture is" : "pictures are"} in`}.`;
    void bringPictures(chosen, begunOn);
  }

  /** One count for all that are on their way: a second list may be added while the first one's still come. */
  let job = { done: 0, of: 0, missing: 0, design: -1 };
  /** Copied, not linked to: a picture left on the old website goes when it does. */
  async function bringPictures(from: Pick<PageEvent, "title" | "starts" | "href" | "picture">[], begunOn: number) {
    const left = from.filter((e) => e.picture);
    if (left.length === 0) return;
    if (job.design !== begunOn || job.done >= job.of) job = { done: 0, of: 0, missing: 0, design: begunOn };
    const mine = job;
    mine.of += left.length;
    const show = () => { if (job === mine) pictures = { ...mine }; };
    show();
    // A weekly night has one picture and many dates.
    const got = new Map<string, Promise<string>>();
    const next = async (): Promise<void> => {
      for (let e = left.shift(); e && design === begunOn; e = left.shift()) {
        try {
          if (!got.has(e.picture!)) got.set(e.picture!, fetchOldPicture(e.picture!, () => design === begunOn).then(addPhoto));
          const imageRef = await got.get(e.picture!)!;
          // The list as it is now: others have landed in it while this one was on its way.
          const next = putFoundPicture(events, e, imageRef);
          if (next) onchange(next, begunOn);
          // Renamed or moved to another day meanwhile. One removed, or given a picture by hand, wants none.
          else if (events.some((x) => x.href === e.href && !x.imageRef)) mine.missing++;
        } catch { mine.missing++; }
        mine.done++;
        show();
      }
    };
    await Promise.all([next(), next(), next()]);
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

<section class="outside" id="events-elsewhere" aria-labelledby="outside-heading">
  <h3 id="outside-heading">Events on other sites</h3>
  <p class="about">
    Selling on Skiddle or somewhere else? {canRead ? "Paste" : "Sign in, then paste"} your current website's address and WoCo finds the events on it, or paste
    one event's page. They show beside your WoCo events, visitors go straight to the ticket seller, and each leaves your
    upcoming list once it has started.
  </p>

  <form class="add" onsubmit={(e) => { e.preventDefault(); void add(); }}>
    <input class="box" type="text" inputmode="url" autocomplete="off" placeholder="https://yourvenue.com/whats-on" aria-label="Address of your website, or of an event on another site"
      bind:value={address} disabled={reading || full} />
    <button class="press" type="submit" disabled={reading || full || !address.trim()}>{reading ? "Reading…" : "Find events"}</button>
  </form>
  {#if found?.design === design}
    <FoundEvents {found} today={today()} has={inList} room={OUTSIDE_EVENTS_MAX - events.length} onadd={addFound} oncancel={() => { found = null; }} />
  {/if}
  {#if full}<p class="said">A website can list {OUTSIDE_EVENTS_MAX} events from other sites. Remove one to add another.</p>
  {:else if note}<p class="said" role="status">{note}</p>{/if}
  {#if pictures?.design === design}
    <p class="said" role="status">
      {#if pictures.done < pictures.of}Bringing the pictures: {pictures.done} of {pictures.of}. Keep this page open.
      {:else if pictures.missing > 0}{pictures.missing === 1 ? "One picture" : `${pictures.missing} pictures`} could not be copied. Add {pictures.missing === 1 ? "it" : "them"} by hand.
      {:else}{pictures.of === 1 ? "The picture is" : "The pictures are"} in.{/if}
    </p>
  {/if}
  {#if canPutBack}
    <p class="said" role="status">Removed. <button type="button" class="text" onclick={() => set(before!.events)}>Put back</button></p>
  {/if}

  {#if events.length > 0}
    <ul>
      {#each events as e, i (i)}
        {@const lacks = missing(e)}
        {@const host = outsideHref(e.href)?.host}
        {@const twice = !lacks && alsoOnWoco(e, own)}
        <li class:past={!lacks && over(e)}>
          <button type="button" class="head" aria-expanded={open === i} onclick={() => { open = open === i ? null : i; }}>
            <span class="name">{e.title.trim() || "New event"}</span>
            <span class="meta">
              {e.starts ? outsideWhen(e.starts) : "No date yet"} · {host ?? "no address"}
              {#if lacks}<strong>Not shown: needs {lacks}</strong>{:else if over(e)}<strong>Over</strong>{:else if twice}<strong>On WoCo too, so your website shows it twice</strong>{:else if !e.imageRef}<span>No picture</span>{/if}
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
              {#if twice}<p class="said">Your website lists this event from WoCo as well. If you sell it on WoCo now, remove this one.</p>
              {:else if !lacks && !over(e)}
                <p class="said">On sale at {host}. <button type="button" class="text" onclick={() => onsell(e)}>Sell it on WoCo instead</button> opens the event form with {e.starts.length > 10 ? "these details" : "its name and place"}. If some tickets are already sold there, offer only what is left.</p>
              {/if}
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
  .outside { display: flex; flex-direction: column; gap: 0.75rem; padding-top: 1.25rem; border-top: 1px solid var(--border); font-size: 0.875rem; scroll-margin-top: var(--tab-bar, 0px); }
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
