import assert from "node:assert/strict";
import { test } from "node:test";
import { createApproval, type ApprovalFacts } from "../../src/lib/approval.ts";

const open: ApprovalFacts = { live: true, ready: true, approved: true, key: "a" };

test("the button, the submit, and the signature share one revision", () => {
  const approval = createApproval(() => "a");
  assert.equal(approval.holds(open) && approval.idle(), true);
  assert.equal(approval.holds({ ...open, approved: false }), false);
  assert.equal(approval.holds({ ...open, ready: false }), false);
  assert.equal(approval.holds({ ...open, live: false }), false);
  assert.equal(approval.begin({ ...open, approved: false }), null);

  const attempt = approval.begin(open);
  assert.ok(attempt);
  assert.equal(approval.idle(), false);
  assert.equal(approval.begin(open), null);
  assert.equal(approval.holds(open) && approval.idle(), false);
  assert.equal(approval.holds(open, attempt), true);
  assert.equal(approval.owns(attempt!), true);

  approval.advance();
  assert.equal(approval.owns(attempt!), false);
  assert.equal(approval.holds(open, attempt), false);
  assert.equal(approval.cancel(), true);
  assert.equal(approval.idle(), true);
  assert.equal(approval.holds(open) && approval.idle(), true);
});

test("only the current attempt can release the button", () => {
  const approval = createApproval(() => "a");
  const first = approval.begin(open);
  assert.ok(first);
  assert.equal(approval.cancel(), true);
  assert.equal(approval.cancel(), false);
  const second = approval.begin(open);
  assert.ok(second);
  approval.end(first);
  assert.equal(approval.idle(), false);
  assert.equal(approval.owns(second!), true);
  approval.end(second);
  assert.equal(approval.idle(), true);
  approval.end(second);
  assert.equal(approval.idle(), true);
});

test("a box changed back is a new revision", () => {
  const approval = createApproval(() => "a");
  const attempt = approval.begin(open);
  assert.ok(attempt);
  approval.advance();
  approval.advance();
  assert.equal(approval.owns(attempt), false);
});

test("freeze uses the same check as the signature", () => {
  const approval = createApproval(() => "a");
  const attempt = approval.begin(open);
  assert.ok(attempt);
  assert.equal(approval.freeze({ ...open, approved: false }, attempt!), false);
  assert.equal(approval.frozen(), false);
  assert.equal(approval.freeze(open, attempt!), true);
  assert.equal(approval.frozen(), true);
  assert.equal(approval.freeze(open, attempt!), true);
  approval.advance();
  assert.equal(approval.frozen(), false);
  approval.end(attempt!);
  const again = approval.begin(open);
  assert.ok(again);
  assert.equal(approval.freeze(open, again!), true);
  approval.cancel();
  assert.equal(approval.frozen(), false);
  assert.equal(approval.idle(), true);
});

test("an approval belongs to the key that it was given for", () => {
  let signer = "a";
  const approval = createApproval(() => signer);
  const attempt = approval.begin(open);
  assert.ok(attempt);
  signer = "b";
  // The press still answers. It says that the key changed.
  assert.equal(approval.holds(open), true);
  assert.equal(approval.holds(open, attempt), false);
  assert.equal(approval.freeze(open, attempt), false);
  assert.equal(approval.freeze({ ...open, key: "b" }, attempt), true);
});

test("a saved revision is not signed again before a change", () => {
  const approval = createApproval(() => "a");
  const attempt = approval.begin(open)!;
  approval.save(attempt);
  assert.equal(approval.saved(), true);
  assert.equal(approval.owns(attempt), true);
  approval.end(attempt);
  assert.equal(approval.begin(open), null);
  approval.advance();
  assert.equal(approval.saved(), false);
  assert.ok(approval.begin(open));
});
