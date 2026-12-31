<script lang="ts">
  /** What was read from the old website, for the organiser to look through. Nothing is added until they say so. */
  import { OUTSIDE_EVENT_LIMITS, outsideWhen } from "@woco/shared";
  import type { PageEvent, PageEvents } from "../../reader/events-on-page.js";

  interface Props {
    found: PageEvents & { from: string };
    /** Already in the list: shown, not ticked. */
    has: (e: PageEvent) => boolean;
    /** How many more the list can hold. */
    room: number;
    onadd: (chosen: PageEvent[]) => void;
    oncancel: () => void;
  }
  let { found, has, room, onadd, oncancel }: Props = $props();

  const host = $derived(new URL(found.from).host.replace(/^www\./, ""));
  /** The soonest first, as many as fit; not one that is off. */
  const start = (): boolean[] => { let left = room; return found.events.map((e) => !has(e) && !e.off && left-- > 0); };
  let picked = $state(start());
  let place = $state("");

  const chosen = $derived(found.events.filter((_, i) => picked[i]));
  const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
  const untimed = $derived(chosen.filter((e) => e.starts.length === 10).length);
  const unplaced = $derived(chosen.filter((e) => !e.place).length);
  const old = $derived(chosen.filter((e) => e.host === host).length);
  const yearless = $derived(chosen.filter((e) => e.yearless).length);
  const unsure = $derived(`${found.unsure.slice(0, 5).join(", ")}${found.unsure.length > 5 ? ` and ${found.unsure.length - 5} more` : ""}`);
</script>

<div class="found" role="group" aria-label="Events found">
  <p><strong>{count(found.events.length, "event", "events")} found on {host}.</strong> Untick any you don't want, and check the dates and times: they are what the page says.</p>
  <p class="all">
    <button type="button" class="text" onclick={() => { picked = start(); }}>Tick all</button>
    <button type="button" class="text" onclick={() => { picked = found.events.map(() => false); }}>Untick all</button>
  </p>
  <ul>
    {#each found.events as e, i (i)}
      <li>
        <label>
          <input type="checkbox" bind:checked={picked[i]} />
          <span class="what">
            <span class="name">{e.title}</span>
            <span class="meta">
              {outsideWhen(e.starts)}{#if e.place}<span>{e.place}</span>{/if}
              {#if e.host}<span>{e.host}</span>{:else}<strong>needs an address</strong>{/if}
              {#if e.off}<strong>{e.off}, the page says</strong>{/if}
              {#if has(e)}<strong>already in your list</strong>{/if}
            </span>
          </span>
        </label>
      </li>
    {/each}
  </ul>
  {#if unplaced > 0}
    <label class="place">Place, for the {unplaced === chosen.length ? "events" : count(unplaced, "event", "events")} that name none
      <input class="box" type="text" maxlength={OUTSIDE_EVENT_LIMITS.place} placeholder="Your venue" bind:value={place} />
    </label>
  {/if}
  {#if untimed > 0}<p>The page gives no start time for {untimed === chosen.length ? "these" : count(untimed, "of them", "of them")}. They show with the date alone until you add one.</p>{/if}
  {#if yearless > 0}<p>The page gives no year for {yearless === chosen.length ? "these" : count(yearless, "of them", "of them")}, so the next such day was taken. Untick any that are old.</p>{/if}
  {#if found.unsure.length > 0}<p>Left out, because the page's date for {found.unsure.length === 1 ? "it" : "them"} could mean two days: {unsure}. Add {found.unsure.length === 1 ? "it by its" : "each by its"} own address.</p>{/if}
  {#if found.over > 0}<p>{count(found.over, "more has", "more have")} a day that has passed and {found.over === 1 ? "is" : "are"} left out. If one is still running, add it by its own address.</p>{/if}
  {#if old > 0}<p>{old === chosen.length ? "These lead" : count(old, "of them leads", "of them lead")} to pages on {host}. If that address is moving to WoCo, give {old === 1 ? "it" : "them"} the ticket seller's address before you move it.</p>{/if}
  {#if chosen.length > room}<p role="alert">Your list has room for {room} more. Untick {chosen.length - room}.</p>{/if}
  <div class="act">
    <button type="button" class="press" disabled={chosen.length === 0 || chosen.length > room}
      onclick={() => onadd(chosen.map((e) => (e.place || !place.trim() ? e : { ...e, place: place.trim() })))}>Add {count(chosen.length, "event", "events")}</button>
    <button type="button" class="text" onclick={oncancel}>Cancel</button>
  </div>
</div>

<style>
  .found { display: flex; flex-direction: column; gap: 0.75rem; padding: 0.875rem; border: 1px solid var(--border-hover); border-radius: var(--radius-sm); }
  p { margin: 0; line-height: 1.5; color: var(--text-secondary); }
  p strong { color: var(--text); }
  .all, .act { display: flex; align-items: center; gap: 1rem; }
  ul { display: flex; flex-direction: column; max-height: 22rem; margin: 0; padding: 0; overflow-y: auto; list-style: none; border-block: 1px solid var(--border); }
  li + li { border-top: 1px solid var(--border); }
  li label { display: flex; align-items: flex-start; gap: 0.625rem; padding: 0.5rem 0.25rem; cursor: pointer; }
  input[type="checkbox"] { flex: none; margin-top: 0.1875rem; accent-color: var(--accent); }
  .what { display: flex; flex-direction: column; gap: 0.125rem; min-width: 0; }
  .name { font-weight: 600; color: var(--text); overflow-wrap: anywhere; }
  .meta { display: flex; flex-wrap: wrap; gap: 0 0.625rem; font-size: 0.8125rem; color: var(--text-muted); }
  .meta strong { font-weight: 600; color: var(--warning); }
  .place { display: flex; flex-direction: column; gap: 0.25rem; color: var(--text-secondary); }
  .box {
    width: 100%; min-width: 0; box-sizing: border-box; padding: 0.5rem 0.625rem; font: inherit; color: var(--text);
    background: var(--bg-input); border: 1px solid var(--border); border-radius: var(--radius-sm);
  }
  .press { padding: 0.5rem 0.875rem; font-weight: 600; color: var(--text); border: 1px solid var(--border-hover); border-radius: var(--radius-sm); cursor: pointer; }
  .press:disabled { opacity: 0.5; cursor: default; }
  .text { padding: 0; color: var(--accent-text); text-decoration: underline; text-underline-offset: 2px; }
</style>
