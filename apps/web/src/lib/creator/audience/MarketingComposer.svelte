<script module lang="ts">
  /** On their way out now: a composer opened again while a long list uploads must not send the same one. */
  const goingOut = new Set<string>();
</script>

<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import type { MarketingContact, EventDirectoryEntry } from "@woco/shared";
  import { MAILABLE_EMAIL_RE, planSchedule, rungLimits } from "@woco/shared";
  import { sendMarketingTest } from "../../api/marketing.js";
  import { MarketingSenderUnavailable } from "../../api/errors.js";
  import {
    startBroadcast,
    pollBroadcast,
    getPacing,
    listBroadcastJobs,
    isBroadcastFinished,
    type BroadcastJobStatus,
    type PacingInfo,
  } from "../../api/broadcasts.js";
  import BroadcastProgress from "./BroadcastProgress.svelte";
  import type { PreparedEmail } from "@woco/shared/marketing/email-link";
  import AiLinkBox from "../AiLinkBox.svelte";
  import EmailDraftList from "./EmailDraftList.svelte";
  import { addressesIn, beforeSending, dayOf, ownEventNamed } from "./email-checks.js";
  import { blankEmail, dropEmail, emailSent, emailToOpen, isWritten, keyFor, listEmails, markEmailSent, readEmail, saveEmail, type EmailDraft } from "./email-drafts.js";
  import { getEventsByCreatorResult } from "../../api/events.js";
  import { eventNameUrl, liveEventNameDeps } from "../../sub-ens/event-name-link.js";
  import { auth } from "../../auth/auth-store.svelte.js";
  import { firstImageUrl } from "../../components/site/image-fallback.js";
  import { WOCO_GATEWAY_URL } from "../../swarm/gateways.js";
  import {
    buildEventAnnouncementHtml,
    buildPlainMessageHtml,
    publicEventUrl,
  } from "./event-announcement.js";

  interface Props {
    contacts: MarketingContact[];
    suppressedEmails: Set<string>;
    /** Contacts already reached through WoCo — they skip paced sending (#619). */
    provenEmails?: Set<string>;
    /** Buyers who left "Don't email me" unticked at checkout - the soft opt-in.
     *  It covers the organiser's own similar events only. */
    softOptInEmails?: Set<string>;
    /** Preselects the event picker once events load — the post-publish
     *  "Announce to your audience" deep-link (?announce=eventId). */
    initialEventId?: string;
    /** An email written in a link: opened filled in, sent only by the organiser. */
    prepared?: PreparedEmail | null;
  }

  let { contacts, suppressedEmails, provenEmails = new Set(), softOptInEmails = new Set(), initialEventId, prepared = null }: Props = $props();

  // The screen makes a new composer for another account or another link, so these hold for its whole life.
  const owner = untrack(() => auth.parent ?? "");
  const first = untrack(() => emailToOpen(owner, prepared, initialEventId));
  let draftId = $state(first.id);
  let fromName = $state(first.from);
  let subject = $state(first.subject);
  let body = $state(first.body);
  let byLink = $state(first.link);
  let wanted = $state(first.wanted);
  let unread = $state(first.unread);
  /** This link's email went out already: said before it can go out again. */
  let sentBefore = $state(first.link ? emailSent(owner, first.id) : null);
  /** Another tab sent or deleted the one open here. */
  let takenElsewhere = $state(false);
  const closed = $derived(!!sentBefore || takenElsewhere);
  let sending = $state(false);
  let showPreview = $state(first.link);
  let job = $state<BroadcastJobStatus | null>(null);
  /** Contacts handed over so far, while a large list uploads. */
  let uploaded = $state(0);
  let error = $state<string | null>(null);

  /** Attaching an event is what turns a message into an on-sale announcement —
   *  the shape almost every broadcast takes. Optional: a plain note still works. */
  let events = $state<EventDirectoryEntry[]>([]);
  let selectedEventId = $state(first.eventId);
  let eventsLoaded = $state(false);
  /** "failed" is not "has none": the email must not quietly lose its event. */
  let eventsRead = $state<"no" | "yes" | "failed">("no");

  const selectedEvent = $derived(events.find((e) => e.eventId === selectedEventId) ?? null);

  /** The event's WoCo name once verified against its page feed; the app link until then. */
  let eventLink = $state<{ eventId: string; url: string } | null>(null);
  const nameDeps = liveEventNameDeps();
  const nameByEvent = new Map<string, Promise<string | null>>();
  $effect(() => {
    const ev = selectedEvent;
    if (!ev) return;
    let pending = nameByEvent.get(ev.eventId);
    if (!pending) nameByEvent.set(ev.eventId, (pending = eventNameUrl(ev, nameDeps).catch(() => null)));
    void pending.then((url) => {
      if (url && selectedEvent?.eventId === ev.eventId) eventLink = { eventId: ev.eventId, url };
    });
  });

  $effect(() => {
    if (!owner || eventsLoaded) return;
    eventsLoaded = true;
    void getEventsByCreatorResult(owner, { timeoutMs: 20_000 })
      .then((res) => {
        if (!res.ok) throw new Error(res.error);
        // Newest first — an on-sale announcement is nearly always the latest.
        events = [...(res.data ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        eventsRead = "yes";
        attachEvent();
      })
      .catch(() => {
        // Non-fatal: the composer still sends a plain message without a picker.
        events = [];
        eventsRead = "failed";
      });
  });

  /** Of a kept or linked email: its event if it is still one of theirs, else the one the link names. */
  function attachEvent(): void {
    if (eventsRead !== "yes") return;
    if (selectedEventId && !events.some((e) => e.eventId === selectedEventId)) selectedEventId = "";
    if (!selectedEventId && wanted) selectedEventId = ownEventNamed(events, wanted)?.eventId ?? "";
  }

  // ── Kept until sent ───────────────────────────────────────────────────────
  const draft = $derived<EmailDraft>({
    v: 1, id: draftId, updatedAt: 0, from: fromName, subject, body, eventId: selectedEventId, link: byLink, wanted, unread,
  });
  let draftUnsaved = $state(false);
  let draftsVersion = $state(0);
  const others = $derived.by(() => {
    void draftsVersion;
    return listEmails(owner).filter((d) => d.id !== draftId && isWritten(d));
  });
  $effect(() => {
    const now = draft;
    if (!owner || closed) return;
    if (!isWritten(now)) return dropEmail(owner, now.id);
    const kept = readEmail(owner, now.id);
    if (kept && JSON.stringify({ ...kept, updatedAt: 0 }) === JSON.stringify(now)) return;
    draftUnsaved = !saveEmail(owner, { ...now, updatedAt: Date.now() });
  });

  function show(d: EmailDraft): void {
    draftId = d.id;
    fromName = d.from;
    subject = d.subject;
    body = d.body;
    selectedEventId = d.eventId;
    byLink = d.link;
    wanted = d.wanted;
    unread = d.unread;
    sentBefore = d.link ? emailSent(owner, d.id) : null;
    takenElsewhere = false;
    showPreview = d.link;
    agreedTo = "";
    clearFeedback();
    testNote = null;
    attachEvent();
  }

  /** What they picked, as it is kept now: the list may be older than another tab's words. */
  function choose(d: EmailDraft | null): void {
    draftsVersion++;
    if (!d) return;
    show(d);
    // The button they pressed is gone.
    void tick().then(() => section?.focus({ preventScroll: true }));
  }

  /** Storage is what every tab can see, so it says whether this one may still go. */
  function stillToSend(): boolean {
    sentBefore = byLink ? emailSent(owner, draftId) : null;
    takenElsewhere = !sentBefore && !draftUnsaved && !readEmail(owner, draftId);
    return !sentBefore && !takenElsewhere;
  }
  function onOtherTab(e: StorageEvent): void {
    draftsVersion++;
    if (e.key === keyFor(owner, draftId) && e.newValue === null && isWritten(draft)) stillToSend();
  }

  /** Taken off the screen while Send was waiting: what is on screen now is another composer. */
  let gone = false;
  onDestroy(() => { gone = true; });

  let section = $state<HTMLElement>();
  // The contacts stand above it, and on a phone fill the screen.
  onMount(() => { if (prepared || initialEventId) section?.scrollIntoView({ block: "start" }); });

  // ── Before it goes to everyone ────────────────────────────────────────────
  /** What went out lately, from the server: another device may have sent it. */
  let sentLately = $state<{ subject: string; at: string }[]>([]);
  const warnings = $derived([
    ...beforeSending({ from: fromName, subject, body, event: selectedEvent, wanted: eventsRead === "yes" ? wanted : "", sentLately }),
    ...(eventsRead !== "yes" && (selectedEventId || wanted) ? [eventsRead === "failed"
      ? "Your events could not be loaded, so the event is not in this email. Reload the page to add it."
      : "Your events are still loading, so the event is not in this email yet."] : []),
  ]);
  const addresses = $derived(addressesIn(`${fromName}\n${subject}\n${body}`));
  /** The very addresses the organiser said are right: any change asks again. */
  let agreedTo = $state("");
  const agreed = $derived(!byLink || addresses.length === 0 || agreedTo === addresses.join(" "));
  /** Why Send is off, where they are looking. */
  const notYet = $derived.by(() => {
    if (!isWritten(draft) || recipients.length === 0) return "";
    const add = [!fromName.trim() && "who it is from", !subject.trim() && "a subject", !body.trim() && "a message"].filter(Boolean);
    if (add.length > 0) return `To send it, add ${add.join(" and ")}.`;
    return agreed ? "" : "To send it, check where it sends people and tick the box.";
  });

  /** Read again at the press: another device may have sent it, or the answer to an earlier press was lost. */
  async function readSentLately(): Promise<BroadcastJobStatus[]> {
    try {
      const list = await listBroadcastJobs();
      const out = list.filter((j) => j.kind === "marketing" && j.startedAt && (j.sent > 0 || !isBroadcastFinished(j)));
      if (out.length > 0) sentLately = out.map((j) => ({ subject: j.subject, at: j.createdAt }));
      return list;
    } catch {
      return [];
    }
  }

  /** The email as it goes out: only once the event's own name has been looked for. */
  async function htmlToSend(): Promise<string> {
    const ev = selectedEvent;
    const url = ev ? await nameByEvent.get(ev.eventId) : null;
    if (ev && url) eventLink = { eventId: ev.eventId, url };
    return buildHtml();
  }

  function buildHtml(): string {
    const brand = fromName.trim() || "Your brand";
    const text = body.trim();
    const ev = selectedEvent;
    if (!ev) return buildPlainMessageHtml(brand, text);
    return buildEventAnnouncementHtml({
      brand,
      message: text,
      event: {
        title: ev.title,
        tagline: ev.tagline,
        startDate: ev.startDate,
        location: ev.location,
        imageUrl: firstImageUrl(ev.imageHash, WOCO_GATEWAY_URL),
      },
      eventUrl: eventLink?.eventId === ev.eventId ? eventLink.url : publicEventUrl(ev.eventId),
    });
  }

  /**
   * Contacts the send path will not accept. The chunk endpoint rejects a WHOLE
   * chunk on one malformed address, so without this filter a single such row
   * would block every broadcast — the freeze that #136 removed from the list
   * write, relocated to the send.
   *
   * They are excluded here rather than dropped at import, because the server
   * deliberately keeps them in its hash index: that index is what subject-access
   * and erasure read, and it has to keep mirroring the list the organiser can
   * see. Unmailable is a property of an address, not grounds for losing the
   * record of a person.
   *
   * Reachable via the attendee import: a claim address only has to contain "@"
   * to be stored, so a buyer who ticked the opt-in with a typo'd address arrives
   * here consented and unmailable.
   */
  const unmailable = $derived(
    contacts
      // Suppressed FIRST, so the reach line's two exclusion counts never
      // describe the same person twice and sum past the audience size.
      // Unsubscribed is the fact that matters more: it is a decision someone
      // made, where undeliverable is just a broken string.
      .filter((c) => !suppressedEmails.has(c.email))
      .filter((c) => !MAILABLE_EMAIL_RE.test(c.email.trim().toLowerCase())),
  );

  const recipients = $derived(
    contacts
      .filter((c) => !suppressedEmails.has(c.email))
      .filter((c) => MAILABLE_EMAIL_RE.test(c.email.trim().toLowerCase()))
      .map((c) => ({
        email: c.email,
        name: [c.firstName, c.lastName].filter(Boolean).join(" ") || undefined,
      })),
  );

  /**
   * Paced sending (#619). Contacts the organiser has never reached through
   * WoCo go out in hourly batches with a bounce check between each, held and
   * released by the server — so the organiser is told how long it will take
   * and that the page can be closed, before they press Send.
   */
  let pacing = $state<PacingInfo | null>(null);
  const provenCount = $derived(
    recipients.filter((r) => provenEmails.has(r.email.trim().toLowerCase())).length,
  );
  const newCount = $derived(recipients.length - provenCount);
  /** Recipients on the soft opt-in: the organiser warranted (Organiser Terms §5)
   *  that they email them only about their own similar events, so say so here. */
  const softOptInCount = $derived(
    recipients.filter((r) => softOptInEmails.has(r.email.trim().toLowerCase())).length,
  );

  const HOUR = 60 * 60_000;
  const paceLine = $derived.by(() => {
    if (newCount === 0) return null;
    const now = Date.now();
    const pos = pacing?.position
      ? { ...pacing.position, at: now }
      : { earlierSendingDays: 0, admittedToday: 0, nextAllowedAt: null, at: now };
    const plan = planSchedule(pos, newCount);
    const batch = (pacing?.batchSize || rungLimits(pacing?.rung ?? 1).batchMax).toLocaleString();
    const n = newCount.toLocaleString();
    const noun = newCount === 1 ? "new contact" : "new contacts";
    if (plan.batches <= 1 && plan.endsAt <= now) return `Your ${n} ${noun} go${newCount === 1 ? "es" : ""} out now.`;
    const span = plan.endsAt - now + HOUR;
    const over =
      span < 24 * HOUR
        ? `about ${Math.max(1, Math.round(span / HOUR))} hour${Math.round(span / HOUR) === 1 ? "" : "s"}`
        : `about ${Math.ceil(span / (24 * HOUR))} days`;
    return `Your ${n} ${noun} go out over ${over}, ${batch} at a time, with a bounce check between each. You can close this page.`;
  });

  /** Remembered so "Done" on a finished send does not bring it back on the next visit. */
  const DISMISSED_KEY = "woco:dismissed-broadcast";
  function dismissed(): string | null {
    try { return localStorage.getItem(DISMISSED_KEY); } catch { return null; }
  }
  function dismiss(id: string): void {
    try { localStorage.setItem(DISMISSED_KEY, id); } catch { /* per-viewer convenience only */ }
  }

  let restored = false;
  $effect(() => {
    if (restored) return;
    restored = true;
    void getPacing().then((p) => { pacing = p; }).catch(() => { /* the estimate falls back to rung 1 */ });
    // The send outlives the page, so the page must be able to find it again:
    // a paced send runs for hours, and a died one needs its resume button.
    void readSentLately()
      .then((list) => {
        if (job) return;
        const latest = list.find((j) => j.kind === "marketing");
        if (!latest || latest.jobId === dismissed()) return;
        const missed = latest.accepted - latest.sent - latest.suppressed;
        if (isBroadcastFinished(latest) && !(latest.resumable && missed > 0)) return;
        job = latest;
        if (!isBroadcastFinished(latest)) {
          void pollBroadcast(latest.jobId, (update) => { job = update; }).catch(() => {});
        }
      })
      .catch(() => { /* no history is the same as none to show */ });
  });

  /**
   * Why the broadcast button is off, said BEFORE it is clicked. An audience of
   * zero is the ordinary first-run state, not an error — and the test send,
   * which is exactly the thing to do at that point, works regardless (#135).
   */
  const blockedReason = $derived.by(() => {
    if (recipients.length > 0) return null;
    if (contacts.length === 0) {
      return "You haven't added anyone yet, so there is no broadcast to send. Send a test to your own inbox to see what your email looks like first.";
    }
    return "Everyone in your audience has either unsubscribed or has an address we can't deliver to. A test send still works.";
  });

  /** Remembered across visits — the organiser tests into the same inbox every time. */
  const TEST_EMAIL_KEY = "woco:test-send-email";
  let testEmail = $state(localStorage.getItem(TEST_EMAIL_KEY) ?? "");
  let testSending = $state(false);
  let testNote = $state<string | null>(null);

  /**
   * The one failure that is not a validation error and not a retry: WoCo has no
   * marketing sending address, so the send was refused (#96). Held separately
   * from `error` because it needs the opposite tone — nothing is wrong with
   * what they wrote, and the draft they are staring at is intact.
   */
  let held = $state<string | null>(null);

  /** Names the action that was refused — a test send is not a broadcast. */
  let heldTitle = $state("");

  /** The subject at the moment of refusal, quoted back so "safe" is provable. */
  let heldSubject = $state("");

  function clearFeedback(): void {
    error = null;
    held = null;
  }

  /**
   * Routes a thrown failure to the right surface.
   *
   * `quoteDraft` is false on a resume: that send is the OLD message, which the
   * server holds and the composer does not. Quoting whatever is in the box
   * would put a fresh draft's subject under a refusal that was about a
   * different message — each sentence true, the juxtaposition misleading.
   */
  function surface(err: unknown, fallback: string, title: string, quoteDraft = true): void {
    if (err instanceof MarketingSenderUnavailable) {
      heldTitle = title;
      heldSubject = quoteDraft ? subject.trim() : "";
      held = err.message;
      return;
    }
    error = err instanceof Error ? err.message : fallback;
  }

  async function handleSendTest(): Promise<void> {
    clearFeedback();
    testNote = null;
    if (!fromName.trim() || !subject.trim() || !body.trim()) {
      error = "Fill in from, subject and message before sending a test.";
      return;
    }
    const to = testEmail.trim();
    if (!to) { error = "Enter the address to send the test to."; return; }

    testSending = true;
    try {
      await auth.ensureOrganiserUnlock();
      const res = await sendMarketingTest(fromName.trim(), subject.trim(), await htmlToSend(), to);
      localStorage.setItem(TEST_EMAIL_KEY, to);
      if (res.sent > 0) {
        testNote = `Test sent to ${to} — check that inbox before broadcasting.`;
      } else if (res.suppressed > 0) {
        testNote = `${to} has unsubscribed from your emails, so nothing was sent. Test with a different address.`;
      } else {
        error = res.errors?.[0] ?? "Test send failed.";
      }
    } catch (err) {
      surface(err, "Test send failed.", "Can't send the test yet");
    } finally {
      testSending = false;
    }
  }

  async function handleSend(resumeOf?: string): Promise<void> {
    // The send button is disabled while `sending`, but the resume button in
    // BroadcastProgress is a different control — and the blocking `confirm()`
    // below lets a second click through at the first await, which would create
    // two resume jobs and mail the remainder twice.
    if (sending) return;
    clearFeedback();
    // A resume re-sends the message the server already holds, so there is
    // nothing to validate here — the compose box was cleared when the first
    // job queued, which is exactly why the content cannot come from it.
    if (!resumeOf) {
      if (!fromName.trim()) { error = "Add the name this email is from (your brand)."; return; }
      if (!subject.trim()) { error = "Subject is required."; return; }
      if (!body.trim()) { error = "Message body is required."; return; }
    }
    if (recipients.length === 0) { error = "No reachable contacts to send to."; return; }
    const pressed = draftId;
    const going = JSON.stringify(draft);
    if (!resumeOf) {
      if (!agreed) { error = "Check the addresses in this email first."; return; }
      if (eventsRead === "no" && (selectedEventId || wanted)) { error = "Your events are still loading. Press Send again in a moment."; return; }
      if (goingOut.has(keyFor(owner, pressed))) { error = "This email is already on its way out."; return; }
      if (!stillToSend()) return;
    }
    try {
      await auth.ensureOrganiserUnlock();
    } catch (e) {
      error = e instanceof Error ? e.message : "Couldn't confirm it's you.";
      return;
    }
    if (gone) return;
    const lately = resumeOf ? null : Promise.race([readSentLately(), new Promise((r) => setTimeout(r, 5_000))]);
    const htmlBody = resumeOf ? "" : await htmlToSend();
    await lately;
    // A second press waited here too, and what was checked above is what goes out.
    if (gone || sending || draftId !== pressed) return;
    if (!resumeOf && JSON.stringify(draft) !== going) {
      error = "The email changed just now. Check it, then press Send again.";
      return;
    }

    const many = `${recipients.length.toLocaleString()} contact${recipients.length === 1 ? "" : "s"}`;
    // The number first: the subject may be somebody else's words.
    const question = resumeOf
      ? `Send again to the contacts who missed it, of ${many}?`
      : [`Send this email to ${many}?`, `Subject: ${subject.trim()}`, warnings.join("\n")].filter(Boolean).join("\n\n");
    if (!confirm(question)) return;
    // Another tab may have sent it while the question stood.
    if (!resumeOf && !stillToSend()) return;

    sending = true;
    if (!resumeOf) goingOut.add(keyFor(owner, pressed));
    uploaded = 0;
    job = null;
    try {
      // Resolves once the job is QUEUED. Everything after this point happens on
      // the server, which is the whole point — the organiser can walk away.
      job = await startBroadcast({
        kind: "marketing",
        recipients,
        onUpload: (n) => { uploaded = n; },
        ...(resumeOf
          ? { resumeOf }
          : { fromName: fromName.trim(), subject: subject.trim(), htmlBody }),
      });
      // Clear the draft as soon as it is safely queued: leaving it in the box
      // invites a second send of the same message. A resume sends the one the server
      // holds, so what is in the box is another email and stays.
      if (!resumeOf) {
        sentLately = [{ subject, at: new Date().toISOString() }, ...sentLately];
        if (byLink) markEmailSent(owner, pressed, { at: Date.now(), count: recipients.length });
        dropEmail(owner, pressed);
        show({ ...blankEmail(crypto.randomUUID()), from: fromName });
      }
      void pollBroadcast(job.jobId, (update) => { job = update; }).catch(() => {
        // A dropped poll says nothing about the send. Leave the last known
        // state on screen rather than claiming a failure that did not happen.
      });
    } catch (err) {
      surface(err, "Send failed.", "Can't send yet", !resumeOf);
      // It may have gone out all the same, with only the answer lost: then the warnings say so.
      void readSentLately();
    } finally {
      sending = false;
      goingOut.delete(keyFor(owner, pressed));
    }
  }
</script>

<svelte:window onstorage={onOtherTab} />

<section class="composer" aria-label="Compose broadcast" tabindex="-1" bind:this={section}>
  {#if pacing?.notice}
    <p class="pace-notice" class:stopped={pacing.state === "stopped"} role="status">{pacing.notice}</p>
  {/if}

  <div class="reach">
    Reaches <strong>{recipients.length.toLocaleString()}</strong> contact{recipients.length === 1 ? "" : "s"}
    {#if suppressedEmails.size > 0}
      <span class="reach-sup">· {suppressedEmails.size.toLocaleString()} unsubscribed are excluded automatically</span>
    {/if}
    {#if unmailable.length > 0}
      <span class="reach-sup">
        · {unmailable.length.toLocaleString()}
        {unmailable.length === 1 ? "address can't" : "addresses can't"} be delivered to and
        {unmailable.length === 1 ? "is" : "are"} excluded
      </span>
    {/if}
  </div>

  {#if recipients.length > 0 && newCount > 0}
    <p class="pace">
      {#if provenCount > 0}
        {provenCount.toLocaleString()} {provenCount === 1 ? "person" : "people"} you've emailed before get it now.
      {/if}
      {paceLine}
    </p>
  {/if}

  {#if softOptInCount > 0}
    <p class="pace own-events-only">
      <strong>Only about your own events:</strong>
      {softOptInCount.toLocaleString()} {softOptInCount === 1 ? "person" : "people"} here bought a ticket and didn't opt
      out, rather than opting in - email them about your own similar events and nothing else.
    </p>
  {/if}

  {#if blockedReason}
    <p class="blocked">{blockedReason}</p>
  {/if}

  <!-- Not while one is going out: what is in the box is what gets marked as sent. -->
  {#if others.length > 0 && !sending}
    <EmailDraftList drafts={others} onopen={(d) => choose(readEmail(owner, d.id))} ondelete={(d) => { dropEmail(owner, d.id); draftsVersion++; }} />
  {/if}

  {#if closed}
    <div class="sent-before" role="status">
      {#if sentBefore}
        <p><strong>You have already pressed Send on this email.</strong> That was on {dayOf(sentBefore.at)}, for {sentBefore.count.toLocaleString()} {sentBefore.count === 1 ? "contact" : "contacts"}.</p>
      {:else}
        <p><strong>This email has been sent or deleted,</strong> maybe in another tab.</p>
      {/if}
      <div class="actions">
        <button class="btn-ghost" onclick={() => choose({ ...draft, id: crypto.randomUUID() })}>{sentBefore ? "Start again from the link" : "Keep it as a new email"}</button>
        <button class="btn-ghost" onclick={() => choose(blankEmail(crypto.randomUUID()))}>Start a new one</button>
      </div>
    </div>
  {:else}
  {#if byLink}
    <div class="from-link">
      <p><strong>This email came in a link. Nothing has been sent.</strong> Read it, change what you like, and send yourself a test first.</p>
      {#if unread.length > 0}<ul>{#each unread as u (u)}<li>{u}</li>{/each}</ul>{/if}
    </div>
  {:else if !isWritten(draft)}
    <AiLinkBox about="email" />
  {/if}

  <label class="field">
    <span>From</span>
    <input type="text" bind:value={fromName} disabled={sending} maxlength="100" placeholder="Your brand or venue name" />
  </label>

  <label class="field">
    <span>Subject</span>
    <input type="text" bind:value={subject} disabled={sending} maxlength="200" placeholder="What's happening?" />
  </label>

  {#if events.length > 0}
    <label class="field">
      <span>Announce an event</span>
      <select bind:value={selectedEventId} disabled={sending} onchange={() => { wanted = ""; }}>
        <option value="">No event — just a message</option>
        {#each events as ev (ev.eventId)}
          <option value={ev.eventId}>{ev.title}</option>
        {/each}
      </select>
    </label>
    {#if selectedEvent}
      <p class="attached">
        Adds the artwork, date, venue and a <strong>Get tickets</strong> button linking to
        your event page. Write the words below — no need to repeat the details.
      </p>
    {/if}
  {/if}

  {#if wanted && !selectedEvent && eventsRead === "yes"}
    <p class="attached">
      This email is about <strong>{wanted}</strong>.
      {events.length > 0
        ? "We can't tell which of your events still to come that is: pick it above, or send this as just a message."
        : "You have no events on WoCo yet. Publish it first, and this email will be here to send."}
    </p>
  {/if}

  <label class="field">
    <span>Message</span>
    <textarea bind:value={body} disabled={sending} rows="8" placeholder="Write your update — new event, lineup news, anything worth their inbox."></textarea>
  </label>

  <p class="footer-note">
    Every email automatically carries a line saying why the person is getting it (they opted in to updates
    from {fromName.trim() || "your brand"}, or bought a ticket and didn't opt out), an unsubscribe link, and
    our postal address - the three things the law requires. You don't need to add any of them.
  </p>

  {#if showPreview}
    <div class="preview">
      <!-- eslint-disable-next-line svelte/no-at-html-tags -- a link's words may be a stranger's: event-announcement.ts escapes them all -->
      {@html buildHtml()}
      <p class="preview-note">
        The unsubscribe link and postal address are added by the server on send, so
        they are not shown here.
      </p>
    </div>
  {/if}

  <div class="test-row">
    <input
      type="email"
      bind:value={testEmail}
      placeholder="your@email.com"
      aria-label="Test send address"
    />
    <button
      class="btn-ghost"
      disabled={testSending || !subject.trim() || !body.trim() || !fromName.trim() || !testEmail.trim()}
      onclick={() => void handleSendTest()}
    >
      {testSending ? "Sending…" : "Send test"}
    </button>
  </div>
  {#if testNote}<p class="test-note">{testNote}</p>{/if}
  {#if draftUnsaved}<p class="before" role="alert">This browser would not keep what you wrote. Send it, or copy it somewhere, before you leave this page.</p>{/if}
  {/if}

  {#if job}
    <BroadcastProgress
      {job}
      onResume={(dead) => handleSend(dead.jobId)}
      onDismiss={() => { if (job) dismiss(job.jobId); job = null; }}
    />
  {/if}
  <!--
    Refused ≠ failed. A validation error means "you did something, fix it"; this
    means "we did something, there is nothing for you to do, and your draft is
    where you left it". The same red line for both would tell an organiser who
    has just written to thousands of people that they broke it and may have lost
    it — wrong twice. Amber, because it already means "waiting on someone else"
    here (the pending-approval badge), and app.css reserves vermillion for
    destructive and dangerous, which this is neither.

    The titles say "can't send yet", never "held" or "queued": nothing is
    waiting to go out. No job was created, and the message is sitting in the box
    below — promising a queue that does not exist would be the worse lie.
  -->
  <!--
    The live region stays MOUNTED and its contents toggle. Several screen
    readers only announce changes inside a region that already existed, so
    creating the region and its text in the same tick can be announced as
    nothing at all — and for this notice, the announcement is the whole feature
    on the accessibility axis.
  -->
  <div class="held-region" class:showing={held} role="status">
    {#if held}
      <div class="held">
        <p class="held-title">{heldTitle}</p>
        <p class="held-body">{held}</p>
        {#if heldSubject}
          <p class="held-draft">Still in your composer: "{heldSubject}"</p>
        {/if}
      </div>
    {/if}
  </div>
  {#if error}<p class="err">{error}</p>{/if}

  {#if !closed}
  {#if isWritten(draft) && (warnings.length > 0 || (byLink && addresses.length > 0))}
    <div class="before" role="group" aria-label="Before you send">
      <strong>Before you send</strong>
      {#if warnings.length > 0}<ul>{#each warnings as w (w)}<li>{w}</li>{/each}</ul>{/if}
      {#if byLink && addresses.length > 0}
        <p>It sends people to {addresses.length === 1 ? "this address" : "these addresses"}:</p>
        <ul class="addresses">{#each addresses as a (a)}<li>{a}</li>{/each}</ul>
        <label><input type="checkbox" checked={agreed} onchange={(e) => { agreedTo = e.currentTarget.checked ? addresses.join(" ") : ""; }} /> I have checked where {addresses.length === 1 ? "it goes" : "these go"}</label>
      {/if}
    </div>
  {/if}

  <p class={["not-yet", notYet && "showing"]} id="send-not-yet" role="status">{notYet}</p>
  <div class="actions">
    <button class="btn-ghost" onclick={() => (showPreview = !showPreview)}>
      {showPreview ? "Hide preview" : "Preview"}
    </button>
    <button
      class="btn-primary"
      aria-describedby="send-not-yet"
      disabled={sending || recipients.length === 0 || !subject.trim() || !body.trim() || !fromName.trim() || !agreed}
      onclick={() => void handleSend()}
    >
      {sending
        ? uploaded > 0 && recipients.length > uploaded
          ? `Uploading ${uploaded.toLocaleString()} of ${recipients.length.toLocaleString()}…`
          : "Starting…"
        : "Send broadcast"}
    </button>
  </div>
  {/if}
</section>

<style>
  .composer {
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: var(--bg-surface);
    padding: 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 0.875rem;
  }

  .from-link, .sent-before, .before {
    display: flex; flex-direction: column; gap: 0.5rem; margin: 0; padding: 0.75rem 1rem;
    font-size: 0.8125rem; line-height: 1.5; color: var(--text-secondary);
    border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--bg-elevated);
  }
  .before { border-color: var(--warning); }
  :is(.from-link, .sent-before, .before) :is(p, ul) { margin: 0; }
  :is(.from-link, .before) ul { padding-left: 1.125rem; }
  :is(.from-link, .sent-before, .before) strong { color: var(--text); }
  .addresses { overflow-wrap: anywhere; color: var(--text); }
  .before label { display: flex; align-items: center; gap: 0.625rem; min-height: 2.75rem; color: var(--text); }
  .before input { width: 1.25rem; height: 1.25rem; flex: none; }
  .composer:focus { outline: none; }
  .not-yet { display: none; margin: 0; font-size: 0.8125rem; color: var(--text-secondary); text-align: right; }
  .not-yet.showing { display: block; }

  .reach {
    font-size: 0.8125rem;
    color: var(--text-secondary);
  }
  .reach strong { color: var(--accent-text); font-family: var(--font-mono); }
  .reach-sup { color: var(--text-muted); }

  /* The pacing line reads as information, not a warning: this is how a first
     send to a new list is meant to go. */
  .pace {
    font-size: 0.8125rem;
    color: var(--text-secondary);
    line-height: 1.5;
    margin: -0.375rem 0 0;
  }

  /* A pause or stop is waiting on someone else, the amber this screen already
     uses for "can't send yet"; a stop keeps the same colour because nothing
     here is broken by the organiser. */
  .pace-notice {
    margin: 0;
    font-size: 0.8125rem;
    line-height: 1.5;
    color: var(--text-secondary);
    border-left: 2px solid var(--warning);
    background: var(--bg-elevated);
    border-radius: 0 var(--radius-md) var(--radius-md) 0;
    padding: 0.75rem 0.875rem;
  }
  .pace-notice.stopped { color: var(--text); }

  /* Not an error — nothing is wrong and nothing was lost, so this reads as the
     muted note it is rather than borrowing the red the composer keeps for a
     rejected draft. */
  .blocked {
    font-size: 0.8125rem;
    color: var(--text-muted);
    line-height: 1.5;
    margin: -0.375rem 0 0;
    padding: 0.625rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
  }

  .field { display: flex; flex-direction: column; gap: 0.35rem; }
  .field span {
    font-size: 0.6875rem;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-muted);
  }

  .attached {
    font-size: 0.75rem;
    color: var(--text-muted);
    line-height: 1.5;
    margin: -0.375rem 0 0;
  }
  .attached strong { color: var(--text-secondary); }

  .preview-note {
    font-size: 0.6875rem;
    color: var(--text-muted);
    line-height: 1.5;
    margin: 0;
    padding: 0.5rem 0.75rem;
    border-top: 1px solid var(--border);
  }

  .field select,
  .field input, .field textarea {
    background: var(--bg-input);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    color: var(--text);
    padding: 0.625rem 0.75rem;
    font-size: 0.875rem;
    font-family: var(--font-body);
    width: 100%;
    transition: border-color var(--transition);
    resize: vertical;
  }
  .field input:focus, .field textarea:focus { border-color: var(--accent); outline: none; }
  .field input::placeholder, .field textarea::placeholder { color: var(--text-dim); }

  .footer-note {
    font-size: 0.75rem;
    color: var(--text-muted);
    line-height: 1.5;
    margin: 0;
    padding: 0.625rem 0.75rem;
    border-left: 2px solid var(--accent);
    background: var(--accent-subtle);
    border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  }

  .preview {
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    overflow: hidden;
    max-height: 340px;
    overflow-y: auto;
  }

  .test-row {
    display: flex;
    gap: 0.5rem;
  }

  .test-row input {
    flex: 1;
    min-width: 0;
    background: var(--bg-input);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    color: var(--text);
    padding: 0.625rem 0.75rem;
    font-size: 0.875rem;
    font-family: var(--font-body);
    transition: border-color var(--transition);
  }
  .test-row input:focus { border-color: var(--accent); outline: none; }
  .test-row input::placeholder { color: var(--text-dim); }
  .test-row .btn-ghost { white-space: nowrap; }
  .test-row .btn-ghost:disabled { opacity: 0.4; cursor: not-allowed; }

  .test-note {
    font-size: 0.75rem;
    color: var(--text-secondary);
    margin: -0.375rem 0 0;
  }

  .err { color: var(--error); font-size: 0.8125rem; margin: 0; }

  /* Hidden by a class, not `:empty` — the region is a flex child, so leaving it
     displayed would add a phantom gap, and Selectors 3 `:empty` does not ignore
     the comment anchors Svelte leaves behind an inactive `{#if}`. */
  .held-region { display: none; }
  .held-region.showing { display: block; }

  /* A left rule rather than a banner: this annotates the draft, it does not
     reject it. No icon — an amber triangle is the reflex answer and says
     nothing the words don't. */
  .held {
    border-left: 2px solid var(--warning);
    background: var(--bg-elevated);
    border-radius: 0 var(--radius-md) var(--radius-md) 0;
    padding: 0.75rem 0.875rem;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }
  .held-title {
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--warning);
    margin: 0;
  }
  .held-body {
    font-size: 0.8125rem;
    color: var(--text-secondary);
    line-height: 1.5;
    margin: 0;
  }
  /* Mono is this system's "verbatim, and here is the proof" voice. Quoting
     their own subject back is what makes "still in your composer" credible
     rather than a promise they have to take on faith. */
  .held-draft {
    font-family: var(--font-mono);
    font-size: 0.6875rem;
    color: var(--text-muted);
    margin: 0.125rem 0 0;
    overflow-wrap: anywhere;
  }

  .actions { display: flex; flex-wrap: wrap; gap: 0.5rem; justify-content: flex-end; }

  .btn-primary {
    background: var(--accent);
    color: var(--accent-ink);
    font-weight: 700;
    font-size: 0.875rem;
    padding: 0.625rem 1.125rem;
    border-radius: var(--radius-md);
    transition: background var(--transition), opacity var(--transition);
  }
  .btn-primary:hover:not(:disabled) { background: var(--accent-hover); }
  .btn-primary:disabled { opacity: 0.4; cursor: not-allowed; }

  .btn-ghost {
    border: 1px solid var(--border);
    color: var(--text-secondary);
    font-size: 0.875rem;
    padding: 0.625rem 1.125rem;
    border-radius: var(--radius-md);
    transition: border-color var(--transition), color var(--transition);
  }
  .btn-ghost:hover { border-color: var(--border-hover); color: var(--text); }
</style>
