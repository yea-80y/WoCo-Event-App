<script lang="ts">
  import NoticeConfirmPrompt from '../privacy/NoticeConfirmPrompt.svelte';
  import { ownNoticeStatus, type OwnNoticeStatus } from '../../legal/own-notice-status.js';
  import type { Site, SiteDeploySubEns, SiteEventEntry, TemplateId } from "@woco/shared";
  import { multisiteFeedTopic, newSiteFromTemplate, siteConfigTopic, siteEventsIndexTopic, subEnsName, FEATURES } from "@woco/shared";
  import { siteIdForSave, siteIsLive } from "./owned-site-id.js";
  import { isOwnedSiteIdShape } from '@woco/shared';
  import { logFeedToManifest } from "../../manifest/feed-log.js";
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { publishSite, deploySite, loadSite, getSiteEvents, uploadSiteImage, type DeploySiteResult } from "../../api/sites.js";
  import { pageRefresh } from "../pages/page-refresh.svelte.js";
  import { withPublishLock } from "../pages/publish-lock.js";
  import { getMySitesSWR } from "../../api/creator-cache.js";
  import { cacheGet, cacheSet, cacheKey, TTL } from "../../cache/cache.js";
  import { auth } from "../../auth/auth-store.svelte.js";
  import { loginRequest } from "../../auth/login-request.svelte.js";
  import type { MySiteRecord } from './types.js';
  import MySitesScreen from './MySitesScreen.svelte';
  import BuilderStripeGate from './BuilderStripeGate.svelte';
  import { allDraftText, changeDraft, claimDeviceDrafts, draftChange, dropDraft, forgetMadeFrom, listDrafts, readDraft, rememberMadeFrom, saveDraft, siteMadeFrom, type SiteLinkOrigin } from './site-drafts.js';
  import { readSiteLink, type PreparedSite } from '@woco/shared/site/site-link';
  import { afterAgreeing, isLinkSiteId, leftToDo, linkOriginOf, linkSiteId, linksToAgree, picturesLeft, siteFromLink, type Place } from './prepared-site.js';
  import LinkSiteNote from './LinkSiteNote.svelte';
  import NotOnlineNote from './NotOnlineNote.svelte';
  import SendSite from './SendSite.svelte';
  import NeedHand, { noFields } from './NeedHand.svelte';
  import { moveSent } from './sent-links.js';
  import SentOpening from './SentOpening.svelte';
  import TakePlace from './TakePlace.svelte';
  import { asOwnDesign, backOnto, eventIds, eventsAddedSince, inPlaceOf, sentDesignId, siteFromSent } from './site-copies.js';
  import AiLinkBox from '../AiLinkBox.svelte';
  import { replaceRoute } from '../../router/router.svelte.js';
  import { applySiteEdit, findPart, leaveOut, type SiteEdit } from '../../components/site/layout/site-edit.js';
  import { addSiteLogo, addSitePhoto, photosComing } from './add-photo.js';
  import { History } from './history.js';
  import { isOwnPreview, openPreviewTab, previewOrigin } from './preview-windows.js';
  import { forgetUnusedPhotos, isHeld, loadHeldPhotos, previewPhotos, uploadHeldPhotos } from './held-photos.svelte.js';
  import LivePreviewPane from './LivePreviewPane.svelte';
  import TemplateTab from "./tabs/TemplateTab.svelte";
  import BrandTab from "./tabs/BrandTab.svelte";
  import PagesTab from "./tabs/PagesTab.svelte";
  import NavTab from "./tabs/NavTab.svelte";
  import EventsTab from "./tabs/EventsTab.svelte";
  import ShopTab from "./tabs/ShopTab.svelte";
  import { ETHERNA_GATEWAY_URL, feedRouteFor } from "../../swarm/gateways.js";
  import PurchaseBatchModal from "./PurchaseBatchModal.svelte";
  import DomainLinker from "./DomainLinker.svelte";
  import DomainTab from "./DomainTab.svelte";
  import SubENSPicker from "./SubENSPicker.svelte";
  import { NAME_SHOWS_PUBLISH_AFTER } from "./sub-ens-link-state.js";
  import NamePointerPrompt from "../../components/sub-ens/NamePointerPrompt.svelte";
  import StripeConnectModal from "../dashboard/StripeConnectModal.svelte";
  import { getStripeAccountStatus } from "../../api/stripe.js";
  import { rememberOwner } from "../../sub-ens/verify-name.js";
  import { createNameCheck } from "../../sub-ens/name-check.svelte.js";
  import { describeSubEnsError, subEnsErrorDetail, subEnsErrorFrom } from "../../sub-ens/errors.js";
  import { ApiError } from "../../api/errors.js";

  interface Props {
    /** The fields of a website link that was opened (`@woco/shared/site/site-link`). */
    link?: string;
    /** The secret of a finished website somebody sent (`@woco/shared/site/sent-site`). */
    sent?: string;
  }
  let { link, sent }: Props = $props();
  /** What the address asks to have opened, if anything. */
  const asked = $derived(link ?? (sent ? `sent:${sent}` : ''));

  // ── Helpers ───────────────────────────────────────────────────────────────────
  function uid(): string {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
  }

  const OLD_PREVIEW_KEY = 'woco:site-preview';
  const LAST_SITE_KEY = 'woco:last-site-id';
  const FEED_HASH_KEY = 'woco:site-feed-hash';

  const API_URL     = import.meta.env.VITE_API_URL ?? 'http://localhost:3001';
  const WOCO_APP_URL = import.meta.env.VITE_APP_URL ?? 'https://woco.eth.limo';

  function blankSite(templateId: TemplateId = 'pub-venue-v1'): Site {
    return newSiteFromTemplate({ siteId: uid(), ownerAddress: '0x0', templateId, idGen: uid });
  }

  // Sites list is stored in the shared per-address SWR cache
  // (cacheKey.creatorSites(addr)). Keying by address is what prevents the next
  // user on a shared device from briefly seeing the previous user's sites,
  // and auth-store.logout() wipes the prefix via USER_SCOPED_PREFIXES.
  function readMySites(addr: string | null): MySiteRecord[] {
    if (!addr) return [];
    return cacheGet<MySiteRecord[]>(cacheKey.creatorSites(addr.toLowerCase())) ?? [];
  }

  function saveMySites(addr: string | null, records: MySiteRecord[]) {
    if (!addr) return;
    cacheSet(cacheKey.creatorSites(addr.toLowerCase()), records, TTL.CREATOR_SITES);
  }

  function upsertSiteRecord(update: Partial<MySiteRecord> & { siteId: string }) {
    const existing = mySites.find((r) => r.siteId === update.siteId);
    let next: MySiteRecord;
    if (existing) {
      next = { ...existing, ...update };
    } else {
      next = {
        accentColor: site.theme.palette.accent,
        brandName: site.theme.brandName || 'Untitled site',
        updatedAt: Date.now(),
        ...update,
      };
    }
    const filtered = mySites.filter((r) => r.siteId !== update.siteId);
    mySites = [next, ...filtered];
    saveMySites(auth.parent, mySites);
  }

  // ── State ─────────────────────────────────────────────────────────────────────
  let site       = $state<Site>(blankSite());
  let siteEvents = $state<SiteEventEntry[]>([]);
  // Initial paint: empty. We only read the per-address cache once auth.parent is
  // known (the auth effect below). Reading at module init time would risk
  // showing whichever address last wrote to localStorage on a shared device.
  let mySites    = $state<MySiteRecord[]>([]);
  /** Swarm hash -> the WoCo name pointed at it, so a My Sites card shows its address (#576). */
  let siteNames  = $state<Record<string, string>>({});
  let screen     = $state<'my-sites' | 'builder'>('my-sites');
  /** Anyone may design (owner 2026-12-28); saving to WoCo and publishing need a
   *  Stripe-verified organiser, and the server refuses them without it. Each answer
   *  is kept under the account it was asked for, so one account's verdict is never
   *  used for the next ('' = signed out, always false). Missing = still checking. */
  const gateAccount = $derived(auth.isConnected && auth.parent ? auth.parent.toLowerCase() : '');
  let stripeVerdicts = $state<Record<string, boolean | null>>({});
  const stripeVerified = $derived(stripeVerdicts[gateAccount] ?? null);
  function recordStripeVerdict(account: string, verified: boolean | null): void {
    stripeVerdicts[account] = verified;
  }
  let tab        = $state<'template' | 'brand' | 'pages' | 'nav' | 'events' | 'shop' | 'domain'>('brand');

  type PublishState = 'idle' | 'publishing' | 'done' | 'error';
  let publishState = $state<PublishState>('idle');
  let publishError = $state('');
  /** Set while a new site's first save waits out storage's one-minute pause (#943). */
  let publishWaitNote = $state('');
  /** The running publish's wait: nothing more is sent once the builder is gone. */
  let publishAbort: AbortController | null = null;
  onDestroy(() => publishAbort?.abort());
  /** Left, or taken off the screen by a sign-in that cannot organise yet: nothing goes out from here any more. */
  let gone = false;
  onDestroy(() => { keepUnsaved(); gone = true; });
  /** What the last deploy did with this site's sub-ENS name. The name update is
   *  fire-and-forget on the server, so a skip used to leave no trace anywhere
   *  the organiser could see it (#484). */
  let subEnsNotice = $state<{ tone: 'info' | 'warn'; text: string } | null>(null);
  /** The site's name is not on this site's feed yet: the holder signs once - in the
   *  background after the Publish or claim tap's confirm (`pointSiteName`), else with
   *  the button. */
  let subEnsPointer = $state<Extract<SiteDeploySubEns, { status: 'awaiting_signature' }> | null>(null);
  let subEnsPointing = $state(false);
  let subEnsPointerNote = $state<string | null>(null);
  /** The feed the name must follow: this device's own signer, the site's topic. */
  let subEnsPointerFeed = $state<{ owner: string; topic: string } | null>(null);

  // The name this device last saw on this site's feed, so a republish asks nothing at
  // the tap. A per-device hint only: the deploy's answer is the truth, and a stale hint
  // costs at most the button.
  const followsKey = (siteId: string) => `woco:site-name-follows:${siteId}`;
  let followingName = $state<string | null>(null);
  $effect(() => {
    const id = site.siteId;
    try {
      followingName = localStorage.getItem(followsKey(id));
    } catch {
      followingName = null;
    }
  });
  function setFollowingName(label: string | null, siteId = site.siteId) {
    if (siteId === site.siteId) followingName = label;
    try {
      if (label) localStorage.setItem(followsKey(siteId), label);
      else localStorage.removeItem(followsKey(siteId));
    } catch {
      // Storage refused: the next publish asks once more, nothing worse.
    }
  }
  // The site config is client-signed and outlives a registry change, so its label is
  // a claim: the Domain tab says "is yours" and Publish asks for the holder key only
  // once the chain agrees (same rule as the profile card, 2026-11-02).
  const siteNameCheck = createNameCheck(() => ({ label: site.subEnsLabel, owner: auth.parent }));
  const siteNameVerified = $derived(siteNameCheck.verified);

  /** A name this publish will point at the site, asked for at the tap (a wallet signs
   *  with the button, as before). */
  const siteNameToPoint = $derived(
    site.subEnsLabel &&
      siteNameVerified &&
      site.subEnsLabel !== followingName &&
      auth.isAccountOwner &&
      (auth.kind === 'passkey' || auth.kind === 'web3auth')
      ? site.subEnsLabel
      : '',
  );
  let deployedUrl       = $state('');
  let deployedHash      = $state(
    typeof window !== 'undefined'
      ? (localStorage.getItem(`woco:site-content-hash:${localStorage.getItem(LAST_SITE_KEY) ?? ''}`) ?? '')
      : ''
  );
  let feedHash          = $state(typeof window !== 'undefined' ? (localStorage.getItem(FEED_HASH_KEY) ?? '') : '');

  // Sites are always stored on and served by Etherna (owner decision 2026-09-22).
  const gatewayUrl      = ETHERNA_GATEWAY_URL;
  let purchaseOpen      = $state(false);

  let openingId = $state<string | undefined>(undefined); // card spinner
  let openError = $state(''); // surfaced when a draft can't be opened

  // Stripe status — fetched lazily when domain tab opens; passed to SubENSPicker
  let stripeConnected = $state<boolean | undefined>(undefined);
  let stripeModalOpen = $state(false);
  let _stripeChecked  = $state(false);

  // Fetch stripe status once when domain tab is opened and user is logged in
  $effect(() => {
    if (tab !== 'domain' || !auth.isConnected || _stripeChecked) return;
    _stripeChecked = true;
    getStripeAccountStatus().then((s) => {
      stripeConnected = !!(s.ok && s.onboardingComplete);
    }).catch(() => { stripeConnected = false; });
  });

  // ── The draft on this device ──────────────────────────────────────────────────
  /** Whose drafts these are: the account on screen, '' = signed out. Set together with
   *  `site` when the identity changes, so a design is never filed under the next account. */
  let draftOwner = '';
  /** `site` + events as last opened, started or published: the same again is not a draft. */
  let savedAs = '';
  let draftUnsaved = $state(false);
  let draftsVersion = $state(0);
  /** What the design on screen still carries from the link it came in, if it did. */
  let fromLink = $state<SiteLinkOrigin | null>(null);
  /** What is on screen is not what is online, and came from this device. `kept`: what became of earlier changes. */
  let notOnline = $state<{ kept: string } | null>(null);
  /** The events last seen on this website online (site-drafts.ts, `online`). */
  let onlineEvents: string[] = [];
  const draftText = () => JSON.stringify([$state.snapshot(site), $state.snapshot(siteEvents), $state.snapshot(fromLink)]);

  $effect(() => {
    const text = draftText();
    if (screen !== 'builder' || text === savedAs) return;
    const [s, ev, origin] = JSON.parse(text) as [Site, SiteEventEntry[], SiteLinkOrigin | null];
    draftUnsaved = !saveDraft(draftOwner, s, ev, undefined, origin, onlineEvents);
    savedAs = ''; // a draft from here on: an edit taken back is saved too
  });

  /** What is on screen, as it is now. False = the browser refused it. */
  const keepDraft = () => saveDraft(draftOwner, $state.snapshot(site) as Site, $state.snapshot(siteEvents), undefined, $state.snapshot(fromLink), onlineEvents);

  /** Put a site on screen as the one being worked on. */
  /** Which design is on screen, for work that ends later. Not its id: the first Publish gives it another. */
  let design = $state(0);
  function show(next: Site, events: SiteEventEntry[], origin: SiteLinkOrigin | null = null, online = eventIds(events)) {
    design++;
    site = next;
    siteEvents = events;
    onlineEvents = online;
    fromLink = origin;
    notOnline = null;
    // It stays until the next press, and that press was on the design before this one.
    publishError = '';
    addressesUrged = 0;
    whichAsked = 0;
    // The same link has the same id in every account, so the id alone does not tell designs apart.
    historyOf = '';
    canUndo = canRedo = false;
    savedAs = draftText();
    draftUnsaved = false;
    void loadHeldPhotos(next);
  }

  /** My Sites: what WoCo holds, plus designs that exist only here. */
  const siteCards = $derived.by<MySiteRecord[]>(() => {
    void draftsVersion;
    void screen;
    const known = new Set(mySites.map((r) => r.siteId));
    const drafts = listDrafts(gateAccount).filter((d) => !known.has(d.site.siteId)).map((d) => ({
      siteId: d.site.siteId,
      brandName: d.site.theme.brandName || 'Untitled site',
      accentColor: d.site.theme.palette.accent,
      ...(isHeld(d.site.theme.logoSwarmRef) ? {} : { logoSwarmRef: d.site.theme.logoSwarmRef }),
      updatedAt: d.updatedAt,
    }));
    return [...drafts, ...mySites];
  });

  function handleDeleteDraft(rec: MySiteRecord) {
    if (!confirm(`Delete “${rec.brandName}”? It is only on this device, so it can't be brought back.`)) return;
    dropDraft(draftOwner, rec.siteId);
    if (!isLinkSiteId(rec.siteId)) forgetMadeFrom(draftOwner, rec.siteId);
    // Only a list that holds it: one not read yet is empty, and would be saved over the real one.
    if (mySites.some((r) => r.siteId === rec.siteId)) {
      mySites = mySites.filter((r) => r.siteId !== rec.siteId);
      saveMySites(auth.parent, mySites);
    }
    draftsVersion++;
  }

  onMount(() => { void forgetUnusedPhotos(allDraftText()); });

  // ── A design written in a link ────────────────────────────────────────────────
  // Opening one publishes, signs and saves nothing. It becomes a draft of its own once the
  // person changes it or goes back to their list, so a page that keeps sending links here
  // cannot fill the browser with them.
  /** Addresses from the link that its buttons still lead to and nobody has agreed to. */
  const outsideToCheck = $derived(linksToAgree(site, fromLink));
  let addressesUrged = $state(0);
  const linkToDo = $derived(fromLink ? leftToDo(site, siteEvents, fromLink.seen) : []);
  /** What Leave out took away, until something else on the pages changes. */
  let leftOut = $state.raw<{ design: number; words: string; pages: Site['pages']; left: string } | null>(null);
  const canPutBack = $derived(leftOut !== null && leftOut.design === design && leftOut.left === JSON.stringify(site.pages));
  const linkPictures = $derived(picturesLeft(site));
  const linkLeft = $derived(!fromLink || (fromLink.hidden && outsideToCheck.length === 0) ? 0
    : linkToDo.length + linkPictures.boxes.length + (linkPictures.logo ? 1 : 0) + (outsideToCheck.length > 0 ? 1 : 0));
  const isOnline = (siteId: string) => siteIsLive(mySites.find((r) => r.siteId === siteId), localStorage.getItem(`woco:site-content-hash:${siteId}`) !== null);
  /** The website `owner` published from a link. The id is noted before the first save, which may yet fail. */
  function publishedFrom(owner: string, linkId: string): string | null {
    const made = siteMadeFrom(owner, linkId);
    return made && isOnline(made) ? made : null;
  }
  /** The website this account already made from the link on screen. */
  const madeBefore = $derived.by(() => {
    void draftsVersion;
    return isLinkSiteId(site.siteId) ? publishedFrom(gateAccount, site.siteId) : null;
  });
  const MADE_BEFORE = 'you already made a website from this link. Open that one, or press Publish again to make a second.';
  /** A link opened again after it was published: the choice stands over My Sites. */
  let madeFromLink = $state<{ siteId: string; another: () => void } | null>(null);
  /** Work nothing else holds is asked about before another design takes the screen. */
  const mayOpenOver = () => screen !== 'builder' || !draftUnsaved || confirm(`Your latest changes to “${site.theme.brandName || 'your website'}” aren't saved on this device. Open the link and lose them?`);

  /** The person's own copy of what a link holds wins over the link, edits and all. */
  function openOwnCopy(id: string, another: () => void): boolean {
    const live = publishedFrom(draftOwner, id);
    const made = siteMadeFrom(draftOwner, id);
    const worked = made ? readDraft(draftOwner, made) : null;
    // One that stands in a website's place is that website, also while the list of websites is not read yet.
    if (made && worked && (live || worked.link?.inPlace)) {
      openMadeSite(made);
      return true;
    }
    const kept = worked ?? readDraft(draftOwner, id);
    if (kept) {
      openDesign(kept.site, kept.events, kept.link ?? null, kept.online ?? []);
      return true;
    }
    if (!live) return false;
    madeFromLink = { siteId: live, another };
    screen = 'my-sites';
    return true;
  }

  function openLink(query: string) {
    if (!mayOpenOver()) return;
    const reading = readSiteLink(query);
    openError = 'refused' in reading ? reading.refused : '';
    madeFromLink = null;
    if ('refused' in reading) {
      screen = 'my-sites';
      return;
    }
    const prepared = reading.site;
    const id = linkSiteId(prepared);
    if (openOwnCopy(id, () => makeAnother(prepared))) return;
    const fresh = siteFromLink(prepared, id);
    openDesign(fresh, [], linkOriginOf(prepared, fresh));
  }

  /** A website somebody sent, on its way here or not come. */
  let arriving = $state<{ done: number; of: number; problem: string; final?: boolean } | null>(null);
  /** Counted up when another thing is opened: what comes for an earlier one is let go. */
  let arrival = 0;

  function openSentLink(asked: string) {
    if (!mayOpenOver()) return;
    const [secret = '', key] = asked.split('-');
    openError = '';
    madeFromLink = null;
    let id: string;
    try {
      id = sentDesignId(secret);
    } catch {
      arriving = { done: 0, of: 0, problem: 'This link is not whole. Ask the person who sent it to send it again.', final: true };
      screen = 'my-sites';
      return;
    }
    const another = () => { leaveLink(); void fetchSent(secret, uid(), undefined, key); };
    if (!openOwnCopy(id, another)) void fetchSent(secret, id, another, key);
  }

  /** Publishes, signs and sends nothing: it ends as a design on this device. */
  async function fetchSent(secret: string, id: string, another?: () => void, key?: string) {
    const turn = ++arrival;
    const wanted = () => !gone && turn === arrival;
    arriving = { done: 0, of: 0, problem: '' };
    screen = 'my-sites';
    try {
      const { openNow } = await import('./sent-live.js');
      const { design: came, partial } = await openNow(secret, (done, of) => { if (wanted()) arriving = { done, of, problem: '' }; }, key);
      if (!wanted()) return;
      arriving = null;
      // Whoever signed in while it came may have a copy of their own.
      if (another && openOwnCopy(id, another)) return;
      const fresh = siteFromSent(came, id);
      const origin = linkOriginOf({ unread: partial ? ['Some parts could not be used here, so they were left out. Look through every page.'] : [], sent: true }, fresh);
      openDesign(fresh, [], origin);
      // At once, unlike a design written in a link: only one that is kept here keeps its photos.
      draftUnsaved = !keepDraft();
    } catch (err) {
      if (wanted()) arriving = { done: 0, of: 0, problem: err instanceof Error && err.message ? err.message : 'The website could not be opened. Please try again.', final: (err as { final?: boolean } | null)?.final === true };
    }
  }

  function openDesign(next: Site, events: SiteEventEntry[], origin: SiteLinkOrigin | null, online?: string[]) {
    clearPublished();
    show(next, events, origin, online);
    screen = 'builder';
    tab = 'pages';
    // The website first, the tools behind it.
    canvasCollapsed = false;
    mobilePreviewOpen = !window.matchMedia('(min-width: 1100px)').matches;
  }

  function openMadeSite(siteId: string) {
    if (publishPressed) return;
    leaveLink();
    void handleOpenSite(mySites.find((r) => r.siteId === siteId) ?? { siteId, brandName: site.theme.brandName || 'Your website', accentColor: site.theme.palette.accent, updatedAt: Date.now() });
  }

  function makeAnother(prepared: PreparedSite) {
    leaveLink();
    const fresh = siteFromLink(prepared, uid());
    openDesign(fresh, [], linkOriginOf(prepared, fresh));
  }

  /** The person has moved on from the link: a reload must not bring it back over what they do next. */
  function leaveLink() {
    madeFromLink = null;
    arriving = null;
    arrival++;
    if (asked && asked === openedLink) replaceRoute('/creator/sites');
    if (auth.isConnected && auth.parent) void loadMySites(auth.parent.toLowerCase());
  }

  async function showPlace(place: Place) {
    if ('section' in place) {
      tab = 'pages';
      const page = place.item && site.pages.find((p) => p.sections.some((s) => s.id === place.section))?.slug;
      if (page) { // a box on the page is shown on the page
        openSection = { id: place.section, pageOnly: true };
        toShow = { page, item: place.item! };
        if (canvasWide) canvasCollapsed = false;
        else mobilePreviewOpen = true;
        return;
      }
      openSection = { id: place.section };
      return;
    }
    tab = place.tab;
    await tick();
    // The list stands above the tab, so on a small screen a change of tab alone shows nothing.
    document.getElementById(place.elsewhere ? 'events-elsewhere' : 'builder-tab')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }

  async function showLeft() {
    mobilePreviewOpen = false;
    await tick();
    document.getElementById('link-note')?.scrollIntoView({ block: 'start' });
    document.getElementById('link-note-heading')?.focus({ preventScroll: true });
  }

  /** Signed in with a link's design on screen, untouched: the account's own copy of that link takes its place. */
  function takeOwnCopy() {
    if (screen !== 'builder' || !isLinkSiteId(site.siteId) || draftText() !== savedAs) return;
    const own = readDraft(draftOwner, site.siteId);
    if (own) show(own.site, own.events, own.link ?? null, own.online ?? []);
  }

  /**
   * The same design open in two tabs. Every change is saved as it is made, so the stored one is
   * the newest and this tab, which holds nothing more, goes on from it instead of over it.
   */
  function onOtherTab(e: StorageEvent) {
    const change = draftChange(e.key, draftOwner, site.siteId);
    if (!change && !e.key?.startsWith('woco:site-content-hash:')) return;
    draftsVersion++;
    if (change !== 'this' || screen !== 'builder' || publishPressed || draftUnsaved) return;
    const newer = readDraft(draftOwner, site.siteId);
    const still = notOnline;
    if (!newer) return;
    show(newer.site, newer.events, newer.link ?? null, newer.online ?? []);
    notOnline = still;
  }

  // React to identity changes. We track `auth.parent` (not just isConnected) so
  // a same-tab account switch (A → B without an intermediate logout) repaints
  // with the right user's sites instead of B briefly seeing A's data.
  let _prevAddr = $state<string | null | undefined>(undefined);
  $effect(() => {
    if (!auth.ready) return;
    const addr = auth.isConnected && auth.parent ? auth.parent.toLowerCase() : null;
    if (addr === _prevAddr) return;
    const signedOutBefore = !_prevAddr;
    _prevAddr = addr;
    siteNames = {};
    mySites = [];
    if (addr) claimDeviceDrafts(addr);
    draftOwner = addr ?? '';
    untrack(() => draftsVersion++);
    // Signing in keeps the design on screen; any other change of account clears it.
    if (!addr || !signedOutBefore) {
      untrack(() => show(blankSite(), []));
      screen = 'my-sites';
      madeFromLink = null;
      openedLink = '';
      handFields = noFields(); // somebody else's phone number
    } else untrack(takeOwnCopy);
    listFor = '';
    if (!addr) return;
    // Reading the list may ask for a signature, which opening a link never does: it waits
    // until the person leaves the link.
    if (untrack(() => !asked || auth.hasSession)) void untrack(() => loadMySites(addr));
  });

  /** `asked` as last opened: whatever has been done since is never poured over. */
  let openedLink = '';
  // Stays below the account's effect, which clears the screen: a link opens under the account it is for.
  $effect(() => {
    if (!auth.ready || publishPressed) return;
    void _prevAddr;
    const now = asked;
    untrack(() => {
      if (now === openedLink) return;
      openedLink = now;
      arriving = null;
      arrival++;
      if (sent && now) openSentLink(sent);
      else if (now) openLink(now);
    });
  });

  /** The account My Sites was last read for. */
  let listFor = '';
  let listReading: Promise<void> = Promise.resolve();
  function loadMySites(addr: string): Promise<void> {
    if (listFor !== addr) {
      listFor = addr;
      listReading = fetchMySites(addr);
    }
    return listReading;
  }
  // Force EIP-712 before any per-address site list is on screen: cache is keyed by address but
  // its contents are user-private, so painting before the session is signed would skip the
  // boundary that proves wallet control this session.
  async function fetchMySites(addr: string) {
    if (!auth.hasSession) {
      const ok = await auth.ensureSession();
      if (!ok && listFor === addr) listFor = ''; // declined: asked again when it is next needed
      if (!ok || _prevAddr !== addr) return;
    }

    // A list that could not be checked leaves the names off the cards (a label, never an action).
    import('../../sub-ens/own-names-source.js').then((m) => m.ownNames()).then((res) => {
      if (_prevAddr !== addr || res.status !== 'ok') return;
      siteNames = Object.fromEntries(
        res.rows
          .filter((n) => n.contentHash && n.role !== 'profile')
          .map((n) => [n.contentHash!.toLowerCase(), n.label]),
      );
    }).catch(() => {});

    const swr = getMySitesSWR(addr);
    mySites = swr.cached ? [...swr.cached] : [];

    // Refresh from Swarm in the background. On failure the cached view stays.
    const apiSites = (await swr.refresh()).data;
    if (_prevAddr !== addr) return;
    if (!apiSites) {
      if (listFor === addr) listFor = ''; // asked again when it is next needed
      return;
    }
    listRead = addr;
    const apiIds = new Set(apiSites.map((s) => s.siteId));
    const localOnly = mySites.filter((s) => !apiIds.has(s.siteId));
    mySites = [...apiSites, ...localOnly];
    saveMySites(addr, mySites);
  }

  // A website published again by itself has a new date, and perhaps a new runtime.
  $effect(() => {
    const now = pageRefresh.status;
    if (now?.kind !== 'updated' || !now.pages.some((p) => p.kind === 'site')) return;
    untrack(() => {
      if (!_prevAddr || listFor !== _prevAddr) return;
      listFor = '';
      void loadMySites(_prevAddr);
    });
  });

  // ── Actions ───────────────────────────────────────────────────────────────────
  // Latest snapshot served to the preview tab on demand. The preview tab pulls
  // via a `woco-preview-request` handshake (see onMount below) — this removes
  // the timing-sensitive broadcast that races slow bundle loads on cold cache.
  let lastPreviewData: string | null = null;

  function buildPreviewData(): string {
    return JSON.stringify({
      site: $state.snapshot(site),
      gatewayUrl,
      apiUrl: API_URL,
      previewEvents: $state.snapshot(siteEvents),
    });
  }

  function openPreview() {
    if (typeof window === 'undefined') return;
    lastPreviewData = buildPreviewData();
    // The design goes to the preview by message only: a published site never reads it from
    // storage. Clears what an older build left there, an unpublished draft included.
    try {
      localStorage.removeItem(OLD_PREVIEW_KEY);
      localStorage.removeItem('woco:preview-timestamp');
    } catch {}
    openPreviewTab();
    // No timed postMessage — preview tab requests on ready (handler in onMount).
  }

  // Reply to handshake requests from any preview surface this builder owns —
  // the full-tab preview it opened AND the inline canvas iframe. Falls back to
  // a fresh snapshot so a request can never arrive "too early".
  onMount(() => {
    const handler = (e: MessageEvent) => {
      if (e.data?.type !== 'woco-preview-request') return;
      if (!isOwnPreview(e)) return;
      const data = lastPreviewData ?? buildPreviewData();
      (e.source as Window).postMessage({ type: 'woco-preview', data, photos: previewPhotos(site) }, previewOrigin());
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  });

  // ── Live canvas ───────────────────────────────────────────────────────────────
  // Undo covers the whole design: pages, menu and brand, whichever panel or drag changed them.
  const history = new History();
  let historyOf = '';
  let canUndo = $state(false);
  let canRedo = $state(false);
  const designText = () => JSON.stringify({ theme: site.theme, nav: site.nav, pages: site.pages });
  function markHistory(): void { canUndo = history.canUndo; canRedo = history.canRedo; }
  function stepBack(redo = false): void {
    if (historyOf !== site.siteId) return;
    const was = redo ? history.redo(designText()) : history.undo(designText());
    if (was) Object.assign(site, JSON.parse(was));
    markHistory();
    showNow();
  }
  /** Sends the preview the design as it is now, without waiting for typing to pause. */
  function showNow(): void { previewData = lastPreviewData = buildPreviewData(); }

  /** Ctrl+Z in a text box is that box's own undo. */
  function onUndoKey(e: KeyboardEvent): void {
    if (screen !== 'builder' || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'z') return;
    if ((e.target as Element | null)?.closest?.('input, textarea, select, [contenteditable]')) return;
    e.preventDefault();
    stepBack(e.shiftKey);
  }

  let openPage = $state<string | undefined>();
  let openSection = $state<{ id: string; pageOnly?: boolean } | null>(null);
  let toShow = $state<{ page: string; item: string } | null>(null);
  /**
   * A picture takes a while to be made ready, and the website it was picked for may have left the
   * screen by then, or been read again after a sign-in or a change in another tab. It goes into that
   * one all the same. False: that website, or the place in it, is not there any more.
   */
  function lander(): (put: (on: Site) => boolean) => boolean {
    const was = { design, owner: draftOwner, siteId: site.siteId };
    return (put) => {
      const same = design === was.design || (site.siteId === was.siteId && (!was.owner || was.owner === draftOwner));
      if (same && screen === 'builder' && !gone) {
        const landed = put(site);
        if (landed) showNow();
        return landed;
      }
      const landed = changeDraft(was.owner ? [was.owner] : [draftOwner, ''], was.siteId, put);
      draftsVersion++;
      return landed;
    };
  }
  function galleryAdder(id: string): (ref: string) => boolean {
    const land = lander();
    return (ref) => land((on) => {
      const s = on.pages.flatMap((p) => p.sections).find((x) => x.id === id);
      if (s?.type !== 'gallery') return false;
      s.images = [...s.images, { ref, alt: '' }];
      return true;
    });
  }
  /** Into a photo box of the design on screen, or as its logo. */
  async function putPicture(box: string, file: File): Promise<void> {
    const land = lander();
    const ref = box === 'logo' ? await addSiteLogo(file) : await addSitePhoto(file, { canUpload: stripeVerified === true, gatewayUrl });
    const landed = land((on) => {
      if (box === 'logo') { on.theme.logoSwarmRef = ref; return true; }
      const part = findPart(on, box);
      if (part?.kind !== 'image') return false;
      part.ref = ref;
      part.alt ||= file.name.replace(/\.[^.]+$/, '').slice(0, 160);
      return true;
    });
    if (!landed) throw new Error('That picture was not added. Add it again.');
  }
  async function onSiteEdit(edit: SiteEdit, say: (text: string) => void): Promise<void> {
    if (edit.op === 'undo' || edit.op === 'redo') return stepBack(edit.op === 'redo');
    if (edit.op === 'open') {
      if (edit.show) mobilePreviewOpen = false;
      else if (mobilePreviewOpen) return;
      tab = 'pages';
      openSection = { id: edit.id };
      return;
    }
    if (edit.op === 'photo') {
      if (!(edit.file instanceof File) || edit.item === 'logo') return; // the page asks for its own boxes only
      try {
        await putPicture(edit.item, edit.file);
      } catch (err) {
        say(err instanceof Error && err.message ? err.message : 'Could not add that photo');
      }
      return;
    }
    const made = applySiteEdit(site, edit, () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`);
    if (made && !mobilePreviewOpen) { tab = 'pages'; openSection = { id: made }; }
    showNow();
  }

  // Debounced snapshot pushed to the inline preview iframe on every edit. The
  // synchronous buildPreviewData() call is what establishes deep reactivity on
  // the whole draft; only the assignment is deferred.
  let previewData = $state('');
  const canvasPhotos = $derived(previewPhotos(site));
  let mobilePreviewOpen = $state(false);
  let canvasWide = $state(false);
  let tabBarH = $state(46); // measured — the sticky canvas sits exactly below it

  const CANVAS_COLLAPSED_KEY = 'woco:builder-canvas-collapsed';
  let canvasCollapsed = $state(
    typeof window !== 'undefined' && localStorage.getItem(CANVAS_COLLAPSED_KEY) === '1'
  );
  function setCanvasCollapsed(v: boolean): void {
    canvasCollapsed = v;
    try { localStorage.setItem(CANVAS_COLLAPSED_KEY, v ? '1' : '0'); } catch { /* quota */ }
  }

  $effect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(min-width: 1100px)');
    canvasWide = mq.matches;
    const onchange = (e: MediaQueryListEvent) => { canvasWide = e.matches; if (e.matches) mobilePreviewOpen = false; };
    mq.addEventListener('change', onchange);
    return () => mq.removeEventListener('change', onchange);
  });

  $effect(() => {
    if (screen !== 'builder') return;
    const snap = buildPreviewData();
    const id = site.siteId;
    const design = designText();
    const t = setTimeout(() => {
      if (historyOf !== id) { historyOf = id; history.start(design); } else history.record(design);
      markHistory();
      previewData = snap;
      lastPreviewData = snap;
    }, 180);
    return () => clearTimeout(t);
  });

  /** Sentinel errors for the gates the SERVER may raise on a deploy. The client
   * never pre-decides: with free hosting on, most publishes need no batch at
   * all, so the old "check batch, open the purchase modal first" flow blocked
   * users the server was happy to host for free. */
  class BatchPurchaseNeeded extends Error {}
  class StripeVerificationNeeded extends Error {}

  /** Open the batch purchase modal; resolves true once purchased, false if closed. */
  function requestBatchPurchase(): Promise<boolean> {
    purchaseOpen = true;
    return new Promise<boolean>((resolve) => {
      pendingPurchaseResolve = resolve;
    });
  }

  let pendingPurchaseResolve: ((ok: boolean) => void) | null = $state(null);

  function handlePurchaseClose() {
    purchaseOpen = false;
    pendingPurchaseResolve?.(false);
    pendingPurchaseResolve = null;
  }

  function handlePurchased() {
    purchaseOpen = false;
    pendingPurchaseResolve?.(true);
    pendingPurchaseResolve = null;
  }

  /** Say what happened to the site's name, in the site's own words. A name
   *  already on this site follows the publish with nothing to sign, but not at
   *  once, and "Published" next to an unchanged page reads as a lost publish. */
  function describeDeploySubEns(
    s: DeploySiteResult['subEns'],
  ): { tone: 'info' | 'warn'; text: string } | null {
    if (s?.status === 'ok') {
      return { tone: 'info', text: `${subEnsName(s.label)} shows this version in ${NAME_SHOWS_PUBLISH_AFTER}.` };
    }
    if (!s || s.status !== 'skipped') return null;
    const d = describeSubEnsError({ error: s.reason });
    const detail = subEnsErrorDetail(d);
    return { tone: 'warn', text: `${subEnsName(s.label)}: ${d.title}${detail ? ` ${detail}` : ''}` };
  }

  // A site with events sells tickets, and nothing sells until the organiser has
  // confirmed their privacy notice (the server refuses every hold and checkout).
  // Asked before deploying such a site, with a way through: publishing is allowed.
  let noticePrompt = $state<Exclude<OwnNoticeStatus, 'confirmed'> | null>(null);
  let noticeChecking = $state(false);
  let publishBeforeNotice = false;

  async function noticeLetsPublish(): Promise<boolean> {
    if (siteEvents.length === 0 || publishBeforeNotice) return true;
    noticeChecking = true;
    try {
      const status = await ownNoticeStatus();
      noticePrompt = status === 'confirmed' ? null : status;
      return status === 'confirmed';
    } finally {
      noticeChecking = false;
    }
  }

  function showPublishError(err: unknown) {
    publishError = err instanceof Error ? err.message : 'Publish failed';
    publishState = 'error';
    setTimeout(() => {
      // The button only: the reason stays to be read. And never a publish started since.
      if (publishState === 'error') publishState = 'idle';
    }, 5000);
  }

  /**
   * A draft is started before sign-in, under a placeholder id. Its first save
   * gives it the id derived from the account (owned-site-id.ts), before anything
   * is signed or stored under the placeholder.
   */
  function adoptOwnedSiteId() {
    if (!auth.parent) return;
    const placeholder = site.siteId;
    const live = siteIsLive(
      mySites.find((r) => r.siteId === placeholder),
      localStorage.getItem(`woco:site-content-hash:${placeholder}`) !== null ||
        cacheGet<Site>(cacheKey.siteConfig(placeholder)) !== null,
    );
    const id = siteIdForSave(placeholder, auth.parent, live);
    if (id === placeholder) return;
    site.siteId = id;
    site.eventsIndexTopic = siteEventsIndexTopic(id);
    // The draft moves to its real id: written first, so it is never in neither place.
    if (keepDraft()) dropDraft(draftOwner, placeholder);
    if (isLinkSiteId(placeholder)) rememberMadeFrom(draftOwner, placeholder, id);
    else forgetMadeFrom(draftOwner, placeholder);
    moveSent(auth.parent, placeholder, id);
    // The draft's card on My Sites, if it has one, is under the placeholder.
    if (mySites.some((r) => r.siteId === placeholder)) {
      mySites = mySites.filter((r) => r.siteId !== placeholder);
      saveMySites(auth.parent, mySites);
    }
  }

  /** The tap's passkey sheet is open, before `publishState` says publishing: a second
   *  tap would otherwise start a second publish behind the same sheet. */
  let publishArming = false;

  /** Ask Stripe again and, if this account is not verified, open its set-up. True = carry on.
   *  An answer that can't be read carries on: the server checks every save anyway. */
  async function stripeLetsPublish(): Promise<boolean> {
    const account = gateAccount;
    const s = await getStripeAccountStatus().catch(() => null);
    if (!s?.ok || account !== gateAccount) return account === gateAccount;
    recordStripeVerdict(account, s.onboardingComplete === true);
    if (s.onboardingComplete) return true;
    stripeModalOpen = true;
    return false;
  }

  /** The website these changes were made to, before another design took its place and they were kept apart. */
  const madeTo = $derived.by(() => {
    void draftsVersion;
    return isLinkSiteId(site.siteId) ? null : siteMadeFrom(gateAccount, site.siteId);
  });
  /** Somebody sent this design, or it was kept apart, and where it goes has not been said: a website of its own, or one they have. */
  const unplaced = $derived(!fromLink?.inPlace && !isOwnedSiteIdShape(site.siteId) && (fromLink?.sent === true || madeTo !== null));
  let secondAgreed = -1;
  const mayBeForAnother = () => unplaced && secondAgreed !== design;
  const onlineSites = $derived(mySites.filter((r) => siteIsLive(r, false)));
  /** The websites it can go on: somebody's own changes only on the one they were made to. */
  const placesForIt = $derived(fromLink?.sent ? onlineSites : onlineSites.filter((r) => r.siteId === madeTo));
  let whichAsked = $state(0);
  /** Publishing makes a second website, and a new look is mostly for the first: asked once, before anything else. */
  function asksWhichWebsite(): boolean {
    if (!mayBeForAnother() || placesForIt.length === 0) return false;
    mobilePreviewOpen = false;
    whichAsked++;
    return true;
  }

  /**
   * From the press of Publish to its end, its sign-in and checks included. The publish reads
   * the design on screen as it goes, so no other may take its place until it is over.
   */
  let publishPressed = $state(false);
  async function pressPublish() {
    if (publishPressed) return;
    publishPressed = true;
    try {
      await handlePublish();
    } finally {
      publishPressed = false;
    }
  }

  async function handlePublish() {
    if (publishState === 'publishing' || subEnsPointing || publishArming) return;
    publishError = '';
    if (photosComing() > 0) return showPublishError(new Error('a picture is still being added. Publish again in a moment.'));
    if (outsideToCheck.length > 0) {
      addressesUrged++;
      return;
    }
    // Published from another tab meanwhile, and not on screen here yet: said once, as after a sign-in.
    const knewOfFirst = madeBefore;
    draftsVersion++;
    if (madeBefore && !knewOfFirst) {
      showPublishError(new Error(MADE_BEFORE));
      return;
    }
    if (asksWhichWebsite()) return;
    const pressedSite = site.siteId;
    // Known unverified: Stripe before any passkey sheet. Nothing is read here - a wait
    // would cost the tap its sheet - and the set-up window asks Stripe again itself.
    if (auth.isConnected && auth.hasSession && stripeVerified === false) {
      stripeModalOpen = true;
      return;
    }
    // First, while the tap still lets a passkey sheet open (the notice check below reads
    // the network): the confirm, and the key that signs the name's pointer later. Not
    // signed in yet, the sign-in is that sheet.
    if (auth.isConnected && auth.hasSession) {
      publishArming = true;
      try {
        await auth.ensureOrganiserUnlock({ holderKey: !!siteNameToPoint });
      } catch (err) {
        showPublishError(err);
        return;
      } finally {
        publishArming = false;
      }
    }

    if (!auth.isConnected) {
      const pressed = isLinkSiteId(site.siteId) ? draftText() : null;
      const ok = await loginRequest.request();
      if (!ok) return;
      await tick(); // the account's own drafts are in
      if (gone) return;
      // This account opened the same link before: what they pressed Publish on is not all there is.
      if (pressed !== null && (draftText() !== pressed || madeBefore)) {
        showPublishError(new Error(madeBefore
          ? MADE_BEFORE
          : 'you had already started this website on this account, so that version is open now. Look it over, then publish.'));
        return;
      }
    }
    if (!auth.hasSession) {
      const ok = await auth.ensureSession();
      if (!ok) return;
    }
    // A list not read yet would be saved over with this one site in it.
    const list = auth.parent ? loadMySites(auth.parent.toLowerCase()) : null;
    if (mayBeForAnother()) {
      await list;
      if (gone || site.siteId !== pressedSite || asksWhichWebsite()) return;
      if (listRead !== gateAccount) return showPublishError(new Error('the list of your websites could not be read just now. Try again in a moment.'));
    }
    if (stripeVerified !== true && !(await stripeLetsPublish())) return;
    if (!(await noticeLetsPublish())) return;
    // A change of account meanwhile puts another design on screen.
    if (gone || site.siteId !== pressedSite || outsideToCheck.length > 0) return;

    const publisher = draftOwner;
    publishState = 'publishing';
    publishWaitNote = '';
    publishAbort?.abort();
    const abort = new AbortController();
    publishAbort = abort;
    /** Storage refused a first save for about a minute: say so, the retry is automatic. */
    const retry = {
      signal: abort.signal,
      onWait: () => { publishWaitNote = 'Saving your site… (this can take about a minute the first time)'; },
    };
    subEnsNotice = null;
    subEnsPointer = null;
    subEnsPointerNote = null;
    subEnsPointerFeed = null;
    deployedUrl = '';
    let signedWith: string | null = null;

    /** The id this publish is for. Its own passkey sheet and uploads take time: the account may
     *  change under them, and undo may bring back an address that was taken out. */
    let goingOut = pressedSite;
    const stillThatSite = () => {
      if (gone || site.siteId !== goingOut) throw new Error('the website on screen changed, so nothing went online.');
      if (outsideToCheck.length === 0) return;
      addressesUrged++;
      throw new Error('a button leads to an address you have not agreed to yet. Check it, then publish again.');
    };

    /** Photo uploads → publish config/feeds → deploy. Throws the sentinel errors
     * above when the server raises a gate, so the outer flow can react (open
     * the right modal) and retry. */
    const publishSequence = async () => {
      await auth.ensureOrganiserUnlock();
      if ((notOnline || isOnline(site.siteId)) && !(await addNewerEvents())) {
        throw new Error('the events on your website could not be read just now. Try again in a moment.');
      }
      stillThatSite();
      adoptOwnedSiteId();
      goingOut = site.siteId;
      await uploadHeldPhotos(site, async (dataUrl) => {
        const imgRes = await uploadSiteImage(dataUrl, gatewayUrl);
        if (imgRes.ok && imgRes.data) return imgRes.data.imageRef;
        if (imgRes.code === 'BATCH_PURCHASE_REQUIRED') throw new BatchPurchaseNeeded();
        if (imgRes.code === 'STRIPE_VERIFICATION_REQUIRED') throw new StripeVerificationNeeded(imgRes.error);
        throw new Error(imgRes.error ?? 'Photo upload failed');
      });

      // Phase B: with a content-feed signer the site config becomes a
      // CLIENT-OWNED SOC (null → legacy platform-written path).
      const feedSigner = await auth.getContentFeedSigner();
      // A page may be on its way out again by itself (creator/pages): this one waits for it.
      return withPublishLock(() => putOnline(feedSigner));
    };

    const putOnline = async (feedSigner: Awaited<ReturnType<typeof auth.getContentFeedSigner>>) => {
      stillThatSite();
      // One copy for every step below: a change made from here on belongs to the next publish.
      const sent = { site: $state.snapshot(site) as Site, events: $state.snapshot(siteEvents) as SiteEventEntry[] };
      const { readSiteEvents, withPublishedNames } = await import('../../api/site-events.js');
      // One WoCo holds, opened by its id too: this copy may have no feed noted for it. A draft is not in the list.
      const held = !!feedHash || mySites.some((r) => r.siteId === sent.site.siteId);
      if (feedSigner && held) sent.site = await withPublishedNames(sent.site, feedSigner.address);
      // Without a feed signer the settings have no room for the addresses its events keep.
      const read = feedSigner ? await readSiteEvents(sent.site, sent.events) : null;
      if (read && !read.ok) throw read.code === 'STRIPE_VERIFICATION_REQUIRED' ? new StripeVerificationNeeded(read.error) : new Error(read.error);
      stillThatSite();
      if (read?.data) sent.site.eventNames = site.eventNames = read.data.names;
      const feedRes = await publishSite(sent.site, sent.events, feedSigner, gatewayUrl, retry);
      publishWaitNote = '';
      if (feedRes.code === 'STRIPE_VERIFICATION_REQUIRED') throw new StripeVerificationNeeded(feedRes.error);
      if (!feedRes.ok) throw new Error(feedRes.error ?? 'Publish failed');

      // parentAddress: build the site here on the shared runtime (#1032); the server checks it.
      const deployRes = await deploySite(sent.site.siteId, { apiUrl: API_URL, gatewayUrl, wocoAppUrl: WOCO_APP_URL, site: sent.site, events: read?.data?.copies, settingsVersion: feedRes.settingsVersion, parentAddress: auth.parent }, feedSigner, retry);
      publishWaitNote = '';
      if (!deployRes.ok || !deployRes.data) {
        if (deployRes.code === 'BATCH_PURCHASE_REQUIRED') throw new BatchPurchaseNeeded();
        if (deployRes.code === 'STRIPE_VERIFICATION_REQUIRED') throw new StripeVerificationNeeded(deployRes.error);
        throw new Error(deployRes.ok ? 'Deploy returned no data' : (deployRes.error ?? 'Deploy failed'));
      }
      // deploySite signed the site feed's update with this key: the feed a name may follow.
      signedWith = deployRes.data.multisiteFeed && feedSigner ? feedSigner.address : null;
      return { deployed: deployRes.data, sent };
    };

    try {
      let result;
      try {
        result = await publishSequence();
      } catch (err) {
        if (err instanceof BatchPurchaseNeeded) {
          const purchased = await requestBatchPurchase();
          if (!purchased) {
            // User cancelled the purchase modal — not an error, just a no-op.
            publishState = 'idle';
            return;
          }
          result = await publishSequence();
        } else if (err instanceof StripeVerificationNeeded) {
          // Free hosting needs a verified Stripe account — open the connect
          // modal; the user verifies there and publishes again.
          stripeModalOpen = true;
          throw new Error(err.message || 'Free hosting requires a verified Stripe account.');
        } else {
          throw err;
        }
      }

      const { deployed, sent } = result;
      // Said to be out of date until it is asked again.
      if (pageRefresh.stuck.length > 0) pageRefresh.soon();
      localStorage.setItem(`woco:site-content-hash:${sent.site.siteId}`, deployed.contentHash);
      // Online, but the account on screen is no longer the one it belongs to: its list is not touched.
      if (draftOwner !== publisher) {
        dropDraft(publisher, sent.site.siteId);
        publishState = 'idle';
        return;
      }

      subEnsNotice = describeDeploySubEns(deployed.subEns);
      subEnsPointer = deployed.subEns?.status === 'awaiting_signature' ? deployed.subEns : null;
      if (deployed.subEns?.status === 'ok') setFollowingName(deployed.subEns.label);
      subEnsPointerFeed = signedWith ? { owner: signedWith, topic: multisiteFeedTopic(sent.site.siteId) } : null;
      if (subEnsPointer) void pointSiteName(subEnsPointer);
      deployedUrl  = deployed.siteUrl;
      deployedHash = deployed.contentHash;
      if (deployed.feedManifestHash) {
        feedHash = deployed.feedManifestHash;
        localStorage.setItem(FEED_HASH_KEY, feedHash);
      }
      localStorage.setItem(LAST_SITE_KEY, sent.site.siteId);

      upsertSiteRecord({
        siteId: sent.site.siteId,
        brandName: sent.site.theme.brandName || 'Untitled site',
        logoSwarmRef: sent.site.theme.logoSwarmRef,
        accentColor: sent.site.theme.palette.accent,
        feedHash: feedHash || deployed.feedManifestHash,
        deployedUrl: deployed.siteUrl,
        publishedAt: Date.now(),
        updatedAt: Date.now(),
        // Present either way: a server build (a full copy) clears an older link.
        runtimeVersion: deployed.runtimeVersion,
      });

      // Refresh the instant-open copy — what was just published IS the latest.
      cacheSet(cacheKey.siteConfig(sent.site.siteId), sent.site, TTL.SITE_CONFIG);
      cacheSet(cacheKey.siteEventsIndex(sent.site.siteId), sent.events, TTL.SITE_CONFIG);
      // WoCo holds it now: the copy here is no longer the only one. Changes made while it went
      // out stay a draft, with their list to go through.
      notOnline = null;
      onlineEvents = [...new Set([...onlineEvents, ...eventIds(sent.events)])];
      if (JSON.stringify([$state.snapshot(site), $state.snapshot(siteEvents)]) === JSON.stringify([sent.site, sent.events])) {
        fromLink = null;
        savedAs = draftText();
        dropDraft(draftOwner, sent.site.siteId);
      } else {
        if (fromLink) fromLink.inPlace = undefined; // it is that website now
        draftUnsaved = !keepDraft();
      }

      // Manifest feed log (fire-and-forget; no-op without a feed signer). The
      // superseded deploy's contentHash is displaced → trash by the merge.
      void logFeedToManifest({
        kind: "site",
        topic: siteConfigTopic(sent.site.siteId),
        label: sent.site.theme.brandName || 'Untitled site',
        siteMeta: {
          contentHash: deployed.contentHash,
          ...(deployed.feedManifestHash ? { feedManifestHash: deployed.feedManifestHash } : {}),
        },
        target: feedRouteFor(gatewayUrl).target,
      });

      publishState = 'done';
      leaveLink();
    } catch (err) {
      // The builder is gone (or a new publish replaced this one): nothing to show.
      if (abort.signal.aborted) return;
      showPublishError(err);
    } finally {
      if (publishAbort === abort) {
        publishAbort = null;
        publishWaitNote = '';
      }
    }
  }

  /**
   * Point the site's name with no second tap: the Publish tap confirmed it's the holder
   * and put the key in memory, so this signs silently and asks for nothing. Anything
   * short of done leaves the button; a target that is not this account's feed is
   * refused with no button.
   */
  async function pointSiteName(p: Extract<SiteDeploySubEns, { status: 'awaiting_signature' }>) {
    // The organiser can open another site while this runs: its result is this site's.
    const siteId = site.siteId;
    const feed = subEnsPointerFeed;
    const kernelKind = auth.kind === 'passkey' || auth.kind === 'web3auth';
    if (!feed || p.feedOwner !== 'client' || !auth.isAccountOwner || !kernelKind) return;
    subEnsPointing = true;
    try {
      const { autoPointName } = await import('../../sub-ens/auto-pointer.js');
      const outcome = await autoPointName(p.label, p.target, feed, (typed) => auth.signTypedDataAsHolder(typed, { silent: true }));
      if (outcome.kind === 'done') setFollowingName(p.label, siteId);
      if (site.siteId !== siteId) return;
      if (outcome.kind === 'done') {
        subEnsPointer = null;
        subEnsNotice = { tone: 'info', text: `${subEnsName(p.label)} now points at this site. It follows every publish from here.` };
      } else if (outcome.kind === 'refused') {
        subEnsPointer = null;
        subEnsNotice = { tone: 'warn', text: outcome.error instanceof Error ? outcome.error.message : "Couldn't point the domain" };
      } else if (outcome.error instanceof ApiError) {
        // Only the relay's refusals say something to act on (see SiteBuilder).
        const d = subEnsErrorFrom(outcome.error, "Couldn't point the domain");
        const detail = subEnsErrorDetail(d);
        subEnsPointerNote = `${d.title}${detail ? ` ${detail}` : ''}`;
      } else if (outcome.error) {
        console.warn('[sub-ens] background pointer handed to the button:', outcome.error);
      }
    } catch (e) {
      console.error('[sub-ens] background pointer failed:', e);
    } finally {
      subEnsPointing = false;
    }
  }

  /** The claim tap on a published site: the key that signs the name's pointer, loaded
   *  while the tap still lets a passkey sheet open, as the Publish tap does. */
  async function armClaimPointer(label: string) {
    if (!feedHash || label === followingName || !auth.isConnected || !auth.hasSession || !auth.isAccountOwner) return;
    try {
      await auth.ensureOrganiserUnlock({ holderKey: true });
    } catch {
      // Declined: the claim still goes ahead, and the name waits for its button.
    }
  }

  /**
   * A name claimed or picked for a site that is already published points at it now,
   * not on the next publish, which until then left it serving nothing (owner
   * 2026-10-23). The Publish tap's pointer (`pointSiteName`), with its target worked
   * out here - the site's feed under this account's own signer - instead of handed
   * back by a deploy. Never published, or published under another key: the next
   * publish points it, as before.
   */
  async function pointClaimedName(label: string) {
    const siteId = site.siteId;
    const manifest = feedHash.replace(/^0x/, '').toLowerCase();
    if (!manifest || label === followingName || !auth.isAccountOwner) return;
    // A publish already tapped (its sheet, its notice check) carries the label into its
    // deploy, which points the name itself.
    if (publishState === 'publishing' || subEnsPointing || publishArming || noticeChecking) return;
    // Publish waits from here: its deploy would point the same name.
    subEnsPointing = true;
    let feed: { owner: string; topic: string } | null = null;
    try {
      const owner = await auth.getContentFeedSignerAddress();
      const { feedManifestFor } = await import('../../swarm/feed-manifest-address.js');
      const topic = multisiteFeedTopic(siteId);
      if (owner && feedManifestFor(owner, topic) === manifest) feed = { owner, topic };
    } catch (e) {
      console.error('[sub-ens] claimed name not pointed:', e);
    } finally {
      subEnsPointing = false;
    }
    if (!feed || site.siteId !== siteId) return;
    subEnsNotice = null;
    subEnsPointerNote = null;
    subEnsPointerFeed = feed;
    subEnsPointer = { label, status: 'awaiting_signature', target: manifest, feedOwner: 'client' };
    await pointSiteName(subEnsPointer);
  }

  /** What is on screen next has not been published: nothing of the last site's stays up. */
  function clearPublished() {
    deployedUrl = '';
    feedHash = '';
    publishState = 'idle';
    publishError = '';
    subEnsNotice = null;
    subEnsPointer = null;
    subEnsPointerNote = null;
    subEnsPointerFeed = null;
    localStorage.removeItem(FEED_HASH_KEY);
  }

  /** Enter the builder with a loaded site + events, stamping all the per-site
   *  localStorage anchors the rest of the flow relies on. */
  function enterBuilder(rec: MySiteRecord, loaded: Site, events: SiteEventEntry[] | null, origin: SiteLinkOrigin | null = null, online?: string[]) {
    leaveLink();
    show(loaded, events ?? [], origin, online);
    localStorage.setItem(LAST_SITE_KEY, rec.siteId);
    localStorage.setItem(FEED_HASH_KEY, rec.feedHash ?? '');
    feedHash = rec.feedHash ?? '';
    deployedUrl = rec.deployedUrl ?? '';
    deployedHash =
      localStorage.getItem(`woco:site-content-hash:${rec.siteId}`) ??
      (rec.deployedUrl ?? '').match(/\/bzz\/([a-f0-9]{64})\//)?.[1] ??
      '';
    // Another site: the last one's name state is not this one's.
    subEnsNotice = null;
    subEnsPointer = null;
    subEnsPointerNote = null;
    subEnsPointerFeed = null;
    screen = 'builder';
    tab = 'brand';
  }

  /** Open a site from the My Sites registry.
   *
   *  Fast path: a locally known copy (instant-open cache from a previous open/
   *  publish, or the on-device draft) opens the builder IMMEDIATELY; the
   *  published copy is fetched in the background and swapped in only while the
   *  user hasn't edited yet — an edit made in those first seconds always wins.
   *
   *  Slow path (first open on this device): blocking fetch with card spinner. */
  async function handleOpenSite(rec: MySiteRecord) {
    openError = '';
    publishState = 'idle';
    publishError = '';
    // What was changed here and never published is nowhere else.
    const draft = readDraft(draftOwner, rec.siteId);
    if (draft) {
      enterBuilder(rec, draft.site, draft.events, draft.link, draft.online ?? []);
      if (siteIsLive(rec, false) || isOnline(rec.siteId) || draft.link?.inPlace) {
        notOnline = { kept: '' };
        void addNewerEvents();
      }
      return;
    }
    const cachedSite = cacheGet<Site>(cacheKey.siteConfig(rec.siteId));

    if (cachedSite) {
      const cachedEvents =
        cacheGet<SiteEventEntry[]>(cacheKey.siteEventsIndex(rec.siteId)) ?? [];
      enterBuilder(rec, cachedSite, cachedEvents);
      const openedSite = JSON.stringify($state.snapshot(site));
      const openedEvents = JSON.stringify($state.snapshot(siteEvents));

      void (async () => {
        const [siteRes, eventsRes] = await Promise.all([
          loadSite(rec.siteId),
          getSiteEvents(rec.siteId),
        ]);
        if (siteRes.ok && siteRes.data) {
          cacheSet(cacheKey.siteConfig(rec.siteId), siteRes.data, TTL.SITE_CONFIG);
          if (
            site.siteId === rec.siteId && screen === 'builder' &&
            JSON.stringify($state.snapshot(site)) === openedSite
          ) {
            show(siteRes.data, $state.snapshot(siteEvents), null, onlineEvents);
          }
        }
        if (eventsRes.ok && eventsRes.data) {
          cacheSet(cacheKey.siteEventsIndex(rec.siteId), eventsRes.data.events, TTL.SITE_CONFIG);
          if (
            site.siteId === rec.siteId && screen === 'builder' &&
            JSON.stringify($state.snapshot(siteEvents)) === openedEvents
          ) {
            const untouched = draftText() === savedAs;
            siteEvents = eventsRes.data.events;
            onlineEvents = eventIds(siteEvents);
            if (untouched) savedAs = draftText();
          }
        }
      })();
      return;
    }

    openingId = rec.siteId;
    try {
      const [siteRes, eventsRes] = await Promise.all([
        loadSite(rec.siteId),
        getSiteEvents(rec.siteId),
      ]);

      const loaded = (siteRes.ok && siteRes.data) ? siteRes.data : null;
      if (!loaded) {
        openError = `“${rec.brandName}” hasn't been published yet and isn't saved on this device. Open it on the device where you created it, or start a new site.`;
        return;
      }
      cacheSet(cacheKey.siteConfig(rec.siteId), loaded, TTL.SITE_CONFIG);
      const events = (eventsRes.ok && eventsRes.data) ? eventsRes.data.events : null;
      if (events) cacheSet(cacheKey.siteEventsIndex(rec.siteId), events, TTL.SITE_CONFIG);
      enterBuilder(rec, loaded, events);
    } finally {
      openingId = undefined;
    }
  }

  /** Events put on the website from elsewhere join the ones here, which would take them off when published. False = they could not be read. */
  let eventsReadFor = 0;
  async function addNewerEvents(): Promise<boolean> {
    const id = site.siteId;
    const reading = ++eventsReadFor;
    const res = await getSiteEvents(id).catch(() => null);
    if (!res?.ok || !res.data) return false;
    if (reading !== eventsReadFor || site.siteId !== id) return true;
    const more = eventsAddedSince(siteEvents, res.data.events, onlineEvents);
    onlineEvents = [...new Set([...onlineEvents, ...eventIds(res.data.events)])];
    if (more.length > 0) siteEvents = [...siteEvents, ...more];
    return true;
  }

  let goingBack = $state(false);
  /** The design on screen is the old one, and the new one went back to their websites. */
  let wentBack = $state(-1);
  let backProblem = $state('');
  /** What is online takes the screen again. A design that stood in its place goes back to being one of its own. */
  async function backToOnline() {
    const id = site.siteId;
    const stoodIn = fromLink?.inPlace;
    if (publishPressed || goingBack || !notOnline) return;
    if (!stoodIn && !confirm(`Go back to “${site.theme.brandName || 'your website'}” as it is online? The changes you made on this device are deleted.`)) return;
    goingBack = true;
    backProblem = '';
    try {
      const [siteRes, eventsRes] = await Promise.all([loadSite(id), getSiteEvents(id)]);
      if (gone || site.siteId !== id || publishPressed) return;
      if (!siteRes.ok || !siteRes.data || !eventsRes.ok || !eventsRes.data) {
        backProblem = 'Your website could not be read just now. Please try again in a moment.';
        return;
      }
      // The link opened again while signed out may have left another copy under its id, with work in it.
      const apart = stoodIn && readDraft(draftOwner, stoodIn) ? crypto.randomUUID() : stoodIn;
      if (apart && !saveDraft(draftOwner, asOwnDesign($state.snapshot(site) as Site, apart), [], undefined, { ...$state.snapshot(fromLink)!, inPlace: undefined })) {
        backProblem = 'Your browser is out of space, so the new design could not be kept. Free up some space and try again.';
        return;
      }
      dropDraft(draftOwner, id);
      if (stoodIn) forgetMadeFrom(draftOwner, stoodIn);
      cacheSet(cacheKey.siteConfig(id), siteRes.data, TTL.SITE_CONFIG);
      cacheSet(cacheKey.siteEventsIndex(id), eventsRes.data.events, TTL.SITE_CONFIG);
      show(siteRes.data, eventsRes.data.events);
      if (stoodIn) wentBack = design;
      draftsVersion++;
    } finally {
      goingBack = false;
    }
  }

  /** The design on screen becomes the new look of a website that is online, or its changes go back on it. Nothing there changes until Publish. */
  async function takePlaceOf(rec: MySiteRecord) {
    const was = site.siteId;
    const owner = draftOwner;
    if (publishPressed || !unplaced) return;
    const sentOne = fromLink?.sent === true;
    const [siteRes, eventsRes] = await Promise.all([loadSite(rec.siteId), getSiteEvents(rec.siteId)]);
    if (gone || publishPressed || site.siteId !== was || draftOwner !== owner) return;
    // Both, or neither: published without its events, the website would lose them.
    if (!siteRes.ok || !siteRes.data || !eventsRes.ok || !eventsRes.data) throw new Error(`“${rec.brandName}” could not be read just now. Please try again in a moment.`);
    const earlier = readDraft(owner, rec.siteId);
    const now = $state.snapshot(site) as Site;
    const next = sentOne ? inPlaceOf(siteRes.data, now) : backOnto(siteRes.data, now);
    const origin: SiteLinkOrigin | null = sentOne ? { ...$state.snapshot(fromLink)!, inPlace: was } : $state.snapshot(fromLink);
    // Their own changes come with the events they had put on or taken off.
    const online = eventsRes.data.events;
    const events = sentOne ? online : [...$state.snapshot(siteEvents) as SiteEventEntry[], ...eventsAddedSince(siteEvents, online, onlineEvents)];
    const seen = sentOne ? eventIds(online) : [...new Set([...onlineEvents, ...eventIds(online)])];
    const full = () => new Error('Your browser is out of space, so this could not be done. Free up some space and try again.');
    // Changes to it that never went online are kept apart, or this would be written over them.
    // Another design that stood here is its own link's again, and can be put on a website once more.
    const stood = earlier?.link?.inPlace;
    if (earlier) {
      const id = stood && stood !== was && !readDraft(owner, stood) ? stood : crypto.randomUUID();
      if (!saveDraft(owner, asOwnDesign(earlier.site, id), stood ? [] : earlier.events, earlier.updatedAt, earlier.link && { ...earlier.link, inPlace: undefined }, stood ? [] : earlier.online)) throw full();
      if (!stood) rememberMadeFrom(owner, id, rec.siteId);
    }
    if (!saveDraft(owner, next, events, undefined, origin, seen)) throw full();
    if (stood) forgetMadeFrom(owner, stood);
    // At once, not at Publish: the link opened again tomorrow leads to the work done here.
    if (sentOne) rememberMadeFrom(owner, was, rec.siteId);
    else forgetMadeFrom(owner, was);
    dropDraft(owner, was);
    enterBuilder(rec, next, events, origin, seen);
    notOnline = { kept: !earlier ? '' : stood ? 'The design that was here is in “Your websites”, if you want it later.' : 'Changes you had made to your website and not published are in “Your websites”. Open them there to put them back.' };
    backProblem = '';
    tab = 'pages';
    draftsVersion++;
    await tick();
    document.getElementById('not-online')?.focus();
  }

  let listRead = $state('');
  async function listForPlace() {
    if (!auth.isConnected && !(await loginRequest.request())) return;
    await tick();
    if (!auth.parent) return;
    await loadMySites(auth.parent.toLowerCase());
    if (auth.hasSession && listRead !== gateAccount) throw new Error('Your websites could not be read just now. Please try again in a moment.');
  }

  let needHand = $state(false);
  let handFields = $state(noFields());
  let sending = $state(false);
  let sendNote = $state('');
  /** An AI's design, not yet on a website: the AI's own link opens it for anybody. */
  const aiLinkOpensIt = $derived(!!fromLink && !fromLink.sent && !fromLink.inPlace);
  async function pressSend() {
    sendNote = '';
    if (publishPressed) return;
    if (photosComing() > 0) {
      sendNote = 'A photo is still being added. Try again in a moment.';
      return;
    }
    if (!auth.isConnected && !(await loginRequest.request())) return;
    if (!auth.hasSession && !(await auth.ensureSession())) return;
    await tick();
    if (gone || screen !== 'builder') return;
    if (stripeVerified !== true && !(await stripeLetsPublish())) return;
    sending = true;
  }

  /** Start a brand-new site — open template picker so user chooses style first. */
  function handleNewSite() {
    leaveLink();
    clearPublished();
    show(blankSite(), []);
    screen = 'builder';
    tab = 'template'; // show template picker first on new sites
  }

  /** Advanced: load a site by raw Site ID (for cross-device recovery). */
  async function handleLoadById(id: string) {
    const [siteRes, eventsRes] = await Promise.all([
      loadSite(id),
      getSiteEvents(id),
    ]);
    if (!siteRes.ok || !siteRes.data) {
      throw new Error(siteRes.error ?? 'Site not found');
    }
    leaveLink();
    show(siteRes.data, eventsRes.ok && eventsRes.data ? eventsRes.data.events : []);
    localStorage.setItem(LAST_SITE_KEY, id);
    cacheSet(cacheKey.siteConfig(id), siteRes.data, TTL.SITE_CONFIG);
    if (eventsRes.ok && eventsRes.data) {
      cacheSet(cacheKey.siteEventsIndex(id), eventsRes.data.events, TTL.SITE_CONFIG);
    }

    // Add to registry so it shows on My Sites
    upsertSiteRecord({
      siteId: id,
      brandName: siteRes.data.theme?.brandName || 'Loaded site',
      logoSwarmRef: siteRes.data.theme?.logoSwarmRef,
      accentColor: siteRes.data.theme?.palette?.accent ?? '#6366f1',
      updatedAt: Date.now(),
    });

    feedHash = '';
    deployedUrl = '';
    screen = 'builder';
    tab = 'brand';
  }

  /** A design from a link is theirs once they have opened it, changed or not, however they leave it; and one a picture is still coming to has to be kept for it. */
  function keepUnsaved() {
    if (screen === 'builder' && savedAs && (fromLink || photosComing() > 0)) {
      draftUnsaved = !keepDraft();
    }
  }

  function goToMySites() {
    if (publishPressed) return;
    keepUnsaved();
    leaveLink();
    // Refresh the card of a site WoCo holds; an unpublished one is listed from its draft.
    if (mySites.some((r) => r.siteId === site.siteId)) {
      upsertSiteRecord({
        siteId: site.siteId,
        brandName: site.theme.brandName || 'Untitled site',
        ...(isHeld(site.theme.logoSwarmRef) ? {} : { logoSwarmRef: site.theme.logoSwarmRef }),
        accentColor: site.theme.palette.accent,
        updatedAt: Date.now(),
      });
    }
    screen = 'my-sites';
    publishState = 'idle';
  }

  function resetWithTemplate(templateId: TemplateId) {
    if (publishPressed) return;
    if (!confirm('Replace current draft with template defaults?')) return;
    // Agreed to above; a published site keeps its own copy on WoCo.
    dropDraft(draftOwner, site.siteId);
    leaveLink();
    clearPublished();
    show(blankSite(templateId), []);
    tab = 'brand';
  }

  type TabId = 'template' | 'brand' | 'pages' | 'nav' | 'events' | 'shop' | 'domain';

  const TABS: { id: TabId; label: string }[] = [
    { id: 'template', label: 'Template' },
    { id: 'brand',    label: 'Brand' },
    { id: 'pages',    label: 'Pages' },
    { id: 'nav',      label: 'Navigation' },
    { id: 'events',   label: 'Events' },
    // Shop rail flagged off for launch (#124): the tab is not OFFERED, and that
    // is the whole intervention. A site that already carries shop data keeps it
    // — nothing is read, written or cleared here, so flipping the flag back
    // brings the tab and its existing data straight back.
    ...(FEATURES.shopAllowed ? [{ id: 'shop' as TabId, label: 'Shop' }] : []),
    { id: 'domain',   label: 'Domain' },
  ];

  // Per-site shopId — persisted in localStorage so it survives page reloads.
  let siteShopId = $state<string | null>(
    typeof window !== 'undefined' ? (localStorage.getItem(`woco:site-shopid:${untrack(() => site.siteId)}`) ?? null) : null,
  );
  $effect(() => {
    if (typeof window === 'undefined') return;
    if (siteShopId) localStorage.setItem(`woco:site-shopid:${site.siteId}`, siteShopId);
  });
</script>

<svelte:window onkeydown={onUndoKey} onstorage={onOtherTab} />

<div class="builder" inert={mobilePreviewOpen && screen === 'builder'} class:canvas-collapsed={canvasCollapsed} style:--tab-bar={`${tabBarH}px`}>
  {#if !auth.ready}
    <!-- Auth restoring from IndexedDB — avoid flashing the sign-in screen -->
    <div class="auth-loading" aria-label="Loading…"></div>

  {:else}
  {#if stripeVerified !== true && !arriving}
    {#key gateAccount}
      <BuilderStripeGate account={gateAccount} onverdict={recordStripeVerdict} />
    {/key}
  {/if}
  {#if draftUnsaved}
    <div class="draft-unsaved" role="alert">Your browser is out of space, so your latest changes aren't saved on this device. Free up some space, or publish before you close this page.</div>
  {/if}

  {#if screen === 'my-sites' && arriving}
    <SentOpening progress={arriving} problem={arriving.problem} final={arriving.final === true} onretry={() => { if (sent) openSentLink(sent); }} onleave={leaveLink} />
  {:else if screen === 'my-sites'}
    {#if madeFromLink}
      {@const again = madeFromLink}
      <div class="made-before" role="status">
        <p>You already made a website from this link.</p>
        <button onclick={() => openMadeSite(again.siteId)}>Open it</button>
        <button onclick={again.another}>Make another from the link</button>
      </div>
    {/if}
    <MySitesScreen
      sites={siteCards}
      ondelete={handleDeleteDraft}
      {siteNames}
      gatewayUrl={gatewayUrl}
      onopen={handleOpenSite}
      onnew={handleNewSite}
      onloadbyid={handleLoadById}
      loadingId={openingId}
      error={openError}
    />
    <div class="from-ai"><AiLinkBox about="website" /></div>
    <div class="from-ai">
      <div class="aside-row">
        <p>Rather have some help? We'll build it with you, free.</p>
        <button type="button" onclick={() => { needHand = true; }}>Need a hand?</button>
      </div>
    </div>

  {:else}
    <!-- Builder header -->
    <div class="tab-bar" bind:clientHeight={tabBarH}>
      <div class="tab-bar-left">
        <button class="back-btn" onclick={goToMySites} disabled={publishPressed} title={publishPressed ? 'Wait for the publish to finish' : 'Back to My Sites'}>
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M9 2L4 7l5 5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
          <span class="back-label">Sites</span>
        </button>

        <!-- Desktop: horizontal tab pills -->
        <nav class="tab-nav" aria-label="Builder sections">
          {#each TABS as t}
            <button
              class="tab-btn"
              class:active={tab === t.id}
              onclick={() => tab = t.id}
            >
              {t.label}
              {#if t.id === 'events' && siteEvents.length > 0}
                <span class="tab-badge">{siteEvents.length}</span>
              {/if}
            </button>
          {/each}
        </nav>

        <!-- Mobile: select dropdown -->
        <select
          class="tab-select-mobile"
          value={tab}
          onchange={(e) => { tab = (e.currentTarget as HTMLSelectElement).value as typeof tab; }}
          aria-label="Current section"
        >
          {#each TABS as t}
            <option value={t.id}>{t.label}{t.id === 'events' && siteEvents.length > 0 ? ` (${siteEvents.length})` : ''}</option>
          {/each}
        </select>
      </div>

      <div class="tab-bar-right">
        <button class="step-btn" disabled={!canUndo} onclick={() => stepBack()} title="Undo (Ctrl+Z)" aria-label="Undo">
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M5 2.5L2 5.5l3 3M2.5 5.5H8a3.5 3.5 0 010 7H5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <button class="step-btn" disabled={!canRedo} onclick={() => stepBack(true)} title="Redo (Ctrl+Shift+Z)" aria-label="Redo">
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M9 2.5l3 3-3 3M11.5 5.5H6a3.5 3.5 0 000 7h3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <button
          class="preview-btn"
          onclick={() => { if (canvasWide) openPreview(); else mobilePreviewOpen = true; }}
          title="Draft preview — only visible to you. Publish to get a shareable link."
        >
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M6 2H2v10h10V8M9 2h3v3M8 6l4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
          <span class="preview-label">{canvasWide ? 'Preview' : 'Edit on page'}</span>
        </button>
        <button
          class="publish-btn"
          class:publishing={publishState === 'publishing'}
          class:done={publishState === 'done'}
          class:error={publishState === 'error'}
          onclick={pressPublish}
          disabled={publishState === 'publishing' || subEnsPointing}
        >
          {#if publishState === 'publishing'}
            <span class="pub-spinner" aria-hidden="true"></span><span class="pub-label">Publishing…</span>
          {:else if publishState === 'done'}
            ✓ <span class="pub-label">Published</span>
          {:else if publishState === 'error'}
            ✗ <span class="pub-label">Failed</span>
          {:else}
            <span class="pub-label">Publish</span>
          {/if}
        </button>
      </div>
    </div>

    <div class="editor-split">
    <div class="editor-rail">

    <!-- No gateway link here: a site is shown at its WoCo name (#576). -->
    {#if feedHash}
      <div class="deploy-banner">
        <div class="deploy-row deploy-row--primary">
          <span class="deploy-label feed-label">Feed hash</span>
          <span class="deploy-siteid">{feedHash}</span>
          <button class="deploy-copy" onclick={() => navigator.clipboard.writeText(feedHash)} title="Copy feed hash">Copy</button>
          <span class="feed-hint">← stable · use this for a .eth domain you own</span>
        </div>
        {#if publishState === 'done' && (!site.subEnsLabel || siteNameCheck.state === 'not-owned')}
          <div class="deploy-row">
            <span class="deploy-label">Share</span>
            <button class="deploy-copy" onclick={() => { tab = 'domain'; }}>Get a free .woco.eth domain</button>
          </div>
        {/if}
      </div>
    {/if}

    {#if notOnline}
      <NotOnlineNote replaced={!!fromLink?.inPlace} kept={notOnline.kept} busy={goingBack} problem={backProblem} onback={backToOnline} />
    {/if}

    {#if fromLink && (!fromLink.hidden || outsideToCheck.length > 0)}
      <LinkSiteNote
        sent={fromLink.sent === true}
        todo={linkToDo}
        pictures={linkPictures}
        outside={outsideToCheck}
        unread={fromLink.unread}
        madeBefore={!!madeBefore}
        urge={addressesUrged}
        onshow={showPlace}
        onpicture={putPicture}
        onleaveout={(box, words) => {
          const pages = $state.snapshot(site.pages) as Site['pages'];
          leaveOut(site, box);
          leftOut = { design, words, pages, left: JSON.stringify(site.pages) };
          showNow();
        }}
        leftOut={canPutBack ? leftOut!.words : null}
        onputback={() => { if (leftOut) site.pages = leftOut.pages; leftOut = null; showNow(); }}
        onseen={(check) => { if (fromLink) fromLink.seen = [...(fromLink.seen ?? []), check]; }}
        onagree={() => { if (fromLink) fromLink.outside = afterAgreeing(fromLink, outsideToCheck); }}
        onopenmade={() => { if (madeBefore) openMadeSite(madeBefore); }}
        onhide={() => { if (fromLink) fromLink.hidden = true; }}
      />
    {/if}

    {#if wentBack === design}
      <div class="subens-notice" role="status"><span>This is your website as it is online. The new design is in “Your websites”, if you want it later.</span></div>
    {/if}

    {#if unplaced}
      {#key gateAccount}
        <TakePlace
          sites={placesForIt}
          own={!fromLink?.sent}
          unsaved={(r) => { void draftsVersion; return readDraft(gateAccount, r.siteId) !== null; }}
          urge={whichAsked}
          onsecond={() => { secondAgreed = design; void pressPublish(); }}
          nameOf={(r) => { const label = siteNames[(r.feedHash ?? '').toLowerCase()]; return label ? subEnsName(label) : null; }}
          listed={gateAccount !== '' && listRead === gateAccount}
          onlist={listForPlace}
          onpick={takePlaceOf}
        />
      {/key}
    {/if}

    {#if noticePrompt && publishState !== 'publishing'}
      <NoticeConfirmPrompt
        status={noticePrompt}
        what="site"
        checking={noticeChecking}
        onrecheck={() => void pressPublish()}
        onpublishanyway={() => { publishBeforeNotice = true; noticePrompt = null; void pressPublish(); }}
      />
    {/if}

    {#if publishState === 'publishing' && publishWaitNote}
      <div class="publish-wait-note" role="status">{publishWaitNote}</div>
    {/if}

    {#if publishState !== 'publishing' && publishError}
      <div class="publish-error-bar" role="alert">
        <span>Publish failed: {publishError}</span>
      </div>
    {/if}

    {#if subEnsNotice}
      <div class="subens-notice" class:subens-notice--warn={subEnsNotice.tone === 'warn'}>
        <span>{subEnsNotice.text}</span>
      </div>
    {/if}
    {#if subEnsPointer && subEnsPointing}
      <div class="subens-notice">
        <span>Pointing {subEnsName(subEnsPointer.label)} at this site…</span>
      </div>
    {:else if subEnsPointer}
      {@const pointer = subEnsPointer}
      <NamePointerPrompt
        label={pointer.label}
        target={pointer.target}
        targetIsFeed={true}
        feedOwner={pointer.feedOwner}
        feed={subEnsPointerFeed ?? undefined}
        note={subEnsPointerNote}
        purpose="site"
        ondone={() => setFollowingName(pointer.label)}
      />
    {:else if siteNameToPoint && publishState !== 'publishing'}
      <div class="subens-notice">
        <span>Publishing also points {subEnsName(siteNameToPoint)} at this site.</span>
      </div>
    {/if}

    <!-- Tab content -->
    <div class="tab-content" id="builder-tab">
      {#if tab === 'template'}
        <div class="from-ai rail"><AiLinkBox about="website" /></div>
        <TemplateTab
          currentTemplateId={site.templateId}
          onselect={resetWithTemplate}
        />
      {:else if tab === 'brand'}
        <BrandTab bind:site {gatewayUrl} />
      {:else if tab === 'pages'}
        <PagesTab bind:site {gatewayUrl} canUpload={stripeVerified === true} bind:page={openPage} open={openSection} {galleryAdder} />
      {:else if tab === 'nav'}
        <NavTab bind:site />
      {:else if tab === 'events'}
        <EventsTab
          siteId={site.siteId}
          {siteEvents}
          published={!!feedHash || publishState === 'done'}
          onsiteeventschange={(ev) => siteEvents = ev}
          outsideEvents={site.outsideEvents ?? []}
          {design}
          onoutsidechange={(ev, begunOn) => { if (design === begunOn) site.outsideEvents = ev.length > 0 ? ev : undefined; }}
          gateway={gatewayUrl}
          addPhoto={(file) => addSitePhoto(file, { canUpload: stripeVerified === true, gatewayUrl })}
        />
      {:else if FEATURES.shopAllowed && tab === 'shop'}
        <ShopTab
          siteId={site.siteId}
          shopId={siteShopId}
          onshopchange={(id) => { siteShopId = id; }}
        />
      {:else if tab === 'domain'}
        {#if siteNameCheck.state === 'checking'}
          <div class="subens-notice">Checking this site's domain…</div>
        {:else if siteNameCheck.state === 'unknown'}
          <div class="subens-notice">
            Couldn't check this site's domain just now.
            <button class="subens-notice-btn" onclick={() => siteNameCheck.retry()}>Try again</button>
          </div>
        {:else}
          {#if siteNameCheck.state === 'not-owned' && site.subEnsLabel}
            <div class="subens-notice subens-notice--warn">
              <code>{subEnsName(site.subEnsLabel)}</code> isn't registered to this account, so publishing won't point it here, but the site would still tell search engines it's this site's address.
              <button class="subens-notice-btn" onclick={() => { site.subEnsLabel = undefined; }}>Remove it from this site</button>
            </div>
          {/if}
          <!-- One-way, not bind: - every picker write already arrives through onclaim /
               onunlink, and the picker must only ever see a chain-verified label. -->
          <SubENSPicker
            claimedLabel={siteNameVerified ? site.subEnsLabel : undefined}
            targetHash={feedHash}
            onbeforeclaim={armClaimPointer}
            onclaim={(label) => {
              // Every claim path is chain-backed (a sponsor mint to this account, the
              // /owned list, or a check that returned this account as owner):
              // remembered first so the tab does not drop to "checking" mid-claim.
              if (auth.parent) rememberOwner(label, auth.parent);
              site.subEnsLabel = label;
              void pointClaimedName(label);
            }}
            onunlink={() => { site.subEnsLabel = undefined; }}
            stripeConnected={stripeConnected}
            onstripesetup={() => { stripeModalOpen = true; }}
          />
        {/if}
        <DomainTab feedHash={feedHash} onpublish={pressPublish}>
          <DomainLinker page={{ kind: 'site', id: site.siteId }} feedManifestHash={feedHash} />
        </DomainTab>
      {/if}
    </div>

    <div class="rail-end">
    <div class="aside-row">
      <p>Stuck, or short of time? We'll help you finish it, free.</p>
      <button type="button" onclick={() => { needHand = true; }}>Need a hand?</button>
    </div>
    <div class="aside-row">
      <p>
        Made this for someone else?
        {#if aiLinkOpensIt}Pass on the link your AI gave you: it opens this design for them, without your photos and changes. To include those, send it from here.
        {:else}Send it to them, and they publish it from their own account.{/if}
        <!-- Said before the press: it is a long way to go through sign-up only to find out. -->
        {#if !auth.isConnected || stripeVerified === false}Sending from here needs a verified Stripe account.{/if}
      </p>
      <button type="button" onclick={pressSend}>Send to someone</button>
      {#if sendNote}<p role="status">{sendNote}</p>{/if}
    </div>
    </div>
    </div>

    {#if canvasWide && !canvasCollapsed}
      <div class="editor-canvas" style="top: {tabBarH}px; height: calc(100vh - {tabBarH}px);">
        <LivePreviewPane
          data={previewData}
          photos={canvasPhotos}
          onedit={onSiteEdit}
          page={openPage}
          show={toShow}
          onshown={() => { toShow = null; }}
          onopenfull={openPreview}
          onminimize={() => setCanvasCollapsed(true)}
        />
      </div>
    {/if}
    </div>

    {#if canvasWide && canvasCollapsed}
      <button class="canvas-restore" onclick={() => setCanvasCollapsed(false)} title="Show live preview">
        <span class="restore-dot" aria-hidden="true"></span>
        <span class="restore-label">Live preview</span>
      </button>
    {/if}
  {/if}
  {/if}
</div>

{#if mobilePreviewOpen && screen === 'builder'}
  <LivePreviewPane
    overlay
    data={previewData}
    photos={canvasPhotos}
    onedit={onSiteEdit}
    page={openPage}
    show={toShow}
    onshown={() => { toShow = null; }}
    onclose={() => (mobilePreviewOpen = false)}
    left={linkLeft}
    onleft={showLeft}
    onopenfull={openPreview}
  />
{/if}

{#if needHand}
  <NeedHand bind:fields={handFields} take={screen === 'builder' ? () => $state.snapshot(site) as Site : undefined} onclose={() => { needHand = false; }} />
{/if}

{#if sending}
  <SendSite take={() => $state.snapshot(site) as Site} account={gateAccount} onclose={() => { sending = false; }} />
{/if}

<PurchaseBatchModal
  open={purchaseOpen}
  onclose={handlePurchaseClose}
  onpurchased={handlePurchased}
/>

<StripeConnectModal
  bind:open={stripeModalOpen}
  reason={tab === 'domain' ? undefined : "Publishing or sending a website needs a verified Stripe account. Your design is saved on this device."}
  onconnected={() => { stripeConnected = true; stripeModalOpen = false; recordStripeVerdict(gateAccount, true); }}
  onclose={() => { stripeModalOpen = false; }}
/>

<style>
  .builder {
    margin: 0 -1.25rem;
    min-height: calc(100vh - 10rem);
    display: flex;
    flex-direction: column;
  }

  .draft-unsaved {
    padding: 0.625rem 1.5rem;
    font-size: 0.8125rem;
    color: var(--error);
    background: var(--bg-elevated);
    border-bottom: 1px solid var(--border);
  }

  .made-before {
    display: flex; flex-wrap: wrap; align-items: center; gap: 0.625rem; padding: 0.875rem 1.5rem;
    background: var(--bg-elevated); border-bottom: 1px solid var(--border); font-size: 0.9375rem; color: var(--text);
  }
  .made-before p { margin: 0 auto 0 0; }
  .made-before button { padding: 0.5rem 0.875rem; font-size: 0.875rem; font-weight: 600; color: var(--text); border: 1px solid var(--border-hover); border-radius: var(--radius-sm); }

  .rail-end { margin: 1.5rem 1.25rem 2rem; }
  .aside-row {
    display: flex; flex-wrap: wrap; align-items: center; gap: 0.625rem 1rem; padding: 1rem 0;
    border-top: 1px solid var(--border); font-size: 0.875rem; line-height: 1.5; color: var(--text-secondary);
  }
  .aside-row p { flex: 1 1 15rem; margin: 0; }
  .aside-row button { min-height: 2.75rem; padding: 0 1rem; font-weight: 600; color: var(--text); border: 1px solid var(--border-hover); border-radius: var(--radius-sm); }

  .from-ai { width: 100%; max-width: 960px; margin: 0 auto; padding: 1rem 1.5rem; box-sizing: border-box; }
  .from-ai.rail { padding: 0 0 1.25rem; }

  /* ── Editor split: controls rail + live canvas ── */
  .editor-split {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }

  .editor-rail {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }

  .editor-canvas {
    display: none;
  }

  @media (min-width: 1100px) {
    /* Break out of the 840px shell — a split editor needs the whole viewport.
       The 100vw overshoot (scrollbar width) is clipped via body overflow.
       With the canvas collapsed the split is gone, so the builder returns to
       the centred shell instead of stretching a lone rail across the screen. */
    .builder:not(.canvas-collapsed) {
      margin-left: calc(50% - 50vw);
      margin-right: calc(50% - 50vw);
    }

    :global(body:has(.builder)) {
      overflow-x: clip;
    }

    .editor-split {
      flex-direction: row;
      align-items: stretch;
    }

    .builder:not(.canvas-collapsed) .editor-rail {
      flex: 0 0 31rem;
      max-width: 31rem;
      border-right: 1px solid var(--border);
    }

    .editor-canvas {
      display: block;
      flex: 1;
      min-width: 0;
      position: sticky; /* top/height inline — measured from the tab bar */
    }
  }

  /* Edge tab that restores the collapsed live canvas. */
  .canvas-restore {
    position: fixed;
    right: 0;
    top: 50%;
    transform: translateY(-50%);
    z-index: 40;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.4375rem;
    padding: 0.75rem 0.375rem;
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-right: 0;
    border-radius: var(--radius-sm) 0 0 var(--radius-sm);
    transition: all var(--transition);
  }

  .canvas-restore:hover {
    background: var(--accent-subtle);
    border-color: var(--border-hover);
  }

  .restore-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--accent);
  }

  .restore-label {
    writing-mode: vertical-rl;
    font-family: var(--font-mono);
    font-size: 0.6875rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--text-muted);
    white-space: nowrap;
  }

  .canvas-restore:hover .restore-label {
    color: var(--text);
  }

  /* ── Auth loading ── */
  .auth-loading {
    flex: 1;
    min-height: 12rem;
  }

  /* Tab bar */
  .tab-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 0 1rem 0 0.5rem;
    border-bottom: 1px solid var(--border);
    background: var(--bg-elevated);
    position: sticky;
    top: 0;
    z-index: 50;
  }

  .tab-bar-left {
    display: flex;
    align-items: center;
    min-width: 0;
    flex: 1;
  }

  /* Back button */
  .back-btn {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.5rem 0.625rem 0.5rem 0.5rem;
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--muted);
    border-right: 1px solid var(--border);
    margin-right: 0.25rem;
    white-space: nowrap;
    transition: color 150ms ease;
  }

  .back-btn:hover { color: var(--text); }

  .tab-nav {
    display: flex;
    gap: 0;
    overflow-x: auto;
    scrollbar-width: none;
    /* Fade hint on right edge to suggest scrollability */
    -webkit-mask-image: linear-gradient(to right, black calc(100% - 24px), transparent 100%);
    mask-image: linear-gradient(to right, black calc(100% - 24px), transparent 100%);
  }

  .tab-nav::-webkit-scrollbar { display: none; }

  .tab-btn {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0.75rem 0.875rem;
    font-size: 0.875rem;
    font-weight: 500;
    color: var(--text-muted);
    border-bottom: 2px solid transparent;
    transition: color var(--transition), border-color var(--transition);
    white-space: nowrap;
  }

  .tab-btn:hover { color: var(--text); }

  .tab-btn.active {
    color: var(--text);
    border-bottom-color: var(--accent);
    font-weight: 600;
  }

  /* Mobile tab select — hidden on desktop, shown on mobile */
  .tab-select-mobile {
    display: none; /* toggled to flex via media query */
    padding: 0.4rem 2rem 0.4rem 0.625rem;
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--text);
    background: var(--bg-elevated);
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath d='M2.5 4.5l3.5 3 3.5-3' stroke='%23888' stroke-width='1.4' fill='none' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
    background-repeat: no-repeat;
    background-position: right 0.5rem center;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    -webkit-appearance: none;
    appearance: none;
    outline: none;
    cursor: pointer;
    color-scheme: dark;
  }
  .tab-select-mobile:focus {
    border-color: var(--accent);
  }

  .tab-badge {
    font-size: 0.6875rem;
    font-weight: 700;
    padding: 0.1em 0.45em;
    background: var(--accent);
    color: var(--accent-ink);
    border-radius: 9999px;
    line-height: 1.4;
  }

  .tab-bar-right {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-shrink: 0;
  }

  .step-btn {
    display: grid;
    place-items: center;
    width: 2rem;
    height: 2rem;
    background: transparent;
    border: 1px solid var(--border);
    color: var(--text-muted);
    border-radius: var(--radius-sm);
  }

  .step-btn:hover:not(:disabled) { border-color: var(--accent); color: var(--text); }
  .step-btn:disabled { opacity: 0.35; cursor: default; }

  .preview-btn {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.4375rem 0.75rem;
    font-size: 0.8125rem;
    font-weight: 600;
    background: transparent;
    border: 1px solid var(--border);
    color: var(--text-muted);
    border-radius: var(--radius-sm);
    transition: all var(--transition);
    white-space: nowrap;
  }

  .preview-btn:hover {
    border-color: var(--accent);
    color: var(--text);
  }

  /* ── Gateway row ── */

  /* ── Deploy banner ── */
  .deploy-banner {
    display: flex;
    flex-direction: column;
    gap: 0;
    background: color-mix(in srgb, #22c55e 8%, var(--bg));
    border-bottom: 1px solid color-mix(in srgb, #22c55e 25%, transparent);
  }

  .deploy-row {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    padding: 0.375rem 1.5rem;
    flex-wrap: wrap;
  }

  .deploy-row--primary {
    padding-top: 0.5rem;
    border-bottom: 1px solid color-mix(in srgb, #22c55e 12%, transparent);
  }

  .deploy-row:last-child { padding-bottom: 0.5rem; }

  .deploy-label {
    font-size: 0.8125rem;
    color: #22c55e;
    font-weight: 600;
    white-space: nowrap;
  }

  .feed-label { font-size: 0.8125rem; }

  .feed-hint {
    font-size: 0.75rem;
    color: color-mix(in srgb, #22c55e 70%, var(--text-muted));
    white-space: nowrap;
  }

  .deploy-siteid {
    font-size: 0.75rem;
    font-family: monospace;
    color: var(--text);
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }

  .deploy-copy {
    padding: 0.25rem 0.625rem;
    font-size: 0.75rem;
    font-weight: 600;
    background: transparent;
    border: 1px solid color-mix(in srgb, #22c55e 40%, transparent);
    color: #22c55e;
    border-radius: var(--radius-sm);
    white-space: nowrap;
    transition: background var(--transition);
  }

  .deploy-copy:hover {
    background: color-mix(in srgb, #22c55e 12%, transparent);
  }

  /* Publish button */
  .publish-btn {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0.4375rem 0.875rem;
    font-size: 0.8125rem;
    font-weight: 600;
    background: var(--accent);
    color: var(--accent-ink);
    border-radius: var(--radius-sm);
    transition: background var(--transition), opacity var(--transition);
    white-space: nowrap;
  }

  .publish-btn:hover:not(:disabled) { background: var(--accent-hover); }
  .publish-btn:disabled { opacity: 0.7; cursor: not-allowed; }
  .publish-btn.done { background: #22c55e; }
  .publish-btn.error { background: #ef4444; }

  .pub-spinner {
    width: 0.875rem;
    height: 0.875rem;
    border: 1.5px solid rgba(255,255,255,0.4);
    border-top-color: #fff;
    border-radius: 50%;
    animation: spin 0.6s linear infinite;
  }

  @keyframes spin { to { transform: rotate(360deg); } }

  .subens-notice {
    margin: 0 0 0.75rem;
    padding: 0.5rem 0.75rem;
    font-size: 0.8125rem;
    line-height: 1.5;
    color: var(--text-muted);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
  }
  /* The site is live either way — a skipped name is a caveat, not a failure. */
  .subens-notice--warn {
    color: var(--text);
    border-color: color-mix(in srgb, var(--warning) 45%, var(--border));
    background: color-mix(in srgb, var(--warning) 8%, transparent);
  }
  .subens-notice code { font-family: var(--font-mono); }
  .subens-notice-btn {
    margin-left: 0.35rem;
    font: inherit;
    color: var(--accent);
    background: none;
    border: none;
    padding: 0;
    text-decoration: underline;
    cursor: pointer;
  }

  /* A first save waiting out storage's pause: progress, not a failure. */
  .publish-wait-note {
    padding: 0.5rem 1.5rem;
    font-size: 0.8125rem;
    color: var(--text-muted);
    border-bottom: 1px solid var(--border);
  }

  /* Error bar */
  .publish-error-bar {
    padding: 0.5rem 1.5rem;
    background: color-mix(in srgb, #ef4444 10%, var(--bg));
    border-bottom: 1px solid color-mix(in srgb, #ef4444 30%, transparent);
    font-size: 0.8125rem;
    color: #ef4444;
  }

  #builder-tab { scroll-margin-top: var(--tab-bar); }

  /* Tab content — a named container so tabs (PagesTab) can adapt to the rail's
     width, not the viewport's. */
  .tab-content {
    flex: 1;
    padding: 1.5rem;
    max-width: 1200px;
    width: 100%;
    margin: 0 auto;
    box-sizing: border-box;
    container: builder-rail / inline-size;
  }

  /* Mobile: two-row tab bar — nav controls on row 1, action buttons on row 2 */
  @media (max-width: 639px) {
    .tab-bar {
      flex-wrap: wrap;
      padding: 0;
      gap: 0;
      border-bottom: none;
    }

    /* Row 1: back + tab select */
    .tab-bar-left {
      flex: 1 0 100%;
      padding: 0.375rem 0.5rem;
      border-bottom: 1px solid var(--border);
      gap: 0.375rem;
    }

    .tab-nav { display: none; }
    .tab-select-mobile { display: flex; flex: 1; min-width: 0; }
    .back-label { display: none; }
    .back-btn { padding: 0.375rem 0.5rem; margin-right: 0; }

    /* Row 2: preview + publish side by side, full width, labeled */
    .tab-bar-right {
      flex: 1 0 100%;
      padding: 0.5rem;
      gap: 0.5rem;
      border-bottom: 1px solid var(--border);
    }

    .preview-btn {
      flex: 1;
      justify-content: center;
      padding: 0.5625rem 0.75rem;
    }

    .publish-btn {
      flex: 1;
      justify-content: center;
      padding: 0.5625rem 0.75rem;
    }
  }

  @media (min-width: 640px) {
    .tab-bar { padding: 0 1.75rem 0 0.5rem; }
    .tab-content { padding: 1.75rem 1.75rem 2rem; }
    .tab-btn { padding: 0.8125rem 1rem; }
  }
</style>
