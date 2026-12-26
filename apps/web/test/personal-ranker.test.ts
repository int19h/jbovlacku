/**
 * Personal view step 3 browser tests: parity with the old path and core (B1, B2, B19),
 * request privacy and ordering (B3, B4, B5, B7, B8, B9, B14), worker abort (B6),
 * and person-aware handover display in personal Score details (B15).
 */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { writeFileSync } from "node:fs";
import {
  PASSPHRASE,
  acceptFirstSignature,
  corePath,
  createIdentity,
  fixture,
  hold,
  openWord,
  transferFixture,
} from "./helpers.ts";
import type { Overlay } from "../src/data/store.ts";

const allScope = { kind: "*", word: "*", language: "*" } as const;
const settle = (page: Page) => page.waitForTimeout(300);
const status = (page: Page) => page.locator("#app > [role=status]");

function trackRequests(target: Page | BrowserContext) {
  const entries: { method: string; path: string; body: string }[] = [];
  target.on("request", (req) => {
    const url = new URL(req.url());
    if (url.pathname.startsWith("/api/v1/")) {
      entries.push({
        method: req.method(),
        path: decodeURIComponent(url.pathname + url.search),
        body: req.postData() ?? "",
      });
    }
  });
  return {
    entries,
    paths: () => entries.map((e) => e.path),
    formatted: () =>
      entries.map((e) => `${e.method} ${e.path}${e.body ? ` ${e.body}` : ""}`),
    about: (needle: string) =>
      entries.filter((e) => e.path.includes(needle) || e.body.includes(needle)),
    clear: () => {
      entries.length = 0;
    },
  };
}

async function setViewMode(page: Page, viewMode: "personal" | "site") {
  await page.goto("/trust");
  await expect(
    page.getByText("Settings and history", { exact: true }),
  ).toBeVisible({ timeout: 30000 });
  const label =
    viewMode === "personal" ? "Mine: site view + my choices" : "Site view only";
  await page.getByRole("radio", { name: label }).check();
  await expect(page.getByRole("radio", { name: label })).toBeChecked();
  await expect(
    page.getByRole("link", {
      name:
        viewMode === "personal" ? "Trust: personal view" : "Trust: site view",
    }),
  ).toBeVisible({ timeout: 30000 });
}

async function setOverlay(page: Page, patch: Partial<Overlay>) {
  await page.evaluate(async (patch) => {
    const { LocalStore, emptyOverlay } = await import(
      String("/src/data/store.ts")
    );
    await new LocalStore().setOverlay({ ...emptyOverlay(), ...patch });
  }, patch);
}

async function navigateInApp(page: Page, path: string) {
  await page.evaluate(
    async (target) =>
      (await import(String("/src/app/router.ts"))).navigate(target),
    path,
  );
}

async function savePrivateIgnoreOnOpenPerson(page: Page) {
  await page.getByRole("button", { name: "Ignore their judgments" }).click();
  const panel = page.getByRole("region", { name: /^Ignore\b/ });
  await panel.getByRole("button", { name: "Ignore", exact: true }).click();
  await expect(status(page)).toContainText("Saved as a private block");
  await expect(panel).toHaveCount(0);
}

async function admitSigned(
  page: Page,
  events: unknown[],
  lastId: string,
): Promise<void> {
  for (const event of events) {
    const res = await page.request.post("/api/v1/events", {
      data: event,
    });
    expect(res.ok()).toBeTruthy();
  }
  await expect
    .poll(
      async () => {
        const res = await page.request.get(
          `/api/v1/receipts/${encodeURIComponent(lastId)}`,
        );
        if (!res.ok()) return false;
        const r = await res.json();
        return (
          typeof r.snapshot === "string" &&
          !r.reasons.includes("index_lag") &&
          !r.reasons.includes("evaluation_pending")
        );
      },
      { timeout: 30000 },
    )
    .toBe(true);
}

// Step 4 deletes this test.
test("B1: Ranker and PersonalCalculator produce equal scores, layers, unavailable_scores, and effectiveOverlay across all fixture words and six overlays", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const fx = fixture();
  const handover = await transferFixture(page, true);
  await page.goto("/about");

  const report = await page.evaluate(
    async ({ fx, handover, coreUrl }) => {
      const core = await import(coreUrl);
      await core.initializeCore();
      const { LocalStore, emptyOverlay } = await import(
        String("/src/data/store.ts")
      );
      const { PersonalCalculator } = await import(
        String("/src/data/personal.ts")
      );
      const { Ranker } = await import(String("/src/data/ranker.ts"));
      const { getManifest, getWord, loadRecord } = await import(
        String("/src/data/api.ts")
      );
      const { effectiveOverlay } = await import(String("/src/data/overlay.ts"));

      const readerKey = `ed25519:${"51".repeat(32)}`;
      const privateSubject = `ed25519:${"52".repeat(32)}`;
      const overlays: {
        name: string;
        identity: string | null;
        overlay: Overlay;
      }[] = [
        {
          name: "anonymous-empty",
          identity: null,
          overlay: emptyOverlay(),
        },
        {
          name: "signed-in-empty",
          identity: readerKey,
          overlay: emptyOverlay(),
        },
        {
          name: "private-heed-weight-work",
          identity: readerKey,
          overlay: {
            ...emptyOverlay(),
            trust: [
              {
                issuer: readerKey,
                subject: fx.identities.author,
                scope: { kind: "*", word: "*", language: "*" },
                value: "heed",
                weight: { numerator: 1, denominator: 2 },
                saved_name: {
                  name: "Author Saved",
                  at: "2026-12-24T00:00:00.000Z",
                },
              },
            ],
            work: 2000,
          },
        },
        {
          name: "private-block-and-clear",
          identity: readerKey,
          overlay: {
            ...emptyOverlay(),
            trust: [
              {
                issuer: readerKey,
                subject: fx.identities.delegate,
                scope: { kind: "definition", word: "*", language: "en" },
                value: "clear",
                weight: null,
              },
            ],
            blocked: [
              {
                identity: fx.identities.curator,
                scope: { kind: "*", word: "*", language: "*" },
                saved_name: {
                  name: "Blocked Curator",
                  at: "2026-12-24T01:00:00.000Z",
                },
              },
            ],
          },
        },
        {
          name: "root-changes-set-and-remove",
          identity: readerKey,
          overlay: {
            ...emptyOverlay(),
            root_changes: [
              { identity: fx.identities.rootA, q: null },
              {
                identity: fx.identities.delegate,
                q: { numerator: 3, denominator: 2 },
              },
            ],
          },
        },
        {
          name: "handover-full-overlay",
          identity: handover.successor.identity,
          overlay: {
            ...emptyOverlay(),
            root_changes: [
              {
                identity: fx.identities.author,
                q: { numerator: 1, denominator: 1 },
              },
            ],
            trust: [
              {
                issuer: handover.old.identity,
                subject: fx.identities.delegate,
                scope: { kind: "*", word: "*", language: "*" },
                value: "heed",
                weight: { numerator: 2, denominator: 3 },
                saved_name: {
                  name: "Predecessor Trusted",
                  at: "2026-12-24T02:00:00.000Z",
                },
              },
              {
                issuer: handover.successor.identity,
                subject: privateSubject,
                scope: { kind: "rafsi", word: "*", language: "*" },
                value: "clear",
                weight: null,
              },
            ],
            blocked: [
              {
                identity: fx.identities.rootB,
                scope: { kind: "*", word: "*", language: "*" },
              },
            ],
            work: 4000,
          },
        },
      ];

      const manifest = await getManifest({ fresh: true });
      const viewRecord = (await loadRecord(
        manifest.view!,
        manifest.snapshot,
      )) as any;
      const oldRoots = (viewRecord.body?.roots ?? []).map(
        (r: { identity: string }) => r.identity,
      );
      const baseRes = await (
        await fetch(
          `/api/v1/ranking-base?snapshot=${encodeURIComponent(manifest.snapshot)}&view=${encodeURIComponent(manifest.view!)}`,
        )
      ).json();
      const newRoots = baseRes.base.policy
        ? baseRes.base.policy.roots.map((r: { identity: string }) => r.identity)
        : [];

      const store = new LocalStore(`b1-parity-${crypto.randomUUID()}`);
      let currentIdentity: string | null = null;
      const session = {
        get identity() {
          return currentIdentity;
        },
      };
      const ranker = new Ranker(store, session);
      const calculator = new PersonalCalculator(store, async () => ({
        identity: currentIdentity,
      }));

      const wordEntries = Object.entries(fx.words);
      const wordResponses = await Promise.all(
        wordEntries.map(
          async ([spelling, id]) =>
            [
              spelling,
              id,
              await getWord(id, {
                snapshot: manifest.snapshot,
                view: manifest.view!,
                inputs: true,
              }),
            ] as const,
        ),
      );

      const normalizeScores = (scores: any[]) =>
        [...scores]
          .sort((a, b) =>
            a.target < b.target ? -1 : a.target > b.target ? 1 : 0,
          )
          .map((s) => ({
            target: s.target,
            support: s.support,
            opposition: s.opposition,
            net: s.net,
            direct_reviewers: s.direct_reviewers,
            status: s.status,
            reviewers_complete: s.reviewers_complete,
            reviewers: s.reviewers,
          }));

      const otherDifferences: {
        overlay: string;
        word: string;
        field: string;
        newVal: unknown;
        oldVal: unknown;
      }[] = [];

      try {
        for (const spec of overlays) {
          currentIdentity = spec.identity;
          await store.setOverlay(spec.overlay);
          calculator.invalidate();
          const status = await calculator.ensure({ mode: "personal" });
          if (status.state !== "ready")
            throw new Error(`Old calculator failed: ${JSON.stringify(status)}`);

          const oldActors = calculator.loadedContinuity?.actors;
          const oldEffective = effectiveOverlay(
            spec.overlay,
            manifest.view!,
            { identity: spec.identity, actors: oldActors },
            oldRoots,
          );
          const newEffective = effectiveOverlay(
            spec.overlay,
            manifest.view!,
            { identity: spec.identity, actors: baseRes.base.key_actor },
            newRoots,
          );
          if (JSON.stringify(newEffective) !== JSON.stringify(oldEffective)) {
            throw new Error(
              `effectiveOverlay mismatch on ${spec.name}: new=${JSON.stringify(newEffective)} old=${JSON.stringify(oldEffective)}`,
            );
          }

          for (const [spelling, wordId, wordResp] of wordResponses) {
            const newRes = await ranker.rank(wordId, wordResp);
            const oldRes = await calculator.rankWord(wordId, {
              mode: "personal",
            });
            if (oldRes.snapshot !== manifest.snapshot)
              throw new Error("Snapshot changed during B1 parity run.");
            if (
              JSON.stringify(normalizeScores(newRes.scores)) !==
                JSON.stringify(normalizeScores(oldRes.scores)) ||
              JSON.stringify(newRes.layers) !== JSON.stringify(oldRes.layers) ||
              JSON.stringify([...newRes.unavailable_scores].sort()) !==
                JSON.stringify([...oldRes.unavailable_scores].sort())
            ) {
              throw new Error(
                `Parity mismatch on ${spec.name}/${spelling}: new=${JSON.stringify(newRes)} old=${JSON.stringify(oldRes)}`,
              );
            }
            for (const field of [
              "algorithm",
              "budget",
              "completed",
              "exact",
              "overlay",
              "incomplete_identities",
              "inventory",
              "logical_inventory",
            ] as const) {
              const nv = (newRes.calculation as any)?.[field];
              const ov = (oldRes.calculation as any)?.[field];
              if (JSON.stringify(nv) !== JSON.stringify(ov)) {
                otherDifferences.push({
                  overlay: spec.name,
                  word: spelling,
                  field,
                  newVal: nv,
                  oldVal: ov,
                });
              }
            }
          }
        }
        return {
          overlaysChecked: overlays.length,
          wordsChecked: wordResponses.length,
          otherDifferences,
        };
      } finally {
        calculator.cancel();
        const db = await store.database;
        db.close();
        indexedDB.deleteDatabase(db.name);
      }
    },
    { fx, handover, coreUrl: corePath },
  );

  expect(report.overlaysChecked).toBe(6);
  expect(report.wordsChecked).toBe(Object.keys(fx.words).length);
  if (process.env.JVC_B1_DIFFERENCES_OUT) {
    writeFileSync(
      process.env.JVC_B1_DIFFERENCES_OUT,
      JSON.stringify(report, null, 2),
    );
  }
});

test("B2: both forms of private Clear and a private root outside the site's graph match createPersonalRanker on the word page", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const reader = await createIdentity(page);
  const seeded = await page.evaluate(
    async ({ coreUrl, readerBackup, passphrase }) => {
      const core = await import(coreUrl);
      await core.initializeCore();
      const { unlockKey } = await import(String("/src/data/keys.ts"));
      const { signWith } = await import(String("/src/data/lifecycle.ts"));
      const readerKey = await unlockKey(readerBackup, passphrase);
      const seed = (n: number) => new Uint8Array(32).fill(n);
      const subjectA = seed(171);
      const subjectB = seed(172);
      const colleague = seed(173);
      const outsider = seed(174);
      const author = seed(175);
      const word = { language: "jbo" as const, spelling: "brodaklira" };
      const wId = core.wordId(word);
      const makeBody = (gloss: string) => ({
        word,
        language: "en",
        text: [[`Definition for ${gloss}.`]],
        frame: null,
        operands: [],
        glosses: [{ language: "en", text: gloss, sense: null }],
        notes: [],
        etymology: { text: [], formation: null, compound: null },
        examples: [],
        classification: { kind: "other", selmaho: [] },
        labels: [],
        sources: [],
        license: {
          expression: "CC0-1.0",
          url: "https://creativecommons.org/publicdomain/zero/1.0/",
          attribution: "",
        },
        legacy: null,
      });
      const def1 = core.createEvent(
        author,
        [],
        "11".repeat(16),
        {
          kind: "definition.publish",
          word: wId,
          language: "en",
          parents: [],
          origin: "native",
        },
        makeBody("form one"),
      );
      const def2 = core.createEvent(
        author,
        [def1.envelope.id],
        "12".repeat(16),
        {
          kind: "definition.publish",
          word: wId,
          language: "en",
          parents: [],
          origin: "native",
        },
        makeBody("form two"),
      );
      const def3 = core.createEvent(
        author,
        [def2.envelope.id],
        "13".repeat(16),
        {
          kind: "definition.publish",
          word: wId,
          language: "en",
          parents: [],
          origin: "native",
        },
        makeBody("outsider root"),
      );
      const blessA = core.createEvent(
        subjectA,
        [],
        "21".repeat(16),
        { kind: "judgment.set", target: def1.envelope.id, value: "bless" },
        null,
      );
      const blessB = core.createEvent(
        subjectB,
        [],
        "22".repeat(16),
        { kind: "judgment.set", target: def2.envelope.id, value: "bless" },
        null,
      );
      const blessColleague = core.createEvent(
        colleague,
        [],
        "23".repeat(16),
        { kind: "judgment.set", target: def2.envelope.id, value: "bless" },
        null,
      );
      const blessOutsider = core.createEvent(
        outsider,
        [],
        "24".repeat(16),
        { kind: "judgment.set", target: def3.envelope.id, value: "bless" },
        null,
      );
      const narrowScope = {
        kind: "definition" as const,
        word: wId,
        language: "en",
      };
      const subjectAId = core.identityFromSeed(subjectA);
      const subjectBId = core.identityFromSeed(subjectB);
      const colleagueId = core.identityFromSeed(colleague);
      const outsiderId = core.identityFromSeed(outsider);
      // Form 1 setup: reader publicly shuns subjectA broadly and heeds subjectA narrowly.
      const t1 = await signWith(readerKey, readerBackup.identity, [], {
        kind: "trust.set",
        subject: subjectAId,
        scope: { kind: "*", word: "*", language: "*" },
        value: "shun",
      });
      const t2 = await signWith(
        readerKey,
        readerBackup.identity,
        [t1.envelope.id],
        {
          kind: "trust.set",
          subject: subjectAId,
          scope: narrowScope,
          value: "heed",
        },
      );
      // Form 2 setup: reader publicly heeds subjectB and colleague broadly, and shuns subjectB narrowly.
      const t3 = await signWith(
        readerKey,
        readerBackup.identity,
        [t2.envelope.id],
        {
          kind: "trust.set",
          subject: subjectBId,
          scope: { kind: "*", word: "*", language: "*" },
          value: "heed",
        },
      );
      const t4 = await signWith(
        readerKey,
        readerBackup.identity,
        [t3.envelope.id],
        {
          kind: "trust.set",
          subject: colleagueId,
          scope: { kind: "*", word: "*", language: "*" },
          value: "heed",
        },
      );
      const t5 = await signWith(
        readerKey,
        readerBackup.identity,
        [t4.envelope.id],
        {
          kind: "trust.set",
          subject: subjectBId,
          scope: narrowScope,
          value: "shun",
        },
      );
      return {
        events: [
          def1,
          def2,
          def3,
          blessA,
          blessB,
          blessColleague,
          blessOutsider,
          t1,
          t2,
          t3,
          t4,
          t5,
        ],
        lastId: t5.envelope.id,
        wId,
        narrowScope,
        subjectAId,
        subjectBId,
        outsiderId,
        def1: def1.envelope.id,
        def2: def2.envelope.id,
        def3: def3.envelope.id,
      };
    },
    { coreUrl: corePath, readerBackup: reader, passphrase: PASSPHRASE },
  );
  await admitSigned(page, seeded.events, seeded.lastId);
  await setViewMode(page, "personal");

  const cases: { name: string; overlay: Partial<Overlay> }[] = [
    {
      name: "clear-narrow-trust-under-broad-shun",
      overlay: {
        trust: [
          {
            issuer: reader.identity,
            subject: seeded.subjectAId,
            scope: seeded.narrowScope,
            value: "clear",
            weight: null,
          },
        ],
      },
    },
    {
      name: "clear-narrow-shun-under-broad-trust",
      overlay: {
        trust: [
          {
            issuer: reader.identity,
            subject: seeded.subjectBId,
            scope: seeded.narrowScope,
            value: "clear",
            weight: null,
          },
        ],
      },
    },
    {
      name: "private-root-outside-site-graph",
      overlay: {
        root_changes: [
          {
            identity: seeded.outsiderId,
            q: { numerator: 2, denominator: 1 },
          },
        ],
      },
    },
  ];

  for (const testCase of cases) {
    await setOverlay(page, testCase.overlay);
    await navigateInApp(page, "/word/brodaklira?fresh=1");
    await expect(
      page.locator("article.definition .judgment .score").first(),
    ).toHaveAttribute("aria-label", /in your personal view$/, {
      timeout: 15000,
    });

    const comparison = await page.evaluate(
      async ({ coreUrl, wId, readerId }) => {
        const core = await import(coreUrl);
        await core.initializeCore();
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const { getWord } = await import(String("/src/data/api.ts"));
        const { effectiveOverlay } = await import(
          String("/src/data/overlay.ts")
        );
        const { scoreHeadline } = await import(String("/src/lib/format.ts"));

        const word = await getWord(wId, { inputs: true });
        const baseAns = await (
          await fetch(
            `/api/v1/ranking-base?snapshot=${encodeURIComponent(word.snapshot)}&view=${encodeURIComponent(word.view)}`,
          )
        ).json();
        const saved = await new LocalStore().overlay();
        const roots = baseAns.base.policy
          ? baseAns.base.policy.roots.map(
              (r: { identity: string }) => r.identity,
            )
          : [];
        const eff = effectiveOverlay(
          saved,
          word.view,
          { identity: readerId, actors: baseAns.base.key_actor },
          roots,
        );
        const directRanker = core.createPersonalRanker(baseAns.base);
        let direct: any;
        try {
          direct = directRanker.rank(wId, word.ranking_inputs as any, eff, 64);
        } finally {
          directRanker.free();
        }
        const expectedByTarget = Object.fromEntries(
          direct.scores.map((s: any) => [
            s.target,
            `${scoreHeadline(s).label}, in your personal view`,
          ]),
        );
        const shownByTarget = Object.fromEntries(
          [...document.querySelectorAll<HTMLElement>("article.definition")].map(
            (article) => [
              article.dataset.key!,
              article
                .querySelector(".judgment .score")!
                .getAttribute("aria-label")!,
            ],
          ),
        );
        return {
          expectedByTarget,
          shownByTarget,
          directScores: direct.scores,
        };
      },
      { coreUrl: corePath, wId: seeded.wId, readerId: reader.identity },
    );

    expect(comparison.shownByTarget).toEqual(comparison.expectedByTarget);
    if (testCase.name === "private-root-outside-site-graph") {
      const def3Score = comparison.directScores.find(
        (s: any) => s.target === seeded.def3,
      );
      expect(def3Score.net[0].numerator).toBe("2");
    }
  }
});

test("B3: two profiles differing only in a full private overlay send equal sorted request lists across all score-bearing pages and Trust, with zero private leaks", async ({
  browser,
  page,
}) => {
  test.setTimeout(180_000);
  const fx = fixture();
  await page.goto("/about");
  const searchSeed = await page.evaluate(async (coreUrl) => {
    const core = await import(coreUrl);
    await core.initializeCore();
    const author = new Uint8Array(32).fill(183);
    const wId = core.wordId({ language: "jbo", spelling: "brodabsrina" });
    const def = core.createEvent(
      author,
      [],
      "b3".repeat(16),
      {
        kind: "definition.publish",
        word: wId,
        language: "en",
        parents: [],
        origin: "native",
      },
      {
        word: { language: "jbo", spelling: "brodabsrina" },
        language: "en",
        text: [["Unique search target bthreeprivsearchtoken."]],
        frame: null,
        operands: [],
        glosses: [
          { language: "en", text: "bthreeprivsearchtoken", sense: null },
        ],
        notes: [],
        etymology: { text: [], formation: null, compound: null },
        examples: [],
        classification: { kind: "other", selmaho: [] },
        labels: [],
        sources: [],
        license: {
          expression: "CC0-1.0",
          url: "https://creativecommons.org/publicdomain/zero/1.0/",
          attribution: "",
        },
        legacy: null,
      },
    );
    return { events: [def], lastId: def.envelope.id };
  }, corePath);
  await admitSigned(page, searchSeed.events, searchSeed.lastId);
  const privateTrustNamedHex = "a1f9c4e28b7d6351a1f9c4e28b7d6351a1f9c4e28b7d6351a1f9c4e28b7d6351";
  const privateTrustUnnamedHex = "a2e8b3d17c6f5240a2e8b3d17c6f5240a2e8b3d17c6f5240a2e8b3d17c6f5240";
  const privateClearSubjectHex = "a3d7c2f06b5e4139a3d7c2f06b5e4139a3d7c2f06b5e4139a3d7c2f06b5e4139";
  const privateBlockNamedHex = "a4c6b1e95a4d3028a4c6b1e95a4d3028a4c6b1e95a4d3028a4c6b1e95a4d3028";
  const privateBlockUnnamedHex = "a5b5a0d8493c2f17a5b5a0d8493c2f17a5b5a0d8493c2f17a5b5a0d8493c2f17";
  const privateRootSubjectHex = "a694f8c7382b1e06a694f8c7382b1e06a694f8c7382b1e06a694f8c7382b1e06";
  const readerIssuerHex = "a783e7b6271a0df5a783e7b6271a0df5a783e7b6271a0df5a783e7b6271a0df5";
  const privateTrustNamed = `ed25519:${privateTrustNamedHex}`;
  const privateTrustUnnamed = `ed25519:${privateTrustUnnamedHex}`;
  const privateClearSubject = `ed25519:${privateClearSubjectHex}`;
  const privateBlockNamed = `ed25519:${privateBlockNamedHex}`;
  const privateBlockUnnamed = `ed25519:${privateBlockUnnamedHex}`;
  const privateRootSubject = `ed25519:${privateRootSubjectHex}`;
  const readerIssuer = `ed25519:${readerIssuerHex}`;
  const privateAliceName = "PrivateAliceSecret_9g4m2p8w";
  const privateAliceAt = "2031-07-19T14:23:47.819Z";
  const privateBobName = "PrivateBobSecret_3k8n1r6v";
  const privateBobAt = "2031-08-21T16:41:53.627Z";
  const privateBlockReason = "PrivateReasonSecret_7q2t9x4z";
  const privateWork = 974831;

  const fullOverlay: Partial<Overlay> = {
    root_changes: [
      {
        identity: privateRootSubject,
        q: { numerator: 7529, denominator: 4817 },
      },
    ],
    trust: [
      {
        issuer: readerIssuer,
        subject: privateTrustNamed,
        scope: allScope,
        value: "heed",
        weight: { numerator: 3719, denominator: 8429 },
        saved_name: {
          name: privateAliceName,
          at: privateAliceAt,
        },
      },
      {
        issuer: readerIssuer,
        subject: privateTrustUnnamed,
        scope: { kind: "definition", word: "*", language: "en" },
        value: "heed",
        weight: { numerator: 6173, denominator: 9241 },
      },
      {
        issuer: readerIssuer,
        subject: privateClearSubject,
        scope: allScope,
        value: "clear",
        weight: null,
      },
    ],
    blocked: [
      {
        identity: privateBlockNamed,
        scope: allScope,
        reason: privateBlockReason,
        saved_name: {
          name: privateBobName,
          at: privateBobAt,
        },
      },
      {
        identity: privateBlockUnnamed,
        scope: { kind: "rafsi", word: "*", language: "*" },
      },
    ],
    work: privateWork,
  };

  const runScript = async (withFullOverlay: boolean) => {
    const ctx = await browser.newContext();
    try {
      const p = await ctx.newPage();
      await setViewMode(p, "personal");
      if (withFullOverlay) await setOverlay(p, fullOverlay);
      await settle(p);

      const tracked = trackRequests(ctx);

      // 1. Word page + open "Score details"
      await navigateInApp(p, "/word/cukta");
      await expect(
        p.locator("article.definition .judgment .score").first(),
      ).toHaveAttribute("aria-label", /in your personal view$/, {
        timeout: 15000,
      });
      const firstBlock = p.locator("article.definition").first();
      await firstBlock.locator("details.judgment-details > summary").click();
      await expect(
        firstBlock.getByRole("region", { name: "Reviewers" }),
      ).toBeVisible();
      await settle(p);

      // 2. Search with an opened row (remote search on an isolated word before package download)
      await navigateInApp(p, "/search?q=bthreeprivsearchtoken&lang=en");
      const searchRows = p
        .getByRole("region", { name: "Search results" })
        .locator("article");
      await expect(searchRows).toHaveCount(1, { timeout: 15000 });
      await expect(
        searchRows.nth(0).locator(".judgment .score"),
      ).toHaveAttribute("aria-label", /in your personal view$/, {
        timeout: 15000,
      });
      await settle(p);

      // 3. Rafsi page (saves package for rafsi-pair resolution)
      await navigateInApp(p, "/rafsi/cku");
      await expect(
        p.locator("section.definition .judgment .score").first(),
      ).toHaveAttribute("aria-label", /in your personal view$/, {
        timeout: 15000,
      });
      await settle(p);

      // 4. Rafsi-pair page
      await navigateInApp(p, `/rafsi-pair/${encodeURIComponent(fx.pair)}`);
      await expect(
        p.locator("section.definition .judgment .score").first(),
      ).toHaveAttribute("aria-label", /in your personal view$/, {
        timeout: 15000,
      });
      await settle(p);

      // 5. Definition page
      await navigateInApp(
        p,
        `/definition/${encodeURIComponent(fx.definitions.cukta1)}`,
      );
      await expect(
        p.locator("article.definition .judgment .score").first(),
      ).toHaveAttribute("aria-label", /in your personal view$/, {
        timeout: 15000,
      });
      await settle(p);

      // 6. Trust page
      await navigateInApp(p, "/trust");
      await expect(
        p.getByText("Settings and history", { exact: true }),
      ).toBeVisible();
      await settle(p);

      return {
        raw: [...tracked.entries],
        sorted: [...tracked.formatted()].sort(),
      };
    } finally {
      await ctx.close();
    }
  };

  const emptyProfile = await runScript(false);
  const fullProfile = await runScript(true);

  const stripProtocolIds = (value: string) =>
    value.replace(/[a-z0-9]+(?::|%3[aA])[0-9a-f]{64}/g, "<id>");

  // Verify the ID stripper removes random hex substrings inside 64-hex protocol IDs while keeping query/path/body values.
  expect(
    stripProtocolIds(
      `GET /api/v1/identities/ed25519:c3e5a6${privateWork}587b${"0".repeat(48)}`,
    ),
  ).toBe("GET /api/v1/identities/<id>");

  const forbiddenInRaw = [
    privateTrustNamed,
    privateTrustNamedHex,
    privateTrustUnnamed,
    privateTrustUnnamedHex,
    privateClearSubject,
    privateClearSubjectHex,
    privateBlockNamed,
    privateBlockNamedHex,
    privateBlockUnnamed,
    privateBlockUnnamedHex,
    privateRootSubject,
    privateRootSubjectHex,
    readerIssuer,
    readerIssuerHex,
    privateAliceName,
    privateAliceAt,
    privateBobName,
    privateBobAt,
    privateBlockReason,
  ];
  const forbiddenOutsideIds = [
    String(privateWork),
    "7529",
    "4817",
    "3719",
    "8429",
    "6173",
    "9241",
  ];
  for (const req of fullProfile.sorted) {
    for (const secret of forbiddenInRaw) {
      expect(req).not.toContain(secret);
    }
    const withoutIds = stripProtocolIds(req);
    for (const secret of forbiddenOutsideIds) {
      expect(withoutIds).not.toContain(secret);
    }
  }

  expect(fullProfile.sorted).toEqual(emptyProfile.sorted);

  if (process.env.JVC_PRIVATE_REQUESTS_OUT) {
    writeFileSync(
      process.env.JVC_PRIVATE_REQUESTS_OUT,
      JSON.stringify(
        {
          overlayKinds: [
            "private trust rule with weight and saved_name",
            "private trust rule with weight and no saved_name",
            "private Clear rule",
            "private block with reason and saved_name",
            "private block without saved_name",
            "private root_changes entry",
            "private work budget",
          ],
          requestCount: fullProfile.raw.length,
          requests: fullProfile.raw,
        },
        null,
        2,
      ),
    );
  }
});

test("B4: changing a private choice and opening a word again names no private subject and sends only requests from a plain reload", async ({
  browser,
  page,
}) => {
  const privateSubjectHex =
    "b4e7c9a25f1836d0b4e7c9a25f1836d0b4e7c9a25f1836d0b4e7c9a25f1836d0";
  const privateSubject = `ed25519:${privateSubjectHex}`;
  const hiddenSubjectName = "HiddenSubjectName_6m9p2t8x";
  const hiddenSubjectAt = "2031-09-17T18:37:49.513Z";
  await page.goto("/about");
  const seeded = await page.evaluate(async (coreUrl) => {
    const core = await import(coreUrl);
    await core.initializeCore();
    const author = new Uint8Array(32).fill(184);
    const judge = new Uint8Array(32).fill(185);
    const wId = core.wordId({ language: "jbo", spelling: "brodabforna" });
    const def = core.createEvent(
      author,
      [],
      "b401".padEnd(32, "0"),
      {
        kind: "definition.publish",
        word: wId,
        language: "en",
        parents: [],
        origin: "native",
      },
      {
        word: { language: "jbo", spelling: "brodabforna" },
        language: "en",
        text: [["Isolated word for B4 private choice reload test."]],
        frame: null,
        operands: [],
        glosses: [{ language: "en", text: "bfourisolated", sense: null }],
        notes: [],
        etymology: { text: [], formation: null, compound: null },
        examples: [],
        classification: { kind: "other", selmaho: [] },
        labels: [],
        sources: [],
        license: {
          expression: "CC0-1.0",
          url: "https://creativecommons.org/publicdomain/zero/1.0/",
          attribution: "",
        },
        legacy: null,
      },
    );
    const bless = core.createEvent(
      judge,
      [],
      "b402".padEnd(32, "0"),
      { kind: "judgment.set", target: def.envelope.id, value: "bless" },
      null,
    );
    return {
      events: [def, bless],
      lastId: bless.envelope.id,
      defId: def.envelope.id,
      judgeId: core.identityFromSeed(judge),
    };
  }, corePath);
  await admitSigned(page, seeded.events, seeded.lastId);

  // Reference profile: plain reload of /word/brodabforna in personal view.
  const refCtx = await browser.newContext();
  let plainReloadSet: Set<string>;
  try {
    const refPage = await refCtx.newPage();
    await setViewMode(refPage, "personal");
    const refTracked = trackRequests(refPage);
    await refPage.goto("/word/brodabforna");
    await expect(
      refPage
        .locator(`article.definition[data-key="${seeded.defId}"]`)
        .locator(".judgment .score"),
    ).toHaveAttribute(
      "aria-label",
      "Score 0: 0 for, 0 against, 1 reviewer, in your personal view",
      { timeout: 15000 },
    );
    await settle(refPage);
    plainReloadSet = new Set(refTracked.formatted());
  } finally {
    await refCtx.close();
  }

  // Test profile: open /word/brodabforna with private root q=1 (Score 1), then block the reviewer (Score 0).
  const ctx = await browser.newContext();
  try {
    const p = await ctx.newPage();
    await setViewMode(p, "personal");
    await setOverlay(p, {
      root_changes: [
        {
          identity: seeded.judgeId,
          q: { numerator: 1, denominator: 1 },
        },
      ],
    });
    await navigateInApp(p, "/word/brodabforna");
    await expect(
      p
        .locator(`article.definition[data-key="${seeded.defId}"]`)
        .locator(".judgment .score"),
    ).toHaveAttribute(
      "aria-label",
      "Score 1: 1 for, 0 against, 1 reviewer, in your personal view",
      { timeout: 15000 },
    );
    await settle(p);

    const tracked = trackRequests(p);
    await setOverlay(p, {
      root_changes: [
        {
          identity: seeded.judgeId,
          q: { numerator: 1, denominator: 1 },
        },
      ],
      blocked: [
        {
          identity: privateSubject,
          scope: allScope,
          saved_name: {
            name: hiddenSubjectName,
            at: hiddenSubjectAt,
          },
        },
        {
          identity: seeded.judgeId,
          scope: allScope,
        },
      ],
    });
    await navigateInApp(p, "/word/brodabforna");
    await expect(
      p
        .locator(`article.definition[data-key="${seeded.defId}"]`)
        .locator(".judgment .score"),
    ).toHaveAttribute(
      "aria-label",
      "Score 0: 0 for, 0 against, 1 reviewer, in your personal view",
      { timeout: 15000 },
    );
    await settle(p);

    const judgeHex = seeded.judgeId.replace(/^ed25519:/, "");
    for (const entry of tracked.formatted()) {
      expect(entry).not.toContain(privateSubject);
      expect(entry).not.toContain(privateSubjectHex);
      expect(entry).not.toContain(seeded.judgeId);
      expect(entry).not.toContain(judgeHex);
      expect(entry).not.toContain(hiddenSubjectName);
      expect(entry).not.toContain(hiddenSubjectAt);
      expect(plainReloadSet.has(entry)).toBe(true);
    }
  } finally {
    await ctx.close();
  }
});

test("B5: holding the ranking base for 3 seconds does not delay public requests on search, rafsi, definition, or word pages", async ({
  browser,
  page,
}) => {
  test.setTimeout(180_000);
  await page.goto("/about");
  const seeded = await page.evaluate(async (coreUrl) => {
    const core = await import(coreUrl);
    await core.initializeCore();
    const seed = (n: number) => new Uint8Array(32).fill(n);
    const nonce = (n: number) => n.toString(16).padStart(32, "a");
    const author1 = seed(141);
    const author2 = seed(142);
    const makeBody = (spelling: string, gloss: string) => ({
      word: { language: "jbo" as const, spelling },
      language: "en",
      text: [[`Means ${gloss}.`]],
      frame: null,
      operands: [],
      glosses: [{ language: "en", text: gloss, sense: null }],
      notes: [],
      etymology: { text: [], formation: null, compound: null },
      examples: [],
      classification: { kind: "gismu", selmaho: [] },
      labels: [],
      sources: [],
      license: {
        expression: "CC0-1.0",
        url: "https://creativecommons.org/publicdomain/zero/1.0/",
        attribution: "",
      },
      legacy: null,
    });
    const w1 = core.wordId({ language: "jbo", spelling: "plise" });
    const w2 = core.wordId({ language: "jbo", spelling: "pluta" });
    const def1 = core.createEvent(
      author1,
      [],
      nonce(1),
      {
        kind: "definition.publish",
        word: w1,
        language: "en",
        parents: [],
        origin: "native",
      },
      makeBody("plise", "apple"),
    );
    const def2 = core.createEvent(
      author2,
      [],
      nonce(2),
      {
        kind: "definition.publish",
        word: w2,
        language: "en",
        parents: [],
        origin: "native",
      },
      makeBody("pluta", "route"),
    );
    const pair1 = core.rafsiPairId(w1, "pli");
    const pair2 = core.rafsiPairId(w2, "pli");
    const claim1 = core.createEvent(
      author1,
      [def1.envelope.id],
      nonce(3),
      {
        kind: "rafsi.publish",
        word: w1,
        assignment: pair1,
        origin: "native",
      },
      {
        word: { language: "jbo", spelling: "plise" },
        rafsi: "pli",
        rationale: [["First pli claim."]],
        sources: [],
        legacy: null,
      },
    );
    const claim2 = core.createEvent(
      author2,
      [def2.envelope.id],
      nonce(4),
      {
        kind: "rafsi.publish",
        word: w2,
        assignment: pair2,
        origin: "native",
      },
      {
        word: { language: "jbo", spelling: "pluta" },
        rafsi: "pli",
        rationale: [["Second pli claim."]],
        sources: [],
        legacy: null,
      },
    );
    return {
      events: [def1, def2, claim1, claim2],
      lastId: claim2.envelope.id,
      w1,
      w2,
      def1: def1.envelope.id,
      def2: def2.envelope.id,
      claim1: claim1.envelope.id,
      claim2: claim2.envelope.id,
      author1: core.identityFromSeed(author1),
      author2: core.identityFromSeed(author2),
    };
  }, corePath);
  await admitSigned(page, seeded.events, seeded.lastId);

  const runPages = async (holdMs: number) => {
    const results: Record<
      string,
      { firstSecond: string[]; allSorted: string[] }
    > = {};
    for (const target of ["search", "rafsi", "definition", "word"] as const) {
      const ctx = await browser.newContext();
      try {
        const p = await ctx.newPage();
        await setViewMode(p, "personal");
        await p.route("**/api/v1/search?*", async (route) => {
          const response = await route.fetch();
          const json = await response.json();
          for (const hit of json.hits ?? []) {
            if (hit.preview) {
              delete hit.preview.rafsi;
              delete hit.preview.issuer;
              delete hit.preview.attribution;
            }
          }
          await route.fulfill({ response, json });
        });
        let markHoldStarted!: () => void;
        const holdStarted = new Promise<void>((r) => (markHoldStarted = r));
        if (holdMs > 0) {
          const delayRoute = async (route: any) => {
            markHoldStarted();
            const response = await route.fetch();
            await new Promise((r) => setTimeout(r, holdMs));
            await route.fulfill({ response }).catch(() => {});
          };
          await p.route("**/api/v1/ranking-base?*", delayRoute);
          await p.route("**/api/v1/records?*", delayRoute);
        }
        const tracked = trackRequests(p);
        const path =
          target === "search"
            ? "/search?q=plise"
            : target === "rafsi"
              ? "/rafsi/pli"
              : target === "definition"
                ? `/definition/${encodeURIComponent(seeded.def1)}`
                : "/word/plise";
        await navigateInApp(p, path);
        if (holdMs > 0) await holdStarted;
        await p.waitForTimeout(950);
        const firstSecond = [...tracked.paths()];
        if (target === "rafsi")
          await expect(p.locator("section.definition")).toHaveCount(2, {
            timeout: 20000,
          });
        await expect(
          p.locator("main .judgment .score").first(),
        ).toHaveAttribute("aria-label", /in your personal view$/, {
          timeout: 20000,
        });
        await settle(p);
        results[target] = {
          firstSecond,
          allSorted: [...tracked.formatted()].sort(),
        };
      } finally {
        await ctx.close();
      }
    }
    return results;
  };

  const withoutHold = await runPages(0);
  const withHold = await runPages(3000);

  const hasPath = (list: string[], fragment: string) =>
    list.some((item) => item.includes(fragment));

  expect(hasPath(withHold.search.firstSecond, `/events/${seeded.claim1}`)).toBe(
    true,
  );
  expect(hasPath(withHold.search.firstSecond, `/events/${seeded.def1}`)).toBe(
    true,
  );
  expect(
    hasPath(withHold.search.firstSecond, `/identities/${seeded.author1}`),
  ).toBe(true);

  expect(hasPath(withHold.rafsi.firstSecond, `/words/${seeded.w1}`)).toBe(true);
  expect(hasPath(withHold.rafsi.firstSecond, `/words/${seeded.w2}`)).toBe(true);
  expect(hasPath(withHold.rafsi.firstSecond, `/events/${seeded.claim1}`)).toBe(
    true,
  );
  expect(hasPath(withHold.rafsi.firstSecond, `/events/${seeded.claim2}`)).toBe(
    true,
  );
  expect(
    hasPath(withHold.rafsi.firstSecond, `/identities/${seeded.author1}`),
  ).toBe(true);
  expect(
    hasPath(withHold.rafsi.firstSecond, `/identities/${seeded.author2}`),
  ).toBe(true);

  expect(
    hasPath(withHold.definition.firstSecond, `/events/${seeded.def1}`),
  ).toBe(true);
  expect(
    hasPath(withHold.definition.firstSecond, `/identities/${seeded.author1}`),
  ).toBe(true);
  expect(hasPath(withHold.word.firstSecond, `/events/${seeded.def1}`)).toBe(
    true,
  );
  expect(hasPath(withHold.word.firstSecond, `/events/${seeded.claim1}`)).toBe(
    true,
  );
  expect(
    hasPath(withHold.word.firstSecond, `/identities/${seeded.author1}`),
  ).toBe(true);

  for (const target of ["search", "rafsi", "definition", "word"] as const) {
    expect(withHold[target].allSorted).toEqual(withoutHold[target].allSorted);
  }
});

test("B6: leaving a word whose wrapped worker ranking takes 3 seconds terminates the worker so the next word's scores arrive in under 1 second", async ({
  browser,
}) => {
  const fx = fixture();

  // Baseline requests for /word/vlacku without worker wrap, with base already in memory.
  const plainCtx = await browser.newContext();
  let plainVlackuRequests: string[];
  try {
    const plainPage = await plainCtx.newPage();
    await setViewMode(plainPage, "personal");
    await navigateInApp(plainPage, "/word/cukta");
    await expect(
      plainPage.locator("article.definition .judgment .score").first(),
    ).toHaveAttribute("aria-label", /in your personal view$/, {
      timeout: 15000,
    });
    await settle(plainPage);
    const tracked = trackRequests(plainPage);
    await navigateInApp(plainPage, "/word/vlacku");
    await expect(
      plainPage.locator("article.definition .judgment .score").first(),
    ).toHaveAttribute("aria-label", /in your personal view$/, {
      timeout: 15000,
    });
    await settle(plainPage);
    plainVlackuRequests = [...tracked.formatted()].sort();
  } finally {
    await plainCtx.close();
  }

  // Wrapped worker run: every ranking after warming cukta blocks synchronously for 3 seconds.
  const wrappedCtx = await browser.newContext();
  try {
    let cachedWorkerBody: string | null = null;
    await wrappedCtx.route("**/src/workers/rank.ts*", async (route) => {
      if (cachedWorkerBody === null) {
        const response = await route.fetch();
        const source = await response.text();
        const injection = `\nconst b6OrigHandle = RankWorker.prototype.handle;\nRankWorker.prototype.handle = async function(message) {\n  if (message.word !== ${JSON.stringify(fx.words.cukta)}) {\n    const end = Date.now() + 3000;\n    while (Date.now() < end) {}\n  }\n  return b6OrigHandle.call(this, message);\n};\n`;
        cachedWorkerBody = source + injection;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/javascript",
        body: cachedWorkerBody,
      });
    });
    const p = await wrappedCtx.newPage();
    await setViewMode(p, "personal");
    // Warm the base into memory using cukta, and pre-cache lo's public definition record so the next-page timer measures worker replacement + ranking after lo's word response arrives.
    await navigateInApp(p, "/word/cukta");
    await expect(
      p.locator("article.definition .judgment .score").first(),
    ).toHaveAttribute("aria-label", /in your personal view$/, {
      timeout: 15000,
    });
    await p.evaluate(async (loDefId) => {
      const { loadDefinition } = await import(String("/src/data/api.ts"));
      await loadDefinition(loDefId);
    }, fx.definitions.lo);
    await settle(p);

    const trackedVlacku = trackRequests(p);
    await navigateInApp(p, "/word/vlacku");
    await expect(p.locator("article.definition").first()).toBeVisible();
    await p.waitForTimeout(1000);
    const wrappedVlackuRequests = [...trackedVlacku.formatted()].sort();
    expect(wrappedVlackuRequests).toEqual(plainVlackuRequests);
    // Unwrap the worker route before leaving so the newly spawned replacement worker loads directly from Vite without route IPC or the 3s spin.
    await wrappedCtx.unroute("**/src/workers/rank.ts*");

    // Measure exact in-browser elapsed ms from lo's word response arrival to lo's personal scores appearing.
    await p.evaluate((nextWordId) => {
      const w = window as any;
      w.__b6WordArrivedAt = 0;
      w.__b6ScoredAt = 0;
      const origFetch = window.fetch.bind(window);
      window.fetch = async (...args: Parameters<typeof fetch>) => {
        const res = await origFetch(...args);
        const url = String(args[0] instanceof Request ? args[0].url : args[0]);
        if (
          url.includes(`/api/v1/words/${encodeURIComponent(nextWordId)}`) &&
          w.__b6WordArrivedAt === 0
        ) {
          w.__b6WordArrivedAt = performance.now();
        }
        return res;
      };
      const obs = new MutationObserver(() => {
        const score = document.querySelector(
          "article.definition .judgment .score",
        );
        if (
          w.__b6WordArrivedAt > 0 &&
          w.__b6ScoredAt === 0 &&
          score?.getAttribute("aria-label")?.endsWith("in your personal view")
        ) {
          w.__b6ScoredAt = performance.now();
          obs.disconnect();
        }
      });
      obs.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["aria-label"],
      });
    }, fx.words.lo);

    await navigateInApp(p, "/word/lo");
    await expect(
      p.locator("article.definition .judgment .score").first(),
    ).toHaveAttribute("aria-label", /in your personal view$/, {
      timeout: 10000,
    });
    const timing = await p.evaluate(() => ({
      wordArrivedAt: (window as any).__b6WordArrivedAt as number,
      scoredAt: (window as any).__b6ScoredAt as number,
    }));
    expect(timing.wordArrivedAt).toBeGreaterThan(0);
    expect(timing.scoredAt).toBeGreaterThan(timing.wordArrivedAt);
    expect(timing.scoredAt - timing.wordArrivedAt).toBeLessThan(1000);
  } finally {
    await wrappedCtx.close();
  }
});

test("B7: saving and removing a private Ignore while word or base answers wait sends no extra request, including across two tabs", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const subject = `ed25519:${"7c".repeat(32)}`;
  const personPath = `/identity/${encodeURIComponent(subject)}`;

  for (const heldKind of ["word", "base"] as const) {
    const runProfile = async (makeChoice: boolean) => {
      const ctx = await browser.newContext();
      try {
        const p = await ctx.newPage();
        await setViewMode(p, "personal");
        const tracked = trackRequests(p);
        let releaseGate!: () => void;
        let markWaiting!: () => void;
        const gate = new Promise<void>((r) => (releaseGate = r));
        const waiting = new Promise<void>((r) => (markWaiting = r));
        const holdRoute = async (route: any) => {
          const response = await route.fetch();
          markWaiting();
          await gate;
          await route.fulfill({ response }).catch(() => {});
        };
        let heldOnce = false;
        if (heldKind === "word") {
          await p.route("**/api/v1/words/*", async (route) => {
            if (!heldOnce) {
              heldOnce = true;
              await holdRoute(route);
              return;
            }
            await route.continue();
          });
        } else {
          await p.route("**/api/v1/ranking-base?*", async (route) => {
            if (!heldOnce) {
              heldOnce = true;
              await holdRoute(route);
              return;
            }
            await route.continue();
          });
        }
        await p.route("**/api/v1/records?*", holdRoute);

        await navigateInApp(p, "/word/cukta");
        await waiting;

        await navigateInApp(p, personPath);
        await expect(
          p.getByText("No signed records from this key are retained"),
        ).toBeVisible();
        if (makeChoice) {
          await savePrivateIgnoreOnOpenPerson(p);
        }
        await settle(p);
        releaseGate();

        await navigateInApp(p, "/trust");
        await expect(
          p.getByText("Settings and history", { exact: true }),
        ).toBeVisible();
        if (makeChoice) {
          await p
            .locator("main .row")
            .filter({ has: p.locator(`a[href="${personPath}"]`) })
            .getByRole("button", { name: "Remove", exact: true })
            .click();
        }
        await settle(p);

        await navigateInApp(p, "/word/cukta");
        await expect(
          p.locator("main .judgment .score").first(),
        ).toHaveAttribute("aria-label", /in your personal view$/, {
          timeout: 25000,
        });
        await settle(p);
        return [...tracked.formatted()].sort();
      } finally {
        await ctx.close();
      }
    };

    const withChoice = await runProfile(true);
    const withoutChoice = await runProfile(false);
    expect(withChoice).toEqual(withoutChoice);
  }

  const ctx = await browser.newContext();
  try {
    const tab1 = await ctx.newPage();
    await setViewMode(tab1, "personal");
    await navigateInApp(tab1, personPath);
    await expect(
      tab1.getByText("No signed records from this key are retained"),
    ).toBeVisible();

    const tab2 = await ctx.newPage();
    let releaseTab2!: () => void;
    let tab2Waiting!: () => void;
    const gate2 = new Promise<void>((r) => (releaseTab2 = r));
    const seen2 = new Promise<void>((r) => (tab2Waiting = r));
    const holdTab2 = async (route: any) => {
      const response = await route.fetch();
      tab2Waiting();
      await gate2;
      await route.fulfill({ response }).catch(() => {});
    };
    await tab2.route("**/api/v1/words/*", holdTab2);
    await tab2.route("**/api/v1/records?*", holdTab2);

    const tracked = trackRequests(ctx);
    const nav2 = tab2.goto("/word/cukta").catch(() => {});
    await seen2;
    await settle(tab1);
    tracked.clear();

    await savePrivateIgnoreOnOpenPerson(tab1);
    await settle(tab1);
    expect(tracked.formatted()).toEqual([]);
    releaseTab2();
    await nav2;
  } finally {
    await ctx.close();
  }
});

test("B8: in the site view, saving a private Ignore and locking or unlocking the key do not restart a held Recompute from records download", async ({
  page,
}) => {
  await createIdentity(page);
  await openWord(page, "cukta");

  const heldRecords = await hold(page, "**/api/v1/records?*", { answer: true });
  await page.locator("details.word-source > summary").click();
  await page
    .locator("summary", { hasText: "Check the scores locally" })
    .click();
  await page.getByRole("button", { name: "Recompute from records" }).click();
  await heldRecords.seen;

  const subject = `ed25519:${"8d".repeat(32)}`;
  await navigateInApp(page, `/identity/${encodeURIComponent(subject)}`);
  await expect(
    page.getByText("No signed records from this key are retained"),
  ).toBeVisible();
  await settle(page);

  const tracked = trackRequests(page);
  await savePrivateIgnoreOnOpenPerson(page);

  await navigateInApp(page, "/identity");
  await page.getByRole("button", { name: "Lock", exact: true }).click();
  await expect(page.getByText("Locked", { exact: true })).toBeVisible();
  await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();
  await settle(page);

  const restarted = tracked
    .paths()
    .filter((p) => /^\/api\/v1\/(manifest|inventory|records)\b/.test(p));
  expect(restarted).toEqual([]);
  heldRecords.release();
});

test("B9: opening a second word sends author lookups in word-response order before showing the personal score order", async ({
  browser,
  page,
}) => {
  const fx = fixture();
  await page.goto("/about");
  const seeded = await page.evaluate(async (coreUrl) => {
    const core = await import(coreUrl);
    await core.initializeCore();
    const seed = (n: number) => new Uint8Array(32).fill(n);
    const authorA = seed(151);
    const authorB = seed(152);
    const wId = core.wordId({ language: "jbo", spelling: "brodabnina" });
    const makeDef = (signer: Uint8Array, nonceHex: string, gloss: string) =>
      core.createEvent(
        signer,
        [],
        nonceHex,
        {
          kind: "definition.publish",
          word: wId,
          language: "en",
          parents: [],
          origin: "native",
        },
        {
          word: { language: "jbo", spelling: "brodabnina" },
          language: "en",
          text: [[`A ${gloss}.`]],
          frame: null,
          operands: [],
          glosses: [{ language: "en", text: gloss, sense: null }],
          notes: [],
          etymology: { text: [], formation: null, compound: null },
          examples: [],
          classification: { kind: "other", selmaho: [] },
          labels: [],
          sources: [],
          license: {
            expression: "CC0-1.0",
            url: "https://creativecommons.org/publicdomain/zero/1.0/",
            attribution: "",
          },
          legacy: null,
        },
      );
    let defA = makeDef(authorA, "1".repeat(32), "market");
    let defB = makeDef(authorB, "2".repeat(32), "bazaar");
    for (let n = 3; defA.envelope.id >= defB.envelope.id; n++) {
      defB = makeDef(authorB, n.toString(16).padStart(32, "0"), "bazaar");
    }
    const headOf = async (id: string) => {
      const res = await fetch(
        `/api/v1/identity-heads/${encodeURIComponent(id)}`,
      );
      const json = await res.json();
      return json.heads as string[];
    };
    const delegateSeed = seed(204);
    const rootASeed = seed(201);
    const delegateHeads = await headOf(core.identityFromSeed(delegateSeed));
    const rootAHeads = await headOf(core.identityFromSeed(rootASeed));
    const blessA = core.createEvent(
      delegateSeed,
      delegateHeads,
      "b9a".padEnd(32, "0"),
      { kind: "judgment.set", target: defA.envelope.id, value: "bless" },
      null,
    );
    const blessB = core.createEvent(
      rootASeed,
      rootAHeads,
      "b9b".padEnd(32, "0"),
      { kind: "judgment.set", target: defB.envelope.id, value: "bless" },
      null,
    );
    return {
      events: [defA, defB, blessA, blessB],
      lastId: blessB.envelope.id,
      defA: defA.envelope.id,
      defB: defB.envelope.id,
      authorA: core.identityFromSeed(authorA),
      authorB: core.identityFromSeed(authorB),
    };
  }, corePath);
  await admitSigned(page, seeded.events, seeded.lastId);

  const runProfile = async (blockDelegate: boolean) => {
    const ctx = await browser.newContext();
    try {
      const p = await ctx.newPage();
      await setViewMode(p, "personal");
      if (blockDelegate) {
        await setOverlay(p, {
          blocked: [{ identity: fx.identities.delegate, scope: allScope }],
        });
      }
      await navigateInApp(p, "/word/cukta");
      await expect(p.locator("main .judgment .score").first()).toHaveAttribute(
        "aria-label",
        /in your personal view$/,
        {
          timeout: 15000,
        },
      );

      const tracked = trackRequests(p);
      await navigateInApp(p, "/word/brodabnina");
      await expect(p.locator("main .judgment .score").first()).toHaveAttribute(
        "aria-label",
        /in your personal view$/,
        {
          timeout: 15000,
        },
      );
      const expectedFirst = blockDelegate ? seeded.defB : seeded.defA;
      await expect(
        p.locator(".definition-list article.definition").first(),
      ).toHaveAttribute("data-key", expectedFirst);

      const authorLookups = tracked
        .paths()
        .filter(
          (path) =>
            path.includes(`/identities/${seeded.authorA}`) ||
            path.includes(`/identities/${seeded.authorB}`),
        );
      const orderOnScreen = await p
        .locator(".definition-list article.definition")
        .evaluateAll((nodes) =>
          nodes.map((n) => (n as HTMLElement).dataset.key!),
        );
      return { authorLookups, orderOnScreen };
    } finally {
      await ctx.close();
    }
  };

  const plain = await runProfile(false);
  const withIgnore = await runProfile(true);

  expect(plain.orderOnScreen).toEqual([seeded.defA, seeded.defB]);
  expect(withIgnore.orderOnScreen).toEqual([seeded.defB, seeded.defA]);
  expect(plain.authorLookups.length).toBe(2);
  expect(withIgnore.authorLookups).toEqual(plain.authorLookups);
});

test("B14: visiting word, search, rafsi, rafsi-pair, definition, and Trust pages in the personal view sends no records or inventory requests and leaves record stores empty", async ({
  page,
}) => {
  const fx = fixture();
  const tracked = trackRequests(page);
  await setViewMode(page, "personal");

  await navigateInApp(page, "/word/cukta");
  await expect(page.locator("main .judgment .score").first()).toHaveAttribute(
    "aria-label",
    /in your personal view$/,
    { timeout: 10000 },
  );

  await navigateInApp(page, "/search?q=cukta");
  await expect(page.locator("main .judgment .score").first()).toHaveAttribute(
    "aria-label",
    /in your personal view$/,
    { timeout: 10000 },
  );

  await navigateInApp(page, "/rafsi/cku");
  await expect(page.locator("main .judgment .score").first()).toHaveAttribute(
    "aria-label",
    /in your personal view$/,
    { timeout: 10000 },
  );

  await navigateInApp(page, `/rafsi-pair/${encodeURIComponent(fx.pair)}`);
  await expect(page.locator("main .judgment .score").first()).toHaveAttribute(
    "aria-label",
    /in your personal view$/,
    { timeout: 10000 },
  );

  await navigateInApp(
    page,
    `/definition/${encodeURIComponent(fx.definitions.cukta1)}`,
  );
  await expect(page.locator("main .judgment .score").first()).toHaveAttribute(
    "aria-label",
    /in your personal view$/,
    { timeout: 10000 },
  );

  await navigateInApp(page, "/trust");
  await expect(
    page.getByText("Settings and history", { exact: true }),
  ).toBeVisible();
  await settle(page);

  const legacyDownloads = tracked
    .paths()
    .filter((p) => /^\/api\/v1\/(records|inventory)\b/.test(p));
  expect(legacyDownloads).toEqual([]);

  const storageState = await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const db = await store.database;
    return {
      version: db.version,
      inventory: db.objectStoreNames.contains("inventory"),
      records: db.objectStoreNames.contains("records"),
      projections: db.objectStoreNames.contains("projections"),
      selections: db.objectStoreNames.contains("selections"),
      projectionMeta: (await store.keys("meta")).filter((k: string) =>
        k.startsWith("projection:"),
      ),
    };
  });
  expect(storageState).toEqual({
    version: 7,
    inventory: false,
    records: false,
    projections: false,
    selections: false,
    projectionMeta: [],
  });
});

test("B15: after a handover, personal Score details show 'you' for the first key without a request and omit 'You: not in this view yet.' under the reader's own judgment", async ({
  page,
}) => {
  const handover = await transferFixture(page, true);

  await page.evaluate(async (successor) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    await store.put("keys", "selected", successor);
  }, handover.successor);
  await page.goto("/identity");
  await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();

  const seeded = await page.evaluate(
    async ({ coreUrl, successorBackup, acceptId, passphrase }) => {
      const core = await import(coreUrl);
      await core.initializeCore();
      const { unlockKey } = await import(String("/src/data/keys.ts"));
      const { signWith } = await import(String("/src/data/lifecycle.ts"));
      const seed = (n: number) => new Uint8Array(32).fill(n);
      const author = seed(161);
      const judge = seed(162);
      const wId = core.wordId({ language: "jbo", spelling: "brodabfima" });
      const makeDef = (nonceHex: string, gloss: string) =>
        core.createEvent(
          author,
          [],
          nonceHex,
          {
            kind: "definition.publish",
            word: wId,
            language: "en",
            parents: [],
            origin: "native",
          },
          {
            word: { language: "jbo", spelling: "brodabfima" },
            language: "en",
            text: [[`To ${gloss}.`]],
            frame: null,
            operands: [],
            glosses: [{ language: "en", text: gloss, sense: null }],
            notes: [],
            etymology: { text: [], formation: null, compound: null },
            examples: [],
            classification: { kind: "other", selmaho: [] },
            labels: [],
            sources: [],
            license: {
              expression: "CC0-1.0",
              url: "https://creativecommons.org/publicdomain/zero/1.0/",
              attribution: "",
            },
            legacy: null,
          },
        );
      const def1 = makeDef("1".repeat(32), "discovers");
      const def2 = makeDef("2".repeat(32), "finds out");
      const jBless1 = core.createEvent(
        judge,
        [],
        "3".repeat(32),
        { kind: "judgment.set", target: def1.envelope.id, value: "bless" },
        null,
      );
      const jBless2 = core.createEvent(
        judge,
        [jBless1.envelope.id],
        "4".repeat(32),
        { kind: "judgment.set", target: def2.envelope.id, value: "bless" },
        null,
      );
      const successorKey = await unlockKey(successorBackup, passphrase);
      const selfBless2 = await signWith(
        successorKey,
        successorBackup.identity,
        [acceptId],
        { kind: "judgment.set", target: def2.envelope.id, value: "bless" },
      );
      return {
        events: [def1, def2, jBless1, jBless2, selfBless2],
        lastId: selfBless2.envelope.id,
        def1: def1.envelope.id,
        def2: def2.envelope.id,
        judge: core.identityFromSeed(judge),
      };
    },
    {
      coreUrl: corePath,
      successorBackup: handover.successor,
      acceptId: handover.accept!.id,
      passphrase: PASSPHRASE,
    },
  );
  await admitSigned(page, seeded.events, seeded.lastId);

  await setViewMode(page, "personal");
  await setOverlay(page, {
    trust: [
      {
        issuer: handover.successor.identity,
        subject: seeded.judge,
        scope: allScope,
        value: "heed",
        weight: null,
      },
    ],
  });

  await navigateInApp(page, "/word/brodabfima");
  await expect(page.locator("main .judgment .score").first()).toHaveAttribute(
    "aria-label",
    /in your personal view$/,
    { timeout: 15000 },
  );

  const tracked = trackRequests(page);
  const block1 = page.locator(`article.definition[data-key="${seeded.def1}"]`);
  await block1.locator("details.judgment-details > summary").click();
  const table1 = block1.getByRole("region", { name: "Reviewers" });
  await expect(table1).toBeVisible();
  await expect(table1.locator("tbody tr td").nth(1)).toHaveText(
    "trusted by you",
    { timeout: 4000 },
  );
  await settle(page);
  expect(tracked.about(handover.old.identity)).toEqual([]);

  const block2 = page.locator(`article.definition[data-key="${seeded.def2}"]`);
  await block2.locator("details.judgment-details > summary").click();
  const table2 = block2.getByRole("region", { name: "Reviewers" });
  await expect(table2).toBeVisible();
  await expect(
    table2.locator(
      `td:first-child a[href="/identity/${encodeURIComponent(handover.old.identity)}"]`,
    ),
  ).toBeVisible();
  await expect(
    block2.getByText("You: not in this view yet.", { exact: true }),
  ).toHaveCount(0, { timeout: 2000 });
});

// This test stays after step 4.
test("B19: for an anonymous reader with no private choices, every fixture word shows identical scores and definition order in personal and site views", async ({
  page,
}) => {
  const fx = fixture();
  const spellings = Object.keys(fx.words);

  const collectView = async (mode: "site" | "personal") => {
    await setViewMode(page, mode);
    const out: Record<
      string,
      {
        order: string[];
        scores: (string | null)[];
        rafsiScores: (string | null)[];
      }
    > = {};
    for (const spelling of spellings) {
      await navigateInApp(
        page,
        `/word/${encodeURIComponent(spelling)}?lang=all`,
      );
      if (mode === "personal") {
        await expect(
          page.locator("article.definition .judgment .score").first(),
        ).not.toHaveAttribute("title", /Personal scores are not ready yet\./, {
          timeout: 15000,
        });
      } else {
        await expect(page.locator("article.definition").first()).toBeVisible();
      }
      const order = await page
        .locator("article.definition")
        .evaluateAll((nodes) =>
          nodes.map((n) => (n as HTMLElement).dataset.key ?? ""),
        );
      const scores = await page
        .locator("article.definition .judgment .score")
        .evaluateAll((nodes) =>
          nodes.map((n) =>
            (n.getAttribute("aria-label") ?? "")
              .replace(/, in your personal view$/, "")
              .replace(
                /^Score unavailable in the personal view$/,
                "Score unavailable",
              ),
          ),
        );
      const rafsiScores = await page
        .locator('[aria-labelledby="rafsi-h"] .definition .judgment .score')
        .evaluateAll((nodes) =>
          nodes.map((n) =>
            (n.getAttribute("aria-label") ?? "")
              .replace(/, in your personal view$/, "")
              .replace(
                /^Score unavailable in the personal view$/,
                "Score unavailable",
              ),
          ),
        );
      out[spelling] = { order, scores, rafsiScores };
    }
    return out;
  };

  const site = await collectView("site");
  const personal = await collectView("personal");
  expect(personal).toEqual(site);
});

test("B21: leaving a first personal search of 20 distinct words while the worker loads starts one worker and posts no further input, unless a second live caller shares one of the queued jobs", async ({
  browser,
  page,
}) => {
  test.setTimeout(180_000);
  await page.goto("/about");
  const seeded = await page.evaluate(async (coreUrl) => {
    const core = await import(coreUrl);
    await core.initializeCore();
    const author = new Uint8Array(32).fill(211);
    const judge = new Uint8Array(32).fill(212);
    const events: unknown[] = [];
    let prev: string[] = [];
    let prevJudge: string[] = [];
    const wordIds: string[] = [];
    for (let i = 1; i <= 20; i++) {
      const tag = String(i).padStart(2, "0");
      const hexTag = i.toString(16).padStart(2, "0");
      const spelling = `brodabtwenty${tag}`;
      const wId = core.wordId({ language: "jbo", spelling });
      wordIds.push(wId);
      const def = core.createEvent(
        author,
        prev,
        `b21d${hexTag}`.padEnd(32, "0"),
        {
          kind: "definition.publish",
          word: wId,
          language: "en",
          parents: [],
          origin: "native",
        },
        {
          word: { language: "jbo", spelling },
          language: "en",
          text: [[`Twenty word worker queue check btwentyworkertoken ${tag}.`]],
          frame: null,
          operands: [],
          glosses: [
            {
              language: "en",
              text: `btwentyworkertoken ${tag}`,
              sense: null,
            },
          ],
          notes: [],
          etymology: { text: [], formation: null, compound: null },
          examples: [],
          classification: { kind: "other", selmaho: [] },
          labels: [],
          sources: [],
          license: {
            expression: "CC0-1.0",
            url: "https://creativecommons.org/publicdomain/zero/1.0/",
            attribution: "",
          },
          legacy: null,
        },
      );
      prev = [def.envelope.id];
      events.push(def);
      const bless = core.createEvent(
        judge,
        prevJudge,
        `b21f${hexTag}`.padEnd(32, "0"),
        { kind: "judgment.set", target: def.envelope.id, value: "bless" },
        null,
      );
      prevJudge = [bless.envelope.id];
      events.push(bless);
    }
    return {
      events,
      lastId: prevJudge[0],
      wordIds,
    };
  }, corePath);
  await admitSigned(page, seeded.events, seeded.lastId);

  const installWorkerCounter = async (ctx: BrowserContext) => {
    await ctx.addInitScript(() => {
      const OrigWorker = window.Worker;
      const stats = {
        started: 0,
        terminated: 0,
        postedWords: [] as string[],
      };
      (window as any).__rankWorkerStats = stats;
      const Wrapped = function (
        scriptURL: string | URL,
        options?: WorkerOptions,
      ) {
        const urlStr = String(scriptURL);
        const worker = new OrigWorker(scriptURL, options);
        if (urlStr.includes("rank")) {
          stats.started++;
          const origPost = worker.postMessage.bind(worker);
          worker.postMessage = ((message: any, ...rest: any[]) => {
            if (message && typeof message.word === "string") {
              stats.postedWords.push(message.word);
            }
            return (origPost as any)(message, ...rest);
          }) as typeof worker.postMessage;
          const origTerm = worker.terminate.bind(worker);
          worker.terminate = () => {
            stats.terminated++;
            return origTerm();
          };
        }
        return worker;
      } as unknown as typeof Worker;
      Wrapped.prototype = OrigWorker.prototype;
      window.Worker = Wrapped;
    });
  };

  // Case 1: all 20 search rows abort when the reader leaves while the worker loads.
  {
    const ctx = await browser.newContext();
    try {
      await installWorkerCounter(ctx);
      let releaseWorkerLoad!: () => void;
      const workerLoadGate = new Promise<void>((r) => (releaseWorkerLoad = r));
      let heldOnce = false;
      await ctx.route("**/src/workers/rank.ts*", async (route) => {
        if (!heldOnce) {
          heldOnce = true;
          await workerLoadGate;
        }
        await route.continue().catch(() => {});
      });

      const p = await ctx.newPage();
      await setViewMode(p, "personal");
      await p.evaluate(async () => {
        const { Ranker } = await import(String("/src/data/ranker.ts"));
        const orig = Ranker.prototype.rank;
        const calls: { ranker: any; wordId: string; word: any }[] = [];
        (window as any).__seenRankCalls = calls;
        Ranker.prototype.rank = function (
          wordId: string,
          word: any,
          signal?: AbortSignal,
        ) {
          calls.push({ ranker: this, wordId, word });
          return orig.call(this, wordId, word, signal);
        };
      });

      await navigateInApp(p, "/search?q=btwentyworkertoken&lang=en");
      await expect
        .poll(
          () =>
            p.evaluate(() => ({
              calls: (window as any).__seenRankCalls?.length ?? 0,
              posted: (window as any).__rankWorkerStats?.postedWords?.length ?? 0,
            })),
          { timeout: 20000 },
        )
        .toEqual({ calls: 20, posted: 1 });
      // Allow all 19 remaining calls that shared the single ranking-base read to settle into the queue.
      await p.waitForTimeout(100);

      await navigateInApp(p, "/about");
      await expect(
        p.getByText("This is a local prototype. It is not a public service."),
      ).toBeVisible();
      releaseWorkerLoad();
      await settle(p);

      const stats = await p.evaluate(() => (window as any).__rankWorkerStats);
      expect(stats.started).toBe(1);
      expect(stats.terminated).toBe(1);
      expect(stats.postedWords).toHaveLength(1);
    } finally {
      await ctx.close();
    }
  }

  // Case 2: a second live caller shares queued job 15 while the reader leaves the search page.
  {
    const ctx = await browser.newContext();
    try {
      await installWorkerCounter(ctx);
      let releaseWorkerLoad!: () => void;
      const workerLoadGate = new Promise<void>((r) => (releaseWorkerLoad = r));
      let heldOnce = false;
      await ctx.route("**/src/workers/rank.ts*", async (route) => {
        if (!heldOnce) {
          heldOnce = true;
          await workerLoadGate;
        }
        await route.continue().catch(() => {});
      });

      const p = await ctx.newPage();
      await setViewMode(p, "personal");
      await p.evaluate(async () => {
        const { Ranker } = await import(String("/src/data/ranker.ts"));
        const orig = Ranker.prototype.rank;
        const calls: { ranker: any; wordId: string; word: any }[] = [];
        (window as any).__seenRankCalls = calls;
        Ranker.prototype.rank = function (
          wordId: string,
          word: any,
          signal?: AbortSignal,
        ) {
          calls.push({ ranker: this, wordId, word });
          return orig.call(this, wordId, word, signal);
        };
      });

      await navigateInApp(p, "/search?q=btwentyworkertoken&lang=en");
      await expect
        .poll(
          () =>
            p.evaluate(() => ({
              calls: (window as any).__seenRankCalls?.length ?? 0,
              posted: (window as any).__rankWorkerStats?.postedWords?.length ?? 0,
            })),
          { timeout: 20000 },
        )
        .toEqual({ calls: 20, posted: 1 });
      await p.waitForTimeout(100);

      const sharedWordId = await p.evaluate(() => {
        const target = (window as any).__seenRankCalls[14];
        const live = new AbortController();
        (window as any).__liveController = live;
        (window as any).__secondCallerDone = target.ranker.rank(
          target.wordId,
          target.word,
          live.signal,
        );
        return target.wordId as string;
      });

      await navigateInApp(p, "/about");
      await expect(
        p.getByText("This is a local prototype. It is not a public service."),
      ).toBeVisible();
      releaseWorkerLoad();

      const secondScoresCount = await p.evaluate(async () => {
        const res = await (window as any).__secondCallerDone;
        return res.scores.length as number;
      });
      await settle(p);

      const stats = await p.evaluate(() => (window as any).__rankWorkerStats);
      expect(secondScoresCount).toBe(1);
      expect(stats.started).toBe(2);
      expect(stats.terminated).toBe(1);
      expect(stats.postedWords).toHaveLength(2);
      expect(stats.postedWords[1]).toBe(sharedWordId);
    } finally {
      await ctx.close();
    }
  }
});

test("B22: when 65 reviewers exist with the reader's own key sorting last, Score details makes no claim of absence in either view while keeping the line for complete reviewer lists", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  let ctx = await browser.newContext();
  try {
    let page = await ctx.newPage();
    let reader = await createIdentity(page);
    while (reader.identity < "ed25519:40") {
      await ctx.close();
      ctx = await browser.newContext();
      page = await ctx.newPage();
      reader = await createIdentity(page);
    }

  const seeded = await page.evaluate(
    async ({ coreUrl, readerId }) => {
      const core = await import(coreUrl);
      await core.initializeCore();
      const author = new Uint8Array(32).fill(215);
      const word = { language: "jbo", spelling: "brodabsixfive" };
      const wId = core.wordId(word);
      const makeBody = (label: string) => ({
        word,
        language: "en",
        text: [[`Reviewer cap check ${label}.`]],
        frame: null,
        operands: [],
        glosses: [{ language: "en", text: label, sense: null }],
        notes: [],
        etymology: { text: [], formation: null, compound: null },
        examples: [],
        classification: { kind: "other", selmaho: [] },
        labels: [],
        sources: [],
        license: {
          expression: "CC0-1.0",
          url: "https://creativecommons.org/publicdomain/zero/1.0/",
          attribution: "",
        },
        legacy: null,
      });

      const def65 = core.createEvent(
        author,
        [],
        "6501".padEnd(32, "0"),
        {
          kind: "definition.publish",
          word: wId,
          language: "en",
          parents: [],
          origin: "native",
        },
        makeBody("sixty five reviewers"),
      );
      const def3 = core.createEvent(
        author,
        [def65.envelope.id],
        "6502".padEnd(32, "0"),
        {
          kind: "definition.publish",
          word: wId,
          language: "en",
          parents: [],
          origin: "native",
        },
        makeBody("three reviewers"),
      );

      const events: unknown[] = [def65, def3];
      let lastId = def3.envelope.id;
      let picked = 0;
      let counter = 1;
      while (picked < 64) {
        const seed = new Uint8Array(32);
        seed[0] = counter & 0xff;
        seed[1] = (counter >> 8) & 0xff;
        seed[2] = 0x65;
        counter++;
        const id = core.identityFromSeed(seed);
        if (id >= readerId) continue;
        picked++;
        const tag = String(picked).padStart(2, "0");
        const j65 = core.createEvent(
          seed,
          [],
          `65a${tag}`.padEnd(32, "0"),
          { kind: "judgment.set", target: def65.envelope.id, value: "bless" },
          null,
        );
        events.push(j65);
        lastId = j65.envelope.id;
        if (picked <= 3) {
          const j3 = core.createEvent(
            seed,
            [j65.envelope.id],
            `65b${tag}`.padEnd(32, "0"),
            { kind: "judgment.set", target: def3.envelope.id, value: "bless" },
            null,
          );
          events.push(j3);
          lastId = j3.envelope.id;
        }
      }
      return {
        events,
        lastId,
        def65: def65.envelope.id,
        def3: def3.envelope.id,
      };
    },
    { coreUrl: corePath, readerId: reader.identity },
  );
  await admitSigned(page, seeded.events, seeded.lastId);

  // Reader publicly endorses def65 (becoming the 65th reviewer, sorting last after all 64 judges) and leaves def3 unjudged.
  let readerReceipt = "";
  const onPostEvent = (req: { method(): string; url(): string; postData(): string | null }) => {
    if (req.method() === "POST" && req.url().includes("/api/v1/events")) {
      try {
        const body = JSON.parse(req.postData() ?? "{}");
        if (typeof body?.envelope?.id === "string") readerReceipt = body.envelope.id;
      } catch {}
    }
  };
  page.on("request", onPostEvent);
  await navigateInApp(page, "/word/brodabsixfive");
  const card65First = page.locator(
    `article.definition[data-key="${seeded.def65}"]`,
  );
  await expect(card65First).toBeVisible();
  await card65First.getByRole("button", { name: "Endorse" }).click();
  await acceptFirstSignature(page);
  await expect(
    card65First.getByRole("button", { name: "Endorse" }),
  ).toHaveAttribute("aria-pressed", "true", { timeout: 20000 });
  await expect.poll(() => readerReceipt, { timeout: 20000 }).toMatch(/^jve1:/);
  page.off("request", onPostEvent);
  await expect
    .poll(
      async () => {
        const res = await page.request.get(
          `/api/v1/receipts/${encodeURIComponent(readerReceipt)}`,
        );
        if (!res.ok()) return false;
        const r = await res.json();
        return (
          typeof r.snapshot === "string" &&
          !r.reasons.includes("index_lag") &&
          !r.reasons.includes("evaluation_pending")
        );
      },
      { timeout: 30000 },
    )
    .toBe(true);

  for (const mode of ["site", "personal"] as const) {
    await setViewMode(page, mode);
    await navigateInApp(page, "/word/brodabsixfive?fresh=1");

    const block65 = page.locator(
      `article.definition[data-key="${seeded.def65}"]`,
    );
    const block3 = page.locator(
      `article.definition[data-key="${seeded.def3}"]`,
    );
    if (mode === "personal") {
      await expect(block65.locator(".judgment .score")).toHaveAttribute(
        "aria-label",
        /65 reviewers, in your personal view$/,
        { timeout: 15000 },
      );
    } else {
      await expect(block65.locator(".judgment .score")).toHaveAttribute(
        "aria-label",
        /65 reviewers$/,
        { timeout: 15000 },
      );
    }

    const details65 = block65.locator("details.judgment-details");
    await details65.locator("summary").click();
    await expect(
      details65.getByRole("region", { name: "Reviewers" }),
    ).toBeVisible();
    await expect(details65).toContainText(
      "Only the first 64 of 65 reviewers are listed.",
    );
    await expect(
      details65.getByText("You: not in this view yet.", { exact: true }),
    ).toHaveCount(0);

    const details3 = block3.locator("details.judgment-details");
    await details3.locator("summary").click();
    await expect(
      details3.getByRole("region", { name: "Reviewers" }),
    ).toBeVisible();
    await expect(
      details3.getByText("You: not in this view yet.", { exact: true }),
    ).toHaveCount(1);
  }
  } finally {
    await ctx.close();
  }
});

void acceptFirstSignature;
