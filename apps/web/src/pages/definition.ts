import { hasExactNotice, importRightsMessage, importsWithNotice } from "../model/import-rights.ts";
import { interpretDefinition } from "../../../../packages/core/src/browser.ts";
import { sameValue } from "../model/comparison.ts";
import {
  changedValues,
  exactValues,
  fieldLabels,
} from "../components/comparison.ts";
/** One immutable definition revision, with its receipt and an optional comparison. */
import { el, p, link, text, describe } from "../lib/dom.ts";
import {
  navigate,
  routes,
  type RenderContext,
  type Route,
} from "../app/router.ts";
import type { App } from "../app/context.ts";
import {
  forgetWord,
  getPreferredView,
  getReceipt,
  getWord,
  loadDefinition,
  loadRecord,
  RequestError,
  type LoadedRecord,
} from "../data/api.ts";
import {
  eventId,
  type DefinitionBody,
  type RafsiBody,
  type WordResponse,
} from "../model/types.ts";
import {
  definitionBlock,
  updateDefinitionScore,
} from "../components/definition.ts";
import { personalReasonText } from "../components/judgment.ts";
import { renderRichText } from "../model/richtext.ts";
import { cutoffOf, receiptLines } from "../components/cutoff.ts";
import { identityLink } from "../components/attribution.ts";
import {
  PERSONAL_NOT_READY_REASON,
  personalScoresNote,
  viewScores,
  wantsRankingInputs,
  RANKING_OMITTED,
} from "../components/localview.ts";

export async function definitionPage(
  route: Route,
  context: RenderContext,
  app: App,
) {
  const { main } = context;
  main.className = "surface-word";
  const personal = wantsRankingInputs(app);
  const choice = getPreferredView();
  const id = route.segments[1] ?? "";
  context.title("Definition");
  if (!eventId(id)) {
    main.append(
      el("h1", { class: "page", text: "Record unavailable" }),
      p("This link does not name a signed event.", "notice"),
    );
    return;
  }
  let record: LoadedRecord;
  try {
    record = await loadRecord(id, context.update?.manifest.snapshot);
  } catch (error) {
    if (!context.live()) return;
    main.append(
      el("h1", { class: "page", text: "Record unavailable" }),
      p(describe(error), "notice"),
    );
    return;
  }
  if (!context.live()) return;
  const kind = record.envelope.header.action.kind;
  // Only the word answer speaks about a cutoff of a definition, because the
  // page shows its snapshot and view. Another record has only its receipt.
  const showReceipt = async () => {
    try {
      const receipt = await getReceipt(id, { signal: context.signal });
      if (!context.live()) return;
      if (receipt.id !== id)
        throw new Error("The server returned a receipt for another record.");
      main.append(
        ...receiptLines(receipt, record, kind !== "definition.publish", choice),
      );
    } catch (error) {
      if (!context.live()) return;
      main.append(
        p(
          error instanceof RequestError && error.status === 404
            ? "This server has no receipt for this record."
            : describe(error),
          "meta",
        ),
      );
    }
  };
  if (kind !== "definition.publish") {
    main.append(el("h1", { class: "page", text: `Signed ${kind} record` }));
    main.append(
      el(
        "p",
        { class: "small identity-meta" },
        text("Signed by "),
        identityLink(record.envelope.header.issuer),
      ),
    );
    if (kind === "rafsi.publish" && record.body) {
      const body = record.body as RafsiBody;
      main.append(
        p(`Rafsi ${body.rafsi} claimed for ${body.word.spelling}.`, "small"),
        renderRichText(body.rafsi ? body.rationale : [], { placeHref: null }),
      );
      main.append(
        link(`Open ${body.word.spelling}`, routes.word(body.word.spelling), {
          class: "btn",
        }),
      );
    } else
      main.append(
        el("pre", {
          class: "json",
          text: JSON.stringify(record.envelope.header.action, null, 2),
        }),
      );
    await showReceipt();
    return;
  }
  const definition = record as LoadedRecord<DefinitionBody>;
  const parents = (definition.envelope.header.action.parents as string[] | undefined) ?? [];
  const spelling = definition.body?.word.spelling;
  const comparing =
    route.params.has("compare") && eventId(route.params.get("compare") ?? "");
  context.title(
    spelling
      ? `${comparing ? "Compare" : "Definition"}: ${spelling}`
      : "Definition",
  );
  const head = el("div", { class: "word-head" });
  head.append(el("h1", { lang: "jbo", text: spelling ?? "Definition" }));
  if (spelling)
    head.append(
      link("All definitions", routes.word(spelling), { class: "small" }),
    );
  // The lead line names the comparison only once it is on the page and
  // compares with a real parent of this revision.
  const lead = p(
    "One immutable revision. Its exact event ID identifies this publication.",
    "meta",
  );
  main.append(head, lead);
  let word: WordResponse | null = null;
  let wordError: unknown = null;
  const wordKey = definition.envelope.header.action.word as string;
  try {
    word = await getWord(wordKey, {
      snapshot: context.update?.manifest.snapshot,
      view: choice,
      signal: context.signal,
      inputs: personal,
    });
  } catch (error) {
    wordError = error;
  }
  if (!context.live()) return;
  const retryScores = async () => {
    if ((await context.allowRedraw?.()) === false || !context.live()) return;
    forgetWord(wordKey);
    navigate(location.href, { replace: true });
  };
  const viewPromise =
    personal && word
      ? viewScores(app, wordKey, word, {
          personal: true,
          signal: context.signal,
        })
      : null;
  const siblings: LoadedRecord<DefinitionBody>[] = [];
  if (word)
    await Promise.all(
      word.definitions.filter((sibling) => sibling !== id && !parents.includes(sibling)).map(async (sibling) => {
        try {
          siblings.push(await loadDefinition(sibling, word!.snapshot));
        } catch {}
      }),
    );
  if (!context.live()) return;
  const inWord = word?.definitions.includes(id) ?? false;
  const cutoff = cutoffOf(word, id);
  const status = cutoff === "outside_retained_history"
    ? "excluded"
    : word?.statuses.find((s) => s.event === id)?.state;
  if (!personal) {
    const reason = inWord && word?.ranking_failure ? RANKING_OMITTED : undefined;
    if (reason) main.append(p(reason, "small"));
    const score = word?.scores.find((s) => s.target === id) ?? null;
    main.append(
      definitionBlock(app, definition, {
        score,
        reason,
        unavailable:
          !word ||
          word.calculation === null ||
          !inWord ||
          word.unavailable_scores.includes(id) ||
          !score,
        status,
        calculation: word?.calculation,
        revisions: siblings,
        word,
        context,
      }),
    );
  } else if (!word) {
    const reason = `The word did not load. ${describe(wordError)}`;
    const block = definitionBlock(app, definition, {
      score: null,
      unavailable: true,
      personal: true,
      reason,
      revisions: siblings,
      word: null,
      context,
    });
    main.append(block);
    const scoresNote = personalScoresNote(app, context, {
      insert: (note) => block.after(note),
      onRetry: retryScores,
    });
    scoresNote.showUnavailable(reason);
  } else {
    const live = { reason: PERSONAL_NOT_READY_REASON as string | undefined };
    const block = definitionBlock(app, definition, {
      score: null,
      unavailable: true,
      personal: true,
      get reason() {
        return live.reason;
      },
      status,
      calculation: null,
      revisions: siblings,
      word,
      context,
      deferScoreDetails: true,
    });
    main.append(block);
    const scoresNote = personalScoresNote(app, context, {
      insert: (note) => block.after(note),
      onRetry: retryScores,
    });
    scoresNote.scheduleNotReady();
    void viewPromise!.then((settled) => {
      if (!context.live() || !block.isConnected) return;
      const score = settled.scores.find((s) => s.target === id) ?? null;
      const unavailable =
        settled.calculation === null ||
        !inWord ||
        settled.unavailable_scores.includes(id) ||
        !score;
      live.reason = settled.reason ?? undefined;
      updateDefinitionScore(block, {
        score,
        unavailable,
        calculation: settled.calculation,
      });
      if (settled.reason !== null) {
        scoresNote.showUnavailable(settled.reason);
        for (const reasonNode of block.querySelectorAll<HTMLElement>(
          "details.judgment-details [data-personal-reason]",
        ))
          reasonNode.textContent = personalReasonText(settled.reason);
      } else {
        scoresNote.settle(
          block.querySelector(".judgment .score:not(.unavailable)") !== null,
        );
      }
    });
  }
  if (word && !inWord && !cutoff)
    main.append(
      p(
        "This revision is not among the definitions that the selected view shows for its word.",
        "small",
      ),
    );
  const sources = definition.body?.sources;
  const citedParents = parents.filter((parent) => sources?.some((source) => source.event === parent));
  if (sources && citedParents.length && definition.envelope.header.action.origin === "native") {
    const rights = el("p", { role: "status", class: "meta", text: "Checking the parent’s source rights." });
    main.append(rights);
    void Promise.all(citedParents.map((parent) => loadDefinition(parent).catch(() => null))).then((records) => {
      if (!context.live()) return;
      const imported = records.find((record) => record?.envelope.header.action.origin === "import" &&
        record.envelope.header.action.kind === "definition.publish");
      if (imported?.body)
        rights.textContent = importRightsMessage(importsWithNotice(imported.body, "import") && hasExactNotice(sources));
      else if (imported || records.includes(null))
        rights.textContent = "The signed parent could not be read. Its source rights are unavailable.";
      else rights.remove();
      if (imported)
        rights.after(el("p", { class: "meta" }, text("Imported publication signed by "), identityLink(imported.envelope.header.issuer)));
    });
  }
  const receipt = showReceipt();
  const compareTo = route.params.get("compare");
  if (compareTo && eventId(compareTo)) {
    if (compareTo === id)
      main.append(comparisonSection("Compare revisions", p("You selected this revision itself.", "small")));
    else {
      try {
        const other = await loadRecord(compareTo, word?.snapshot ?? context.update?.manifest.snapshot);
        if (!context.live()) return;
        const otherKind = other.envelope.header.action.kind;
        if (otherKind !== "definition.publish")
          main.append(
            comparisonSection(
              "Compare revisions",
              p(
                otherKind === "judgment.set"
                  ? "The selected record is a judgment (judgment.set). Only definitions can be compared."
                  : `The selected record has type ${otherKind}. Only definitions can be compared.`,
                "notice",
              ),
            ),
          );
        else {
          const isParent = parents.includes(compareTo);
          main.append(comparison(other as LoadedRecord<DefinitionBody>, definition, isParent));
          // The lead names only the outcome that the page shows below it.
          if (isParent)
            lead.textContent +=
              other.body && definition.body
                ? " The comparison with the parent revision is below."
                : " One of the two bodies is unavailable, so the comparison with the parent revision below cannot show changed fields.";
        }
      } catch (error) {
        if (context.live())
          main.append(p(`Comparison unavailable: ${describe(error)}`, "notice"));
      }
    }
  }
  await receipt;
}
function comparisonSection(heading: string, ...body: HTMLElement[]): HTMLElement {
  return el(
    "section",
    { "aria-labelledby": "cmp-h", style: "margin-top:24px" },
    el("h2", { id: "cmp-h", class: "section", text: heading }),
    ...body,
  );
}
/** Side-by-side comparison of two revisions' changed fields. */
export function comparison(
  parent: LoadedRecord<DefinitionBody>,
  child: LoadedRecord<DefinitionBody>,
  isParent = true,
): HTMLElement {
  const relation = isParent
    ? { heading: "Compare with the parent revision", label: "Parent", phrase: "in the parent" }
    : { heading: "Compare with another revision", label: "Compared revision", phrase: "in the compared revision" };
  const section = comparisonSection(relation.heading);
  const a = parent.body;
  const b = child.body;
  if (!a || !b) {
    section.append(
      p(
        "One of the two bodies is unavailable, so the comparison cannot show changed fields.",
        "notice",
      ),
    );
    return section;
  }
  const rows: {
    label: string;
    field: string;
    before: unknown;
    after: unknown;
  }[] = [];
  const add = (
    label: string,
    field: string,
    before: unknown,
    after: unknown,
  ) => {
    if (!sameValue(before, after)) rows.push({ label, field, before, after });
  };
  // Defaults and all nested values decide whether a field changed. Rendering
  // never decides equality and never changes either authenticated body.
  const before = interpretDefinition(a) as unknown as DefinitionBody;
  const after = interpretDefinition(b) as unknown as DefinitionBody;
  const readerOrder = [
    "text",
    "word",
    "language",
    "frame",
    "operands",
    "glosses",
    "notes",
    "examples",
    "etymology",
    "sources",
    "classification",
    "labels",
    "license",
  ];
  const fieldsInOrder = [
    ...new Set([...readerOrder, ...Object.keys(before), ...Object.keys(after)]),
  ].filter((field) => field !== "legacy");
  fieldsInOrder.push("legacy");
  for (const field of fieldsInOrder as (keyof DefinitionBody)[]) {
    if (field !== "frame") {
      add(fieldLabels[field] ?? field, field, before[field], after[field]);
      continue;
    }
    const { places: left = [], ...leftFrame } = before.frame ?? {};
    const { places: right = [], ...rightFrame } = after.frame ?? {};
    add(
      "Place structure",
      "frame",
      before.frame === null ? null : leftFrame,
      after.frame === null ? null : rightFrame,
    );
    const leftPlaces = new Map(left.map((place) => [place.index, place]));
    const rightPlaces = new Map(right.map((place) => [place.index, place]));
    const indices = [
      ...new Set([...left, ...right].map((place) => place.index)),
    ].sort((a, b) => a - b);
    for (const index of indices)
      add(
        `Place ${index}`,
        "place",
        leftPlaces.get(index),
        rightPlaces.get(index),
      );
    // Place numbers provide identity. Retain order changes separately if present.
    if (left.length === right.length && indices.length === left.length)
      add(
        "Place order",
        "order",
        left.map((place) => place.index),
        right.map((place) => place.index),
      );
  }
  if (!rows.length) {
    section.append(
      p("The two revisions have identical content fields.", "small"),
    );
    return section;
  }
  const fields = el("div", {
    role: "region",
    "aria-label": "Changed fields",
    class: "comparison-fields",
  });
  for (const { label, field, before, after } of rows) {
    const row = el(
      "section",
      { class: "comparison-field", "data-field": label },
      el("h3", { text: label }),
    );
    if (field === "legacy") {
      row.append(
        p(
          `Import evidence is ${before === null ? "absent" : "present"} ${relation.phrase} and ${after === null ? "absent" : "present"} in this revision.${before !== null && after !== null ? " The evidence changed." : ""}`,
        ),
        exactValues(before, after, relation.label),
      );
      fields.append(row);
      continue;
    }
    row.append(changedValues(before, after, field, relation.label));
    fields.append(row);
  }
  section.append(fields);
  section.append(
    el(
      "p",
      { class: "meta" },
      text(`${relation.label} `),
      link(parent.envelope.id, routes.definition(parent.envelope.id), {
        class: "fingerprint touch-link",
      }),
    ),
  );
  return section;
}
