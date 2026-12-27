/** Shared setup for the recent-submission service tests. */
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  canonicalize,
  contentHash,
  createEvent,
  identityFromSeed,
  utf8,
  wordId,
} from "../../../core/src/index.ts";
import { DictionaryService } from "../../src/service.ts";
import { FileObjectStore, SqliteCoordinator } from "../../../../apps/server/src/storage.ts";
import type { SubmissionRow } from "../../src/submissions.ts";

export type { SubmissionRow };

export async function directory(name: string): Promise<string> {
  const parent = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(parent, { recursive: true });
  return mkdtemp(join(parent, name));
}

export function submissionRows(path: string): SubmissionRow[] {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=5000");
  try {
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='submissions'")
      .get();
    if (!table) throw new Error("no such table: submissions");
    return db
      .prepare(
        "SELECT number, event, admitted_at, server FROM submissions ORDER BY number",
      )
      .all()
      .map((row) => ({
        number: Number(row.number),
        event: String(row.event),
        admitted_at: Number(row.admitted_at),
        server: String(row.server),
      }));
  } finally {
    db.close();
  }
}

/** `kind` stays with the caller. Admission uses gismu. The read and the member use fuhivla. */
export function definitionBody(spelling: string, text: string, kind: string) {
  const word = { language: "jbo" as const, spelling };
  return {
    word,
    body: {
      word,
      language: "en",
      text: [[text]],
      frame: null,
      operands: [],
      glosses: [{ language: "en", text, sense: null }],
      notes: [],
      etymology: { text: [], formation: null, compound: null },
      examples: [],
      classification: { kind, selmaho: [] },
      labels: [],
      sources: [],
      license: {
        expression: "CC0-1.0",
        url: null,
        attribution: "Synthetic fixture",
      },
      legacy: null,
    },
  };
}

export function openRecent(
  dir: string,
  now: () => number,
  options: { serverId?: string; extra?: Record<string, unknown> } = {},
) {
  const path = join(dir, "coordinator.sqlite");
  const coordinator = new SqliteCoordinator(path);
  const objects = new FileObjectStore(join(dir, "objects"));
  const service = new DictionaryService(objects, coordinator, {
    serverId: options.serverId ?? "recent-node",
    policyUrl: "https://example.invalid/policy",
    now,
    ...options.extra,
  });
  return { dir, path, coordinator, objects, service };
}

export function viewBody(
  root: Uint8Array,
  excluded: { identity: string; evidence: string[] }[] = [],
) {
  return {
    name: "Recent view",
    description: [],
    roots: [
      {
        identity: identityFromSeed(root),
        q: { numerator: 1, denominator: 1 },
      },
    ],
    rafsi_threshold: { numerator: 1, denominator: 1 },
    H: { numerator: 3, denominator: 1 },
    alpha: { numerator: 1, denominator: 2 },
    excluded,
    calculation: "simple-routes-bounds-v1",
    work: 1000,
    import_sets: [],
    account_witnesses: [],
    account_authority: false,
    notes: [],
  };
}

export class Writer {
  private nonce = 1;
  private heads = new Map<string, string[]>();
  constructor(private clock: { value: number }) {}
  sign(
    key: Uint8Array,
    action: Record<string, unknown>,
    body: unknown = null,
    previous?: string[],
  ) {
    const issuer = identityFromSeed(key);
    const event = createEvent(
      key,
      previous ?? this.heads.get(issuer) ?? [],
      (this.nonce++).toString(16).padStart(32, "0"),
      action,
      body,
    );
    if (previous === undefined) this.heads.set(issuer, [event.envelope.id]);
    return event;
  }
  define(
    key: Uint8Array,
    spelling: string,
    text: string,
    parents: string[] = [],
    kind = "fuhivla",
  ) {
    const drafted = definitionBody(spelling, text, kind);
    return this.sign(
      key,
      {
        kind: "definition.publish",
        word: wordId(drafted.word),
        language: "en",
        parents,
        origin: "native",
      },
      drafted.body,
    );
  }
  claim(key: Uint8Array, spelling: string, rafsi: string) {
    const word = { language: "jbo" as const, spelling };
    const pair = { word: wordId(word), rafsi };
    const assignment =
      "jvr1:" +
      contentHash(
        utf8("jbovlacku-rafsi-v1\n" + canonicalize(utf8(JSON.stringify(pair)))),
      ).slice(7);
    return {
      assignment,
      event: this.sign(
        key,
        {
          kind: "rafsi.publish",
          word: wordId(word),
          assignment,
          origin: "native",
        },
        { word, rafsi, rationale: [], sources: [], legacy: null },
      ),
    };
  }
  async post(
    service: DictionaryService,
    record: unknown,
    at = this.clock.value,
    status = 201,
  ) {
    this.clock.value = at;
    const response = await service.fetch(
      new Request("http://localhost/api/v1/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(record),
      }),
    );
    const payload = (await response.json()) as { admission?: string; id?: string };
    assert.equal(response.status, status, JSON.stringify(payload));
    return payload;
  }
}
