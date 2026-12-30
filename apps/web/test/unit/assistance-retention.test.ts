import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { initializeCore } from "../../../../packages/core/src/index.ts";
import { newDraft, newPlace, normalizeDraft } from "../../src/model/draft.ts";
import * as assistance from "../../src/model/assistance.ts";
import type { AssistanceRecord } from "../../src/model/assistance.ts";

before(async () =>
  initializeCore(
    await readFile(
      new URL(
        "../../../../packages/core/generated/jvc_runtime_bg.wasm",
        import.meta.url,
      ),
    ),
  ),
);
function record(
  id: string,
  state: AssistanceRecord["state"],
): AssistanceRecord {
  return {
    id,
    key: "definition",
    label: "Draft definition",
    operation: "definition",
    fingerprint: "",
    requested: assistance.currentDraft(newDraft()),
    result: null,
    error: null,
    state,
  };
}
test("retention keeps the latest run and accepted Undo", () => {
  const draft = newDraft();
  const accepted = record("accepted", "accepted");
  const latest = record("latest", "dismissed");
  draft.ai = {
    records: [
      record("old", "dismissed"),
      accepted,
      record("failed", "failed"),
      latest,
    ],
  };
  (assistance as any).retainAssistance(draft);
  assert.deepEqual(
    draft.ai.records.map((r) => r.id),
    ["accepted", "latest"],
  );
  const done = record("done", "done");
  assistance.storeAssistanceRecord(draft, done);
  assert.deepEqual(
    draft.ai.records.map((r) => r.id),
    ["accepted", "done"],
  );
});
test("mapping additions use frame and reference checks before changing the draft", () => {
  const draft = newDraft({
    kind: "lujvo",
    spelling: "ckusni",
    text: "A quantity.",
    frameMode: "fixed",
    places: [newPlace(1)],
  });
  const derivation = {
    word: { language: "jbo", spelling: "klama" },
    definition: null,
    place: 2,
    explanation: [[999]],
  };
  const before = structuredClone(draft);
  assert.throws(
    () => (assistance as any).applyMapping(draft, 1, derivation),
    /reference|place|explanation/i,
  );
  assert.deepEqual(draft, before);
});
test("log Markdown uses the displayed rows and fences untrusted content safely", () => {
  const r = record("failure", "failed");
  r.error = "No usable answer. Try again or fill the rows in by hand.";
  r.log_json = JSON.stringify({
    prompt_files: ["/api/v1/assist/prompts/type.task.txt"],
    exchanges: [
      {
        task: "type",
        system_prompt: "system\n```\ninjected",
        request: "line one\nline two",
        attempts: [
          { attempt: 1, text: "```\nmodel text", tool_calls: [], check: {} },
        ],
      },
    ],
  });
  const promptHeading = assistance
    .assistanceLogRows(r)
    .find(
      (row) => row.kind === "heading" && row.text === "System prompt: type",
    );
  assert.equal((promptHeading as { collapsed?: boolean }).collapsed, true);
  const markdown = (assistance as any).assistanceLogMarkdown(r);
  assert.match(markdown, /line one\nline two/);
  assert.doesNotMatch(markdown, /line one\\nline two/);
  assert.match(markdown, /No usable answer/);
  assert.match(markdown, /Duration: unavailable ms/);
  assert.match(markdown, /Answers: 0/);
  assert.match(markdown, /prompts\/type.task.txt/);
  assert.match(markdown, /never published/);
  assert.match(markdown, /````text\nsystem\n```\ninjected\n````/);
});

test("save metadata does not serialize private log exchanges", () => {
  const draft = newDraft();
  const r = record("latest", "done");
  Object.defineProperty(r, "log_json", {
    get() {
      throw new Error("Private exchanges were read.");
    },
  });
  draft.ai = { records: [r] };
  assert.doesNotThrow(() =>
    JSON.stringify(assistance.assistanceSaveKey(draft.ai)),
  );
  const before = JSON.stringify(assistance.assistanceSaveKey(draft.ai));
  r.state = "dismissed";
  assert.notEqual(
    JSON.stringify(assistance.assistanceSaveKey(draft.ai)),
    before,
  );
});

test("source Undo follows its row ID after an earlier row is removed", () => {
  const row = (id: string, language: string) => ({
    id,
    aiNoteGroup: [],
    language,
    name: language,
    word: "before",
    input: "bef",
    weight: null,
  });
  const draft = newDraft({
    gismu: {
      preset: null,
      rows: [row("first", "en"), row("second", "zh")],
      candidates: "source-letters",
      selected: null,
      manual: "",
      acknowledged: [],
      reason: "",
      window: 12,
    },
  });
  const before = structuredClone(draft.gismu);
  draft.gismu!.rows[1].word = "after";
  const after = structuredClone(draft.gismu);
  const r = record("accepted", "accepted");
  r.key = "source-second";
  r.before = { gismu: before };
  r.after = { gismu: after };
  r.patches = assistance.undoPatches(r.before, r.after);
  draft.gismu!.rows.shift();
  assert.equal(assistance.restorePatches(draft, r), 0);
  assert.equal(draft.gismu!.rows[0].word, "before");
});

test("retention drops removed source rows and bounds recent dynamic keys", () => {
  const draft = newDraft();
  draft.ai = {
    records: Array.from({ length: 40 }, (_, i) => ({
      ...record(String(i), "dismissed"),
      key: `action-${i}`,
    })),
  };
  draft.ai.records.push({
    ...record("orphan", "accepted"),
    key: "source-removed",
  });
  assistance.retainAssistance(draft);
  assert.equal(draft.ai.records.length, 32);
  assert.equal(draft.ai.records[0].id, "8");
});

test("accepting an AI type matching detection makes it an explicit author choice", () => {
  const draft = newDraft({
    kind: "gismu",
    autoDetectedKind: "gismu",
    review: ["word type", "spelling"],
  });
  assistance.applyProposals(draft, {
    operation: "type",
    draft_revision: draft.revision,
    proposals: [{ path: "/word_type", value: "gismu" }],
    explanation: "Synthetic proposal.",
    provenance: {
      provider: "mock",
      model: "mock",
      revision: null,
      recipe: "test",
      seed: null,
    },
    usage: null,
  });
  const restored = normalizeDraft(draft);
  assert.equal(restored.kind, "gismu");
  assert.equal(restored.autoDetectedKind, undefined);
  assert.deepEqual(restored.review, ["spelling"]);
});
