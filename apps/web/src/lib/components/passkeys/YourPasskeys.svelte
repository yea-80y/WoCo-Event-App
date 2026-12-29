<script lang="ts">
  import { auth } from "../../auth/auth-store.svelte.js";
  import { loginRequest } from "../../auth/login-request.svelte.js";
  import { unlocksWhen } from "../../attendee/gate/unlock-copy.js";
  import {
    CODE_DOOR_LINE,
    CODE_REMOVAL_LINE,
    CODE_WITHOUT_KEYS_LINE,
    doorsWithoutBoxKey,
    EMAIL_ADD_SENTENCE,
    EMAIL_AFTER_REMOVAL_LINE,
    EMAIL_CONFIRM_HINT,
    EMAIL_DOOR_LINE,
    EMAIL_OFF_CONFIRM_LINE,
    EMAIL_OFF_KEEPS_LINE,
    EMAIL_REMOVAL_LINE,
    TWO_CODES_LINE,
    UNREAD_DOOR_LINE,
    UNREAD_REMOVAL_LINE,
    type PasskeyRow,
  } from "../../auth/your-passkeys-data.js";
  import FinishLinkNotice from "./FinishLinkNotice.svelte";
  import type { PasskeyProviderId } from "@woco/shared";
  import RemovalSteps from "./RemovalSteps.svelte";
  import { CONFIRMING_ON_BASE_MESSAGE } from "../../keyring/removal-steps.js";
  import {
    LAST_CODE_MESSAGE,
    LAST_CODE_NOT_MINE_LINE,
    LAST_OPENER_SELF_MESSAGE,
    LAST_OPENER_WARNING,
    OPENERS_UNREAD_MESSAGE,
    OWED_BOX_BODY,
    OWED_BOX_TITLE,
    OWED_FINISH_ADD_FIRST,
    OWED_FINISH_ELSEWHERE,
    OWED_FINISH_NONE,
    OWN_REMOVAL_PAUSE_LINE,
    PASSKEY_ONLY_RECOVERY_NOTE,
  } from "../../auth/organiser-account.js";

  /**
   * "Your passkeys" (#746, every passkey a co-owner): the passkeys on the account,
   * all equal - each opens it and can do everything, adding and removing passkeys
   * included. Each row says where its passkey works when this device knows the
   * password manager, so a person can see a barrier coming (a Samsung Pass passkey
   * never reaches a laptop). Never asks for a passkey on page open. Rendered on
   * Account & security, with the backup and add-a-device sections below the list.
   */

  // Profile's "Add a device" (`#/account?add-device`), taken by the page: cleared here
  // when this screen's first read of your passkeys answers, and opens the scanner only
  // where the [Add a device] button is offered. Otherwise the page shows as it is.
  let { addDevice = $bindable(false) }: { addDevice?: boolean } = $props();

  let rows = $state<PasskeyRow[]>([]);
  let canAdd = $state(false);
  let coOwned = $state(false);
  let loading = $state(false);
  let loaded = $state(false);
  let loadError = $state<string | null>(null);
  let names = $state<{ name: (id: PasskeyProviderId | null) => string | null; worksOn: (id: PasskeyProviderId | null) => string | null } | null>(null);

  let linking = $state(false);
  let adding = $state<"closed" | "explain" | "confirming" | "creating" | "saving" | "linking" | "done">("closed");
  let addError = $state<string | null>(null);
  let addedName = $state<string | null>(null);

  let confirming = $state<string | null>(null);
  let removing = $state<string | null>(null);
  let removeError = $state<string | null>(null);
  // For the confirm (#186): passkeys a removal would leave without the new keys, and
  // whether this device holds a door pass the new keys would stop.
  let withoutKeys = $state<string[]>([]);
  let doorPassHere = $state(false);
  // Passkeys on the account a removal left without its keys: give them keys, or remove them.
  let needsKeys = $state<string[]>([]);
  let linkMode = $state<"link" | "keys">("link");
  // The add-a-device panel is reading, confirming or saving a code (owner test 12-07: Profile's "Add a device"
  // opens it, and while it only waited for a code every Remove was greyed out with no reason given).
  let linkWorking = $state(false);

  const loadLinkAnotherDevice = () => import("./LinkAnotherDevice.svelte");
  const loadRecoveryCodePanel = () => import("./RecoveryCodePanel.svelte");
  // Making a recovery code, or replacing one (two doors PR 3).
  let coding = $state<{ replace: string | null } | null>(null);
  let codeWorking = $state(false);
  // What the removal in the open confirm would leave (Guard G): "refused" - this sign-in is the last key that opens the
  // account's data; "last-opener" - another such key (a warning); "last-code" and "unread" - refused too (two doors
  // PR 3). Null while unread: the removal checks again itself.
  let verdict = $state<import("@woco/shared/keyring/doors").RemovalVerdict | null>(null);
  // A row the account knows as a passkey is never held back by its own claim to be a code (`_removalGuard`).
  const refusalFor = (r: PasskeyRow) =>
    verdict === "refused"
      ? LAST_OPENER_SELF_MESSAGE
      : verdict === "unread"
        ? OPENERS_UNREAD_MESSAGE
        : verdict === "last-code" && !r.known
          ? LAST_CODE_MESSAGE
          : null;
  // "Finish removing" pressed here (5b4b-3 PR 3 rule 3.3 i).
  let finishingOwed = $state(false);
  let owedError = $state<string | null>(null);
  // How long a removal will take, from how much it moves: read when its confirm opens.
  let estimate = $state<string | null>(null);

  // What this sign-in holds (owner rule (a)): a box key (a passkey), or - under Safe - an owner sign-in without one,
  // an email sign-in (5b4b-3 PR 2), which adds and removes passkeys but links no device and gives no keys.
  const boxKey = $derived(auth.holdsBoxSeed);
  const emailHere = $derived(!boxKey && auth.managesPasskeys);
  const manages = $derived(boxKey || emailHere);
  // The listed key the account was made from (under Safe its address is that key's; under the Kernel none matches).
  let creator = $state<string | null>(null);
  // The account's email sign-in as this passkey device sees it: the key that made it, listed, no ring entry, no record.
  const emailDoors = $derived(boxKey ? doorsWithoutBoxKey(rows, needsKeys, creator) : rows.filter((r) => r.signedInWith).map((r) => r.key));
  const isEmailDoor = (r: PasskeyRow) => emailDoors.includes(r.key);
  const codes = $derived(rows.filter((r) => r.kind === "code"));
  // A code cannot be given keys: its row says to replace it.
  const passkeysNeedingKeys = $derived(needsKeys.filter((k) => !emailDoors.includes(k) && rows.some((r) => r.key === k && r.kind === "passkey")));
  // Under Safe, while Base's safe head is awaited, the page may be left (Fable 12-07 design).
  const runningHint = $derived(auth.removalProgress?.step === "confirming" ? CONFIRMING_ON_BASE_MESSAGE : "Keep this page open.");
  const linkedOnly = $derived(!auth.isAccountOwner);
  const busy = $derived((linking && linkWorking) || (adding !== "closed" && adding !== "explain" && adding !== "done") || removing !== null || codeWorking);
  // The backup and add-a-device sections: no flow open, never on a device linked the old way.
  const sectionsShown = $derived(auth.isConnected && manages && loaded && !linkedOnly && !linking && adding === "closed" && coding === null);
  // Where the [Add a device] button is shown and can be pressed (its section, past `{#if !canAdd}`).
  const addDeviceOffered = $derived(sectionsShown && boxKey && canAdd && !busy);
  const current = $derived(rows.find((r) => r.signedInWith) ?? null);
  // Passkeys on the account's list: a device linked the old way is not a backup, nor is the email sign-in or a code.
  const fullPasskeys = $derived(rows.filter((r) => r.kind === "passkey" && !r.linkedBefore && !isEmailDoor(r)).length);

  function day(ms: number): string {
    return new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  }

  // "Your first passkey": the key that made the account, when it is known (Safe) - never another owner with no record;
  // otherwise only when exactly one passkey has no date - that one is it.
  const undated = $derived(rows.filter((r) => r.kind === "passkey" && r.addedAt === null && !r.linkedBefore && !isEmailDoor(r)).length);
  function title(r: PasskeyRow): string {
    if (isEmailDoor(r)) return "Email sign-in";
    if (r.kind === "code") return "Recovery code";
    if (r.kind === "unread") return "Passkey or recovery code";
    if (r.linkedBefore) return names?.name(r.provider) ?? "Linked device";
    const first = creator !== null ? r.key === creator : undated === 1;
    return names?.name(r.provider) ?? (r.addedAt === null && first ? "Your first passkey" : "Passkey");
  }

  async function load(): Promise<void> {
    if (!auth.parent || !auth.seedAddress) return;
    loading = true;
    loadError = null;
    try {
      const data = await import("../../auth/your-passkeys-data.js");
      names = { name: data.providerName, worksOn: data.providerWorksOn };
      const account = auth.parent.toLowerCase();
      const [res, { safeAccountAddress }] = await Promise.all([
        data.loadPasskeyRows(auth.parent, auth.seedAddress),
        import("@woco/shared/safe/account"),
      ]);
      creator = res.rows.find((r) => safeAccountAddress(r.key) === account)?.key ?? null;
      rows = res.rows;
      coOwned = res.coOwned;
      canAdd = res.canAdd;
      loaded = true;
      if (coOwned) void auth.passkeysWithoutKeys({ withRing: true }).then((k) => (needsKeys = k));
    } catch (e) {
      loadError = e instanceof Error ? e.message : "Couldn't read your passkeys - try again.";
    } finally {
      loading = false;
    }
  }

  // Once per visit, and only with a session already here: minting one is a passkey
  // prompt, and a page open is not the moment for one. NOT reactive on purpose - a
  // failed load must wait for the button, not retry against the server in a loop.
  let autoTried = false;
  $effect(() => {
    if (manages && auth.hasSession && !autoTried) {
      autoTried = true;
      void load();
    }
  });

  // Once: the flag waits for the first read to answer, then is spent either way.
  $effect(() => {
    if (!addDevice || loading || (!loaded && loadError === null)) return;
    addDevice = false;
    if (addDeviceOffered) { linkMode = "link"; linking = true; }
  });

  async function add(): Promise<void> {
    if (adding !== "explain") return;
    addError = null;
    // Busy from the tap: the first thing is a passkey sheet.
    adding = "creating";
    try {
      const { provider } = await auth.addPasskeyOnThisDevice((step) => (adding = step));
      const data = await import("../../auth/your-passkeys-data.js");
      addedName = data.providerName(provider);
      adding = "done";
      loaded = false;
      await load();
    } catch (e) {
      addError =
        e instanceof Error && (e.name === "PasskeyCeremonyCancelledError" || e.name === "NotAllowedError")
          ? "No passkey was added."
          : e instanceof Error
            ? e.message
            : "No passkey was added.";
      adding = "explain";
    }
  }

  function closeLink(): void {
    linking = false;
    linkWorking = false;
    linkMode = "link";
  }

  function openCode(replace: string | null): void {
    if (linking) closeLink();
    confirming = null;
    adding = "closed";
    coding = { replace };
  }

  function closeCode(): void {
    coding = null;
    codeWorking = false;
  }

  function openConfirm(key: string): void {
    // A panel only waiting for a code gives way: one passkey change at a time.
    if (linking) closeLink();
    closeCode();
    confirming = key;
    removeError = null;
    withoutKeys = [];
    verdict = null;
    void auth.removalVerdict([key]).then((v) => { if (confirming === key) verdict = v; });
    doorPassHere = hasDoorPass();
    const self = auth.seedAddress?.toLowerCase();
    if (key !== self) void auth.passkeysWithoutKeys().then((k) => { if (confirming === key) withoutKeys = k.filter((a) => a !== key); });
    estimate = null;
    const parent = auth.parent;
    // Only a removal that moves the keys takes time (an email sign-in's moves nothing).
    if (key !== self && parent && boxKey) {
      void import("../../keyring/removal-steps.js").then(async (m) => {
        const text = m.removalEstimate(await m.readRemovalWorkload(parent));
        if (confirming === key) estimate = text;
      });
    }
  }

  function hasDoorPass(): boolean {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k?.startsWith("woco:doorpass:")) continue;
        const exp = (JSON.parse(localStorage.getItem(k) ?? "null") as { exp?: number } | null)?.exp;
        if (typeof exp === "number" && exp * 1000 > Date.now()) return true;
      }
    } catch {
      /* a hint only */
    }
    return false;
  }

  const nameOf = (key: string) => {
    const r = rows.find((x) => x.key === key);
    return r ? title(r) : "Another of your passkeys";
  };

  // What a removal leaves without the new keys: a passkey is set up again, a code has no device to do that on.
  const leftOutLine = (key: string) =>
    codes.some((r) => r.key === key) ? "Your recovery code will need replacing afterwards." : `${nameOf(key)} needs setting up again on its own device afterwards.`;

  // `notMine`: the person says they never added this code.
  async function remove(r: PasskeyRow, notMine = false): Promise<void> {
    removing = r.key;
    removeError = null;
    try {
      // The email sign-in's row leaves through the same removal; only its words differ (5b4b-3 PR 3 rule 4.1).
      await (isEmailDoor(r) && boxKey ? auth.turnOffEmailSignIn(r.key) : auth.removePasskey(r.key, { evenLastCode: notMine || r.known }));
      confirming = null;
      if (adding === "done") adding = "closed";
      loaded = false;
      if (auth.isConnected) await load();
    } catch (e) {
      const cancelled = e instanceof Error && (e.name === "PasskeyCeremonyCancelledError" || e.name === "NotAllowedError");
      removeError = cancelled ? "Nothing was removed." : e instanceof Error ? e.message : "Couldn't remove it - try again.";
      // Off the account, still being confirmed (5b4b-1b): the list shows it gone, the words stay below it.
      if (e instanceof Error && e.name === "FlipUnconfirmedError") confirming = null;
      // Any outcome but a cancel may follow an op that was sent (a record left to remove, a step that failed): the list
      // is read again so it shows the account as it is, and the retry is offered from there (Fable PR 3 rule 9a).
      if (!cancelled) {
        loaded = false;
        if (auth.isConnected) await load();
      }
    } finally {
      removing = null;
    }
  }

  async function finishOwed(): Promise<void> {
    finishingOwed = true;
    owedError = null;
    try {
      await auth.finishRemoval();
      loaded = false;
      if (auth.isConnected) await load();
    } catch (e) {
      owedError =
        e instanceof Error && (e.name === "PasskeyCeremonyCancelledError" || e.name === "NotAllowedError")
          ? "Nothing changed."
          : e instanceof Error
            ? e.message
            : "Couldn't finish - try again.";
    } finally {
      finishingOwed = false;
    }
  }
</script>

<div class="passkeys">
<section class="block" aria-labelledby="passkeys-title">
  <header>
    <h2 id="passkeys-title">Your passkeys</h2>
    <p class="lede">{codes.length > 0 ? "Each passkey opens your account and can do everything." : "Each one opens your account and can do everything."}</p>
  </header>

  <!-- A removal this list did not start (Finish removing, or one resumed at the unlock): its steps here, not off-screen. -->
  {#if auth.removalProgress && removing === null}
    <div class="panel" role="status" aria-live="polite">
      <p class="panel-title">Securing your account</p>
      <RemovalSteps what={coding?.replace ? "recovery code" : "passkey"} />
      <p class="hint">{runningHint}</p>
    </div>
  {/if}

  {#if !auth.isConnected}
    <button class="btn btn--primary" onclick={() => loginRequest.request()}>Sign in</button>
  {:else if !manages}
    <p class="muted">This account signs in another way. Passkeys are for passkey accounts.</p>
  {:else}
    {#if linkedOnly}
      <p class="note">
        This device was linked before every passkey could do everything, so it can't add or remove passkeys. Remove it
        below, then add it again from one of your other passkeys to give it full access.
      </p>
    {/if}
    <FinishLinkNotice />

    <!--
      A passkey taken off whose keys did not move yet (5b4b-3 PR 3 rule 3.3 i; owner decision O1): it can still open the
      account's data, so organiser actions wait until a passkey with the keys finishes. Who can press it is said by what
      the account holds, never by how this person signed in. Not beside an unfinished removal's box: its button
      finishes that stored removal first, and that box names it (Fable PR 3a sign-off N2).
    -->
    {#if auth.doorsOwed.length > 0 && !auth.removalProgress && !auth.pendingRemoval}
      <div class="panel" role="alert">
        <p class="panel-title">{OWED_BOX_TITLE}</p>
        <p>{OWED_BOX_BODY}</p>
        {#if auth.owedFinish === "here"}
          <div class="pair">
            <button class="btn btn--primary" onclick={finishOwed} disabled={busy || finishingOwed}>
              {finishingOwed ? "Finishing…" : "Finish removing"}
            </button>
          </div>
          <p class="hint">Your device will ask you to confirm it's you.</p>
        {:else}
          <p class="hint">
            {auth.owedFinish === "add" ? OWED_FINISH_ADD_FIRST : auth.owedFinish === "none" ? OWED_FINISH_NONE : OWED_FINISH_ELSEWHERE}
          </p>
        {/if}
        {#if owedError}<p class="err" role="alert">{owedError}</p>{/if}
      </div>
    {/if}

    {#if !loaded}
      {#if loading}
        <p class="muted">Reading your passkeys…</p>
      {:else}
        {#if loadError}<p class="err" role="alert">{loadError}</p>{/if}
        <button class="btn btn--ghost" onclick={load}>Show your passkeys</button>
      {/if}
    {:else}
      <ul class="list">
        {#each rows as r (r.key)}
          {@const where = names?.worksOn(r.provider) ?? null}
          <li class="row" class:open={confirming === r.key}>
            <div class="line">
              <div class="who">
                <span class="name">{title(r)}</span>
                {#if where}<span class="where">{where}</span>{/if}
                {#if r.linkedBefore}
                  <span class="where">
                    {coOwned
                      ? "No longer opens your account - remove it. Add the device again to use it."
                      : "Linked the old way - it signs in, but can't change passkeys or names."}
                  </span>
                {/if}
                {#if r.removalUnfinished}
                  <span class="where">Removing it didn't finish - it's still on your account. Remove it to finish.</span>
                {/if}
                {#if isEmailDoor(r)}
                  <span class="where">{EMAIL_DOOR_LINE}</span>
                {:else if r.kind === "code"}
                  <span class="where">{boxKey && needsKeys.includes(r.key) ? CODE_WITHOUT_KEYS_LINE : CODE_DOOR_LINE}</span>
                {:else if r.kind === "unread"}
                  <span class="where">{UNREAD_DOOR_LINE}</span>
                {/if}
                <span class="meta">
                  {#if r.addedAt !== null}<span>Added {day(r.addedAt)}</span>{/if}
                  {#if r.signedInWith}<span class="tag">Signed in here</span>
                  {:else if r.onThisDevice}<span class="tag">On this device</span>{/if}
                </span>
              </div>
              <!-- The only recovery code is replaced, never just removed (two doors PR 3): from a passkey only, like the code itself. -->
              {#if r.kind === "code" && (codes.length === 1 || !boxKey)}
                {#if auth.canMakeRecoveryCode && canAdd && coding === null}
                  <button class="remove" onclick={() => openCode(r.key)} disabled={busy} aria-label="Replace your recovery code">Replace</button>
                {/if}
                {#if !linkedOnly && confirming !== r.key}
                  <button class="remove" onclick={() => openConfirm(r.key)} disabled={busy} aria-label="I didn't add this recovery code">Not yours?</button>
                {/if}
              <!-- Email sign-in is switched off by its own step (5b4b-3 PR 3 Q4), never by "Remove": from a passkey only. -->
              {:else if (linkedOnly ? r.signedInWith : rows.length > 1) && confirming !== r.key && !isEmailDoor(r)}
                <button
                  class="remove"
                  onclick={() => openConfirm(r.key)}
                  disabled={busy}
                  aria-label={`Remove ${title(r)}`}
                >Remove</button>
              {:else if isEmailDoor(r) && boxKey && !linkedOnly && confirming !== r.key}
                <button class="remove" onclick={() => openConfirm(r.key)} disabled={busy} aria-label="Turn off email sign-in">Turn off</button>
              {/if}
            </div>
            {#if passkeysNeedingKeys.includes(r.key) && !linkedOnly && confirming !== r.key}
              <div class="confirm">
                <p>{title(r)} needs your account's keys.</p>
                <div class="pair">
                  <button class="btn btn--ghost" onclick={() => { linkMode = "keys"; linking = true; }} disabled={busy}>Give it keys</button>
                  <button class="btn btn--ghost" onclick={() => openConfirm(r.key)} disabled={busy}>Remove it</button>
                </div>
              </div>
            {/if}
            {#if confirming === r.key}
              <div class="confirm">
                {#if refusalFor(r) && removing !== r.key}
                  <!-- Guard G: the last key that opens the data never removes itself (5b4b-3 PR 3); nor does the last code go. -->
                  <p>{refusalFor(r)}</p>
                  {#if verdict === "last-code"}<p>{LAST_CODE_NOT_MINE_LINE}</p>{/if}
                  <div class="pair">
                    {#if verdict === "last-code"}
                      <button class="btn btn--danger" onclick={() => remove(r, true)} disabled={busy}>I didn't add it - remove it</button>
                    {/if}
                    <button class="btn btn--ghost" onclick={() => (confirming = null)}>Keep it</button>
                  </div>
                {:else if r.signedInWith}
                  <p>Remove the passkey you're signed in with? It stops opening your account and you'll be signed out here.</p>
                  <!-- Checked (Safe, a passkey with another opener left): the pause this removal starts (owner decision O1). -->
                  {#if verdict === "ok"}<p class="hint">{OWN_REMOVAL_PAUSE_LINE}</p>{/if}
                  <div class="pair">
                    <button class="btn btn--danger" onclick={() => remove(r)} disabled={busy}>
                      {removing === r.key ? "Removing…" : "Remove"}
                    </button>
                    <button class="btn btn--ghost" onclick={() => (confirming = null)} disabled={removing !== null}>Keep it</button>
                  </div>
                {:else if removing === r.key && auth.removalProgress}
                  <div role="status" aria-live="polite" class="running">
                    <p class="confirm-title">{isEmailDoor(r) ? "Turning off email sign-in" : r.kind === "code" ? "Removing this recovery code" : "Removing this passkey"}</p>
                    <RemovalSteps what={r.kind === "code" ? "recovery code" : "passkey"} />
                    <p class="hint">{runningHint}</p>
                  </div>
                {:else if !boxKey}
                  <!-- An email sign-in takes it off the list only (5b4b-3 PR 2): no new keys, nothing moves. -->
                  <p class="confirm-title">{r.kind === "code" ? "Remove this recovery code?" : "Remove this passkey?"}</p>
                  <p>{EMAIL_REMOVAL_LINE}</p>
                  {#if r.kind === "unread"}<p class="hint">{UNREAD_REMOVAL_LINE}</p>{/if}
                  {#if verdict === "last-opener"}<p class="hint">{LAST_OPENER_WARNING}</p>{/if}
                  <div class="pair">
                    <button class="btn btn--danger" onclick={() => remove(r)} disabled={busy}>
                      {removing === r.key ? "Removing…" : "Remove passkey"}
                    </button>
                    <button class="btn btn--ghost" onclick={() => (confirming = null)} disabled={removing !== null}>Cancel</button>
                  </div>
                {:else if isEmailDoor(r)}
                  <!-- "Turn off email sign-in" (5b4b-3 PR 3 Q4): a removal that moves the keys, in its own words (rule 4.4). -->
                  <p class="confirm-title">Turn off email sign-in?</p>
                  <p>{EMAIL_OFF_CONFIRM_LINE} {estimate ?? "This can take a minute or two - keep this page open."}</p>
                  <p class="hint">{EMAIL_OFF_KEEPS_LINE}</p>
                  <p class="hint">{PASSKEY_ONLY_RECOVERY_NOTE}</p>
                  {#if doorPassHere}<p class="hint">Door scanners will need a new door pass afterwards.</p>{/if}
                  {#each withoutKeys.filter((k) => !emailDoors.includes(k)) as k (k)}
                    <p class="hint">{leftOutLine(k)}</p>
                  {/each}
                  {#if verdict === "last-opener"}<p class="hint">{LAST_OPENER_WARNING}</p>{/if}
                  <div class="pair">
                    <button class="btn btn--danger" onclick={() => remove(r)} disabled={busy}>
                      {removing === r.key ? "Turning off…" : "Turn off email sign-in"}
                    </button>
                    <button class="btn btn--ghost" onclick={() => (confirming = null)} disabled={removing !== null}>Cancel</button>
                  </div>
                {:else if r.kind === "code"}
                  <p class="confirm-title">Remove this recovery code?</p>
                  <p>{CODE_REMOVAL_LINE} {estimate ?? "This can take a minute or two - keep this page open."}</p>
                  {#if doorPassHere}<p class="hint">Door scanners will need a new door pass afterwards.</p>{/if}
                  {#each withoutKeys.filter((k) => !emailDoors.includes(k)) as k (k)}
                    <p class="hint">{leftOutLine(k)}</p>
                  {/each}
                  <div class="pair">
                    <button class="btn btn--danger" onclick={() => remove(r)} disabled={busy}>
                      {removing === r.key ? "Removing…" : "Remove code"}
                    </button>
                    <button class="btn btn--ghost" onclick={() => (confirming = null)} disabled={removing !== null}>Cancel</button>
                  </div>
                {:else}
                  <p class="confirm-title">Remove this passkey?</p>
                  <p>
                    It stops working right away. To keep your future orders safe, WoCo gives your account new keys and moves
                    your events, websites and profile over to them. {estimate ?? "This can take a minute or two - keep this page open."}
                  </p>
                  <p class="hint">Anything that passkey already downloaded stays on it.</p>
                  {#if r.kind === "unread"}<p class="hint">{UNREAD_REMOVAL_LINE}</p>{/if}
                  {#if doorPassHere}<p class="hint">Door scanners will need a new door pass afterwards.</p>{/if}
                  {#each withoutKeys.filter((k) => !emailDoors.includes(k)) as k (k)}
                    <p class="hint">{leftOutLine(k)}</p>
                  {/each}
                  {#if emailDoors.length > 0}<p class="hint">{EMAIL_AFTER_REMOVAL_LINE}</p>{/if}
                  {#if verdict === "last-opener"}<p class="hint">{LAST_OPENER_WARNING}</p>{/if}
                  <div class="pair">
                    <button class="btn btn--danger" onclick={() => remove(r)} disabled={busy}>
                      {removing === r.key ? "Removing…" : "Remove passkey"}
                    </button>
                    <button class="btn btn--ghost" onclick={() => (confirming = null)} disabled={removing !== null}>Cancel</button>
                  </div>
                {/if}
                {#if !(removing === r.key && auth.removalProgress)}
                  <p class="hint">{boxKey ? "Your device will ask you to confirm it's you." : EMAIL_CONFIRM_HINT}</p>
                {/if}
              </div>
            {/if}
          </li>
        {/each}
      </ul>
      {#if removeError}<p class="err" role="alert">{removeError}</p>{/if}
      {#if codes.length > 1 && boxKey}<p class="hint">{TWO_CODES_LINE}</p>{/if}

      {#if coding}
        {#await loadRecoveryCodePanel() then { default: RecoveryCodePanel }}
          <RecoveryCodePanel replace={coding.replace} bind:working={codeWorking} onchange={() => void load()} onclose={closeCode} />
        {:catch}
          <p class="err">Couldn't open this - check your connection and try again.</p>
        {/await}
      {:else if linking}
        {#await loadLinkAnotherDevice() then { default: LinkAnotherDevice }}
          <LinkAnotherDevice mode={linkMode} bind:working={linkWorking} onlinked={() => { loaded = false; void load(); }} onclose={closeLink} />
        {:catch}
          <p class="err">Couldn't open this - check your connection and try again.</p>
        {/await}
      {:else if adding === "done"}
        <div class="panel" role="status">
          <p class="panel-title">Added to {addedName ?? "the new password manager"}</p>
          {#if boxKey}
            <p>
              Both passkeys now open your account.
              {current ? `Moving away from ${title(current)}? Remove it now - or keep both.` : ""}
            </p>
          {:else}
            <p>Your passkey now opens your account. {EMAIL_ADD_SENTENCE}</p>
          {/if}
          <div class="pair">
            <button class="btn btn--primary" onclick={() => (adding = "closed")}>{boxKey ? "Keep both" : "Done"}</button>
            {#if current && boxKey}
              <button class="btn btn--ghost" onclick={() => { openConfirm(current.key); adding = "closed"; }} disabled={busy}>
                Remove {title(current)}
              </button>
            {/if}
          </div>
        </div>
      {:else if adding !== "closed"}
        <div class="panel">
          {#if boxKey}
            <p class="panel-title">Add a backup passkey</p>
            <p>
              First confirm it's you. Then pick another password manager to save the new passkey in - Google Password
              Manager, 1Password, Bitwarden or any other. Your current passkeys keep working.
            </p>
          {:else}
            <p class="panel-title">Add a passkey</p>
            <p>
              First confirm it's you with an email code. Then save the new passkey in your password manager - Google
              Password Manager, iCloud Keychain, 1Password or any other.
            </p>
            <p>{EMAIL_ADD_SENTENCE}</p>
          {/if}
          {#if addError}<p class="err" role="alert">{addError}</p>{/if}
          {#if adding === "explain"}
            <div class="pair">
              <button class="btn btn--primary" onclick={add}>Continue</button>
              <button class="btn btn--ghost" onclick={() => (adding = "closed")}>Not now</button>
            </div>
          {:else}
            <p class="muted">
              {adding === "confirming"
                ? (boxKey ? "Confirm it's you…" : "Confirm with your email code…")
                : adding === "creating" ? "Waiting for your password manager…" : adding === "saving" ? "Saving it to your account…" : "Adding it to your account…"}
            </p>
          {/if}
        </div>
      {/if}
    {/if}
  {/if}
</section>

{#if sectionsShown}
  <section class="block" aria-labelledby="backup-title">
    <h2 id="backup-title">{emailHere ? "Passkeys" : "Backup passkey"}</h2>
    <div class="backup" class:callout={fullPasskeys <= 1}>
      {#if emailHere}
        <p class="callout-title">{fullPasskeys === 0 ? "Add a passkey" : "Add another passkey"}</p>
        <p class="body">
          Sign in with your fingerprint, face or screen lock instead of an email code. The passkey is saved in your
          password manager.
        </p>
        <p class="body">{EMAIL_ADD_SENTENCE}</p>
      {:else if fullPasskeys <= 1}
        <p class="callout-title">Add a backup passkey</p>
        <p class="body">
          Save a second passkey in another password manager - like Google Password Manager or 1Password - so losing
          one never locks you out.
        </p>
      {:else}
        <p class="body">You have {fullPasskeys} passkeys. If you lose one, the others still open your account.</p>
      {/if}
      {#if !canAdd}
        <p class="muted">{unlocksWhen("Adding devices and password managers", true)}</p>
      {:else}
        <button
          class={fullPasskeys <= 1 ? "btn btn--primary" : "btn btn--ghost"}
          onclick={() => { adding = "explain"; addError = null; }}
          disabled={busy}
        >{emailHere ? (fullPasskeys === 0 ? "Add a passkey" : "Add another passkey") : fullPasskeys <= 1 ? "Add a backup passkey" : "Add another passkey"}</button>
        {#if boxKey}<p class="hint">Switching password manager? Add the new one, then remove the old one.</p>{/if}
      {/if}
    </div>
  </section>

  <!-- With one on the account, its row above says so and offers Replace. -->
  {#if auth.canMakeRecoveryCode && codes.length === 0}
  <section class="block" aria-labelledby="code-title">
    <h2 id="code-title">Recovery code</h2>
    <p class="body">
      If your passkeys ever stop working, a recovery code gets you back into your account. WoCo never sees it and keeps
      no copy.
    </p>
    {#if !canAdd}
      <p class="muted">{unlocksWhen("A recovery code")}</p>
    {:else}
      <div class="action">
        <button class="btn btn--ghost" onclick={() => openCode(null)} disabled={busy}>Make a recovery code</button>
      </div>
    {/if}
  </section>
  {/if}

  <!-- Linking another device hands it the account's keys: a sign-in with a box key only. -->
  {#if boxKey}
  <section class="block" aria-labelledby="devices-title">
    <h2 id="devices-title">Add a device</h2>
    <p class="body">
      Same password manager on both (for example Google Password Manager on your phone and in Chrome on your laptop)?
      Just sign in there - nothing to add.
    </p>
    {#if !canAdd}
      <p class="muted">Adding a device with a different password manager unlocks at the same time.</p>
    {:else}
      <p class="body">
        Otherwise: on the laptop, open woco.eth.limo, tap Sign in, then 'Add this device'. Then tap Add a device here
        and scan the code it shows.
      </p>
      <div class="action">
        <button class="btn btn--ghost" onclick={() => { linkMode = "link"; linking = true; }} disabled={busy}>Add a device</button>
      </div>
      <p class="warn">Only add your own devices - never someone else's, staff included. Each one has full control of your account.</p>
    {/if}
  </section>
  {/if}
{/if}
</div>

<style>
  /* Sections of Account & security: the same rhythm as the page around them. */
  .passkeys {
    display: grid;
    gap: 2rem;
  }
  .block {
    display: grid;
    gap: 1rem;
    padding-top: 1.5rem;
    border-top: 1px solid var(--border);
  }
  header {
    display: grid;
    gap: 0.4rem;
  }
  h2 {
    margin: 0;
    font-family: var(--font-display);
    font-size: 1.125rem;
    font-weight: 600;
    letter-spacing: -0.005em;
  }
  p {
    margin: 0;
  }
  .lede,
  .body {
    color: var(--text-secondary);
  }
  .running {
    display: grid;
    gap: 0.5rem;
  }
  .backup {
    display: grid;
    gap: 0.6rem;
    justify-items: start;
  }
  .callout {
    padding: 1rem;
    border: 1px solid color-mix(in srgb, var(--accent) 35%, var(--border));
    border-radius: var(--radius-md);
    background: color-mix(in srgb, var(--accent) 4%, var(--bg-surface));
  }
  .backup .callout-title {
    color: var(--text);
    font-weight: 600;
  }
  .muted,
  .hint {
    color: var(--text-muted);
    font-size: 0.875rem;
  }
  .note {
    padding: 0.75rem 1rem;
    border: 1px solid var(--border-hover);
    border-radius: var(--radius-md);
    background: var(--bg-surface);
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 0.5rem;
  }
  .row {
    display: grid;
    gap: 0.75rem;
    padding: 0.9rem 1rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--bg-surface);
  }
  .row.open {
    border-color: var(--border-hover);
  }
  .line {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.75rem;
  }
  .who {
    display: grid;
    gap: 0.2rem;
    min-width: 0;
  }
  .name {
    color: var(--text);
    font-weight: 500;
  }
  .where {
    color: var(--text-secondary);
    font-size: 0.925rem;
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    color: var(--text-muted);
    font-size: 0.85rem;
  }
  .tag {
    padding: 0.05rem 0.45rem;
    border-radius: var(--radius-sm);
    background: var(--accent-subtle);
    color: var(--accent-text);
    font-size: 0.8rem;
  }
  .remove {
    flex: none;
    min-height: 2.75rem;
    padding: 0 0.25rem;
    border: 0;
    background: none;
    color: var(--accent-text);
    font: inherit;
    font-size: 0.925rem;
    cursor: pointer;
  }
  .remove:disabled {
    color: var(--text-muted);
    cursor: default;
  }
  .confirm,
  .panel {
    display: grid;
    gap: 0.6rem;
  }
  .confirm p:first-child,
  .panel p {
    color: var(--text-secondary);
  }
  .confirm p.confirm-title {
    font-weight: 600;
    color: var(--text);
  }
  .panel {
    padding: 1rem;
    border: 1px solid var(--border-hover);
    border-radius: var(--radius-md);
  }
  .panel .panel-title {
    color: var(--text);
    font-weight: 500;
  }
  .pair {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .action {
    display: grid;
    gap: 0.35rem;
    justify-items: start;
  }
  .warn {
    color: var(--text-muted);
    font-size: 0.875rem;
    padding-top: 0.25rem;
    border-top: 1px solid var(--border);
  }
  .err {
    color: var(--error);
  }
  .btn--danger {
    background: var(--error);
    color: var(--accent-ink);
    border: 1px solid var(--error);
  }
</style>
