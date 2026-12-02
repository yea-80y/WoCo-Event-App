/**
 * #597: one rule for which address a ticket goes to, shared by the main app
 * and the embed. Each case is a way a buyer could be stranded with no box to
 * type into, or a ticket (and a marketing opt-in) sent to the wrong person.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  accountHoldsOrder,
  ORDER_EMAIL_FIELD_ID,
  orderFormShown,
  orderFormCollectsEmail,
  orderFieldRequired,
  resolveBuyerEmail,
  buyerEmailConfirmed,
  buyerEmailMismatch,
} from "../../src/event/order-email.js";
import type { OrderField } from "../../src/crypto/types.js";

/** Stands in for a VERIFIED X-Wing order key (#642); the rule only checks presence. */
const KEY = new Uint8Array(1216).fill(7);
const emailField: OrderField = { id: ORDER_EMAIL_FIELD_ID, type: "email", label: "Email", required: true };
const guestEmail: OrderField = { id: "guest", type: "email", label: "Guest's email", required: false };
const name: OrderField = { id: "name", type: "text", label: "Name", required: true };

test("the form is shown only with fields AND the organiser's key", () => {
  assert.equal(orderFormShown([name], KEY), true);
  assert.equal(orderFormShown([name], undefined), false);
  assert.equal(orderFormShown([], KEY), false);
  assert.equal(orderFormShown(undefined, KEY), false);
});

test("only the platform's __email field counts as collecting the ticket address", () => {
  assert.equal(orderFormCollectsEmail([emailField, name], KEY), true);
  assert.equal(orderFormCollectsEmail([guestEmail, name], KEY), false, "a guest's email field must not hide the buyer's box");
});

test("a form that is not shown collects nothing, so the surface keeps its own box", () => {
  // __email present but no key: neither surface renders the fields.
  assert.equal(orderFormCollectsEmail([emailField], undefined), false);
});

test("the address comes from the form's field when the form collects it", () => {
  const got = resolveBuyerEmail({ [ORDER_EMAIL_FIELD_ID]: "  buyer@example.com " }, [emailField], KEY, "other@example.com");
  assert.equal(got, "buyer@example.com");
});

test("the form's field is not second-guessed by a hidden box", () => {
  // The inline box is not on screen when the form collects email, so a stale
  // value in it must never be used in place of an empty form field.
  assert.equal(resolveBuyerEmail({}, [emailField], KEY, "stale@example.com"), null);
});

test("otherwise the surface's own box is the address", () => {
  assert.equal(resolveBuyerEmail({}, [name], KEY, "me@example.com"), "me@example.com");
  assert.equal(resolveBuyerEmail({}, undefined, undefined, "me@example.com"), "me@example.com");
  assert.equal(resolveBuyerEmail({ [ORDER_EMAIL_FIELD_ID]: "x@example.com" }, [emailField], undefined, "me@example.com"), "me@example.com");
});

test("a guest's email field never becomes the delivery address", () => {
  assert.equal(resolveBuyerEmail({ guest: "friend@example.com" }, [guestEmail], KEY, "me@example.com"), "me@example.com");
  assert.equal(resolveBuyerEmail({ guest: "friend@example.com" }, [guestEmail], KEY, ""), null);
});

test("blank or implausible values resolve to null", () => {
  for (const v of ["", "   ", "not-an-address"]) {
    assert.equal(resolveBuyerEmail({ [ORDER_EMAIL_FIELD_ID]: v }, [emailField], KEY, ""), null);
    assert.equal(resolveBuyerEmail({}, [name], KEY, v), null);
  }
});

test("#639: the platform email field is required for anyone with no account to send the ticket to", () => {
  const optionalEmail: OrderField = { ...emailField, required: false };
  // A guest (the embed always; the app when signed out): the field is the only way in.
  assert.equal(orderFieldRequired(optionalEmail, { canUseAccount: false }), true);
  // Signed in: the ticket can go to the account, so the organiser's tick decides.
  assert.equal(orderFieldRequired(optionalEmail, { canUseAccount: true }), false);
  assert.equal(orderFieldRequired(emailField, { canUseAccount: true }), true);
});

test("#639: every other field follows the organiser's tick, account or not", () => {
  for (const canUseAccount of [false, true]) {
    assert.equal(orderFieldRequired(name, { canUseAccount }), true);
    assert.equal(orderFieldRequired(guestEmail, { canUseAccount }), false);
  }
});

test("#982: the confirm box must repeat the address, trimmed and in any case", () => {
  assert.equal(buyerEmailConfirmed("buyer@example.com", "buyer@example.com"), true);
  assert.equal(buyerEmailConfirmed(" Buyer@Example.com ", "buyer@EXAMPLE.com"), true);
  assert.equal(buyerEmailConfirmed("buyer@example.com", "buyr@example.com"), false, "the typo this exists for");
  assert.equal(buyerEmailConfirmed("buyer@example.com", ""), false, "an untouched confirm box is not a confirmation");
});

test("#982: a blank address has nothing to confirm", () => {
  // The "enter an email" checks name that case; a confirm gate here would hide them.
  assert.equal(buyerEmailConfirmed("", ""), true);
  assert.equal(buyerEmailConfirmed("   ", "stray@example.com"), true);
});

test("#982: the mismatch line waits until typing more cannot make a match", () => {
  const typing = (typed: string, confirm: string) => buyerEmailMismatch(typed, confirm, false);
  assert.equal(typing("buyer@example.com", ""), false, "nothing typed in the second box");
  assert.equal(typing("buyer@example.com", "Buyer@ex"), false, "still typing it out");
  assert.equal(typing("buyer@example.com", "buyer@example.com"), false);
  assert.equal(typing("buyer@example.com", "buyr"), true);
  assert.equal(typing("buyer@example.com", "buyer@example.com.uk"), true, "longer than the address");
  assert.equal(typing("", "buyer@example.com"), false, "a blank address has nothing to confirm");
});

test("#982: once the buyer leaves the confirm box, any mismatch shows", () => {
  // A correct confirm that is a prefix of a typo'd first box: the keyboard-bounce slip.
  assert.equal(buyerEmailMismatch("bob@gmail.comn", "bob@gmail.com", false), false);
  assert.equal(buyerEmailMismatch("bob@gmail.comn", "bob@gmail.com", true), true);
  assert.equal(buyerEmailMismatch("bob@gmail.com", " BOB@gmail.com ", true), false, "a match is never a mismatch");
  assert.equal(buyerEmailMismatch("bob@gmail.com", "", true), false, "an empty box says nothing");
});

test("the account takes an order instead of an email only when signed in and for one ticket", () => {
  assert.equal(accountHoldsOrder(true, 1), true);
  for (const quantity of [2, 3, 10]) {
    assert.equal(accountHoldsOrder(true, quantity), false, `signed in, ${quantity} tickets: the others need the email`);
  }
  for (const quantity of [1, 2]) assert.equal(accountHoldsOrder(false, quantity), false, "a guest always needs an email");
});
