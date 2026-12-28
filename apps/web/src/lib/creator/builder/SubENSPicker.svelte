<script lang="ts">
  import { auth, MAIN_PASSKEY_REQUIRED_MESSAGE } from "../../auth/auth-store.svelte.js";
  import { loginRequest } from "../../auth/login-request.svelte.js";
  import { checkSubEnsLabel, type OwnedSubEnsName } from "../../api/sub-ens.js";
  import { addOwnName, claimName } from "../../sub-ens/claim-name.js";
  import { ownNamePointer, ownNames } from "../../sub-ens/own-names-source.js";
  import { gate } from "../../attendee/gate/gate.svelte.js";
  import { unlocksWhen } from "../../attendee/gate/unlock-copy.js";
  import { canOrganise } from "../../auth/organiser-account.js";
  import { isTicketRequired } from "../../api/attendee-gate.js";
  import { nameLockFrom } from "../../attendee/gate/name-lock.js";
  import StripeConnectModal from "../dashboard/StripeConnectModal.svelte";
  import OwnedNamesList from "./OwnedNamesList.svelte";
  import { bindableNames, hidesProfileName } from "../../sub-ens/roles.js";
  import { untrack } from "svelte";
  import { subEnsName as buildSubEnsName, subEnsWebUrl } from "@woco/shared";
  import { subEnsLinkState, SUB_ENS_POLL_INTERVAL_MS, NAME_SHOWS_PUBLISH_AFTER, type SubEnsLinkNote } from "./sub-ens-link-state.js";

  interface Props {
    claimedLabel?: string;
    /** What the name should resolve to once linked: a site's FEED manifest. */
    targetHash?: string;
    onclaim?: (label: string) => void;
    /**
     * Run at the tap that links a name (claim, re-link, pick an owned one), before
     * anything else awaits: the one moment a browser lets a passkey sheet open, so
     * the parent can load the key that signs the name's pointer after `onclaim`.
     * Must not throw.
     */
    onbeforeclaim?: (label: string) => Promise<void>;
    /** Unlink the name from THIS site. The name is not released — it stays in
     *  the organiser's account and can be pointed at something else. */
    onunlink?: () => void;
    /**
     * A parent's own live Stripe answer. It never decides the lock (the server's
     * unlock verdict does): a flip to true means that live check just synced the
     * stored flag the verdict reads, so the picker re-reads the verdict.
     */
    stripeConnected?: boolean;
    /** If parent manages the Stripe modal lifecycle, provide this callback. */
    onstripesetup?: () => void;
    /**
     * Profile mode: one personal name per user. Shows "Your name: X · Change"
     * affordance instead of the terminal brand-claimed state.
     * EventForm + MultiSiteBuilder must NOT set this — they stay unlimited.
     */
    singleName?: boolean;
    /**
     * Asked before the `singleName` Change button opens the claim form. Return
     * false to refuse — the rename cooldown is enforced at BIND time, so the
     * refusal has to land before the user mints a name they cannot bind (#484).
     */
    onbeforerename?: () => Promise<boolean> | boolean;
    /** Asked right before a NEW name is minted (never for one already owned);
     *  false stops the mint. The profile checks its rename cooldown here: the
     *  server only enforces it at bind, after an irreversible mint. */
    onbeforemint?: (label: string) => Promise<boolean> | boolean;
  }

  let { claimedLabel = $bindable<string | undefined>(undefined), targetHash = '', onclaim, onbeforeclaim, onunlink, stripeConnected, onstripesetup, singleName = false, onbeforerename, onbeforemint }: Props = $props();

  // ── Unlock gate ──────────────────────────────────────────────────────────────
  // ONE rule, the server's (lib/gate/check.ts): a ticket, published events, Stripe
  // or a confirmed invite. The picker reads its verdict through the gate store and
  // decides nothing of its own (attendee/gate/name-lock.ts). Stripe is offered on
  // the lock panel as the unlock a passkey account can start here (#746).
  let gateSettled = $state(false);
  let stripeModalOpen = $state(false);

  $effect(() => {
    // A parent's Stripe answer flipping to true re-reads the verdict: its live
    // check synced the stored flag the server rule reads.
    void stripeConnected;
    gateSettled = false;
    // The read is silent and needs a session; with none, the form shows and the
    // claim asks for one (a passive check must never raise a signing prompt).
    if (!auth.isConnected || !auth.hasSession) { gateSettled = true; return; }
    void gate.refresh().finally(() => { gateSettled = true; });
  });

  const lock = $derived(nameLockFrom({
    connected: auth.isConnected,
    organiserKind: canOrganise(auth.doors),
    gate: gate.status,
    gateLoading: !gateSettled,
  }));

  function openStripeSetup() {
    if (onstripesetup) {
      onstripesetup();
    } else {
      if (!auth.isConnected) {
        loginRequest.request().then((ok) => { if (ok) stripeModalOpen = true; });
        return;
      }
      stripeModalOpen = true;
    }
  }

  function onStripeConnected() {
    stripeModalOpen = false;
    // The modal heard "complete" from Stripe's own answer, which synced the stored
    // flag: the verdict is re-read rather than assumed.
    void gate.refresh();
  }

  // ── Claim vs reuse-existing ───────────────────────────────────────────────────
  // A name is permanent on Arbitrum, so an organiser who already claimed one must
  // be able to point it at this site rather than being forced to mint another
  // (otherwise earlier names get stranded). "new" mints; "existing" just links a
  // name they already own. Either way the parent points it: at once for a site
  // that is already published, else the deploy hook does on the first publish.
  let claimMode = $state<'new' | 'existing'>('new');
  type OwnedState = 'idle' | 'loading' | 'ready' | 'empty' | 'error';
  let ownedState = $state<OwnedState>('idle');
  let ownedNames = $state<OwnedSubEnsName[]>([]);

  // SITE mode hides the profile name — the deploy hook refuses to point it at a
  // site (409 `profile_name`). PROFILE mode (`singleName`) does NOT: this list
  // is how a user picks which of their names IS their profile name, and the
  // current one re-binds idempotently. Filtering there would hide the one name
  // the screen exists to manage.
  let offerNames = $derived(singleName ? ownedNames : bindableNames(ownedNames));
  let profileHidden = $derived(!singleName && hidesProfileName(ownedNames));

  async function loadOwned() {
    if (ownedState === 'loading' || ownedState === 'ready') return;
    ownedState = 'loading';
    // One fresh read per picker, never a cached row: nothing is offered from a list that was not read (Fable 12-15, Q5).
    const res = await ownNames().catch(() => null);
    if (res?.status === 'ok') {
      ownedNames = res.rows;
      const offerable = singleName ? ownedNames : bindableNames(ownedNames);
      ownedState = offerable.length === 0 ? 'empty' : 'ready';
    } else {
      ownedState = 'error';
    }
  }

  function selectMode(next: 'new' | 'existing') {
    claimMode = next;
    if (next === 'existing') void loadOwned();
  }

  // Linking an already-owned name mints nothing - the user owns it. Record it on
  // the site; the parent repoints its contenthash (see `onbeforeclaim`).
  async function useExisting(label: string) {
    if (claiming) return;
    // `claiming` latches a second tap behind the passkey sheet.
    claiming = true;
    try {
      await onbeforeclaim?.(label);
    } finally {
      claiming = false;
    }
    claimedLabel = label;
    onclaim?.(label);
  }

  // ── Input state ──────────────────────────────────────────────────────────────
  let rawInput  = $state(claimedLabel ?? '');
  let checkPhase = $state<'idle' | 'checking' | 'ok' | 'taken' | 'owned' | 'invalid'>('idle');
  let checkMsg  = $state('');

  // Profile fields shown once the label is confirmed available

  // Claiming
  let claiming   = $state(false);
  let claimError = $state('');
  // Rename mode (singleName only): hides claimed view, re-shows claim form
  let renaming   = $state(false);
  let checkingRename = $state(false);

  async function startRename() {
    if (checkingRename) return;
    if (onbeforerename) {
      checkingRename = true;
      try {
        if (!(await onbeforerename())) return;
      } finally {
        checkingRename = false;
      }
    }
    renaming = true;
    rawInput = '';
    checkPhase = 'idle';
    claimError = '';
  }

  // Success state — either already had a label or just claimed one
  let claimed = $derived(!!claimedLabel);
  let ensName = $derived(claimedLabel ? buildSubEnsName(claimedLabel) : '');
  let ensUrl  = $derived(claimedLabel ? subEnsWebUrl(claimedLabel) : '');

  // ── Does the name actually resolve yet? (#500) ───────────────────────────────
  // eth.limo mints the subname TLS certificate on the FIRST request and only if
  // the name resolves to a contenthash, and a failed ask is spent from a budget
  // of ~10 per 15 minutes PER HOSTNAME (negatives cached 5 min). So "Open ↗"
  // waits for on-chain evidence — never for the local fact that a name was
  // claimed or a deploy was started. Rules + WHY: ./sub-ens-link-state.ts
  let nameContentHash = $state<string | null>(null);
  let hashAttempts    = $state(0);

  let linkState = $derived(subEnsLinkState({
    claimed,
    singleName,
    contentHash: nameContentHash,
    targetHash,
    attempts: hashAttempts,
  }));

  const LINK_NOTES: Record<NonNullable<SubEnsLinkNote>, string> = {
    identity: 'This is your profile domain. It does not open as a website.',
    registering: 'Claiming. Your domain goes live after the first deploy.',
    updating: 'Pointing your domain at the new version. This can take a minute.',
    'stale-version': 'Updating to the latest version.',
    'gave-up': 'Still updating. Check back in a few minutes.',
  };
  let linkNote = $derived(linkState.note ? LINK_NOTES[linkState.note] : '');

  // Non-reactive on purpose: which label the answer below belongs to. Reading it
  // as state would make the effect depend on its own writes.
  let seenLabel: string | undefined;

  // Re-reads on every label change and whenever the target changes, because
  // both change what the name should point at. The read is authenticated, so it waits for a
  // session instead of minting one: a passive status check must never raise a
  // signing prompt the user did not ask for.
  $effect(() => {
    const label  = claimedLabel;
    const target = targetHash;
    const ready  = auth.hasSession;

    // A different NAME is a different fact, so forget the old answer. A new
    // DEPLOY is not: the certificate that name already earned still exists, so
    // the link stays up (marked stale) instead of blinking out on every publish.
    if (label !== seenLabel) {
      seenLabel = label;
      nameContentHash = null;
    }
    if (!label || !ready) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    hashAttempts = 0;

    let attempts = 0;
    let found: string | null = untrack(() => nameContentHash);

    const read = async () => {
      // A THROWN read (network down, a non-JSON reply) must count like a failed
      // one: uncaught, it would end the loop with the "updating" note still on
      // screen and nothing left to clear it.
      // Just this one name's pointer: under Safe one chain read, no list (Fable 12-15, Q6.2).
      const res = await ownNamePointer(label).catch(() => null);
      if (cancelled) return;
      attempts += 1;
      // A read that FAILED is not evidence the name points nowhere — leave the
      // last known answer standing, so a network blip can't retract a link that
      // works. It still costs an attempt, or a broken endpoint polls forever.
      if (res?.status === 'ok') {
        found = res.contentHash;
        nameContentHash = found;
      }
      hashAttempts = attempts;
      const { pollAgain } = subEnsLinkState({
        claimed: true, singleName, contentHash: found, targetHash: target, attempts,
      });
      if (pollAgain) timer = setTimeout(() => { void read(); }, SUB_ENS_POLL_INTERVAL_MS);
    };
    void read();

    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  });

  // Live preview as user types (before claim)
  let previewLabel = $derived(rawInput.toLowerCase().trim());
  let previewEns   = $derived(previewLabel ? buildSubEnsName(previewLabel) : '');

  // ── Availability check (debounced) ───────────────────────────────────────────
  let _timer: ReturnType<typeof setTimeout> | null = null;

  function onInput() {
    if (_timer) clearTimeout(_timer);
    const val = rawInput.toLowerCase().trim();
    if (!val) { checkPhase = 'idle'; checkMsg = ''; return; }
    checkPhase = 'checking';
    _timer = setTimeout(() => runCheck(val), 380);
  }

  async function runCheck(label: string) {
    try {
      const res = await checkSubEnsLabel(label);
      if (rawInput.toLowerCase().trim() !== label) return; // stale
      if (!res.ok) {
        checkPhase = 'invalid';
        checkMsg = res.error ?? 'Check failed';
        return;
      }
      if (res.data!.available) {
        checkPhase = 'ok';
        checkMsg = '';
      } else if (res.data!.owner && res.data!.owner === auth.parent?.toLowerCase()) {
        checkPhase = 'owned';
        checkMsg = '';
      } else {
        checkPhase = 'taken';
        checkMsg = res.data!.reason ?? 'already taken';
      }
    } catch {
      if (rawInput.toLowerCase().trim() === label) {
        checkPhase = 'invalid';
        checkMsg = 'Network error — try again';
      }
    }
  }

  // ── Claim ────────────────────────────────────────────────────────────────────
  async function doClaim() {
    if (claiming || checkPhase !== 'ok') return;
    // A name an added passkey mints could never be pointed by it (#746).
    if (auth.isConnected && !auth.isAccountOwner) {
      claimError = MAIN_PASSKEY_REQUIRED_MESSAGE;
      return;
    }
    claiming = true;
    try {
      await onbeforeclaim?.(rawInput.toLowerCase().trim());
    } finally {
      claiming = false;
    }

    if (!auth.isConnected) {
      const ok = await loginRequest.request();
      if (!ok) return;
    }
    if (!auth.hasSession) {
      const ok = await auth.ensureSession();
      if (!ok) return;
    }

    // After sign-in, not before: a passkey sheet must open from the tap itself,
    // and this is a network read.
    if (onbeforemint) {
      claiming = true;
      try {
        if (!(await onbeforemint(rawInput.toLowerCase().trim()))) return;
      } finally {
        claiming = false;
      }
    }

    claiming = true;
    claimError = '';
    const label = rawInput.toLowerCase().trim();

    try {
      // The WoCo sponsor wallet mints for EVERY login kind (#489). Passkey users
      // used to mint themselves through a permit + scoped session key; that rail
      // is one more thing to keep working on a chain move, and it bought the user
      // nothing the sponsor path does not already give them. Under Safe the name
      // goes on the account's own list first, and is minted only once it is
      // there (rule C, `claimName`); a retry after the unlock finds it listed.
      const attempt = async () =>
        claimName(label);
      let res = await attempt();
      // Attendee gate: names need an unlocked account (rule: server
      // lib/gate/check.ts). Open the unlock flow and retry once.
      if (!res.ok && isTicketRequired(res.error)) {
        const unlocked = await gate.request();
        if (!unlocked) {
          claimError = unlocksWhen('Your domain');
          return;
        }
        res = await attempt();
      }
      if (!res.ok) {
        claimError = res.error ?? 'Claim failed — try again';
        return;
      }
      claimedLabel = res.data!.label;
      renaming = false;
      onclaim?.(res.data!.label);
    } catch {
      claimError = 'Network error — try again';
    } finally {
      claiming = false;
    }
  }

  // Re-link: name already owned on-chain, just update the profile pointer
  async function doRelink() {
    if (claiming) return;
    if (!auth.isAccountOwner) {
      claimError = MAIN_PASSKEY_REQUIRED_MESSAGE;
      return;
    }
    claiming = true;
    claimError = '';
    const label = rawInput.toLowerCase().trim();
    try {
      // The hook first: its passkey sheet must open from the tap itself, before any network read.
      await onbeforeclaim?.(label);
      // Held but maybe not listed (claimed on another device mid-change, or left off a list started
      // again): back on the account's own list before the name is handed over, once the chain says it
      // is this account's (Fable 12-15, Q4). Under the Kernel there is no list, and this answers at once.
      const added = await addOwnName(label);
      if (!added.ok) {
        claimError = added.error;
        return;
      }
      claimedLabel = label;
      renaming = false;
      onclaim?.(label);
    } finally {
      claiming = false;
    }
  }

  // ── Helpers ──────────────────────────────────────────────────────────────────
  let copied = $state(false);
  function copyUrl() {
    navigator.clipboard.writeText(ensUrl).then(() => {
      copied = true;
      setTimeout(() => { copied = false; }, 1800);
    });
  }
</script>

{#if lock !== "open"}
  <!-- ── Unlock gate (verdict: server lib/gate/check.ts) ─────────────────── -->
  <div class="picker picker--locked">
    {#if lock === "checking"}
      <div class="lock-loading">
        <span class="spinner" aria-label="Checking…"></span>
        <span class="lock-loading-text">Checking your account…</span>
      </div>
    {:else}
      <div class="lock-body">
        <div class="lock-header">
          <span class="lock-icon" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
              <rect x="4" y="8" width="10" height="8" rx="1.5" stroke="currentColor" stroke-width="1.4"/>
              <path d="M6 8V6a3 3 0 0 1 6 0v2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
              <circle cx="9" cy="12" r="1.2" fill="currentColor"/>
            </svg>
          </span>
          <div class="lock-text">
            <p class="lock-title">Claim your free <code class="inline-code">.woco.eth</code> domain</p>
            <p class="lock-sub">
              {#if lock === "signed-out"}
                Sign in to get started.
              {:else}
                {unlocksWhen("Your domain")} Stripe takes about 2 minutes.
              {/if}
            </p>
          </div>
        </div>

        <button class="setup-btn" onclick={openStripeSetup}>
          {#if lock === "signed-out"}
            Sign in →
          {:else}
            Set up Stripe →
          {/if}
        </button>

        <ul class="feature-list feature-list--muted" aria-label="What you get">
          <li>
            <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true"><path d="M1.5 5.5l3 3 5-5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
            Free and permanent, no domain registrar needed
          </li>
          <li>
            <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true"><path d="M1.5 5.5l3 3 5-5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
            Auto-links to your site on every publish
          </li>
        </ul>
      </div>
    {/if}
  </div>

  {#if stripeModalOpen && !onstripesetup}
    <StripeConnectModal bind:open={stripeModalOpen} onconnected={onStripeConnected} />
  {/if}

{:else if claimed && !renaming}
  {#if singleName}
    <!-- ── Profile: one name + Change affordance ──────────────────────────── -->
    <div class="picker picker--claimed picker--profile-name">
      <div class="profile-name-row">
        <span class="claimed-icon" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
            <path d="M9 1L11.5 6.5H17L12.5 10L14.5 16L9 12.5L3.5 16L5.5 10L1 6.5H6.5L9 1Z" fill="var(--accent)" opacity="0.18" stroke="var(--accent)" stroke-width="1.4" stroke-linejoin="round"/>
            <path d="M6.5 9l1.8 1.8L12 7" stroke="var(--accent)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </span>
        <div class="profile-name-text">
          <span class="profile-name-label">Your profile domain</span>
          <span class="claimed-headline">{ensName}</span>
        </div>
        <button
          class="action-btn action-btn--change"
          disabled={checkingRename}
          onclick={startRename}
        >
          {checkingRename ? 'Checking…' : 'Change'}
        </button>
      </div>
      {#if linkState.note === 'identity'}
        <p class="claimed-note claimed-note--muted profile-name-note">{linkNote}</p>
      {/if}
    </div>
  {:else}
    <!-- ── Brand: terminal claimed state ─────────────────────────────────── -->
    <div class="picker picker--claimed">
      <div class="claimed-header">
        <span class="claimed-icon" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
            <path d="M9 1L11.5 6.5H17L12.5 10L14.5 16L9 12.5L3.5 16L5.5 10L1 6.5H6.5L9 1Z" fill="var(--accent)" opacity="0.18" stroke="var(--accent)" stroke-width="1.4" stroke-linejoin="round"/>
            <path d="M6.5 9l1.8 1.8L12 7" stroke="var(--accent)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </span>
        <div class="claimed-title">
          <span class="claimed-headline">{ensName}</span>
          <span class="claimed-sub">is yours</span>
        </div>
      </div>

      <div class="claimed-url-row">
        <span class="claimed-url">{ensUrl}</span>
        <button class="action-btn action-btn--copy" onclick={copyUrl}>
          {copied ? '✓ Copied' : 'Copy'}
        </button>
        {#if onunlink}
          <button
            class="action-btn action-btn--unlink"
            title="Stop using this domain for this site. You keep the domain."
            onclick={() => { claimedLabel = undefined; onunlink?.(); }}
          >
            Unlink
          </button>
        {/if}
        {#if linkState.showOpen}
          <a class="action-btn action-btn--open" href={ensUrl} target="_blank" rel="noopener" title="Open this domain">
            Open ↗
          </a>
        {:else if linkNote}
          <span class="claimed-link-note">{linkNote}</span>
        {/if}
      </div>

      {#if linkState.showOpen && linkState.note === 'stale-version'}
        <p class="claimed-note claimed-note--muted">{linkNote}</p>
      {/if}

      {#if targetHash}
        <p class="claimed-note">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true" style="flex-shrink:0">
            <path d="M6 1v7M2 5l4 3 4-3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>
            <path d="M1 10h10" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
          </svg>
          Linked to your site. Each publish shows here after {NAME_SHOWS_PUBLISH_AFTER}.
        </p>
        {#if onunlink}
          <p class="claimed-note claimed-note--muted">
            Unlinking stops future publishes updating this domain. It can't be
            left blank, so it keeps opening your last published site until you
            point it somewhere else.
          </p>
        {/if}
      {:else}
        <p class="claimed-note">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true" style="flex-shrink:0">
            <circle cx="6" cy="6" r="4.5" stroke="currentColor" stroke-width="1.3"/>
            <path d="M6 4v3.5M6 9v.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
          </svg>
          Publish your site to link it to this domain.
        </p>
      {/if}
    </div>
  {/if}

{:else}
  <!-- ── Claim form ──────────────────────────────────────────────────────── -->
  <div class="picker">
    <!-- Header -->
    <div class="picker-head">
      <span class="ens-badge" aria-hidden="true">
        <svg width="15" height="15" viewBox="0 0 15 15" fill="none">
          <path d="M7.5 1L9.5 5.5H14.5L10.5 8.5L12 13.5L7.5 10.5L3 13.5L4.5 8.5L0.5 5.5H5.5L7.5 1Z"
                fill="var(--accent)" opacity="0.12" stroke="var(--accent)" stroke-width="1.2" stroke-linejoin="round"/>
        </svg>
        Free
      </span>
      <div class="picker-head-text">
        <p class="picker-title">Claim your free WoCo domain</p>
        <p class="picker-sub">Get a free, permanent <code class="inline-code">.woco.eth</code> domain. No domain registrar needed.</p>
      </div>
    </div>

    <!-- Mode toggle: claim a fresh name vs reuse one you already own -->
    <div class="mode-toggle" role="tablist" aria-label="Which domain">
      <button type="button" class="mode-btn" class:mode-btn--active={claimMode === 'new'} role="tab" aria-selected={claimMode === 'new'} onclick={() => selectMode('new')}>
        Claim a new domain
      </button>
      <button type="button" class="mode-btn" class:mode-btn--active={claimMode === 'existing'} role="tab" aria-selected={claimMode === 'existing'} onclick={() => selectMode('existing')}>
        Use a domain I own
      </button>
    </div>

    {#if claimMode === 'existing'}
      <OwnedNamesList
        state={ownedState === 'idle' ? 'loading' : ownedState}
        names={offerNames}
        onselect={useExisting}
        onretry={() => { ownedState = 'idle'; loadOwned(); }}
        emptyText="You haven't claimed any .woco.eth domains yet. Switch to “Claim a new domain”."
      />
      {#if profileHidden && (ownedState === 'ready' || ownedState === 'empty')}
        <p class="reuse-hint">Your profile domain can't be used for a site or event.</p>
      {/if}
      {#if targetHash && onbeforeclaim}
        <p class="reuse-hint">Linking a domain you own points it at this site straight away, replacing wherever it points now.</p>
      {:else}
        <p class="reuse-hint">Linking a domain you own points it at this site on your next publish, replacing wherever it points now.</p>
      {/if}
    {:else}
    <!-- Label input row -->
    <div class="input-row">
      <div class="input-wrap" class:input-wrap--ok={checkPhase === 'ok'} class:input-wrap--bad={checkPhase === 'taken' || checkPhase === 'invalid'}>
        <input
          class="label-input"
          type="text"
          placeholder="yourname"
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
          bind:value={rawInput}
          oninput={onInput}
          disabled={claiming}
        />
        <span class="tld-suffix">.woco.eth</span>
        <span class="check-indicator" aria-live="polite">
          {#if checkPhase === 'checking'}
            <span class="spinner" aria-label="Checking…"></span>
          {:else if checkPhase === 'ok'}
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-label="Available" role="img">
              <circle cx="8" cy="8" r="7" fill="#22c55e" opacity="0.15"/>
              <path d="M5 8.2l2.2 2.2L11 6" stroke="#22c55e" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          {:else if checkPhase === 'taken'}
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-label="Taken" role="img">
              <circle cx="8" cy="8" r="7" fill="#ef4444" opacity="0.12"/>
              <path d="M5.5 5.5l5 5M10.5 5.5l-5 5" stroke="#ef4444" stroke-width="1.6" stroke-linecap="round"/>
            </svg>
          {:else if checkPhase === 'invalid'}
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-label="Invalid" role="img">
              <circle cx="8" cy="8" r="7" fill="#f59e0b" opacity="0.12"/>
              <path d="M8 5v4M8 10.5v.5" stroke="#f59e0b" stroke-width="1.6" stroke-linecap="round"/>
            </svg>
          {/if}
        </span>
      </div>
    </div>

    <!-- Availability message -->
    {#if checkPhase === 'ok' && previewEns}
      <p class="avail-msg avail-msg--ok">
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <path d="M2 6.2l2.8 2.8L10 4" stroke="#22c55e" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        Available — <code class="preview-code">{previewEns}</code>
      </p>
    {:else if checkPhase === 'owned'}
      <p class="avail-msg avail-msg--ok">
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <path d="M2 6.2l2.8 2.8L10 4" stroke="var(--accent)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        You own this domain. Use it again here.
      </p>
    {:else if checkPhase === 'taken'}
      <p class="avail-msg avail-msg--bad">
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <path d="M3 3l6 6M9 3L3 9" stroke="#ef4444" stroke-width="1.5" stroke-linecap="round"/>
        </svg>
        {checkMsg || 'Already taken. Try a different domain.'}
      </p>
    {:else if checkPhase === 'invalid'}
      <p class="avail-msg avail-msg--warn">
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <path d="M6 2v5M6 8.5v.5" stroke="#f59e0b" stroke-width="1.5" stroke-linecap="round"/>
        </svg>
        {checkMsg}
      </p>
    {:else if previewLabel && checkPhase === 'idle'}
      <p class="avail-msg avail-msg--dim">
        <code class="preview-code">{previewEns}</code>
      </p>
    {/if}


    <!-- Error -->
    {#if claimError}
      <p class="claim-error">{claimError}</p>
    {/if}

    <!-- Re-link button (owned name) -->
    {#if checkPhase === 'owned'}
      <button class="claim-btn" onclick={doRelink} disabled={claiming}>
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <path d="M5 7h4M7 5v4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
          <circle cx="7" cy="7" r="6" stroke="currentColor" stroke-width="1.2"/>
        </svg>
        Use {previewLabel}.woco.eth
      </button>
    {/if}

    <!-- Claim button -->
    {#if checkPhase === 'ok'}
      <button class="claim-btn" onclick={doClaim} disabled={claiming}>
        {#if claiming}
          <span class="btn-spinner" aria-hidden="true"></span>
          Claiming your domain…
        {:else}
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
            <path d="M7 1L9 5.5H13.5L9.5 8.5L11 13L7 10L3 13L4.5 8.5L0.5 5.5H5L7 1Z"
                  fill="currentColor" opacity="0.2" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>
          </svg>
          Claim {previewLabel}.woco.eth for free
        {/if}
      </button>
    {:else if checkPhase === 'idle' && !rawInput}
      <p class="cta-hint">Type the domain you want above. It's free and permanent.</p>
    {/if}

    <!-- What you get note -->
    {#if !claimed}
      <ul class="feature-list" aria-label="Benefits">
        <li>
          <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true"><path d="M1.5 5.5l3 3 5-5" stroke="var(--accent)" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
          Permanent, and it belongs to your account, not to WoCo
        </li>
        <li>
          <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true"><path d="M1.5 5.5l3 3 5-5" stroke="var(--accent)" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
          Auto-links to your site on every publish
        </li>
      </ul>
    {/if}
    {/if}
  </div>
{/if}

<style>
  /* ── Card shell ──────────────────────────────────────────────────────────── */
  .picker--locked {
    border-left-color: var(--border);
    background: var(--bg-elevated);
  }

  .lock-loading {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    padding: 0.25rem 0;
  }

  .lock-loading-text {
    font-size: 0.8125rem;
    color: var(--text-muted);
  }

  .lock-body {
    display: flex;
    flex-direction: column;
    gap: 0.875rem;
  }

  .lock-header {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
  }

  .lock-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 2rem;
    height: 2rem;
    flex-shrink: 0;
    color: var(--text-muted);
    background: color-mix(in srgb, currentColor 8%, var(--bg));
    border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
    border-radius: 50%;
    margin-top: 0.0625rem;
  }

  .lock-text {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
  }

  .lock-title {
    margin: 0;
    font-size: 0.9375rem;
    font-weight: 700;
    color: var(--text);
    letter-spacing: -0.02em;
  }

  .lock-sub {
    margin: 0;
    font-size: 0.8125rem;
    color: var(--text-muted);
    line-height: 1.5;
  }

  .setup-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0.5625rem 0.875rem;
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--text);
    background: transparent;
    border: 1.5px solid var(--border);
    border-radius: 5px;
    transition: border-color 120ms, color 120ms;
    cursor: pointer;
    align-self: flex-start;
  }

  .setup-btn:hover {
    border-color: var(--accent);
    color: var(--accent);
  }

  .feature-list--muted svg { color: var(--text-muted); opacity: 0.5; }
  .feature-list--muted li  { opacity: 0.65; }

  .picker {
    border: 1px solid var(--border);
    border-left: 3px solid var(--accent);
    border-radius: 6px;
    background: var(--bg-elevated);
    padding: 1.25rem 1.375rem;
    display: flex;
    flex-direction: column;
    gap: 0.875rem;
    margin-bottom: 2rem;
  }

  .picker--claimed {
    border-left-color: #22c55e;
    background: color-mix(in srgb, #22c55e 4%, var(--bg-elevated));
  }

  /* ── Header ────────────────────────────────────────────────────────────── */
  .picker-head {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
  }

  .ens-badge {
    display: flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.2rem 0.5rem 0.2rem 0.35rem;
    font-size: 0.6875rem;
    font-weight: 800;
    letter-spacing: 0.08em;
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 8%, transparent);
    border: 1px solid color-mix(in srgb, var(--accent) 22%, transparent);
    border-radius: 3px;
    white-space: nowrap;
    margin-top: 0.125rem;
  }

  .picker-head-text {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
  }

  .picker-title {
    margin: 0;
    font-size: 0.9375rem;
    font-weight: 700;
    color: var(--text);
    letter-spacing: -0.02em;
  }

  .picker-sub {
    margin: 0;
    font-size: 0.8125rem;
    color: var(--text-muted);
    line-height: 1.5;
  }

  .inline-code {
    font-family: monospace;
    font-size: 0.85em;
    color: var(--text);
    background: color-mix(in srgb, var(--accent) 7%, var(--bg));
    border: 1px solid color-mix(in srgb, var(--accent) 14%, transparent);
    border-radius: 3px;
    padding: 0.1em 0.3em;
  }

  /* ── Mode toggle ───────────────────────────────────────────────────────── */
  .mode-toggle {
    display: flex; gap: 0.25rem; padding: 0.25rem;
    background: var(--bg); border: 1px solid var(--border); border-radius: 7px;
  }
  .mode-btn {
    flex: 1; padding: 0.45rem 0.5rem; font-size: 0.8125rem; font-weight: 600;
    color: var(--text-muted); background: transparent; border: none; border-radius: 5px;
    cursor: pointer; transition: background 120ms, color 120ms;
  }
  .mode-btn:not(.mode-btn--active):hover { color: var(--text); }
  .mode-btn--active {
    color: var(--accent-ink); background: var(--accent);
  }

  .reuse-hint { margin: 0; font-size: 0.75rem; color: var(--text-muted); opacity: 0.75; line-height: 1.45; }

  /* ── Input row ─────────────────────────────────────────────────────────── */
  .input-row { display: flex; gap: 0.5rem; align-items: stretch; }

  .input-wrap {
    display: flex;
    align-items: center;
    flex: 1;
    background: var(--bg);
    border: 1.5px solid var(--border);
    border-radius: 5px;
    overflow: hidden;
    transition: border-color 140ms;
  }

  .input-wrap:focus-within { border-color: var(--accent); }
  .input-wrap--ok  { border-color: color-mix(in srgb, #22c55e 60%, var(--border)); }
  .input-wrap--bad { border-color: color-mix(in srgb, #ef4444 50%, var(--border)); }

  .label-input {
    flex: 1;
    padding: 0.6rem 0.375rem 0.6rem 0.75rem;
    font-size: 0.9375rem;
    font-family: monospace;
    font-weight: 600;
    color: var(--text);
    background: transparent;
    border: none;
    outline: none;
    min-width: 0;
    letter-spacing: 0.01em;
  }

  .label-input::placeholder {
    color: var(--text-muted);
    opacity: 0.5;
    font-weight: 400;
  }

  .tld-suffix {
    font-size: 0.8125rem;
    font-family: monospace;
    color: var(--text-muted);
    padding-right: 0.5rem;
    white-space: nowrap;
    flex-shrink: 0;
    opacity: 0.65;
  }

  .check-indicator {
    display: flex;
    align-items: center;
    padding: 0 0.625rem 0 0.25rem;
    width: 1.875rem;
    flex-shrink: 0;
  }

  /* ── Availability message ───────────────────────────────────────────────── */
  .avail-msg {
    margin: 0;
    display: flex;
    align-items: center;
    gap: 0.375rem;
    font-size: 0.8125rem;
    line-height: 1.4;
  }

  .avail-msg--ok   { color: #22c55e; }
  .avail-msg--bad  { color: #ef4444; }
  .avail-msg--warn { color: #f59e0b; }
  .avail-msg--dim  { color: var(--text-muted); }

  .preview-code {
    font-family: monospace;
    font-size: 0.85em;
    letter-spacing: 0.01em;
    color: inherit;
  }

  /* ── Spinner ────────────────────────────────────────────────────────────── */
  .spinner {
    display: inline-block;
    width: 13px;
    height: 13px;
    border: 1.5px solid color-mix(in srgb, var(--accent) 30%, var(--border));
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.55s linear infinite;
  }

  @keyframes spin { to { transform: rotate(360deg); } }

  /* ── Claim button ───────────────────────────────────────────────────────── */
  .claim-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    width: 100%;
    padding: 0.6875rem 1rem;
    font-size: 0.9375rem;
    font-weight: 700;
    letter-spacing: -0.01em;
    color: #0d0d0d;
    background: var(--accent);
    border-radius: 5px;
    transition: background 120ms, transform 100ms;
  }

  .claim-btn:hover:not(:disabled)  { background: #d4f54d; transform: translateY(-1px); }
  .claim-btn:active:not(:disabled) { transform: translateY(0); }
  .claim-btn:disabled { opacity: 0.6; cursor: not-allowed; }

  .btn-spinner {
    width: 0.875rem;
    height: 0.875rem;
    border: 1.5px solid rgba(0,0,0,0.2);
    border-top-color: #0d0d0d;
    border-radius: 50%;
    animation: spin 0.55s linear infinite;
  }

  /* ── Error / hints ──────────────────────────────────────────────────────── */
  .claim-error {
    margin: 0;
    font-size: 0.8125rem;
    color: #ef4444;
    padding: 0.5rem 0.75rem;
    background: color-mix(in srgb, #ef4444 8%, var(--bg));
    border: 1px solid color-mix(in srgb, #ef4444 22%, transparent);
    border-radius: 4px;
  }

  .cta-hint {
    margin: 0;
    font-size: 0.8125rem;
    color: var(--text-muted);
    text-align: center;
  }

  /* ── Feature list ───────────────────────────────────────────────────────── */
  .feature-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .feature-list li {
    display: flex;
    align-items: baseline;
    gap: 0.5rem;
    font-size: 0.8125rem;
    color: var(--text-muted);
    line-height: 1.4;
  }

  .feature-list svg { flex-shrink: 0; margin-top: 0.2rem; }

  /* ── Claimed state ──────────────────────────────────────────────────────── */
  .claimed-header {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }

  .claimed-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 2rem;
    height: 2rem;
    background: color-mix(in srgb, #22c55e 8%, var(--bg));
    border: 1px solid color-mix(in srgb, #22c55e 25%, transparent);
    border-radius: 50%;
    flex-shrink: 0;
  }

  .claimed-title {
    display: flex;
    align-items: baseline;
    gap: 0.4rem;
    flex-wrap: wrap;
  }

  .claimed-headline {
    font-size: 1rem;
    font-weight: 800;
    color: var(--text);
    font-family: monospace;
    letter-spacing: -0.01em;
  }

  .claimed-sub {
    font-size: 0.875rem;
    color: #22c55e;
    font-weight: 600;
  }

  .claimed-url-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .claimed-url {
    font-size: 0.8125rem;
    font-family: monospace;
    color: var(--text-muted);
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .action-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.3rem 0.625rem;
    font-size: 0.75rem;
    font-weight: 600;
    border-radius: 4px;
    transition: background 120ms;
    white-space: nowrap;
    text-decoration: none;
  }

  .action-btn--copy {
    background: transparent;
    border: 1px solid color-mix(in srgb, #22c55e 30%, var(--border));
    color: #22c55e;
  }
  .action-btn--copy:hover { background: color-mix(in srgb, #22c55e 10%, transparent); }

  /* Unlink is destructive-ish but recoverable (the name stays in the account),
     so it reads as a quiet secondary action rather than a red one. */
  .action-btn--unlink {
    background: transparent;
    border: 1px solid var(--border);
    color: var(--text-muted);
  }
  .action-btn--unlink:hover {
    border-color: color-mix(in srgb, #ef4444 40%, var(--border));
    color: #ef4444;
  }

  .claimed-note--muted { color: var(--text-muted); opacity: 0.85; }

  .action-btn--open {
    background: transparent;
    border: 1px solid color-mix(in srgb, var(--accent) 35%, var(--border));
    color: var(--accent);
  }
  .action-btn--open:hover { background: color-mix(in srgb, var(--accent) 10%, transparent); }

  /* Sits where Open ↗ would be, so the row keeps its shape while the name is
     still becoming openable. */
  .claimed-link-note {
    font-size: 0.75rem;
    color: var(--text-muted);
    line-height: 1.4;
    max-width: 22rem;
  }

  .claimed-note {
    margin: 0;
    display: flex;
    align-items: center;
    gap: 0.375rem;
    font-size: 0.8125rem;
    color: var(--text-muted);
    line-height: 1.4;
  }

  .profile-name-note { margin-top: 0.4375rem; }

  /* ── Profile single-name row ────────────────────────────────────────────── */
  .picker--profile-name {
    padding: 0.625rem 0.875rem;
  }

  .profile-name-row {
    display: flex;
    align-items: center;
    gap: 0.625rem;
  }

  .profile-name-text {
    display: flex;
    align-items: baseline;
    gap: 0.4rem;
    flex: 1;
    min-width: 0;
  }

  .profile-name-label {
    font-size: 0.75rem;
    color: var(--text-muted);
    flex-shrink: 0;
  }

  .action-btn--change {
    background: transparent;
    border: 1px solid var(--border);
    color: var(--text-muted);
    flex-shrink: 0;
  }
  .action-btn--change:hover {
    border-color: var(--text-muted);
    color: var(--text);
  }
</style>
