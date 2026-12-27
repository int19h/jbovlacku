import assert from "node:assert/strict";
import { test } from "node:test";
import { createApproval, type ApprovalFacts } from "../../src/lib/approval.ts";

const open: ApprovalFacts = { live: true, ready: true, approved: true };

test("the button, the submit, and the signature share one revision", () => {
  const approval = createApproval();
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
  const approval = createApproval();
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
  const approval = createApproval();
  const attempt = approval.begin(open);
  assert.ok(attempt);
  const seen = attempt.revision;
  approval.advance();
  approval.advance();
  assert.notEqual(approval.revision(), seen);
  assert.equal(approval.owns(attempt), false);
});
