<script lang="ts">
  /**
   * Stands over the builder while a design that came from a link has not been gone through.
   * WoCo does not know who wrote the link, so an address it leads to is agreed to here
   * before the first Publish; the rest is a list of what only the person can fill in.
   */
  import { tick } from "svelte";
  import { routeHref } from "../../router/router.svelte.js";
  import { linksByOwner, type OutsideLink, type PhotoBox, type Place, type ToDo } from "./prepared-site.js";

  interface Props {
    /** A person sent the whole website; else the design was written in the link. */
    sent: boolean;
    todo: ToDo[];
    pictures: { logo: boolean; boxes: PhotoBox[] };
    /** Addresses from the link that nobody has agreed to yet. */
    outside: OutsideLink[];
    unread: string[];
    /** This account already made a website from the same link. */
    madeBefore: boolean;
    /** How often Publish was pressed with addresses still to agree to. */
    urge: number;
    onshow: (place: Place) => void;
    /** Puts a picture in its box, or as the logo; throws words to show. */
    onpicture: (box: string | "logo", file: File) => Promise<void>;
    onleaveout: (box: string, words: string) => void;
    /** The one just left out, while it can still be put back. */
    leftOut: string | null;
    onputback: () => void;
    onseen: (check: string) => void;
    onagree: () => void;
    onopenmade: () => void;
    onhide: () => void;
  }
  let { sent, todo, pictures, outside, unread, madeBefore, urge, onshow, onpicture, onleaveout, leftOut, onputback, onseen, onagree, onopenmade, onhide }: Props = $props();

  const wanted = $derived([
    ...(pictures.logo ? [{ id: "logo", words: "Your logo", page: "", section: "" }] : []),
    ...pictures.boxes.map((b) => ({ id: b.item, words: b.words || "A photo", page: b.page, section: b.section })),
  ]);
  let adding = $state<Record<string, true>>({});
  let refused = $state<Record<string, string>>({});
  async function picked(id: string, e: Event) {
    const input = e.currentTarget as HTMLInputElement, file = input.files?.[0];
    input.value = "";
    if (!file) return;
    adding[id] = true;
    delete refused[id];
    try { await onpicture(id, file); }
    catch (err) { refused[id] = err instanceof Error && err.message ? err.message : "That picture could not be added."; }
    finally { delete adding[id]; }
    void keepPlace();
  }
  /** What was pressed goes with its row: a keyboard or a screen reader carries on from the heading. */
  let heading = $state<HTMLElement | undefined>();
  async function keepPlace() {
    await tick();
    if (document.activeElement === document.body) heading?.focus({ preventScroll: true });
  }
  const done = $derived(wanted.length + todo.length + outside.length === 0);

  let addresses = $state<HTMLElement | undefined>();
  $effect(() => { if (urge > 0) addresses?.scrollIntoView({ block: "start", behavior: "smooth" }); });
</script>

<section class="note" id="link-note" aria-labelledby="link-note-heading">
  <h2 id="link-note-heading" tabindex="-1" bind:this={heading}>{sent ? "Someone sent you this website" : "This design came from a link"}</h2>
  <p>Look through every page and change anything you like. Nothing is online until you press Publish.</p>
  {#if sent}<p>Not expecting it, or something in it is wrong? <a href={routeHref("/report")} target="_blank" rel="noopener">Report it</a>, with the link you were sent.</p>{/if}

  {#if madeBefore}
    <p class="warn">
      You already made a website from this link. Publishing this one makes a second.
      <button type="button" class="show" onclick={onopenmade}>Open the first</button>
    </p>
  {/if}

  {#if wanted.length > 0}
    <div class="pictures">
      <h3>Pictures to add</h3>
      <p>Use the original files if you have them. Pictures saved from a website are often small and look soft.</p>
      <ul>
        {#each wanted as box (box.id)}
          <li class="picture">
            <div class="box">
              {box.words}{#if box.page}<span class="count">{box.page}</span>{/if}
              {#if box.section}
                <div class="choices">
                  <button type="button" class="show" onclick={() => onshow({ section: box.section, item: box.id })}>Show me</button>
                  <button type="button" class="show" aria-label="Leave out {box.words}" onclick={() => { onleaveout(box.id, box.words); void keepPlace(); }}>Leave out</button>
                </div>
              {/if}
            </div>
            <label class="add" class:busy={adding[box.id]}>{adding[box.id] ? "Adding…" : "Add"}<input class="visually-hidden" type="file" accept="image/*" aria-label="Add {box.words}" disabled={adding[box.id]} onchange={(e) => picked(box.id, e)} /></label>
            {#if refused[box.id]}<p class="warn" role="alert">{refused[box.id]}</p>{/if}
          </li>
        {/each}
      </ul>
    </div>
  {/if}

  {#if leftOut !== null}
    <p role="status">Left out: {leftOut}. <button type="button" class="show" onclick={() => { onputback(); void keepPlace(); }}>Put it back</button></p>
  {/if}

  {#if todo.length > 0}
    <ul>
      {#each todo as item}
        <li><span>{item.text}{#if item.quote}<q class="quote">{item.quote}</q>{/if}</span> <button type="button" class="show" onclick={() => onshow(item.place)}>Show me</button>{#if item.check}{@const check = item.check}<button type="button" class="show done" onclick={() => { onseen(check); void keepPlace(); }}>Done</button>{/if}</li>
      {/each}
    </ul>
  {/if}

  {#if outside.length > 0}
    <div class="addresses" class:urge={urge > 0} bind:this={addresses}>
      <h3>These links leave your website</h3>
      {#if urge > 0}<p class="warn" role="alert">Check these addresses before you publish, then press “These are right”.</p>{/if}
      <ul>
        {#each linksByOwner(outside) as { owner, links } (owner)}
          <li>
            <details open={links.length < 3}>
              <summary><strong>{owner}</strong> <span class="count">{links.length === 1 ? "1 link" : `${links.length} links`}</span></summary>
              {#each links as link}
                <!-- Apart, in columns of their own: a name is the link's words and could say where it goes. -->
                <dl>
                  <dt>Named</dt><dd>{link.label}</dd>
                  <dt>Goes to</dt><dd class="full">{link.href}</dd>
                </dl>
              {/each}
            </details>
          </li>
        {/each}
      </ul>
      <button type="button" class="agree" onclick={() => { onagree(); void keepPlace(); }}>These are right</button>
    </div>
  {/if}

  {#if unread.length > 0}
    <h3>Not used from the link</h3>
    <ul>{#each unread as said}<li>{said}</li>{/each}</ul>
  {/if}

  {#if done}<p role="status"><strong>That's everything.</strong> Press Publish when you are ready.</p>{/if}
  {#if outside.length === 0}<button type="button" class="hide" onclick={onhide}>Hide this</button>{/if}
</section>

<!-- (pointer: coarse) below: a thumb needs 44px, and the room is taken from around the words, so nothing moves. -->
<style>
  .note {
    display: flex; flex-direction: column; align-items: flex-start; gap: 0.75rem; margin: 1rem 1.25rem 0; padding: 1rem; scroll-margin-top: calc(var(--tab-bar, 0px) + 0.5rem);
    border: 1px solid var(--border-hover); border-radius: var(--radius-md); background: var(--bg-surface);
    font-size: 0.875rem; line-height: 1.5; color: var(--text-secondary);
  }
  h2 { margin: 0; font-size: 1rem; font-weight: 700; color: var(--text); }
  h3 { margin: 0; font-size: 0.875rem; font-weight: 600; color: var(--text); }
  p { margin: 0; }
  a { color: var(--accent-text); }
  ul { margin: 0; padding: 0; list-style: none; width: 100%; }
  li { padding: 0.5rem 0; border-top: 1px solid var(--border); overflow-wrap: anywhere; }
  .quote { display: block; margin: 0.25rem 0; padding-left: 0.625rem; border-left: 2px solid var(--border-hover); color: var(--text); quotes: none; }
  summary { cursor: pointer; }
  .count { color: var(--text-muted); }
  dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 0.125rem 0.75rem; margin: 0.5rem 0 0; }
  dt { color: var(--text-muted); }
  dd { margin: 0; }
  .show, .hide { padding: 0; font-size: inherit; color: var(--accent-text); text-decoration: underline; text-underline-offset: 2px; }
  .done { margin-left: 1rem; }
  h2:focus { outline: none; }
  strong { color: var(--text); }
  .pictures { display: flex; flex-direction: column; gap: 0.5rem; width: 100%; }
  .picture { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem 0.875rem; }
  .picture .warn { flex-basis: 100%; }
  .box { flex: 1; min-width: 0; color: var(--text); }
  .choices { display: flex; gap: 1.25rem; margin-top: 0.125rem; }
  .box .count { margin-left: 0.5rem; font-size: 0.8125rem; }
  .add { position: relative; flex: none; padding: 0.375rem 0.75rem; font-weight: 600; color: var(--text); border: 1px solid var(--border-hover); border-radius: var(--radius-sm); cursor: pointer; }
  .add:focus-within { outline: 2px solid var(--accent); outline-offset: 2px; }
  .busy { opacity: 0.6; cursor: default; }
  .visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .addresses { scroll-margin-top: calc(var(--tab-bar, 0px) + 0.5rem); display: flex; flex-direction: column; align-items: flex-start; gap: 0.625rem; width: 100%; padding: 0.75rem; box-sizing: border-box; border: 1px solid var(--border); border-radius: var(--radius-sm); }
  .urge { border-color: var(--warning); }
  .addresses strong { color: var(--text); }
  .full { font-size: 0.8125rem; }
  .agree { padding: 0.5rem 0.875rem; font-weight: 600; color: var(--text); border: 1px solid var(--border-hover); border-radius: var(--radius-sm); }
  .warn { color: var(--warning); }
  @media (pointer: coarse) {
    .show, .hide { padding: 0.8125rem 0.5rem; margin: -0.8125rem -0.5rem; }
    .done { margin-left: 0.5rem; }
    .add { padding-block: 0.8125rem; }
    .agree { min-height: 2.75rem; }
  }
</style>
