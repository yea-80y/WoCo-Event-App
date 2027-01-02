/**
 * A website link opens a design in the builder and nothing more. The route is tested by running
 * it; the builder by SOURCE SCAN, because it declares `$state`, which Node cannot load.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SITE_LINK_EXAMPLE } from "@woco/shared/ai/instructions";
import { SITE_LINK_ROUTE } from "@woco/shared/site/site-link";

const WEB = new URL("../", import.meta.url).pathname;
const code = (p: string) => readFileSync(WEB + p, "utf-8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/<!--[\s\S]*?-->/g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
const builder = code("src/lib/creator/builder/MultiSiteBuilder.svelte");
const body = (name: string) => {
  const at = builder.search(new RegExp(`(async )?function ${name}\\(`));
  assert.ok(at > 0, name);
  return builder.slice(at, builder.indexOf("\n  }\n", at));
};

const g = globalThis as Record<string, any>;
g.$state = <T>(v: T) => v;
let changed = () => {};
g.window = {
  location: new URL("https://woco.eth.limo/"),
  history: { state: null, replaceState() {} },
  addEventListener: (name: string, f: () => void) => { if (name === "hashchange") changed = f; },
};
const { router } = await import("../src/lib/router/router.svelte.js");
const at = (hash: string) => { g.window.location.hash = hash; changed(); return { route: router.route, params: router.params, surface: router.surface }; };

test("a website link opens the builder with its fields untouched", () => {
  assert.ok(SITE_LINK_EXAMPLE.startsWith(`https://woco.eth.limo/#${SITE_LINK_ROUTE}?`));
  const query = SITE_LINK_EXAMPLE.slice(SITE_LINK_EXAMPLE.indexOf("?") + 1);
  assert.deepEqual(at(SITE_LINK_EXAMPLE.slice(SITE_LINK_EXAMPLE.indexOf("#"))), { route: "build", params: { link: query }, surface: "creator" });
  for (const bare of [`#${SITE_LINK_ROUTE}`, `#${SITE_LINK_ROUTE}?`, "#/creator/sites"]) assert.deepEqual(at(bare), { route: "build", params: {}, surface: "creator" }, bare);
  assert.match(code("src/CreatorApp.svelte"), /<MultiSiteBuilder link=\{router\.params\.link\} sent=\{router\.params\.sent\} \/>/);
});

test("opening a link signs, sends and publishes nothing", () => {
  for (const name of ["openLink", "openSentLink", "openOwnCopy", "openDesign", "clearPublished", "show", "makeAnother", "takeOwnCopy"]) {
    assert.doesNotMatch(body(name), /ensure[A-Z]|authPost|publishSite|deploySite|fetch\(|handlePublish|saveDraft\(|await /, name);
  }
  assert.match(builder, /if \(untrack\(\(\) => !asked \|\| auth\.hasSession\)\) void untrack\(\(\) => loadMySites\(addr\)\);/, "the list, which may ask for a signature, waits");
});

test("the person's own copy of a link wins over the link", () => {
  const own = body("openOwnCopy");
  const kept = own.indexOf("if (kept) {");
  assert.ok(kept > 0 && kept < own.indexOf("if (!live) return false;"));
  assert.match(own, /if \(made && worked && \(live \|\| worked\.link\?\.inPlace\)\) \{\s*openMadeSite\(made\);/, "unpublished changes to the website it became, or stands in, as that website");
  const open = body("openLink"), sent = body("openSentLink"), came = body("fetchSent");
  assert.ok(open.indexOf("if (openOwnCopy(id,") > 0 && open.indexOf("if (openOwnCopy(id,") < open.indexOf("siteFromLink("));
  assert.match(sent, /if \(!openOwnCopy\(id, another\)\) void fetchSent\(secret, id, another, key\);/);
  assert.match(came, /if \(!wanted\(\)\) return;\s*arriving = null;\s*if \(another && openOwnCopy\(id, another\)\) return;/, "and again once it is here: somebody may have signed in");
  for (const src of [open, sent]) assert.match(src, /^[^\n]*\n\s*if \(!mayOpenOver\(\)\) return;/, "work nothing else holds is asked about first");
  assert.match(builder, /const mayOpenOver = \(\) => screen !== 'builder' \|\| !draftUnsaved \|\| confirm\(/);
  assert.ok(builder.indexOf("else if (now) openLink(now);") > builder.indexOf("claimDeviceDrafts(addr)"), "the account's step, which clears the screen, comes first");
});

test("a sent website is a design on this device and nothing more, kept as soon as it is here", () => {
  assert.deepEqual(at("#/creator/sites/sent/" + "ab".repeat(32)), { route: "build", params: { sent: "ab".repeat(32) }, surface: "creator" });
  assert.deepEqual(at("#/creator/sites/sent/abc").params, { sent: "abc" }, "a cut one still opens the builder, which says so");
  const came = body("fetchSent");
  assert.doesNotMatch(came, /ensure[A-Z]|authPost|publishSite|deploySite|handlePublish|loginRequest/);
  assert.match(came, /openDesign\(fresh, \[\], origin\);\s*draftUnsaved = !keepDraft\(\);/);
  assert.match(body("leaveLink"), /arriving = null;\s*arrival\+\+;/, "one the person has left does not take the screen later");
});

test("changes never published are what opens, beside the website that is online", () => {
  const open = body("handleOpenSite");
  const draft = open.indexOf("if (draft) {");
  assert.ok(draft > 0 && draft < open.indexOf("cacheKey.siteConfig(rec.siteId)"));
  assert.match(open, /enterBuilder\(rec, draft\.site, draft\.events, draft\.link, draft\.online \?\? \[\]\);\s*if \([^\n]*\|\| draft\.link\?\.inPlace\) \{\s*notOnline = \{ kept: '' \};\s*void addNewerEvents\(\);/);
  const publish = body("handlePublish");
  const checked = publish.indexOf("if ((notOnline || isOnline(site.siteId)) && !(await addNewerEvents())) {");
  assert.ok(checked > publish.indexOf("const publishSequence") && checked < publish.indexOf("const sent = {"), "the events put on it since are in before it goes out");
  // What a draft has not seen online it must be able to tell from what the person took off.
  assert.match(builder, /const keepDraft = \(\) => saveDraft\([^\n]*, onlineEvents\);/);
  assert.equal(builder.split("onlineEvents);").length, 5, "the autosave, keepDraft, the background refresh and the comparison");
  const back = body("backToOnline");
  assert.match(back, /const apart = stoodIn && readDraft\(draftOwner, stoodIn\) \? crypto\.randomUUID\(\) : stoodIn;\s*if \(apart && !saveDraft\(draftOwner, asOwnDesign\([^\n]*, apart\), \[\],/, "never over another copy the link left");
  assert.match(back, /dropDraft\(draftOwner, id\);\s*if \(stoodIn\) forgetMadeFrom\(draftOwner, stoodIn\);/, "the link leads to the design again, not to the website it has left");
  assert.ok(back.indexOf("backProblem = 'Your website could not be read") < back.indexOf("dropDraft(draftOwner, id);"), "nothing is deleted until the other is here");
  assert.ok(back.indexOf("asOwnDesign(") < back.indexOf("dropDraft(draftOwner, id);"));
});

test("a sent design takes the place of a website whole, or not at all", () => {
  const take = body("takePlaceOf");
  assert.match(take, /if \(!siteRes\.ok \|\| !siteRes\.data \|\| !eventsRes\.ok \|\| !eventsRes\.data\) throw /);
  const apart = take.indexOf("asOwnDesign(earlier.site, id)"), over = take.indexOf("saveDraft(owner, next, events, undefined, origin, seen)"), gone = take.indexOf("dropDraft(owner, was);");
  assert.ok(apart > 0 && apart < over && over < gone, "earlier changes first, then the new design, and only then the old copy goes");
  assert.ok(take.indexOf("if (sentOne) rememberMadeFrom(owner, was, rec.siteId);") > over && take.indexOf("if (sentOne) rememberMadeFrom(") < gone, "the link leads to the work from then on, not only once it is published");
  assert.match(take, /const id = stood && stood !== was && !readDraft\(owner, stood\) \? stood : crypto\.randomUUID\(\);/, "another design that stood there can be used again");
  assert.doesNotMatch(take, /publishSite|deploySite|handlePublish/);
  // Changes kept apart know their website, and go back on it as they were.
  assert.match(take, /earlier\.events, earlier\.updatedAt, [^\n]*earlier\.online\)\) throw full\(\);\s*if \(!stood\) rememberMadeFrom\(owner, id, rec\.siteId\);/);
  assert.match(take, /const next = sentOne \? inPlaceOf\(siteRes\.data, now\) : backOnto\(siteRes\.data, now\);/);
  assert.match(take, /const events = sentOne \? online : \[\.\.\.[^\n]*\.\.\.eventsAddedSince\(siteEvents, online, onlineEvents\)\];/, "with the events put on the website since");
  assert.match(take, /const seen = sentOne \? eventIds\(online\) : \[\.\.\.new Set\(\[\.\.\.onlineEvents, \.\.\.eventIds\(online\)\]\)\];/);
  assert.match(take, /else forgetMadeFrom\(owner, was\);/);
  assert.match(body("handleDeleteDraft"), /if \(!isLinkSiteId\(rec\.siteId\)\) forgetMadeFrom\(draftOwner, rec\.siteId\);/);
  assert.match(body("adoptOwnedSiteId"), /if \(isLinkSiteId\(placeholder\)\) rememberMadeFrom\(draftOwner, placeholder, id\);\s*else forgetMadeFrom\(draftOwner, placeholder\);/);
});

test("a sent design never becomes a second website unasked", () => {
  const publish = body("handlePublish");
  const known = publish.indexOf("if (asksWhichWebsite()) return;");
  assert.ok(known > 0 && !publish.slice(0, known).includes("await "), "where the list is known, before the passkey sheet");
  const list = publish.search(/if \(mayBeForAnother\(\)\) \{\s*await list;\s*if \(gone \|\| site\.siteId !== pressedSite \|\| asksWhichWebsite\(\)\) return;\s*if \(listRead !== gateAccount\) return showPublishError\(/);
  assert.ok(list > publish.indexOf("await auth.ensureSession()") && list < publish.indexOf("publishState = 'publishing';"), "and otherwise once it is read, or not at all");
  assert.match(body("asksWhichWebsite"), /if \(!mayBeForAnother\(\) \|\| placesForIt\.length === 0\) return false;/);
  assert.match(builder, /const unplaced = \$derived\(!fromLink\?\.inPlace && !isOwnedSiteIdShape\(site\.siteId\) && \(fromLink\?\.sent === true \|\| madeTo !== null\)\);/, "a copy of one kept apart under another id too");
  assert.match(builder, /const mayBeForAnother = \(\) => unplaced && secondAgreed !== design;/);
  assert.match(builder, /const placesForIt = \$derived\(fromLink\?\.sent \? onlineSites : onlineSites\.filter\(\(r\) => r\.siteId === madeTo\)\);/, "somebody's own changes only on the website they were made to");
  assert.match(builder, /\{#if unplaced\}/, "putting the note away does not put the question away");
  assert.match(body("show"), /whichAsked = 0;/, "the next design does not open with the question already asked");
  assert.match(builder, /onsecond=\{\(\) => \{ secondAgreed = design; void pressPublish\(\); \}\}/);
});

test("addresses that came with a link stop Publish until they are agreed to", () => {
  const publish = body("handlePublish");
  const gate = publish.indexOf("if (outsideToCheck.length > 0) {");
  assert.ok(gate > 0 && !publish.slice(0, gate).includes("await "), "before anything else happens");
  assert.match(builder, /const outsideToCheck = \$derived\(linksToAgree\(site, fromLink\)\);/);
  const again = publish.indexOf("if (gone || site.siteId !== pressedSite || outsideToCheck.length > 0) return;");
  const begins = publish.indexOf("publishState = 'publishing';");
  assert.ok(again > publish.lastIndexOf("await ", begins) && again < begins, "and once more when nothing is left to wait for");
  assert.match(builder, /\{#if fromLink && \(!fromLink\.hidden \|\| outsideToCheck\.length > 0\)\}/);
  assert.match(builder, /onagree=\{\(\) => \{ if \(fromLink\) fromLink\.outside = afterAgreeing\(fromLink, outsideToCheck\); \}\}/, "agreed to is what was shown, no more");
  assert.match(code("src/lib/creator/builder/LinkSiteNote.svelte"), /\{#if outside\.length === 0\}<button type="button" class="hide"/, "the list cannot be put away with them open");
});

test("no other design takes the screen while one is being published", () => {
  assert.match(body("pressPublish"), /if \(publishPressed\) return;\s*publishPressed = true;\s*try \{\s*await handlePublish\(\);\s*\} finally \{\s*publishPressed = false;/);
  assert.equal(builder.split("handlePublish").length, 3, "every button goes through the press");
  for (const name of ["goToMySites", "resetWithTemplate", "openMadeSite"]) {
    const src = body(name);
    const stop = src.indexOf("if (publishPressed) return;");
    assert.ok(stop > 0 && src.slice(src.indexOf("{") + 1, stop).trim() === "", name);
  }
  assert.match(builder, /if \(!auth\.ready \|\| publishPressed\) return;\s*void _prevAddr;/, "a link waits too");
});

test("undo never reaches into the design that was on screen before", () => {
  // The same link has the same id in every account, so the id alone does not start a new history.
  assert.match(body("show"), /historyOf = '';\s*canUndo = canRedo = false;/);
  assert.match(body("stepBack"), /if \(historyOf !== site\.siteId\) return;/);
  assert.match(builder, /if \(historyOf !== id\) \{ historyOf = id; history\.start\(design\); \} else history\.record\(design\);/);
});

test("what goes online is one copy, looked at again after every wait of the publish itself", () => {
  const publish = body("handlePublish");
  const sequence = publish.slice(publish.indexOf("const publishSequence = async () => {"), publish.indexOf("return { deployed: deployRes.data, sent };"));
  const checks = publish.slice(publish.indexOf("const stillThatSite = () => {"), publish.indexOf("const publishSequence"));
  assert.match(checks, /if \(gone \|\| site\.siteId !== goingOut\) throw /);
  assert.match(checks, /if \(outsideToCheck\.length === 0\) return;[\s\S]*throw /);
  assert.match(sequence, /await auth\.ensureOrganiserUnlock\(\);\s*if \(\(notOnline \|\| [^{]*\{\s*throw [^\n]*\s*\}\s*stillThatSite\(\);\s*adoptOwnedSiteId\(\);\s*goingOut = site\.siteId;/, "an id is taken for the pressed site only");
  assert.match(sequence, /await auth\.getContentFeedSigner\(\);\s*return withPublishLock\(\(\) => putOnline\(feedSigner\)\);/, "one publish at a time");
  assert.match(sequence, /const putOnline = async \([^\n]*\) => \{\s*stillThatSite\(\);\s*const sent = \{[^\n]*\};\s*const \{ readSiteEvents, withPublishedNames \} = [^\n]*\s*const held = !!feedHash \|\| mySites\.some\(\(r\) => r\.siteId === sent\.site\.siteId\);\s*if \(feedSigner && held\) sent\.site = await withPublishedNames\(sent\.site, feedSigner\.address\);\s*const read = feedSigner \? await readSiteEvents\(sent\.site, sent\.events\) : null;\s*if \(read && !read\.ok\) throw [^\n]*\s*stillThatSite\(\);\s*if \(read\?\.data\) sent\.site\.eventNames = site\.eventNames = read\.data\.names;\s*const feedRes = await publishSite\(sent\.site, sent\.events,/);
  assert.match(sequence, /await deploySite\(sent\.site\.siteId, \{[^\n]*site: sent\.site, events: read\?\.data\?\.copies,/);
  assert.equal(sequence.split("$state.snapshot(site)").length, 2, "one copy");
  const after = publish.slice(publish.indexOf("const { deployed, sent } = result;"));
  assert.match(after, /=== JSON\.stringify\(\[sent\.site, sent\.events\]\)\) \{\s*fromLink = null;\s*savedAs = draftText\(\);\s*dropDraft\(/, "changes made meanwhile stay a draft, with their list");
  const other = after.indexOf("if (draftOwner !== publisher) {");
  assert.ok(other > 0 && other < after.indexOf("upsertSiteRecord("), "another account's list is not written to");
});

test("why a publish failed is not said of the design that takes the screen next", () => {
  assert.match(builder, /\{#if publishState !== 'publishing' && publishError\}/, "it stays to be read");
  assert.match(body("show"), /design\+\+;[\s\S]*publishError = '';/);
  // On screen only through show(), so no way in can miss it.
  assert.equal(builder.split(/\n\s*site = /).length, 2);
});

test("a website counts as made from a link only once it was published", () => {
  assert.match(body("publishedFrom"), /return made && isOnline\(made\) \? made : null;/);
  assert.match(builder, /const isOnline = \(siteId: string\) => siteIsLive\(/);
  assert.match(builder, /const madeBefore = \$derived\.by\(\(\) => \{\s*void draftsVersion;\s*return isLinkSiteId\(site\.siteId\) \? publishedFrom\(gateAccount, site\.siteId\) : null;/);
  assert.match(body("openOwnCopy"), /const live = publishedFrom\(draftOwner, id\);/);
  const publish = body("handlePublish");
  const asked = publish.search(/const knewOfFirst = madeBefore;\s*draftsVersion\+\+;\s*if \(madeBefore && !knewOfFirst\) \{\s*showPublishError\(new Error\(MADE_BEFORE\)\);\s*return;/);
  assert.ok(asked > 0 && !publish.slice(0, asked).includes("await "), "read afresh at the press: another tab may have published it");
});

test("a design open in two tabs goes on from the newest, and never while one is going out", () => {
  assert.match(builder, /<svelte:window onkeydown=\{onUndoKey\} onstorage=\{onOtherTab\} \/>/);
  const other = body("onOtherTab");
  assert.match(other, /if \(change !== 'this' \|\| screen !== 'builder' \|\| publishPressed \|\| draftUnsaved\) return;/);
  assert.doesNotMatch(other, /saveDraft\(|dropDraft\(/, "answering a save with a save would never end");
});

test("deleting a draft never writes over a list that was not read", () => {
  assert.match(body("handleDeleteDraft"), /if \(mySites\.some\(\(r\) => r\.siteId === rec\.siteId\)\) \{\s*mySites = [^\n]*\s*saveMySites\(auth\.parent, mySites\);\s*\}/);
});

test("Show me brings a picture's own box into view, on its page and beside or over the builder", () => {
  assert.match(body("showPlace"), /if \(page\) \{\s*openSection = \{ id: place\.section, pageOnly: true \};\s*toShow = \{ page, item: place\.item! \};\s*if \(canvasWide\) canvasCollapsed = false;\s*else mobilePreviewOpen = true;/);
  assert.equal(builder.split("show={toShow}").length, 3, "both previews are told");
  const layer = code("src/lib/components/site/layout/edit-layer.ts");
  assert.match(layer, /if \(typeof v\.item === "string"\) seek = v\.item;\s*find\(\);/);
  assert.match(layer, /!lifting\) \{ find\(\); refresh\(\); \}/, "and looked for again until its page is drawn");
});

test("a day chosen for a found event is one to come, and not in the list already", () => {
  const found = code("src/lib/creator/builder/tabs/FoundEvents.svelte");
  assert.match(found, /one = day && day >= today \? settled\(e, day\) : null; return one && !has\(one\) \? \[one\] : \[\];/);
});

test("a design from a link is kept however its screen is left, and Publish waits for pictures", () => {
  const src = builder;
  assert.match(src, /onDestroy\(\(\) => \{ keepUnsaved\(\); gone = true; \}\);/);
  assert.match(src, /function goToMySites\(\) \{\s*if \(publishPressed\) return;\s*keepUnsaved\(\);/);
  assert.match(body("keepUnsaved"), /savedAs && \(fromLink \|\| photosComing\(\) > 0\)/);
  assert.match(src, /async function handlePublish\(\) \{[^}]*?if \(photosComing\(\) > 0\) return showPublishError/);
  assert.match(src, /edit\.item === 'logo'\) return;/, "the page, which is not trusted, cannot set the logo");
});

test("the note keeps a link's words apart from WoCo's own", () => {
  const note = code("src/lib/creator/builder/LinkSiteNote.svelte");
  assert.match(note, /<summary><strong>\{owner\}<\/strong> <span class="count">/, "whose address it is, from the address, never beside the link's words");
  assert.match(note, /<dt>Named<\/dt><dd>\{link\.label\}<\/dd>\s*<dt>Goes to<\/dt><dd class="full">\{link\.href\}<\/dd>/);
  assert.match(note, /\{#if item\.quote\}<q class="quote">\{item\.quote\}<\/q>\{\/if\}/);
});

test("the account's list is read before a published website is added to it", () => {
  const publish = body("handlePublish");
  const read = publish.indexOf("const list = auth.parent ? loadMySites(auth.parent.toLowerCase()) : null;");
  assert.ok(read > publish.indexOf("await auth.ensureSession()") && read < publish.indexOf("publishState = 'publishing';"));
  const load = body("fetchMySites");
  assert.match(load, /if \(!ok && listFor === addr\) listFor = '';/, "a declined signature is not an empty list");
  assert.ok(!load.slice(load.indexOf("// A list") + 1, load.indexOf("mySites = swr.cached")).replace(/^[\s\S]*?if \(!ok \|\| _prevAddr !== addr\) return;/, "").includes("await "), "what this device holds is there at once");
});

test("asking for a hand: what was written goes whatever becomes of the website, and a website goes only when ticked", () => {
  const form = code("src/lib/creator/builder/NeedHand.svelte");
  assert.match(form, /const wanted = !!site && along;\s*if \(wanted && !gone\) gone = await sendAlong\(\);\s*const design = wanted \? gone : "";/);
  assert.match(form, /\}\)\(\)\.catch\(\(\) => ""\);/, "a website that cannot be sent never stops the message");
  assert.match(form, /e\.target === e\.currentTarget && !typed/, "a tap beside the form does not throw away what they typed");
  assert.match(builder, /let handFields = \$state\(noFields\(\)\);/);
  assert.match(builder, /openedLink = '';\s*handFields = noFields\(\);/, "another account never sees what was typed");
  assert.match(builder, /<NeedHand bind:fields=\{handFields\} take=\{screen === 'builder' \? \(\) => \$state\.snapshot\(site\) as Site : undefined\}/);
  const live = code("src/lib/creator/builder/sent-live.ts");
  assert.match(live, /sendToUs = [^\n]*send: sendHelpPiece, drop: async \(\) => \{\}/, "nobody is signed in there, so nothing that needs an account is asked");
});

test("the dialogs hold while something is on its way, and give the keyboard back", () => {
  for (const [f, busy] of [["SendSite", "busy"], ["NeedHand", "busy: () => busy"]] as const) assert.ok(code(`src/lib/creator/builder/${f}.svelte`).includes(`use:modal={{ ${busy}, leave: onclose }}`), f);
  const modal = code("src/lib/creator/builder/modal.ts");
  assert.match(modal, /const closed = \(\) => \{ if \(busy\(\)\) node\.showModal\(\); else leave\(\); \};/, "the browser closes one on a second Escape without asking");
  assert.match(modal, /from\.focus\(/);
});

test("links that were sent move with the website when it gets its lasting id", () => {
  assert.match(body("adoptOwnedSiteId"), /moveSent\(auth\.parent, placeholder, id\);/);
});

test("the key that opens a website sent for help travels from our link to the request, and is not the secret", () => {
  assert.match(body("openSentLink"), /const \[secret = '', key\] = asked\.split\('-'\);/);
  assert.equal(builder.match(/void fetchSent\(secret, (?:uid\(\), undefined|id, another), key\);/g)?.length, 2);
  assert.match(body("fetchSent"), /openNow\(secret, [^\n]*, key\);/);
});

test("both paste boxes read a link through the shared reader and follow it as an address", () => {
  for (const f of ["src/lib/creator/builder/SiteLinkBox.svelte", "src/lib/creator/events/ImportUrlPanel.svelte"]) {
    assert.match(code(f), /const link = preparedLinkIn\(text\);[\s\S]{0,420}navigate\(link\.to\);/, f);
    assert.match(code(f), /link\.broken/, `${f} says why a broken one is not opened`);
  }
});
