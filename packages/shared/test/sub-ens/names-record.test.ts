/**
 * The account's own names list (Fable 12-15): its topic, how a stored list is read, and rule P,
 * the tidying that never loses a name on one read.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  NAMES_RECORD_FORMAT,
  NAMES_RECORD_MAX,
  NAME_GONE_GRACE_SECONDS,
  isListed,
  namesRecordBody,
  namesRecordTopic,
  namesVerdicts,
  parseNamesRecord,
  tidyNames,
  withName,
  withoutName,
  type NameVerdict,
  type NamesEntry,
} from "../../src/sub-ens/names-record.js";

const REGISTRY = "0x89E32DcBA48be8dAfe3bC4578d3B8314B91F5e7e";
const ACCOUNT = "0xAbCdEf0000000000000000000000000000000001";
const OTHER = "0x00000000000000000000000000000000000000b2";
const T = 1_797_607_157;
const verdicts = (v: Record<string, NameVerdict>) => new Map(Object.entries(v));

// --- the topic ----------------------------------------------------------------------------------

test("the topic names the chain, the registry and the account, in lower case", () => {
  assert.equal(
    namesRecordTopic(8453, REGISTRY, ACCOUNT),
    "woco/names/v1/8453/0x89e32dcba48be8dafe3bc4578d3b8314b91f5e7e/0xabcdef0000000000000000000000000000000001",
  );
});

test("another chain, registry or account is another list", () => {
  const base = namesRecordTopic(8453, REGISTRY, ACCOUNT);
  assert.notEqual(namesRecordTopic(42161, REGISTRY, ACCOUNT), base);
  assert.notEqual(namesRecordTopic(8453, OTHER, ACCOUNT), base);
  assert.notEqual(namesRecordTopic(8453, REGISTRY, OTHER), base);
  // Case is not identity: the same addresses in other case address the same list.
  assert.equal(namesRecordTopic(8453, REGISTRY.toUpperCase().replace("0X", "0x"), ACCOUNT.toLowerCase()), base);
});

test("a topic is never built from something that is not an address or a chain", () => {
  assert.throws(() => namesRecordTopic(8453, "woco.eth", ACCOUNT), /addresses only/);
  assert.throws(() => namesRecordTopic(8453, REGISTRY, `${ACCOUNT}/x`), /addresses only/);
  assert.throws(() => namesRecordTopic(0, REGISTRY, ACCOUNT), /chain id/);
  assert.throws(() => namesRecordTopic(8453.5, REGISTRY, ACCOUNT), /chain id/);
});

// --- reading a stored list ----------------------------------------------------------------------

test("a list reads back as written", () => {
  const entries: NamesEntry[] = [{ label: "punkpub" }, { label: "old-name", gone: T }];
  assert.deepEqual(parseNamesRecord(JSON.parse(JSON.stringify(namesRecordBody(entries)))), entries);
  assert.equal(namesRecordBody(entries).format, NAMES_RECORD_FORMAT);
});

test("another format, or no list, is unreadable - never an empty list", () => {
  for (const value of [
    null, undefined, "punkpub", 7, [],
    { names: [{ label: "punkpub" }] },
    { format: "woco.names.v2", names: [{ label: "punkpub" }] },
    { format: NAMES_RECORD_FORMAT },
    { format: NAMES_RECORD_FORMAT, names: { label: "punkpub" } },
  ]) {
    assert.equal(parseNamesRecord(value), null, JSON.stringify(value));
  }
  assert.deepEqual(parseNamesRecord({ format: NAMES_RECORD_FORMAT, names: [] }), []);
});

test("an entry that could never be minted is left out, the rest stand", () => {
  const got = parseNamesRecord({
    format: NAMES_RECORD_FORMAT,
    names: [{ label: "ab" }, { label: "-bad" }, { label: "a--b" }, { label: 7 }, null, "punkpub", { label: "punkpub" }, { label: "spare-1" }],
  });
  assert.deepEqual(got, [{ label: "punkpub" }, { label: "spare-1" }]);
});

test("capitals are lowered and a repeat is one entry, in its newest place", () => {
  const got = parseNamesRecord({ format: NAMES_RECORD_FORMAT, names: [{ label: "PunkPub" }, { label: "spare" }, { label: "punkpub" }] });
  assert.deepEqual(got, [{ label: "spare" }, { label: "punkpub" }]);
});

test("a repeat stays unmarked unless every copy was marked, then the later mark wins", () => {
  const unmarked = parseNamesRecord({ format: NAMES_RECORD_FORMAT, names: [{ label: "punkpub", gone: T }, { label: "punkpub" }] });
  assert.deepEqual(unmarked, [{ label: "punkpub" }]);
  const unmarkedFirst = parseNamesRecord({ format: NAMES_RECORD_FORMAT, names: [{ label: "punkpub" }, { label: "punkpub", gone: T }] });
  assert.deepEqual(unmarkedFirst, [{ label: "punkpub" }]);
  const both = parseNamesRecord({ format: NAMES_RECORD_FORMAT, names: [{ label: "punkpub", gone: T + 5 }, { label: "punkpub", gone: T }] });
  assert.deepEqual(both, [{ label: "punkpub", gone: T + 5 }]);
});

test("a mark that is not a chain time is no mark: the name stays listed", () => {
  for (const gone of [-1, 1.5, "1797607157", null, Number.MAX_SAFE_INTEGER + 2]) {
    assert.deepEqual(parseNamesRecord({ format: NAMES_RECORD_FORMAT, names: [{ label: "punkpub", gone }] }), [{ label: "punkpub" }], String(gone));
  }
});

test("a list over the bound is not one this build reads, so it is never cut and saved over", () => {
  const names = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `name-${i}` }));
  assert.equal(parseNamesRecord({ format: NAMES_RECORD_FORMAT, names: names(NAMES_RECORD_MAX) })!.length, NAMES_RECORD_MAX);
  assert.equal(parseNamesRecord({ format: NAMES_RECORD_FORMAT, names: names(NAMES_RECORD_MAX + 1) }), null);
  // The bound counts distinct names that read: repeats and invalid labels are not names.
  const padded = [...names(NAMES_RECORD_MAX), { label: "name-0" }, { label: "Not A Label" }];
  assert.equal(parseNamesRecord({ format: NAMES_RECORD_FORMAT, names: padded })!.length, NAMES_RECORD_MAX);
});

// --- adding and removing ------------------------------------------------------------------------

test("an add appends the name unmarked; adding a marked one clears its mark", () => {
  assert.deepEqual(withName([{ label: "spare" }], "PunkPub"), [{ label: "spare" }, { label: "punkpub" }]);
  assert.deepEqual(withName([{ label: "punkpub", gone: T }, { label: "spare" }], "punkpub"), [{ label: "punkpub" }, { label: "spare" }]);
});

test("an add at the bound is refused, unless the name is already listed", () => {
  const full = Array.from({ length: NAMES_RECORD_MAX }, (_, i) => ({ label: `name-${i}` }));
  assert.equal(withName(full, "one-more"), "full");
  assert.equal((withName(full, "name-7") as NamesEntry[]).length, NAMES_RECORD_MAX);
  assert.equal((withName(full.slice(1), "one-more") as NamesEntry[]).length, NAMES_RECORD_MAX);
});

test("a tidy can make room: the add after it is counted on the tidied list", () => {
  const full: NamesEntry[] = Array.from({ length: NAMES_RECORD_MAX }, (_, i) => ({ label: `name-${i}` }));
  full[0] = { label: "name-0", gone: T };
  const tidied = tidyNames(full, verdicts({ "name-0": "not-held" }), T + NAME_GONE_GRACE_SECONDS);
  assert.equal((withName(tidied, "one-more") as NamesEntry[]).at(-1)!.label, "one-more");
});

test("nothing that could never be minted is added", () => {
  assert.throws(() => withName([], "ab"), /3–63/);
});

test("a removal takes the name out whatever its case", () => {
  assert.deepEqual(withoutName([{ label: "punkpub" }, { label: "spare" }], "PunkPub"), [{ label: "spare" }]);
});

test("listed means present and unmarked", () => {
  assert.equal(isListed([{ label: "punkpub" }], "PunkPub"), true);
  assert.equal(isListed([{ label: "punkpub", gone: T }], "punkpub"), false);
  assert.equal(isListed([], "punkpub"), false);
});

// --- rule P ---------------------------------------------------------------------------------------

test("verdicts: held only when this account is the holder", () => {
  const v = namesVerdicts(
    [{ label: "mine", owner: ACCOUNT.toLowerCase() }, { label: "theirs", owner: OTHER }, { label: "nobody", owner: null }],
    ACCOUNT,
  );
  assert.deepEqual([...v], [["mine", "held"], ["theirs", "not-held"], ["nobody", "not-held"]]);
});

test("P1: the name being added is never marked or dropped", () => {
  const entries: NamesEntry[] = [{ label: "new-name" }, { label: "old-name", gone: T }];
  const v = verdicts({ "new-name": "not-held", "old-name": "not-held" });
  const later = T + NAME_GONE_GRACE_SECONDS + 1;
  assert.deepEqual(tidyNames(entries, v, later, "New-Name"), [{ label: "new-name" }]);
  assert.deepEqual(tidyNames([{ label: "new-name", gone: T }], v, later, "new-name"), [{ label: "new-name", gone: T }]);
});

test("P2: a name the read gave no verdict on is left as it is", () => {
  const entries: NamesEntry[] = [{ label: "punkpub" }, { label: "old-name", gone: T }];
  assert.deepEqual(tidyNames(entries, new Map(), T + 10 * NAME_GONE_GRACE_SECONDS), entries);
});

test("P3: held clears a mark", () => {
  assert.deepEqual(tidyNames([{ label: "punkpub", gone: T }], verdicts({ punkpub: "held" }), T + 1), [{ label: "punkpub" }]);
});

test("P4: not held marks first, keeps within a day of chain time, drops at a day", () => {
  const v = verdicts({ punkpub: "not-held" });
  const marked = tidyNames([{ label: "punkpub" }], v, T);
  assert.deepEqual(marked, [{ label: "punkpub", gone: T }]);
  assert.deepEqual(tidyNames(marked, v, T + NAME_GONE_GRACE_SECONDS - 1), marked, "a second read inside the day keeps it");
  assert.deepEqual(tidyNames(marked, v, T + NAME_GONE_GRACE_SECONDS), [], "at a day it goes");
  // A lagging endpoint answers an older block: it can only delay a drop.
  assert.deepEqual(tidyNames(marked, v, T - 600), marked);
});

test("P4: another holder and no holder are treated alike", () => {
  const fromRecords = (owner: string | null) =>
    tidyNames([{ label: "punkpub", gone: T }], namesVerdicts([{ label: "punkpub", owner }], ACCOUNT), T + NAME_GONE_GRACE_SECONDS);
  assert.deepEqual(fromRecords(OTHER), []);
  assert.deepEqual(fromRecords(null), []);
  assert.deepEqual(fromRecords(ACCOUNT.toLowerCase()), [{ label: "punkpub" }]);
});

test("a tidy needs a real block time", () => {
  assert.throws(() => tidyNames([], new Map(), -1), /block time/);
  assert.throws(() => tidyNames([], new Map(), Number.NaN), /block time/);
});
