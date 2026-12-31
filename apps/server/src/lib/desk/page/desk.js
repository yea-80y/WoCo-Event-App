"use strict";
/*
 * The safety desk's page. Everything goes on it as text (`el` makes elements, never markup): much of
 * it was written by strangers, and some of that to do harm. No picture is ever asked for.
 */

const $ = (id) => document.getElementById(id);
const main = $("main");
let words = { kinds: [], outcomes: [], reasons: [] };

function el(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (typeof v === "function") e.addEventListener(k, v);
    else e.setAttribute(k, v === true ? "" : String(v));
  }
  e.append(...kids.flat(Infinity).filter((k) => k !== undefined && k !== null && k !== false).map((k) => (k instanceof Node ? k : String(k))));
  return e;
}

/** Characters that hide, or turn the text around them, are shown as what they are. */
const seen = (s) => String(s ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, (c) => `[U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}]`);
const cut = (s, n) => (s.length > n ? `${s.slice(0, n)} [cut, ${s.length} characters]` : s);
const theirs = (s, n = 4500) => el("div", { class: "theirs", dir: "auto" }, cut(seen(s), n));

function say(text, how = "") {
  $("say").className = how;
  $("say").replaceChildren(...(text ? [text] : []));
}

// ---- asking the server

class Failed extends Error {}
/** Said, and not "it failed": the server may have acted, and only its answer got lost. */
const UNKNOWN = "No answer, so this page cannot tell whether it was done. Go back and open it again to see.";

/** Throws with words for the person. What they typed stays where it is. */
async function api(path, body) {
  let res;
  try {
    res = await fetch(`/api/${path}`, {
      method: body ? "POST" : "GET",
      headers: { "X-Requested-With": "XMLHttpRequest", ...(body ? { "Content-Type": "application/json" } : {}) },
      redirect: "manual",
      signal: AbortSignal.timeout(45_000),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new Failed(body ? UNKNOWN : "No answer. Check your signal and try again.");
  }
  const answer = await res.json().catch(() => null);
  // Cloudflare refuses by a redirect, or by a 401 with none of our words in it.
  if (res.type === "opaqueredirect" || (res.status === 401 && answer?.code !== "too-long")) throw signInAgain();
  if (!answer?.ok) {
    const f = new Failed(answer?.error ?? (body ? UNKNOWN : `The server answered ${res.status}, and no more. Try again.`));
    f.status = res.status;
    throw f;
  }
  return answer.data;
}

function signInAgain() {
  const f = new Failed("Your sign-in ended.");
  f.shown = el("span", {}, "Your sign-in ended. What you typed is still here. ", el("a", { href: "/", target: "_blank", rel: "noopener" }, "Sign in again"), ", then come back and press again.");
  return f;
}

const wrong = (err) => {
  if (!(err instanceof Failed)) console.error(err);
  say(err.shown ?? (err instanceof Failed ? err.message : "Something went wrong on this page. Reload it."), "wrong");
};

/** One press at a time. `work` resolves with what to say, or nothing. */
function button(label, cls, work, busy = "Working") {
  const b = el("button", { type: "button", class: cls }, label);
  b.addEventListener("click", async () => {
    b.disabled = true;
    b.textContent = busy;
    say("");
    try {
      const done = await work();
      if (done) say(done, "done");
    } catch (err) {
      wrong(err);
    } finally {
      b.disabled = false;
      b.textContent = label;
    }
  });
  return b;
}

// ---- where the person is. Only in memory: no reference goes into the address or the history.

let stack = [];
/** Said once the page behind is on the screen: stepping back clears what was said before. */
let carried = null;
let moving = false;

/** Kept by hand: the browser moves before the page behind has been drawn. */
history.scrollRestoration = "manual";

/** Resolves when the page behind has been drawn, so the button pressed stays off until it is gone. */
const backSaying = (text) => new Promise((drawn) => {
  carried = { text, drawn };
  history.back();
});

async function draw() {
  const at = stack.at(-1);
  try {
    const nodes = await at.make();
    if (stack.at(-1) !== at) return;
    main.replaceChildren(...nodes);
    if (at.y !== undefined) scrollTo(0, at.y);
    at.y = undefined;
  } catch (err) {
    wrong(err);
    if (stack.at(-1) === at) main.replaceChildren(back(), button("Try again", "", draw));
  }
}

async function go(make) {
  if (moving) return;
  moving = true;
  try {
    stack.at(-1).y = scrollY;
    stack.push({ make });
    history.pushState({ depth: stack.length }, "");
    scrollTo(0, 0);
    await draw();
  } finally {
    moving = false;
  }
}

/** In place of this one, so that Back leads to where the person came from. */
async function swap(make) {
  stack[stack.length - 1] = { make };
  scrollTo(0, 0);
  await draw();
}

addEventListener("popstate", async (e) => {
  const depth = e.state?.depth ?? 1;
  // Forward, to a page that is not kept: straight back.
  if (depth > stack.length) return history.go(stack.length - depth);
  stack = stack.slice(0, Math.max(1, depth));
  const c = carried;
  carried = null;
  if (c) stack.at(-1).y = 0;
  say(c?.text ?? "", c ? "done" : "");
  await draw();
  c?.drawn();
});

const back = () => stack.length > 1 && el("button", { type: "button", class: "plain", click: () => history.back() }, "Back");
$("home").addEventListener("click", () => {
  if (stack.length > 1) history.go(1 - stack.length);
  else void draw();
});

/** Kept across a redraw, and dropped once it has been sent. */
const drafts = new Map();
function typed(key, props, tag = "textarea") {
  const box = el(tag, { id: key, autocomplete: "off", ...props });
  if (drafts.has(key)) box.value = drafts.get(key);
  box.addEventListener("input", () => drafts.set(key, box.value));
  return box;
}
const sent = (...keys) => keys.forEach((k) => drafts.delete(k));
const labelled = (text, box) => [el("label", { for: box.id }, text), box];

function choice(name, options, chosen) {
  const was = drafts.get(name) ?? chosen;
  const boxes = options.map(([value, text]) => el("label", { class: "pick" }, el("input", { type: "radio", name, value, checked: value === was, change: () => drafts.set(name, value) }), el("span", {}, text)));
  return { node: el("div", {}, boxes), get value() { return boxes.map((b) => b.firstChild).find((i) => i.checked)?.value ?? ""; } };
}

function select(id, options, chosen) {
  const was = drafts.get(id) ?? chosen;
  return el("select", { id, change: (e) => drafts.set(id, e.target.value) }, el("option", { value: "" }, "Choose"), options.map(([value, text]) => el("option", { value, selected: value === was }, text)));
}

// ---- words

const PAGES = { event: "An event page", site: "A website", profile: "An account", account: "An account", ref: "A file", other: "No page named" };
const THE = { event: "this event", site: "this website", profile: "this account", account: "this account" };
const OUTCOMES = {
  removed: "Taken down", limited: "Limited in some way", "nothing-found": "Nothing wrong found", answered: "Answered",
  "passed-on": "Passed on to somebody else", duplicate: "The same as another report",
};
const REPORTERS = { subject: "the person in the image", behalf: "someone acting for the person in the image", other: "someone else" };
const label = (kind) => words.kinds.find((k) => k.id === kind)?.label ?? kind;

const clock = (iso) => new Date(iso).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
function span(ms) {
  const m = Math.round(Math.abs(ms) / 60000);
  const [n, unit] = m < 60 ? [m, "minute"] : m < 48 * 60 ? [Math.floor(m / 60), "hour"] : [Math.floor(m / 1440), "day"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}
function left(iso) {
  const ms = Date.parse(iso) - Date.now();
  if (ms <= 0) return el("span", { class: "late" }, `${span(ms)} late`);
  return el("span", { class: ms < 6 * 3600e3 ? "soon" : "" }, `${span(ms)} left`);
}

function money(sums) {
  const parts = Object.entries(sums ?? {}).filter(([, n]) => n > 0).map(([currency, minor]) => {
    const f = new Intl.NumberFormat("en-GB", { style: "currency", currency: currency.toUpperCase() });
    return f.format(minor / 10 ** f.resolvedOptions().maximumFractionDigits);
  });
  return parts.length ? parts.join(" and ") : "none";
}

/** Only addresses the server built. Opened so that the page learns nothing of the desk. */
const pageLinks = (links) => links.filter((l) => l.startsWith("https://")).map((href) =>
  el("a", { class: "button", href, target: "_blank", rel: "noopener noreferrer" }, "Open the page"));

// ---- the list

const SHOWN = 50;
let more = SHOWN;

async function listView() {
  const q = await api("content-reports/queue");
  const plain = (l) => l.kind !== "child-abuse" && l.kind !== "intimate";
  // The two worst kinds are never cut off, however long the list.
  let room = more;
  const lines = q.lines.filter((l) => !plain(l) || room-- > 0);
  const find = typed("find", { type: "text", autocapitalize: "characters", spellcheck: "false", maxlength: 10 }, "input");
  return [
    el("h1", {}, q.open === 0 ? "Nothing is waiting" : `${q.open} report${q.open === 1 ? "" : "s"} waiting`),
    q.overdue > 0 && el("p", { class: "late" }, `${q.overdue} past ${q.overdue === 1 ? "its" : "their"} time.`),
    q.open > 0 && el("p", { class: "quiet" }, q.kinds.map((k) => `${k.count} ${label(k.kind).toLowerCase()}`).join("; "), "."),
    q.unsent > 0 && el("p", { class: "soon" }, `${q.unsent} not emailed to you yet, so ${q.unsent === 1 ? "it shows" : "they show"} only here.`),
    q.health.unreadable !== 0 && el("p", { class: "late" }, "Some saved reports cannot be read, so this list is not complete. Ask for help today."),
    el("ul", { class: "rows" }, lines.map((l) => el("li", {}, el("button", { type: "button", class: plain(l) ? "" : "worst", click: () => go(() => pageView(l)) },
      el("strong", {}, label(l.kind)),
      `${PAGES[l.target.kind] ?? "Something"}${l.hidden ? ", already hidden" : ""}. `, left(l.dueAt), el("br"),
      el("span", { class: "quiet" }, l.reports.length === 1 ? l.reports[0] : `${l.reports.length} reports: ${l.kinds.map((k) => `${k.count} ${label(k.kind).toLowerCase()}`).join("; ")}`),
    )))),
    lines.length < q.lines.length && button(`Show more (${q.lines.length - lines.length} not shown)`, "", async () => { more += SHOWN; await draw(); }),
    ...labelled("Find a report by its reference", find),
    button("Find it", "", async () => {
      const id = find.value.trim().toUpperCase();
      if (!/^[0-9A-Z]{10}$/.test(id)) throw new Failed("A reference is 10 letters and numbers.");
      await go(() => pageView({ reports: [id] }));
    }),
    el("h2", {}, "Also"),
    el("button", { type: "button", click: () => go(downView) }, "What is hidden now"),
    el("button", { type: "button", click: () => go(changesView) }, "What was done here"),
  ].filter(Boolean);
}

// ---- one page that was reported, with every report about it

async function pageView(line) {
  const first = await api(`content-reports/${line.reports[0]}`);
  const { report: r, takedown: t, down } = first;
  const child = first.pageRank === 0;
  // Also when it is hidden with its account: that leaves its pictures up, and the account may be put back.
  const hide = t && !down?.own && el("button", { type: "button", class: "hide", click: () => go(() => hideView({ kind: t.kind, id: t.id, report: r.id, reason: first.kind, pictures: (down || first.pageRank < 2) && "down" })) }, down ? `Hide ${THE[t.kind]} itself, and its pictures` : `Hide ${THE[t.kind]}`);
  const others = [...first.samePage].sort((a, b) => (a.state === "open" ? 0 : 1) - (b.state === "open" ? 0 : 1));
  const closed = r.state !== "open" ? el("p", { class: "quiet" }, "This report is closed.") : null;
  return [
    back(),
    el("h1", {}, label(first.kind)),
    el("p", {}, `${PAGES[r.target.kind]}. `, r.state === "open" && left(first.dueAt)),
    closed,
    t && el("p", { class: "id" }, t.id),
    r.state === "open" && first.legalDueAt && el("p", { class: "soon" }, `By law it must be down by ${clock(first.legalDueAt)}, 48 hours after the report. We aim for half of that.`),
    child && first.worstRank !== 0 && el("p", { class: "late" }, "Another report about this page says it involves a child."),
    child && childRules(),
    child && hide,
    ...(child ? [] : pageLinks(first.links)),
    !child && hide,
    child && !down && first.links.length > 0 && el("details", {}, el("summary", {}, "I have to look at the page first"),
      el("p", {}, "Look once, and only if you cannot decide without it. You may hide it without looking."), ...pageLinks(first.links)),
    !t && el("p", {}, "The report names no page, so nothing can be hidden from here. If you work out which page it is, ask for a command and give the reference."),
    down && downNow(down, t),
    down && followUps(first),
    reportPart(first),
    ...others.slice(0, 100).map(lazyReport),
    others.length > 100 && el("p", { class: "quiet" }, `${others.length - 100} more about this page are not shown.`),
    r.state === "open" && line.closeTogether && closeTogether(line),
  ].filter(Boolean);
}

const childRules = () => el("section", { class: "rules" },
  el("strong", {}, "If a child is at immediate risk, call 999 now."),
  el("ul", {},
    el("li", {}, "Hide it first. Not being sure is no reason to leave it up."),
    el("li", {}, "Do not search for more. Do not download it, email it or show it to anyone."),
    el("li", {}, "Do not destroy it. Hiding stops it being served and deletes nothing."),
    el("li", {}, "Report it to the National Crime Agency on their industry portal, without delay."),
    el("li", {}, "Do not contact the account holder about it."),
    el("li", {}, "Close our report only after theirs is sent. Answer their questions within 7 days.")));

function downNow(down, t) {
  return el("section", {},
    el("h2", {}, down.own ? "Hidden" : "Hidden with its account"),
    !down.own && t && el("p", {}, `The account that made ${THE[t.kind]} is blocked, and everything it made is hidden with it.`),
    el("p", {}, `Since ${clock(down.at)}, as: ${label(down.reason).toLowerCase()}.${down.note ? ` ${seen(down.note)}` : ""}`),
    down.onlyByCommand ? el("p", { class: "quiet" }, NOT_FROM_HERE) : putBackForm(down));
}

const NOT_FROM_HERE = "It was about a child or a private image, or what would say so cannot be read. It cannot be put back from here: that needs a command.";

function putBackForm(row) {
  const why = typed(`back-${row.kind}-${row.id}`, { rows: 3 });
  const words = row.own === false ? "Put the whole account back" : "Put it back";
  return el("details", {}, el("summary", {}, words),
    ...labelled("Why, in a sentence somebody else could follow", why),
    button(words, "", async () => {
      if (!why.value.trim()) throw new Failed("Say why first.");
      const done = await api("takedowns/restore", { kind: row.kind, id: row.id, note: why.value });
      sent(why.id);
      await draw();
      if (done.stillHidden) return "Put back, but it stays hidden: the account behind it is blocked.";
      return done.stillRefused.length ? "Put back. Some of its files are still refused, because something else that is hidden uses them." : "Put back.";
    }));
}

const STEPS = {
  cloudflare: "Cleared Cloudflare's copy. It can keep pictures and scripts for up to 4 hours. In Cloudflare: Caching, then Purge.",
  copies: "Looked for copies of the same page or picture on WoCo. To hide one, send a report from the copy itself, then open that report here.",
  "reporter-told": "Told the person who reported it what was decided.",
  "holder-told": "Told the person whose page it was what was done, why, and that they can appeal. Leave this if it could put someone at risk.",
};

/** Hiding is not the end of it. What is left is said, or "hidden" would be taken for "done". */
function followUps(first) {
  const { report: r, pageRank, down } = first;
  // Never for a child: nobody searches for more of it, and the account holder is not told.
  const steps = ["cloudflare", ...(pageRank === 0 ? [] : ["copies"]), ...(r.email ? ["reporter-told"] : []), ...(pageRank === 0 ? [] : ["holder-told"])];
  return el("section", {},
    el("h2", {}, "Still to do by hand"),
    pageRank === 1 && el("p", {}, "The law asks you to look for copies of a private image."),
    steps.map((step) => {
      const box = el("input", { type: "checkbox", checked: !!r.ticks?.[step] });
      box.addEventListener("change", async () => {
        const done = box.checked;
        box.disabled = true;
        try {
          await api(`content-reports/${r.id}/tick`, { step, done });
          say("");
        } catch (err) {
          box.checked = !done;
          wrong(err);
        } finally {
          box.disabled = false;
        }
      });
      return el("label", { class: "pick" }, box, el("span", {}, STEPS[step]));
    }),
    down.kind === "account" && el("p", { class: "quiet" }, down.own
      ? "Blocking an account leaves its pictures up. To take one down, hide the event or website that shows it, from a report about that, or ask for a command."
      : `Its pictures are still up. To take them down too, press "Hide ${THE[first.takedown.kind]} itself, and its pictures".`),
    down.kind === "event" && el("p", { class: "quiet" }, "A website that lists this event keeps its name and words until that website is published again."),
    down.own && down.picturesLeft > 0 && [
      el("p", { class: "soon" }, `${down.picturesLeft} of its pictures ${down.picturesLeft === 1 ? "is" : "are"} still up.`),
      el("button", { type: "button", click: () => go(() => hideView({ kind: down.kind, id: down.id, report: r.id, reason: down.reason, pictures: "down" })) }, "Hide its pictures too"),
    ]);
}

// ---- one report

function reportPart(o) {
  const r = o.report;
  return el("section", {},
    el("h2", {}, `Report ${r.id}`),
    el("p", { class: "quiet" }, `Sent ${clock(r.createdAt)}. They chose: ${label(r.reason).toLowerCase()}.`),
    r.reporter && el("p", {}, `Sent by ${REPORTERS[r.reporter]}${r.declared ? ", who says it is true and in good faith" : ""}.`),
    el("p", {}, "What they wrote. Nobody has checked it:"),
    r.link && theirs(r.link, 500),
    r.details ? theirs(r.details) : el("p", { class: "quiet" }, "Nothing more."),
    r.email ? el("p", {}, "Answer to: ", el("span", { class: "id" }, seen(r.email))) : el("p", { class: "quiet" }, "They left no address."),
    el("p", { class: "quiet" }, "Never tell the person reported who reported them, in an answer or an appeal."),
    (r.regraded ?? []).map((s) => el("p", { class: "quiet" }, `${clock(s.at)}: from "${label(s.from).toLowerCase()}" to "${label(s.to).toLowerCase()}".${s.why ? ` ${seen(s.why)}` : ""}`)),
    (r.past ?? []).map((p) => el("p", { class: "quiet" }, `Closed ${clock(p.closedAt)}: ${(OUTCOMES[p.outcome] ?? p.outcome).toLowerCase()}.${p.note ? ` ${seen(p.note)}` : ""} Opened again ${clock(p.reopenedAt)}: ${seen(p.why)}`)),
    (o.nca?.entries ?? []).map((e) => el("p", {}, "number" in e ? `National Crime Agency number ${seen(e.number)}, reported ${e.reportedOn}.` : `Nothing was sent to the National Crime Agency: ${seen(e.none)}`)),
    r.state === "open" ? [regradeForm(o), closeForm(o)] : closedPart(r));
}

function lazyReport({ id, kind, state }) {
  const d = el("details", {}, el("summary", {}, `Also about this page: ${label(kind).toLowerCase()}${state === "open" ? "" : ", closed"}`));
  d.addEventListener("toggle", async () => {
    if (!d.open || d.childElementCount > 1) return;
    try {
      const o = await api(`content-reports/${id}`);
      if (d.childElementCount === 1) d.append(reportPart(o));
    } catch (err) {
      d.open = false;
      wrong(err);
    }
  });
  return d;
}

function regradeForm(o) {
  const id = o.report.id;
  const kind = select(`kind-${id}`, words.kinds.filter((k) => k.id !== o.kind).map((k) => [k.id, k.label]));
  const why = typed(`regrade-${id}`, { rows: 3 });
  return el("details", {}, el("summary", {}, "It is really something else"),
    ...labelled("Handle it as", kind),
    ...labelled(o.worstRank < 2 ? "Why it is not what it was said to be" : "Why (you may leave this empty)", why),
    button("Save", "", async () => {
      if (!kind.value) throw new Failed("Choose what it is.");
      if (o.worstRank < 2 && !why.value.trim()) throw new Failed("Say why it is not what it was said to be.");
      await api(`content-reports/${id}/handle-as`, { kind: kind.value, note: why.value });
      sent(kind.id, why.id);
      await draw();
      return "Saved. What they chose is kept beside it.";
    }));
}

function closeForm(o) {
  const id = o.report.id;
  const outcome = select(`outcome-${id}`, words.outcomes.map((x) => [x, OUTCOMES[x] ?? x]));
  const note = typed(`note-${id}`, { rows: 3 });
  const stillUp = el("p", { class: "late" }, "Its page is still up. Hide it first if that is what you decided.");
  const look = () => { stillUp.hidden = !(outcome.value === "removed" && o.takedown && !o.down); };
  outcome.addEventListener("change", look);
  look();
  const child = o.worstRank === 0;
  const number = typed(`nca-${id}`, { type: "text", maxlength: 100 }, "input");
  const day = typed(`ncaday-${id}`, { type: "date" }, "input");
  const none = typed(`ncanone-${id}`, { rows: 3 });
  return el("details", {}, el("summary", {}, "Close this report"),
    ...labelled("What was decided", outcome), stillUp,
    ...labelled(o.worstRank === 1 ? "What was done, and when" : "Why, in a sentence somebody else could follow", note),
    child && [
      el("p", {}, "The National Crime Agency: give their number and the day, or say why nothing was sent. It is kept five years."),
      ...labelled("Their number, from the receipt", number), ...labelled("The day it was sent", day), ...labelled("Or why nothing was sent", none),
    ],
    button("Close it", "go", async () => {
      if (!outcome.value) throw new Failed("Choose what was decided.");
      if (o.worstRank === 1 && !note.value.trim()) throw new Failed("Say what was done, and when.");
      const told = number.value.trim() && day.value;
      if (child && (none.value.trim() ? number.value.trim() || day.value : !told)) {
        throw new Failed("Give the National Crime Agency's number and the day, or say why nothing was sent. One or the other.");
      }
      await api(`content-reports/${id}/close`, { outcome: outcome.value, note: note.value, ...(child ? { ncaNumber: number.value, ncaDate: day.value, ncaNone: none.value } : {}) });
      sent(outcome.id, note.id, number.id, day.id, none.id);
      await draw();
      return `Report ${id} is closed.`;
    }));
}

function closedPart(r) {
  const why = typed(`reopen-${r.id}`, { rows: 3 });
  return [
    el("p", {}, `Closed ${clock(r.closedAt)}: ${(OUTCOMES[r.outcome] ?? r.outcome).toLowerCase()}.${r.note ? ` ${seen(r.note)}` : ""}`),
    el("details", {}, el("summary", {}, "Open it again"),
      ...labelled("Why", why),
      button("Open it again", "", async () => {
        if (!why.value.trim()) throw new Failed("Say why first.");
        await api(`content-reports/${r.id}/reopen`, { note: why.value });
        sent(why.id);
        await draw();
        return "Open again.";
      })),
  ];
}

function closeTogether(line) {
  const outcome = select(`outcome-all-${line.reports[0]}`, words.outcomes.map((x) => [x, OUTCOMES[x] ?? x]));
  const note = typed(`note-all-${line.reports[0]}`, { rows: 3 });
  return el("details", {}, el("summary", {}, `Close all ${line.reports.length} the same way`),
    el("p", {}, "They are all about this page and all of one kind."),
    ...labelled("What was decided", outcome), ...labelled("Why, in a sentence somebody else could follow", note),
    button(`Close all ${line.reports.length}`, "go", async () => {
      if (!outcome.value) throw new Failed("Choose what was decided.");
      let closed = 0;
      for (const id of line.reports) {
        try {
          await api(`content-reports/${id}/close`, { outcome: outcome.value, note: note.value });
          closed++;
        } catch (err) {
          // Closed in another tab a moment ago: what was wanted.
          if (err.status !== 409) throw new Failed(`${closed} of ${line.reports.length} closed, then: ${err.message}`);
        }
      }
      sent(outcome.id, note.id);
      await backSaying(`${closed} closed.`);
    }));
}

// ---- hiding

const EFFECT = {
  event: "It leaves the public list, its page says it was removed, and nobody can buy. Tickets already sold still work at the door. Nobody is refunded.",
  site: "Its address stops showing it. The events on it stay up.",
  account: "Everything it made is hidden: its events, websites and pages. It cannot sell or publish, and money we hold for it stays held. Nobody is refunded.",
};

async function hideView(ask) {
  const { kind, id, report } = ask;
  const p = await api("takedowns/preview", { kind, id, report });
  const already = p.verdict === "removed";
  const shown = p.pictures.filter((f) => !f.notInDesign);
  const warned = shown.filter((f) => f.warning);
  const pictures = choice(`pictures-${kind}-${id}`, [["down", "Hide its pictures too"], ["leave", "Leave its pictures up"]], ask.pictures);
  const reason = select(`reason-${kind}-${id}`, words.reasons.map((x) => [x, label(x)]), ask.reason);
  const note = typed(`hide-${kind}-${id}`, { rows: 3 });
  const paid = p.money?.paidOutSales ?? 0;
  const facts = [
    p.title !== undefined && ["Called", el("bdi", {}, cut(seen(p.title), 200))],
    p.owner && kind !== "account" && ["Made by", el("span", { class: "id" }, p.owner)],
    kind === "event" && ["Public list", p.listed ? "on it" : "not on it"],
    p.ticketsSold !== undefined && ["Tickets sold", p.ticketsSold],
    p.money && ["Money held", money(p.money.held)],
    paid > 0 && ["Paid out already", `${paid} sale${paid === 1 ? "" : "s"}`],
    kind === "account" && ["Account", el("span", { class: "id" }, id)],
    kind === "account" && p.events && ["Its events", p.events.length],
    kind === "account" && p.sites && ["Its websites", p.sites.length],
  ].filter(Boolean);
  return [
    back(),
    el("h1", {}, already ? `Hidden already: ${THE[kind]}` : `Hide ${THE[kind]}?`),
    !p.found && el("p", { class: "late" }, "Nothing here knows this page. Check it before you go on."),
    el("dl", {}, facts.map(([k, v]) => [el("dt", {}, k), el("dd", {}, v)])),
    el("p", {}, EFFECT[kind]),
    (p.ticketsSold > 0 || p.money?.heldSales > 0) && el("p", {}, "Refunds are not made from here. If buyers should have their money back, ask for: ", kind === "event" ? el("span", { class: "id" }, `cancel event ${id}`) : "cancel each of its events", "."),
    shown.length > 0 && el("fieldset", {},
      el("legend", {}, `It shows ${shown.length} picture${shown.length === 1 ? "" : "s"}`),
      el("p", { class: "quiet" }, "If a picture is the problem, hide them too. A copied event uses the real one's picture, and that would go there as well."),
      warned.map((f) => el("p", { class: "soon" }, cut(seen(f.warning), 400))),
      pictures.node),
    ...labelled("Hide it as", reason),
    ...labelled("Why, in a sentence somebody else could follow", note),
    button(already ? "Hide what is left of it" : `Hide ${THE[kind]} now`, "hide", async () => {
      if (shown.length > 0 && !pictures.value) throw new Failed("Say what happens to its pictures.");
      if (!reason.value) throw new Failed("Choose what it is hidden as.");
      let done;
      try {
        done = await api("takedowns", { kind, id, report, reason: reason.value, note: note.value, confirm: p.confirm, ...(shown.length > 0 ? { picture: pictures.value } : {}) });
      } catch (err) {
        if (err.status !== 409) throw err;
        const now = await api("takedowns/preview", { kind, id, report });
        // An earlier press whose answer never came: it is done, and a second one is a surprise to the server.
        if (!already && now.verdict === "removed") {
          sent(note.id, reason.id, `pictures-${kind}-${id}`);
          return backSaying("It is hidden: an earlier press went through. See what is left to do by hand.");
        }
        await draw();
        throw new Failed("It changed while you were looking, so nothing was hidden just now. This is how it is now: look again.");
      }
      sent(note.id, reason.id, `pictures-${kind}-${id}`);
      const said = ["Hidden.", ...(done.gatewayTold ? [] : ["Our gateway has not confirmed yet. It is told again every few minutes."]),
        ...(done.picturesLeft.length ? [`${done.picturesLeft.length} of its pictures are still up.`] : []), "See what is left to do by hand."];
      return backSaying(said.join(" "));
    }, "Hiding"),
    kind !== "account" && p.owner && el("button", { type: "button", click: () => swap(() => hideView({ kind: "account", id: p.owner, report, reason: ask.reason })) }, "Look at hiding the whole account instead"),
    p.notes.length > 0 && el("details", { open: true }, el("summary", {}, "What this could not see, or leaves up"), p.notes.map((n) => el("p", {}, cut(seen(n), 600)))),
  ].filter(Boolean);
}

// ---- what is hidden, and what was done

async function downView() {
  const { takedowns, health } = await api("takedowns");
  return [
    back(),
    el("h1", {}, takedowns.length === 0 ? "Nothing is hidden" : `${takedowns.length} hidden now`),
    !health.ok && el("p", { class: "late" }, "Something about hiding needs help: ask for it today."),
    el("ul", { class: "rows" }, takedowns.map((t) => el("li", {},
      el("p", {}, el("strong", {}, `${PAGES[t.kind]}, as: ${label(t.reason).toLowerCase()}`), `Since ${clock(t.at)}${t.report ? `, for report ${t.report}` : ""}.`),
      el("p", { class: "id" }, t.id),
      t.note && el("p", { class: "quiet" }, seen(t.note)),
      t.kind !== "ref" && !t.onlyByCommand && putBackForm(t)))),
  ];
}

async function changesView() {
  const { changes } = await api("changes");
  return [
    back(),
    el("h1", {}, "What was done here"),
    el("p", {}, "Each is also emailed to support@woco-net.com. If one was not you, somebody else is signed in. In Cloudflare: Zero Trust, Access controls, Applications, the desk, Edit. Take away its policy, then press Revoke existing tokens."),
    el("ul", { class: "rows" }, changes.map((l) => el("li", {}, el("p", {}, el("strong", {}, seen(l.what)), clock(l.at))))),
    changes.length === 0 && el("p", { class: "quiet" }, "Nothing yet."),
  ].filter(Boolean);
}

// ---- start

(async () => {
  stack = [{ make: listView }];
  history.replaceState({ depth: 1 }, "");
  try {
    // A change that changes nothing: a browser the lock refuses must say so now, not when something has to come down.
    await api("me", { hello: true });
    words = await api("words");
    await draw();
  } catch (err) {
    wrong(err);
    main.replaceChildren(el("h1", {}, "The desk did not open"), el("p", {}, "If this stays, use another browser, or ask for a command."), el("button", { type: "button", click: () => location.reload() }, "Try again"));
  }
})();
