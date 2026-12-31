import {
  applicableConversions,
  convertDefinition,
  virtualDefinitionId,
  wordId,
  type Conversion,
  type VirtualDescriptor,
} from "../../../../packages/core/src/browser.ts";
import type { App } from "../app/context.ts";
import { routes, type RenderContext, type Route } from "../app/router.ts";
import { button, describe, disclosure, el, link, p, text } from "../lib/dom.ts";
import { eventId, type DefinitionBody } from "../model/types.ts";
import { getConversion, getWord, loadDefinition, RequestError } from "../data/api.ts";
import {
  applyPersonalScore, definitionBlock, glossNodes, updateDefinitionScore, type ConvertedContent,
} from "../components/definition.ts";
import {
  PERSONAL_NOT_READY_REASON, personalScoresNote, retryWordScores, viewScores, wantsRankingInputs, RANKING_OMITTED,
} from "../components/localview.ts";

export const retiredConversion = "The base definition is retired. Judgments on this conversion are inactive.";
const places = { se: 2, te: 3, ve: 4, xe: 5 };

export function conversionLinks(head: HTMLElement, base: string, body: DefinitionBody) {
  if (!body.frame) return;
  const choices = applicableConversions(body);
  if (!choices.length) return;
  head.append(disclosure("Place conversions", () =>
    choices.map((conversion) => {
      const href = routes.virtualDefinition({ base, conversion, rule: "place-conversion-v1" });
      const place = body.frame!.places.find((p) => p.index === places[conversion]);
      const row = p("", "small");
      row.append(link(`${conversion} ${body.word.spelling}`, href, { lang: "jbo" }));
      for (const gloss of place?.glosses ?? [])
        row.append(text(" · "), ...glossNodes(gloss));
      return row;
    }),
  ));
}

export async function virtualDefinitionPage(route: Route, context: RenderContext, app: App) {
  const { main, signal } = context;
  main.className = "surface-word";
  context.title("Place conversion");
  const heading = el("h1", { class: "page", text: "Place conversion" });
  const head = el("div", {}, heading);
  main.append(head);
  const id = route.segments[1];
  const base = route.params.get("base");
  const conversion = route.params.get("conversion") as Conversion;
  if (!id || !eventId(base) || !Object.hasOwn(places, conversion) ||
      route.params.get("rule") !== "place-conversion-v1") {
    heading.textContent = "Place conversion unavailable";
    main.append(p("This link does not identify a valid place conversion.", "notice"));
    return;
  }
  const descriptor: VirtualDescriptor = { base, conversion, rule: "place-conversion-v1" };
  let key: string | undefined;
  const retry = retryWordScores(context, () => key);
  const baseLink = routes.definition(base);
  const unavailable = (message: string) => {
    heading.textContent = "Place conversion unavailable";
    main.append(p(message, "notice"), link("Open the base definition", baseLink));
  };
  const personal = wantsRankingInputs(app);
  try {
    const exact = await getConversion(id, descriptor, signal, context.update?.manifest.snapshot, personal);
    if (!context.live()) return;
    const { snapshot, view, status } = exact;
    const source = await loadDefinition(base, snapshot, { signal });
    if (!context.live()) return;
    if (!source.body) {
      const cause = source.bodyCause;
      if (cause instanceof RequestError && cause.code === "withheld")
        return unavailable("This server withholds the text of the base definition.");
      if (cause instanceof RequestError && cause.code === "missing")
        return unavailable("The text of the base definition is missing.");
      throw cause ?? new Error(source.bodyError ?? "The base definition could not be read.");
    }
    if (status.eligibility === "unavailable")
      return unavailable(status.reasons.includes("conflicted")
        ? "The status of the base definition is in conflict."
        : status.reasons.includes("not_selected") ? "This view did not select the base definition."
        : "This conversion is unavailable in this view and snapshot.");
    if (source.envelope.header.action.kind !== "definition.publish" ||
        source.envelope.header.content?.hash !== exact.base_body ||
        virtualDefinitionId(descriptor) !== id)
      return unavailable("The browser could not verify this conversion.");

    const content = convertDefinition<ConvertedContent>(source.body, conversion);
    key = wordId(content.word);
    const spelling = content.word.spelling;
    context.title(spelling);
    head.className = "word-head";
    heading.className = "";
    heading.lang = "jbo";
    heading.textContent = spelling;
    main.append(
      el("p", { class: "meta" }, text("Derived from "),
        link(source.body.word.spelling, baseLink, { lang: "jbo" }), text(" · "),
        text(personal ? "Personal view" : "Site view")),
    );
    const retired = status.eligibility === "inactive";
    if (retired) main.append(p(retiredConversion, "notice"));
    let noRank: string | undefined;
    const score = personal ? null : exact.score;
    let reason = personal ? PERSONAL_NOT_READY_REASON
      : exact.ranking_failure === "resource_unavailable" ? RANKING_OMITTED : undefined;
    if (!personal && reason) main.append(p(reason, "notice"));
    const block = definitionBlock(app, source, {
      context, personal, score, unavailable: !score,
      get noRank() { return noRank; },
      get reason() { return reason; },
      status: retired ? "deprecated" : undefined,
      calculation: personal ? null : exact.calculation,
      deferScoreDetails: personal,
      converted: { id, content, word: key, view, place: places[conversion] },
    });
    main.append(block);
    if (!personal) return;

    const note = personalScoresNote(app, context, {
      insert: (node) => block.after(node), onRetry: retry,
    });

    try {
      const word = await getWord(key, { spelling, snapshot, view, inputs: true, signal });
      if (!context.live()) return;
      if (!word.virtuals?.some((v) => v.id === id)) {
        noRank = "Personal scores are unavailable for this conversion in this view and snapshot.";
        updateDefinitionScore(block, { score: null, unavailable: true, calculation: null });
        block.after(p(noRank, "small"));
        return;
      }
      note.scheduleNotReady();
      const result = await viewScores(app, key, word, { personal: true, signal });
      if (!context.live() || !block.isConnected) return;
      applyPersonalScore(block, id, result, note, (r) => { reason = r; });
    } catch (error) {
      if (!context.live() || !block.isConnected) return;
      reason = `The word did not load. ${describe(error)}`;
      updateDefinitionScore(block, { score: null, unavailable: true, calculation: null });
      note.showUnavailable(reason);
    }
  } catch (error) {
    if (!context.live()) return;
    if (error instanceof RequestError && error.unofferedView) return;
    if (error instanceof RequestError && error.code === "missing")
      return unavailable("This conversion is not in this snapshot.");
    if (error instanceof RequestError && error.code === "invalid_virtual")
      return unavailable("This conversion is not available for this record and view.");
    unavailable(`We could not read this conversion. ${describe(error)}`);
    main.append(button("Try again", retry));
  }
}
