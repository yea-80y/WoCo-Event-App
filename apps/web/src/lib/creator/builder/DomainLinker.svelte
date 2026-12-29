<!--
  "Your own domain": the ONE domain card, for websites (DomainTab) and event pages (SiteBuilder).

  Three stages, each saying exactly what to do next: add the records (copied from here, checked by the server),
  the secure connection being set up, live. A root domain brings its www and the reverse; the www sends visitors to
  the address the organiser chose. While the card is open it checks every 15 seconds for 15 minutes; after that the
  server keeps checking every 15 minutes and emails the organiser when it is live.
-->
<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { normaliseHostname, planDomain, type DomainCheck, type DomainDnsTarget, type DomainRecord } from '@woco/shared/site/custom-domain';
  import {
    checkDomainNow, connectDomain, DomainProofRequired, getDnsTarget, getPageDomains, removeDomain,
    type DomainEntry, type DomainPage,
  } from '../../api/domains.js';
  import { getProviderInstructions } from './domain-instructions.js';
  import { problemNote, recordsHeading, stageOf, STAGE_LABEL } from './domain-copy.js';
  import { auth } from '../../auth/auth-store.svelte.js';

  interface Props {
    page: DomainPage;
    /** The feed manifest of the page's last publish: the server binds only to a publish it recorded. */
    feedManifestHash: string;
  }

  let { page, feedManifestHash }: Props = $props();

  const POLL_EVERY_MS = 15_000;
  const POLL_FOR_MS = 15 * 60_000;

  let loading = $state(true);
  let loadError = $state('');
  let dns = $state<DomainDnsTarget | null>(null);
  let primary = $state<DomainEntry | null>(null);
  let partner = $state<DomainEntry | null>(null);
  let others = $state<DomainEntry[]>([]);
  let checks = $state<Record<string, DomainCheck>>({});

  let editing = $state(false);
  let input = $state('');
  let inputError = $state('');
  let error = $state('');
  let busy = $state<'connect' | 'check' | 'remove' | null>(null);
  let confirmRemove = $state(false);
  let copied = $state<string | null>(null);
  /** Another account holds (or last held) the domain: the record that proves it is this organiser's. */
  let proof = $state<{ record: DomainRecord; message: string } | null>(null);
  const proofShown = $derived(proof && proof.record.hostname === `_woco-verify.${normaliseHostname(input) ?? ''}` ? proof : null);

  let pollUntil = $state(0);
  let polling = $state(false);
  let timer: ReturnType<typeof setTimeout> | null = null;

  const noun = $derived(page.kind === 'site' ? 'website' : 'page');

  function storedCheck(e: DomainEntry): DomainCheck {
    return {
      hostname: e.hostname,
      verified: e.verified,
      live: e.live === true,
      ...(e.problem ? { problem: e.problem } : {}),
      ...(e.found ? { found: e.found } : {}),
      ...(e.checkedAt ? { checkedAt: e.checkedAt } : {}),
    };
  }

  function adopt(entries: DomainEntry[]) {
    const primaries = entries.filter((e) => !e.redirectTo);
    primary = primaries[0] ?? null;
    others = primaries.slice(1);
    partner = primary ? entries.find((e) => e.redirectTo === primary!.hostname) ?? null : null;
    const next: Record<string, DomainCheck> = {};
    for (const e of entries) next[e.hostname] = storedCheck(e);
    checks = next;
  }

  const plan = $derived(primary && dns ? planDomain(primary.hostname, dns) : null);
  /** The records to add: the primary's, and the partner's only when that name was connected with it. */
  const records = $derived<DomainRecord[]>(
    plan ? plan.records.filter((r) => r.hostname === primary!.hostname || r.hostname === partner?.hostname) : [],
  );
  const primaryCheck = $derived(primary ? checks[primary.hostname] ?? null : null);
  const partnerCheck = $derived(partner ? checks[partner.hostname] ?? null : null);
  const stage = $derived(stageOf(primaryCheck));
  const provider = $derived(primary?.provider && primary.provider !== 'Unknown' ? primary.provider : undefined);
  const steps = $derived(primary && dns ? getProviderInstructions(primary.provider ?? 'Unknown', dns) : null);
  const recordOf = (hostname: string) => records.find((r) => r.hostname === hostname);
  const partnerRecord = $derived(partner ? recordOf(partner.hostname) : undefined);
  /** The provider's steps for the primary's record type (a root domain's A record, else a CNAME). */
  const stepList = $derived(
    steps ? (records[0]?.type === 'A' ? (steps.aRecordSteps ?? steps.cnameSteps) : steps.cnameSteps) : [],
  );
  const notes = $derived(
    [primaryCheck, partnerCheck]
      .map((c) => (c ? problemNote(c, recordOf(c.hostname), primary?.provider) : null))
      .filter((n): n is { title: string; body: string } => n !== null),
  );

  onMount(async () => {
    try {
      const entries = await getPageDomains(page);
      dns = entries.find((e) => e.dns)?.dns ?? (await getDnsTarget());
      adopt(entries);
      if (primary && !primaryCheck?.live) startPolling();
    } catch (e) {
      loadError = e instanceof Error ? e.message : 'Could not load your domain.';
    } finally {
      loading = false;
    }
  });

  onDestroy(stopPolling);

  function stopPolling() {
    if (timer) clearTimeout(timer);
    timer = null;
    polling = false;
  }

  function startPolling() {
    stopPolling();
    pollUntil = Date.now() + POLL_FOR_MS;
    polling = true;
    void tick();
  }

  async function tick() {
    if (!primary || checks[primary.hostname]?.live && (!partner || checks[partner.hostname]?.live)) {
      stopPolling();
      return;
    }
    if (document.visibilityState === 'visible') await runCheck(false);
    if (Date.now() >= pollUntil) {
      stopPolling();
      return;
    }
    timer = setTimeout(tick, POLL_EVERY_MS);
  }

  async function runCheck(byHand: boolean) {
    if (!primary) return;
    if (byHand) busy = 'check';
    try {
      const r = await checkDomainNow(primary.hostname);
      const next = { ...checks, [r.hostname]: r };
      for (const p of r.partners) next[p.hostname] = p;
      checks = next;
      if (byHand) error = '';
    } catch (e) {
      if (byHand) error = e instanceof Error ? e.message : 'We couldn\'t check just now.';
    } finally {
      if (byHand) busy = null;
    }
  }

  function beginEdit() {
    input = primary?.hostname ?? '';
    inputError = '';
    error = '';
    editing = true;
  }

  async function connect() {
    if (busy) return;
    const h = normaliseHostname(input);
    if (!h) {
      inputError = 'That doesn\'t look like a domain - try one like tickets.yourvenue.com or yourvenue.com.';
      return;
    }
    if (primary && h === primary.hostname) {
      editing = false;
      return;
    }
    inputError = '';
    error = '';
    busy = 'connect';
    try {
      await auth.ensureOrganiserUnlock();
      const res = await connectDomain(h, page, feedManifestHash);
      const old = primary;
      dns = res.dns;
      adopt([res, ...(res.partner ? [res.partner] : [])]);
      editing = false;
      // Switching: the old domain stops showing this page now, unless it is the new one's www.
      if (old && old.hostname !== res.hostname && old.hostname !== res.partner?.hostname) {
        try {
          await removeDomain(old.hostname);
        } catch {
          error = `${res.hostname} is connected, but ${old.hostname} could not be disconnected. Connect it again and choose Disconnect.`;
        }
      }
      proof = null;
      startPolling();
    } catch (e) {
      if (e instanceof DomainProofRequired) {
        // Asked again with the record still missing: same record, so say why nothing moved.
        const again = proof?.record.value === e.proof.value;
        proof = { record: e.proof, message: again ? 'We can\'t see that record yet. New records usually show up within a few minutes - try again shortly.' : e.message };
      } else {
        inputError = e instanceof Error ? e.message : 'We couldn\'t connect that domain - try again.';
      }
    } finally {
      busy = null;
    }
  }

  async function disconnect(hostname: string) {
    if (busy) return;
    busy = 'remove';
    error = '';
    try {
      await auth.ensureOrganiserUnlock();
      await removeDomain(hostname);
      if (primary?.hostname === hostname) {
        stopPolling();
        primary = null;
        partner = null;
        input = '';
      } else {
        others = others.filter((o) => o.hostname !== hostname);
      }
      confirmRemove = false;
    } catch (e) {
      error = e instanceof Error ? e.message : 'We couldn\'t disconnect it - try again.';
    } finally {
      busy = null;
    }
  }

  async function copy(text: string, key: string) {
    try {
      await navigator.clipboard.writeText(text);
      copied = key;
      setTimeout(() => { if (copied === key) copied = null; }, 1800);
    } catch { /* the value is on screen to select by hand */ }
  }

  function recordState(r: DomainRecord): 'ok' | 'wait' {
    const c = checks[r.hostname];
    return c && (c.verified || c.live) ? 'ok' : 'wait';
  }

  const STAGES = [
    { key: 'add', label: 'Add the records' },
    { key: 'securing', label: 'Secure connection' },
    { key: 'live', label: 'Live' },
  ] as const;
  const stageIndex = $derived(stage === 'live' ? 3 : stage === 'securing' ? 1 : 0);
</script>

<section class="dc" aria-label="Your own domain">
  <header class="dc-head">
    <span class="dc-title">Your own domain</span>
    {#if primary && !editing}
      <span class="chip chip--{stage}" aria-live="polite">{STAGE_LABEL[stage]}</span>
    {/if}
  </header>

  {#if loading}
    <div class="dc-loading" aria-label="Loading"><span></span><span></span><span></span></div>

  {:else if loadError}
    <p class="note note--error">{loadError}</p>

  {:else if !primary || editing}
    <!-- ── Connect ─────────────────────────────────────────────────────── -->
    <p class="lead">
      Show this {noun} at a domain you already own, like <span class="mono">tickets.yourvenue.com</span>
      or <span class="mono">yourvenue.com</span>.
    </p>
    <form class="connect" onsubmit={(e) => { e.preventDefault(); void connect(); }}>
      <label class="sr" for="dc-input-{page.id}">Domain</label>
      <input
        id="dc-input-{page.id}"
        class="connect-input"
        type="text"
        inputmode="url"
        placeholder="tickets.yourvenue.com"
        bind:value={input}
        disabled={busy === 'connect'}
        spellcheck={false}
        autocapitalize="none"
        autocomplete="off"
        aria-invalid={inputError ? 'true' : undefined}
        aria-describedby={inputError ? `dc-err-${page.id}` : `dc-hint-${page.id}`}
      />
      <button class="btn btn--primary" type="submit" disabled={busy === 'connect' || !input.trim()}>
        {busy === 'connect' ? 'Connecting…' : proofShown ? 'Check and connect' : 'Connect'}
      </button>
    </form>
    {#if inputError}
      <p class="note note--error" id="dc-err-{page.id}">{inputError}</p>
    {:else if proofShown}
      <div class="note note--info" role="status" id="dc-hint-{page.id}"><strong>Prove this domain is yours.</strong> {proofShown.message}</div>
      {@render recordTable([proofShown.record], false)}
      <p class="hint">Add it where your domain's records are managed, then press Check and connect. You can delete it once the domain is connected.</p>
    {:else if editing && primary}
      <p class="hint" id="dc-hint-{page.id}">Switching stops <span class="mono">{primary.hostname}</span> showing this {noun}. Delete its records at your domain provider afterwards.</p>
    {:else}
      <p class="hint" id="dc-hint-{page.id}">Next you add one or two records where your domain is managed. We show you exactly what to copy, and check them for you.</p>
    {/if}
    {#if editing}
      <button class="btn btn--quiet" onclick={() => { editing = false; inputError = ''; }}>Cancel</button>
    {/if}

  {:else}
    <!-- ── Connected ───────────────────────────────────────────────────── -->
    <div class="host-row">
      {#if stage === 'live'}
        <a class="host host--live" href="https://{primary.hostname}" target="_blank" rel="noopener">
          {primary.hostname}<span aria-hidden="true"> ↗</span>
        </a>
      {:else}
        <span class="host">{primary.hostname}</span>
      {/if}
    </div>

    <ol class="stages" aria-label="Progress">
      {#each STAGES as s, i}
        <li class={['stage', { 'stage--done': i < stageIndex, 'stage--now': i === stageIndex }]}>
          <span class="stage-dot" aria-hidden="true"></span>{s.label}
        </li>
      {/each}
    </ol>

    {#if stage === 'live'}
      <p class="lead">
        Your {noun} is live at <span class="mono">{primary.hostname}</span> with a secure connection.
        {#if partner && partnerCheck?.live}
          <span class="mono">{partner.hostname}</span> sends visitors here too.
        {/if}
      </p>
      {#if partner && !partnerCheck?.live && partnerRecord}
        <p class="hint">To make <span class="mono">{partner.hostname}</span> work too, add this record:</p>
        {@render recordTable([partnerRecord])}
      {/if}
    {:else}
      <h3 class="sub">{recordsHeading(records.length, provider, stage)}</h3>
      {#if provider && stage === 'add'}
        <p class="hint">That's where your domain's records are managed - it may not be where you bought the domain.</p>
      {/if}
      {@render recordTable(records)}

      {#each notes as n}
        <div class={['note', { 'note--info': stage === 'securing' }]} role="status"><strong>{n.title}.</strong> {n.body}</div>
      {/each}

      {#if steps && stage === 'add'}
        <details class="how">
          <summary>Step by step at {provider ?? 'your domain provider'}</summary>
          <ol>{#each stepList as step}<li>{step}</li>{/each}</ol>
          {#if steps.gotcha}<p class="hint">{steps.gotcha}</p>{/if}
        </details>
        <p class="hint">If {primary.hostname} shows another website now, it switches to this {noun} once the records change.</p>
      {/if}

      <div class="check-row">
        {#if polling}
          <span class="pulse" aria-hidden="true"></span>
          <span class="hint">Checking every few seconds…</span>
        {:else}
          <span class="hint">We keep checking every 15 minutes and email you when it's live.</span>
        {/if}
        <button class="btn btn--quiet" onclick={() => runCheck(true)} disabled={busy === 'check'}>
          {busy === 'check' ? 'Checking…' : 'Check now'}
        </button>
      </div>
    {/if}

    {#if error}<p class="note note--error">{error}</p>{/if}

    <div class="actions">
      <button class="btn btn--quiet" onclick={beginEdit} disabled={busy !== null}>Use a different domain</button>
      {#if confirmRemove}
        <span class="confirm">
          Disconnect {primary.hostname}{partner ? ` and ${partner.hostname}` : ''}? Visitors there will see an error - delete the records at your domain provider too.
          <button class="btn btn--danger" onclick={() => disconnect(primary!.hostname)} disabled={busy === 'remove'}>
            {busy === 'remove' ? 'Disconnecting…' : 'Disconnect'}
          </button>
          <button class="btn btn--quiet" onclick={() => (confirmRemove = false)}>Keep it</button>
        </span>
      {:else}
        <button class="btn btn--quiet btn--danger-text" onclick={() => (confirmRemove = true)} disabled={busy !== null}>Disconnect</button>
      {/if}
    </div>

    {#if others.length}
      <div class="others">
        <span class="hint">Also connected to this {noun}:</span>
        {#each others as o (o.hostname)}
          <span class="other"><span class="mono">{o.hostname}</span>
            <button class="btn btn--quiet btn--danger-text" onclick={() => disconnect(o.hostname)} disabled={busy !== null}>Disconnect</button>
          </span>
        {/each}
      </div>
    {/if}
  {/if}
</section>

{#snippet recordTable(rows: DomainRecord[], withState = true)}
  <div class="records" role="table" aria-label="Records to add">
    <div class="rec rec--head" role="row">
      <span role="columnheader">Type</span><span role="columnheader">Name</span><span role="columnheader">Value</span><span role="columnheader" class="sr">Status</span>
    </div>
    {#each rows as r (r.hostname)}
      <div class="rec" role="row">
        <span role="cell" class="rec-cell"><span class="rec-label" aria-hidden="true">Type</span><span class="mono rec-type">{r.type}</span></span>
        <span role="cell" class="rec-cell">
          <span class="rec-label" aria-hidden="true">Name</span>
          <span class="mono">{r.name}</span>
          <button class="copy" onclick={() => copy(r.name, `${r.hostname}-name`)} aria-label="Copy name {r.name}">
            {copied === `${r.hostname}-name` ? 'Copied' : 'Copy'}
          </button>
        </span>
        <span role="cell" class="rec-cell">
          <span class="rec-label" aria-hidden="true">Value</span>
          <span class="mono">{r.value}</span>
          <button class="copy" onclick={() => copy(r.value, `${r.hostname}-value`)} aria-label="Copy value {r.value}">
            {copied === `${r.hostname}-value` ? 'Copied' : 'Copy'}
          </button>
        </span>
        {#if withState}
          <span role="cell" class="rec-state rec-state--{recordState(r)}">
            {recordState(r) === 'ok' ? 'Found' : 'Not yet'}
          </span>
        {:else}
          <span role="cell"></span>
        {/if}
      </div>
    {/each}
  </div>
{/snippet}

<style>
  .dc {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 1rem 1.25rem 1.25rem;
    border-top: 1px solid var(--border);
    border-left: 2px solid var(--accent);
    background: var(--bg-surface);
  }

  .dc-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
  }

  .dc-title {
    font-family: var(--font-tag);
    font-size: 0.6875rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--accent-text);
  }

  .chip {
    font-family: var(--font-mono);
    font-size: 0.6875rem;
    padding: 0.125rem 0.5rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text-muted);
    white-space: nowrap;
  }
  .chip--securing { color: var(--warning); border-color: color-mix(in srgb, var(--warning) 40%, var(--border)); }
  .chip--live { color: var(--accent-ink); background: var(--accent); border-color: var(--accent); }

  .lead { margin: 0; font-size: 0.875rem; line-height: 1.55; color: var(--text); }
  .hint { margin: 0; font-size: 0.8125rem; line-height: 1.5; color: var(--text-muted); }
  .sub { margin: 0.25rem 0 0; font-size: 0.875rem; font-weight: 600; color: var(--text); }
  .mono { font-family: var(--font-mono); font-size: 0.92em; word-break: break-all; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

  /* ── Connect ─────────────────────────────────────────────────────────── */
  .connect {
    display: flex;
    max-width: 32rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-input);
    transition: border-color var(--transition-fast);
  }
  .connect:focus-within { border-color: var(--border-focus); }
  .connect-input {
    flex: 1;
    min-width: 0;
    padding: 0.625rem 0.75rem;
    border: 0;
    background: transparent;
    color: var(--text);
    font-family: var(--font-mono);
    font-size: 0.875rem;
    outline: none;
  }
  .connect-input::placeholder { color: var(--text-dim); }

  /* ── Buttons ─────────────────────────────────────────────────────────── */
  .btn {
    font: inherit;
    font-size: 0.8125rem;
    border-radius: var(--radius-sm);
    cursor: pointer;
    transition: background var(--transition-fast), color var(--transition-fast), border-color var(--transition-fast);
  }
  .btn:disabled { opacity: 0.5; cursor: default; }
  .btn--primary {
    padding: 0 1rem;
    border: 0;
    border-left: 1px solid var(--border);
    border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
    background: var(--accent);
    color: var(--accent-ink);
    font-weight: 600;
  }
  .btn--primary:hover:not(:disabled) { background: var(--accent-hover); }
  .btn--quiet {
    align-self: flex-start;
    padding: 0.3125rem 0.625rem;
    border: 1px solid var(--border);
    background: transparent;
    color: var(--text-secondary);
  }
  .btn--quiet:hover:not(:disabled) { border-color: var(--border-hover); color: var(--text); }
  .btn--danger { padding: 0.3125rem 0.625rem; border: 1px solid var(--error); background: var(--error); color: var(--bg); font-weight: 600; }
  .btn--danger-text { color: var(--error); }

  /* ── Connected ───────────────────────────────────────────────────────── */
  .host-row { display: flex; align-items: baseline; gap: 0.5rem; }
  .host { font-family: var(--font-mono); font-size: 1.0625rem; color: var(--text); word-break: break-all; }
  .host--live { color: var(--accent-text); text-decoration: none; border-bottom: 1px solid color-mix(in srgb, var(--accent) 45%, transparent); }
  .host--live:hover { border-bottom-color: var(--accent); }

  .stages { display: flex; gap: 0; margin: 0; padding: 0; list-style: none; border: 1px solid var(--border); border-radius: var(--radius-sm); }
  .stage {
    flex: 1;
    display: flex;
    align-items: center;
    gap: 0.4375rem;
    padding: 0.4375rem 0.625rem;
    font-size: 0.75rem;
    color: var(--text-dim);
  }
  .stage + .stage { border-left: 1px solid var(--border); }
  .stage-dot { width: 0.4375rem; height: 0.4375rem; border-radius: 50%; border: 1px solid currentColor; flex-shrink: 0; }
  .stage--now { color: var(--text); }
  .stage--now .stage-dot { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-subtle); }
  .stage--done { color: var(--text-secondary); }
  .stage--done .stage-dot { background: var(--accent); border-color: var(--accent); }

  .records { display: flex; flex-direction: column; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg); }
  .rec {
    display: grid;
    grid-template-columns: 3.5rem minmax(5rem, 0.7fr) minmax(8rem, 1.3fr) 4.5rem;
    align-items: center;
    gap: 0.5rem;
    padding: 0.5rem 0.75rem;
    font-size: 0.8125rem;
  }
  .rec + .rec { border-top: 1px solid var(--border); }
  .rec--head { font-family: var(--font-tag); font-size: 0.625rem; letter-spacing: 0.08em; text-transform: uppercase; color: var(--text-dim); padding-block: 0.375rem; }
  .rec-type { color: var(--accent-text); }
  .rec-cell { display: flex; align-items: center; gap: 0.375rem; min-width: 0; color: var(--text); }
  .copy {
    flex-shrink: 0;
    padding: 0.125rem 0.375rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-muted);
    font: inherit;
    font-size: 0.6875rem;
    cursor: pointer;
  }
  .copy:hover { color: var(--text); border-color: var(--border-hover); }
  .rec-state { font-size: 0.75rem; text-align: right; }
  .rec-state--ok { color: var(--success); }
  .rec-state--wait { color: var(--text-dim); }

  .note {
    margin: 0;
    padding: 0.5rem 0.75rem;
    border-left: 2px solid var(--warning);
    background: color-mix(in srgb, var(--warning) 7%, transparent);
    font-size: 0.8125rem;
    line-height: 1.5;
    color: var(--text);
  }
  .note--error { border-left-color: var(--error); background: var(--error-subtle); }
  .note--info { border-left-color: var(--accent); background: var(--accent-subtle); }
  .rec-label { display: none; }

  .how { font-size: 0.8125rem; color: var(--text-secondary); }
  .how summary { cursor: pointer; color: var(--text); }
  .how ol { margin: 0.5rem 0; padding-left: 1.25rem; line-height: 1.6; }

  .check-row { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
  .check-row .btn--quiet { margin-left: auto; }
  .pulse { width: 0.4375rem; height: 0.4375rem; border-radius: 50%; background: var(--accent); animation: pulse 1.4s var(--ease-out) infinite; }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.25; } }

  .actions { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; padding-top: 0.25rem; border-top: 1px dashed var(--border); }
  .confirm { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; font-size: 0.8125rem; color: var(--text); }

  .others { display: flex; flex-direction: column; gap: 0.25rem; }
  .other { display: flex; align-items: center; gap: 0.5rem; font-size: 0.8125rem; }

  .dc-loading { display: flex; gap: 0.25rem; }
  .dc-loading span { width: 0.375rem; height: 0.375rem; border-radius: 50%; background: var(--text-dim); animation: pulse 1.2s infinite; }
  .dc-loading span:nth-child(2) { animation-delay: 0.15s; }
  .dc-loading span:nth-child(3) { animation-delay: 0.3s; }

  @media (max-width: 540px) {
    .rec { grid-template-columns: 1fr; gap: 0.375rem; }
    .rec--head { display: none; }
    .rec-label {
      display: inline-block;
      width: 3rem;
      flex-shrink: 0;
      font-family: var(--font-tag);
      font-size: 0.625rem;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--text-dim);
    }
    .rec-state { text-align: left; }
    .stage { font-size: 0.6875rem; padding: 0.375rem 0.4375rem; }
  }

  @media (prefers-reduced-motion: reduce) {
    .pulse, .dc-loading span { animation: none; }
  }
</style>
