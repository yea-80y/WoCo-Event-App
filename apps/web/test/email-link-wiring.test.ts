/**
 * An email by link, from the address to the Send button, by SOURCE SCAN: the components declare `$state`, which
 * Node cannot load. What they look like and do in a browser was walked by hand.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SRC = new URL("../src/", import.meta.url).pathname;
const code = (p: string) => readFileSync(SRC + p, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/<!--[\s\S]*?-->/g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
const composer = code("lib/creator/audience/MarketingComposer.svelte");
const screen = code("lib/creator/audience/AudienceScreen.svelte");
const body = (name: string) => {
  const at = composer.search(new RegExp(`(?:async )?function ${name}\\(`));
  return composer.slice(at, composer.indexOf("\n  }\n", at));
};

test("the link's address opens the contacts screen with its fields, and nothing else in it is a route", () => {
  assert.match(readFileSync(`${SRC}lib/router/router.svelte.ts`, "utf8"), /path === "\/creator\/audience\/email"\) return \{ route: "audience", params: query\.includes\("="\) \? \{ link: query \} : \{\}, surface: "creator" \}/);
  assert.match(screen, /router\.params\.link \? readEmailLink\(router\.params\.link\) : null/);
});

test("it can be read before signing in, and is kept as soon as there is an account", () => {
  const card = screen.indexOf("<EmailAsWritten");
  assert.ok(card > 0 && card < screen.indexOf("{#if !auth.isConnected}"), "above the sign-in, in every state");
  assert.match(screen, /prepared && panel === "compose" && !composing\}\s*<EmailAsWritten email=\{prepared\} signedIn=\{auth\.isConnected\} sent=\{auth\.parent \? emailSent\(auth\.parent, emailFromLink\(prepared\)\.id\) : null\} \/>/);
  assert.match(screen, /if \(owner && email\) untrack\(\(\) => keepFromLink\(owner, email\)\);/);
  assert.match(screen, /role="alert">\{reading\.refused\}/);
  assert.doesNotMatch(code("lib/creator/audience/EmailAsWritten.svelte"), /@html|href=/, "words only");
});

test("another link or another account is another composer", () => {
  assert.match(screen, /\{#key `\$\{router\.params\.link \?\? ""\}\|\$\{announceEventId \?\? ""\}\|\$\{auth\.parent \?\? ""\}`\}\s*<MarketingComposer [^>]*\{prepared\} \/>/);
});

test("only the Send button sends: opening, keeping and showing an email never do", () => {
  assert.equal(composer.match(/startBroadcast\(/g)?.length, 1);
  assert.ok(body("handleSend").includes("startBroadcast("));
  assert.deepEqual([...composer.matchAll(/handleSend\([^)]*\)/g)].map((m) => m[0]), ["handleSend(resumeOf?: string)", "handleSend(dead.jobId)", "handleSend()"]);
  assert.match(composer, /onclick=\{\(\) => void handleSend\(\)\}/);
  assert.equal(composer.match(/sendMarketingTest\(/g)?.length, 1);
  assert.match(composer, /onclick=\{\(\) => void handleSendTest\(\)\}/);
});

test("before it goes out: the addresses agreed to, not sent before, and what stands out in the question", () => {
  const send = body("handleSend");
  const order = [
    "if (!agreed)", 'eventsRead === "no" && (selectedEventId || wanted)', "if (goingOut.has(", "if (!stillToSend()) return;", "ensureOrganiserUnlock()", "if (gone) return;", "await htmlToSend()",
    "if (gone || sending || draftId !== pressed) return;", "JSON.stringify(draft) !== going", "confirm(", "if (!resumeOf && !stillToSend()) return;", "goingOut.add(", "startBroadcast(",
  ].map((s) => send.indexOf(s));
  assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1]!)), order.join());
  assert.match(send, /`Send this email to \$\{many\}\?`, `Subject: \$\{subject\.trim\(\)\}`, warnings\.join\("\\n"\)/, "the number before words that may be a stranger's");
  const asked = send.indexOf("confirm(");
  assert.equal(send.slice(asked, send.indexOf("startBroadcast(")).match(/\bawait\b/g)?.length, 1, "nothing can change between the yes and the sending");
  assert.match(composer, /\{#if others\.length > 0 && !sending\}\s*<EmailDraftList/);
  assert.match(composer, /const agreed = \$derived\(!byLink \|\| addresses\.length === 0 \|\| agreedTo === addresses\.join\(" "\)\);/);
  assert.match(composer, /!fromName\.trim\(\) \|\| !agreed\}\s*onclick=\{\(\) => void handleSend\(\)\}/);
  assert.match(composer, /addressesIn\(`\$\{fromName\}\\n\$\{subject\}\\n\$\{body\}`\)/, "the name and the subject too");
});

test("once sent it is remembered and leaves the box; sending an old one again leaves the new one alone", () => {
  const send = body("handleSend");
  const after = send.slice(send.indexOf("if (!resumeOf) {\n        sentLately"));
  assert.match(after, /if \(byLink\) markEmailSent\(owner, pressed, \{ at: Date\.now\(\), count: recipients\.length \}\);\s*dropEmail\(owner, pressed\);\s*show\(\{ \.\.\.blankEmail\(crypto\.randomUUID\(\)\), from: fromName \}\);\s*\}/);
  assert.ok(send.indexOf("job = await startBroadcast(") < send.indexOf("markEmailSent("), "only once the server has it");
  assert.doesNotMatch(send, /(?:^|\s)(?:subject|body) = ""/);
});

test("what is written is kept as it changes, and the person is told when the browser will not", () => {
  assert.match(composer, /if \(!owner \|\| closed\) return;\s*if \(!isWritten\(now\)\) return dropEmail\(owner, now\.id\);/);
  assert.match(composer, /draftUnsaved = !saveEmail\(owner, \{ \.\.\.now, updatedAt: Date\.now\(\) \}\);/);
  assert.match(composer, /\{#if draftUnsaved\}<p class="before" role="alert">/);
});

test("an event that could not be read is not an event they do not have", () => {
  assert.match(composer, /getEventsByCreatorResult\(owner, \{ timeoutMs: 20_000 \}\)/, "Send waits for it, so it has to end");
  assert.match(composer, /if \(!res\.ok\) throw/);
  assert.match(body("attachEvent"), /if \(eventsRead !== "yes"\) return;/);
  assert.match(composer, /eventsRead !== "yes" && \(selectedEventId \|\| wanted\) \? \[eventsRead === "failed"/);
});

test("one in two places goes once: another tab, a composer opened again, another device", () => {
  const still = body("stillToSend");
  assert.match(still, /sentBefore = byLink \? emailSent\(owner, draftId\) : null;/);
  assert.match(still, /takenElsewhere = !sentBefore && !draftUnsaved && !readEmail\(owner, draftId\);/, "for one written by hand too");
  assert.match(composer, /<svelte:window onstorage=\{onOtherTab\} \/>/);
  assert.match(body("onOtherTab"), /e\.key === keyFor\(owner, draftId\) && e\.newValue === null && isWritten\(draft\)\) stillToSend\(\);/);
  assert.match(composer, /onDestroy\(\(\) => \{ gone = true; \}\);/);
  assert.match(composer, /<script module lang="ts">\s*const goingOut = new Set<string>\(\);/, "outlives one composer");
  assert.match(body("handleSend"), /finally \{\s*sending = false;\s*goingOut\.delete\(keyFor\(owner, pressed\)\);/);
  assert.match(body("handleSend"), /const lately = resumeOf \? null : Promise\.race\(\[readSentLately\(\)/, "what went out is read again at the press");
  assert.match(composer, /onopen=\{\(d\) => choose\(readEmail\(owner, d\.id\)\)\}/, "as it is kept now, not as the list was drawn");
  for (const field of ["fromName}", "subject}", "selectedEventId}", "body}"]) assert.ok(composer.includes(`bind:value={${field} disabled={sending}`), field);
});

test("another account does not find the last one's contacts", () => {
  assert.match(code("CreatorApp.svelte"), /\{#key auth\.parent \?\? ""\}<AudienceScreen \/>\{\/key\}/);
});

test("when Send is off it says why, and a screen reader hears it", () => {
  assert.match(composer, /id="send-not-yet" role="status">\{notYet\}<\/p>/);
  assert.match(composer, /aria-describedby="send-not-yet"\s*disabled=\{sending/);
});

test("an earlier send that reached nobody is not called sent", () => {
  assert.match(composer, /list\.filter\(\(j\) => j\.kind === "marketing" && j\.startedAt && \(j\.sent > 0 \|\| !isBroadcastFinished\(j\)\)\)/);
});

test("the composer offers one's own AI, for an email", () => {
  assert.match(composer, /\{:else if !isWritten\(draft\)\}\s*<AiLinkBox about="email" \/>/);
  assert.match(code("lib/creator/AskYourAi.svelte"), /email: \{ ask: "write an email to my customers", does: "write" \}/);
});
