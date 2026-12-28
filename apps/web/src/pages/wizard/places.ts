import { richValue } from "../../model/rich-values.ts";
import {
  richField,
  type RichFieldOptions,
} from "../../components/rich-field.ts";
import { authorSpelling } from "../../../../../packages/core/src/browser.ts";
import { onDisconnect } from "../../lib/lifetime.ts";
import { wordFormStatus } from "../../components/word-form-feedback.ts";
import { isZeiCompound } from "../../model/builders.ts";
import { kindLabel } from "../../model/types.ts";
import { changeTypedWord, detectWord } from "../../model/typed-headword.ts";
import { placeCountNote } from "../../components/place-count-note.ts";
import { hintLabel, mappingKind } from "../../model/assistance.ts";
import {
  assistanceAction,
  inferenceLog,
  assistanceVisibility,
} from "../../components/assistance.ts";
/**
 * Step 4 and the full editor. The definition, glosses, places, and the named
 * disclosures edit one draft. The full editor opens authoring sections and
 * permits the headword, type, operands, labels, and classification.
 * Developer details stay closed until the author opens them.
 */
import {
  el,
  p,
  text,
  button,
  field,
  link,
  checkbox,
  disclosure,
} from "../../lib/dom.ts";
import {
  navigate,
  replaceQuery,
  routes,
  type RenderContext,
  type Route,
} from "../../app/router.ts";
import type { App } from "../../app/context.ts";
import {
  alternativeKey,
  draftToBody,
  hintForChoice,
  kindChoices,
  retiredTagMeaning,
  signedTags,
  replaceRetiredHintTag,
  editorText,
  editorToRichText,
  fieldsReferencing,
  referenceFields,
  literalLoss,
  literalize,
  newPlace,
  rewriteReferences,
  remapRich,
  switchMode,
  type DraftGloss,
  isParentConstraint,
  numberPlaceholders,
  renumber,
  type Draft,
  type DraftDefault,
  type DraftExample,
  type DraftPlace,
  type FrameMode,
  type KindChoice,
} from "../../model/draft.ts";
import {
  lexicalKinds,
  type LexicalKind,
  type TypeHint,
} from "../../model/types.ts";
import {
  countNodes,
  placeMarker,
  referencedPlaces,
  renderRichText,
} from "../../model/richtext.ts";
import type { RichText } from "../../model/types.ts";
import {
  actionBar,
  confirmKindChange,
  formPath,
  removeFormationEvidence,
  DraftSaver,
  loadDraft,
  pendingLegacyDraft,
  rowPath,
  stepBar,
} from "./common.ts";
import { renderLegacyDraft } from "./meaning.ts";
import { emptyRequest, openRequest, revisionRequest } from "./request.ts";
import { describeArity } from "../../components/definition.ts";
import { showSignedAddress } from "../../components/signed-addresses.ts";
import { signedAddress } from "../../model/address.ts";
import { senseSuffix, shownValue } from "../../lib/format.ts";

type RetainedRichField = (
  owner: object,
  key: string,
  label: string,
  options: RichFieldOptions,
  read: () => RichText,
  change: (value: RichText) => void,
) => ReturnType<typeof richField>;

type NumberingPart = ReturnType<typeof numberPlaceholders>["parts"][number] & {
  rich?: RichText;
};
function numberingParts(parts: NumberingPart[]): HTMLElement {
  const breakdown = el("ol", { "aria-label": "Places used in each part" });
  for (const [index, part] of parts.entries()) {
    breakdown.append(
      el(
        "li",
        { style: "margin:8px 0;overflow-wrap:anywhere" },
        p(
          `Part ${index + 1}: ${part.places.length ? `places ${part.places.join(", ")}` : "no places"}`,
          "meta",
        ),
        renderRichText(part.rich ?? editorToRichText(part.text, true), {
          placeHref: null,
        }),
      ),
    );
  }
  return breakdown;
}

/** Splits edited prose without treating literal glyphs as place references. */
function definitionParts(value: RichText): NumberingPart[] {
  const parts: { rich: RichText; places: Set<number> }[] = [
    { rich: [[]], places: new Set() },
  ];
  for (const [index, paragraph] of value.entries()) {
    if (index) parts.at(-1)!.rich.push([]);
    for (const node of paragraph) {
      if (typeof node === "string") {
        for (const [index, fragment] of node.split(";").entries()) {
          if (index) parts.push({ rich: [[]], places: new Set() });
          if (fragment) parts.at(-1)!.rich.at(-1)!.push(fragment);
        }
      } else {
        const part = parts.at(-1)!;
        part.rich.at(-1)!.push(node);
        if (typeof node === "number") part.places.add(node);
      }
    }
  }
  return parts.map((part) => ({
    text: "",
    rich: part.rich,
    places: [...part.places].sort((a, b) => a - b),
  }));
}

const standardTags = [
  "referent",
  "agent",
  "event",
  "state",
  "process",
  "relation",
  "proposition",
  "number",
  "text",
  "set",
  "sequence",
];
const standardAbstractors = [
  "nu",
  "du'u",
  "ka",
  "ni",
  "jei",
  "li'i",
  "si'o",
  "su'u",
  "mu'e",
  "pu'u",
  "za'i",
  "zu'o",
];
/** The complete type hint editor, for custom kinds. */
function hintEditor(
  current: TypeHint | null,
  structured: boolean,
  onChange: (hint: TypeHint | null) => void,
  draft: Draft,
  retain: RetainedRichField,
  owner: object,
): HTMLElement {
  const box = el("div", { class: "sunk", style: "margin-top:8px" });
  const alternatives = current?.alternatives.map((a) => ({
    ...a,
    tags: [...a.tags],
  })) ?? [{ tags: [], abstractor: null, relation_arity: null }];
  // The note keeps its exact rich value through direct node edits.
  let note: RichText = current ? current.note : [];
  // An alternative that still equals the parent's stays exact. Cleanup runs
  // only over a value the author changed or added.
  const parentKeys = new Map(
    ((owner as { parentHint?: TypeHint | null }).parentHint?.alternatives ?? []).map(
      (a) => [alternativeKey(a), a],
    ),
  );
  const emit = () => {
    const cleaned = alternatives.map((a) =>
      parentKeys.has(alternativeKey(a))
        ? {
            tags: [...a.tags],
            abstractor: a.abstractor,
            relation_arity: a.relation_arity,
          }
        : {
            tags: signedTags(a.tags),
            abstractor: a.abstractor
              ? authorSpelling(a.abstractor) || null
              : null,
            relation_arity: a.relation_arity,
          },
    );
    const kept = cleaned.filter(
      (a) => a.tags.length || a.abstractor || a.relation_arity,
    );
    // A note keeps its hint even when the last alternative is cleared.
    onChange(
      kept.length || countNodes(note) ? { alternatives: kept, note } : null,
    );
  };
  const retiredNotices = el("div");
  const renderRetiredNotices = () => {
    retiredNotices.replaceChildren();
    for (const tag of new Set(
      alternatives.flatMap((alternative) => alternative.tags),
    )) {
      const meaning = retiredTagMeaning(tag);
      if (!meaning) continue;
      const retired = el("div", { class: "notice" }, p(meaning));
      if (tag === "entity" || tag === "tuple") {
        const replacement = tag === "entity" ? "referent" : "sequence";
        retired.append(
          button(
            `Replace ${tag} with ${replacement}`,
            () => {
              const updated = replaceRetiredHintTag(
                { alternatives, note },
                tag,
              );
              alternatives.splice(
                0,
                alternatives.length,
                ...updated.alternatives,
              );
              note = updated.note;
              emit();
              render();
              box.querySelector<HTMLInputElement>("input")?.focus();
            },
            { class: "btn btn-quiet" },
          ),
        );
      }
      retiredNotices.append(retired);
    }
  };
  const render = () => {
    box.replaceChildren(
      p(
        "Kind of thing in full. Each alternative applies its fields together. Custom tags use an HTTPS URI.",
        "meta",
      ),
      retiredNotices,
    );
    renderRetiredNotices();
    alternatives.forEach((alt, index) => {
      const row = el("div", {
        style:
          "display:flex;flex-wrap:wrap;gap:8px;align-items:flex-start;margin-top:8px",
      });
      const tags = field(`Tags for alternative ${index + 1}`, {
        multiline: true,
        rows: Math.max(2, alt.tags.length),
        value: alt.tags.join("\n"),
        placeholder: standardTags.slice(0, 4).join("\n") + "…",
        wrapperClass: "",
      });
      const tagsHint = p(
        `One tag per line. Commas belong to the tag. Standard: ${standardTags.join(", ")}`,
        "hint",
      );
      tagsHint.id = `${tags.input.id}-hint`;
      tags.input.setAttribute("aria-describedby", tagsHint.id);
      tags.wrapper.append(tagsHint);
      tags.input.addEventListener("input", () => {
        alt.tags = tags.input.value.split("\n");
        emit();
        renderRetiredNotices();
      });
      showSignedAddress(tags.input, (typed) =>
        typed
          .split("\n")
          .map((line) => signedAddress(line) ?? line.trim())
          .filter(Boolean)
          .join("\n"),
      );
      const abstractor = field(`Abstractor for alternative ${index + 1}`, {
        suggestions: standardAbstractors,
        value: alt.abstractor ?? "",
        placeholder: "none",
        wrapperClass: "",
        spellcheck: false,
        lang: "jbo",
      });
      const abstractorHint = p(`Standard: ${standardAbstractors.join(", ")}`, "hint hint-fit");
      abstractorHint.id = `${abstractor.input.id}-hint`;
      abstractor.input.setAttribute("aria-describedby", abstractorHint.id);
      abstractor.wrapper.append(abstractorHint);
      abstractor.input.addEventListener("input", () => {
        alt.abstractor = abstractor.input.value || null;
        emit();
      });
      const arityMode = field(`Relation arity for alternative ${index + 1}`, {
        options: [
          { value: "none", label: "none" },
          { value: "fixed", label: "exactly N" },
          { value: "variadic", label: "N or more" },
          { value: "context", label: "depends on context" },
        ],
        value: alt.relation_arity?.mode ?? "none",
        wrapperClass: "",
      });
      const count = field(`Count for alternative ${index + 1}`, {
        type: "number",
        value:
          alt.relation_arity && "count" in alt.relation_arity
            ? String(alt.relation_arity.count)
            : alt.relation_arity && "minimum" in alt.relation_arity
              ? String(alt.relation_arity.minimum)
              : "1",
        wrapperClass: "",
      });
      count.input.min = "0";
      count.input.max = "65535";
      count.input.step = "1";
      const syncArity = () => {
        const n = Math.max(
          0,
          Math.min(65535, Math.trunc(Number(count.input.value) || 0)),
        );
        alt.relation_arity =
          arityMode.input.value === "fixed"
            ? { mode: "fixed", count: n }
            : arityMode.input.value === "variadic"
              ? { mode: "variadic", minimum: n }
              : arityMode.input.value === "context"
                ? { mode: "context" }
                : null;
        emit();
        return n;
      };
      arityMode.input.addEventListener("change", () => {
        count.input.value = String(syncArity());
      });
      count.input.addEventListener("input", syncArity);
      count.input.addEventListener("change", () => {
        count.input.value = String(syncArity());
      });
      tags.wrapper.style.flex = "2 1 220px";
      row.append(
        tags.wrapper,
        abstractor.wrapper,
        arityMode.wrapper,
        count.wrapper,
      );
      if (alternatives.length > 1)
        row.append(
          el(
            "div",
            {},
            el("span", {
              class: "field-label alternative-remove-spacer",
              "aria-hidden": "true",
            }),
            button(
              `Remove alternative ${index + 1}`,
              () => {
                alternatives.splice(index, 1);
                emit();
                render();
              },
              { class: "btn btn-quiet" },
            ),
          ),
        );
      box.append(
        el(
          "fieldset",
          { class: "hint-alternative" },
          el("legend", { text: `Alternative ${index + 1}` }),
          row,
        ),
      );
    });
    // The note follows the selected mode like every other rich field.
    // Each paragraph stays a separate node.
    const noteField = retain(
      owner,
      "type-note",
      "Type note",
      {
        multiline: true,
        structured: () => draft.structured,
        places: () =>
          draft.frameMode === "none"
            ? []
            : draft.places.map((place) => place.index),
        operands: () => draft.operands.map((operand) => operand.id),
        rows: 2,
        value: note,
        wrapperClass: "",
        placeholder: "optional",
      },
      () => note,
      (value) => {
        note = value;
        emit();
      },
    );
    box.append(
      noteField.wrapper,
      el(
        "div",
        { class: "actions", style: "margin-top:8px" },
        button(
          "Add an alternative",
          () => {
            if (alternatives.length >= 32) return;
            alternatives.push({
              tags: [],
              abstractor: null,
              relation_arity: null,
            });
            render();
          },
          { class: "btn btn-quiet" },
        ),
      ),
    );
  };
  render();
  return box;
}
/** Fills an empty definition from Meaning, with its places. */
function fillDefinition(draft: Draft) {
  const proposal = numberPlaceholders(draft.meaning);
  draft.text = editorToRichText(proposal.text, true);
  if (!draft.structured) draft.text = remapRich(draft.text, () => "literal");
  if (proposal.count && !draft.places.length && !draft.fixedZeroApproved) {
    draft.places = Array.from(
      { length: Math.min(256, proposal.count) },
      (_, i) => newPlace(i + 1),
    );
    if (draft.frameMode === "none") draft.frameMode = "fixed";
    draft.fixedZeroApproved = false;
  }
  draft.definitionInitialized = true;
  draft.numberingApproved = false;
}
/** Opens the section of a row and focuses its control. False if the page has no such control. */
function focusRow(
  main: HTMLElement,
  row: string,
  focus: (control: HTMLElement) => unknown = (control) => control.focus(),
): boolean {
  const control = [
    ...main.querySelectorAll<HTMLInputElement>("input, textarea"),
  ].find(
    (node) =>
      (node.getAttribute("aria-label") ?? node.labels?.[0]?.textContent) ===
      row,
  );
  if (!control) return false;
  for (
    let details = control.closest("details");
    details;
    details = details.parentElement!.closest("details")
  )
    details.open = true;
  focus(control);
  return true;
}
export async function placesPage(
  route: Route,
  context: RenderContext,
  app: App,
) {
  const { main } = context;
  const full = route.path === "/new/editor";
  context.title(full ? "Full editor" : "Add a word: Places");
  main.className = full ? "surface-wizard" : "surface-wizard wizard-places";
  if (!app.session.storageAvailable) {
    main.append(
      el("h1", { class: "page", text: "Add a word" }),
      p(
        "Browser storage is unavailable, so drafts cannot be saved. Restore storage access and reload.",
        "notice",
      ),
    );
    return;
  }
  const reviseId = route.params.get("revise");
  const request = reviseId ? revisionRequest(reviseId) : null;
  let draft = await loadDraft(app, { signal: context.signal });
  if (!context.live()) return;
  const legacy = draft ? null : pendingLegacyDraft();
  if (legacy && (full || request)) {
    renderLegacyDraft(app, main, route, legacy);
    return;
  }
  if (request || (full && !draft))
    draft = await openRequest(
      app,
      context,
      request ?? emptyRequest(app, 4),
      draft,
    );
  else if (!draft) navigate("/new/meaning", { replace: true });
  if (!draft) return;
  const saver = new DraftSaver(app, draft);
  if (
    !draft.definitionInitialized &&
    !countNodes(draft.text) &&
    draft.meaning.trim()
  ) {
    saver.autosave(() => fillDefinition(draft));
  }
  main.append(stepBar(draft, 4));
  if (draft.revisionNotice) {
    const changes = draft.revisionNotice;
    saver.autosave(() => delete draft.revisionNotice);
    main.append(
      p(
        changes.length
          ? `This draft copies every field of the parent definition. A native revision changes ${changes.join("; ")}. Everything else stays as signed until you edit it.`
          : "This draft copies every field of the parent definition. It changes only the parent link. Everything else stays as signed until you edit it.",
        "notice",
      ),
    );
  }
  const headline = el("div", {
    style: "display:flex;flex-wrap:wrap;align-items:baseline;gap:8px 20px",
  });
  const h1 = el("h1", {
    class: "page",
    lang: "jbo",
    text: draft.spelling || (full ? "Full editor" : "Places"),
  });
  const kindTag = el("span", {
    class: "meta",
    style: "font-size:15px",
    text: `${kindLabel(draft.kind ?? "type not chosen")} · ${draft.language}`,
  });
  headline.append(
    h1,
    kindTag,
    assistanceAction(app, draft, saver, context, {
      key: "places-glosses",
      label: "Suggest places and glosses",
      operation: "places-glosses",
    }),
  );
  main.append(headline);
  if (draft.ai?.records.some((record) => record.key === "definition"))
    main.append(
      assistanceAction(app, draft, saver, context, {
        key: "definition",
        label: "Rewrite definition",
        operation: "definition",
      }),
    );
  if (draft.parents.length)
    main.append(
      el(
        "p",
        { class: "small", style: "margin-top:8px" },
        text("Revision of "),
        link(draft.parents[0], routes.definition(draft.parents[0]), {
          class: "fingerprint touch-link",
        }),
        text(
          draft.revisedImport
            ? ". The imported attribution stays with the parent. Your contribution is released under CC0 1.0."
            : ". It inherits no judgments.",
        ),
      ),
    );
  if (draft.review.length)
    main.append(
      p(
        `Marked for review after a change of ${draft.review.join(", ")}: retained evidence, places, and glosses stay unchanged. Review them for the current word and language.`,
        "notice",
      ),
    );
  let syncLabels = () => {};
  let syncSelmaho = () => {};
  const formStatus = wordFormStatus(draft, () => {
    syncLabels();
    syncSelmaho();
    saver.touch();
    refreshPreview();
  });
  main.addEventListener("assist-change", formStatus.refresh);
  // Headword and type, in the full editor.
  if (full) {
    const identity = el("div", {
      style: "display:flex;flex-wrap:wrap;gap:12px 16px;margin-top:16px",
    });
    const spelling = field("Headword", {
      value: draft.spelling,
      spellcheck: false,
      lang: "jbo",
      wrapperClass: "",
    });
    spelling.input.addEventListener("input", () => {
      changeTypedWord(draft, spelling.input.value);
      h1.textContent = draft.spelling || "Full editor";
      preselectKind();
      formStatus.refresh();
      saver.touch();
      refreshPreview();
    });
    const kind = field("Type", {
      options: [
        { value: "", label: "choose" },
        ...lexicalKinds.map((k) => ({
          value: k,
          label: kindLabel(k),
        })),
      ],
      value: draft.kind ?? "",
      wrapperClass: "",
    });
    const preselectKind = () => {
      const detected = draft.spelling.trim()
        ? detectWord(draft.spelling).kind
        : "unknown";
      if (
        detected !== "unknown" &&
        (draft.kind === null || draft.kind === draft.autoDetectedKind)
      ) {
        const changed = saver.autosave(() => {
          if (!confirmKindChange(draft, detected)) return false;
          draft.autoDetectedKind = detected;
          return true;
        });
        if (changed) {
          kind.input.value = detected;
          kindTag.textContent = `${kindLabel(detected)} · ${draft.language}`;
        }
      }
    };
    preselectKind();
    formStatus.refresh();
    kind.input.addEventListener("change", () => {
      const next = (kind.input.value || null) as LexicalKind | null;
      if (!confirmKindChange(draft, next)) {
        kind.input.value = draft.kind ?? "";
        return;
      }
      kindTag.textContent = `${kindLabel(draft.kind ?? "type not chosen")} · ${draft.language}`;
      formStatus.refresh();
      saver.touch();
      refreshPreview();
    });
    const language = field("Definition language", {
      value: draft.language,
      wrapperClass: "",
      spellcheck: false,
    });
    language.input.addEventListener("input", () => {
      if (
        language.input.value !== draft.language &&
        (draft.glosses.length || countNodes(draft.text))
      )
        draft.review = [...new Set([...draft.review, "language"])];
      draft.language = language.input.value.trim();
      kindTag.textContent = `${kindLabel(draft.kind ?? "type not chosen")} · ${draft.language}`;
      saver.touch();
    });
    const selmaho = stringListEditor(() => draft.selmaho, {
      rowLabel: (n) => `selma'o ${n}`,
      addLabel: "Add a selma'o",
      placeholder: "for example BY",
      hint: "One selma'o per row. An unknown or proposed selma'o is permitted.",
      changed: () => saver.touch(),
    });
    syncSelmaho = selmaho.refresh;
    for (const f of [spelling, kind, language]) {
      f.wrapper.style.flex = "1 1 160px";
      identity.append(f.wrapper);
    }
    selmaho.element.style.flex = "1 1 160px";
    identity.append(selmaho.element);
    main.append(identity, formStatus.wrapper);
  }
  // Definition editor.
  const defSection = el("section", {
    "aria-labelledby": "def-h",
    style: "margin-top:20px",
  });
  defSection.append(
    el("h2", {
      id: "def-h",
      class: "section",
      style: "margin-top:0",
      text: "Definition",
    }),
  );
  /** Inputs that mirror draft fields a reference rewrite can change. */
  const mirrors = new Set<() => void>();
  const syncMirrors = () => {
    for (const sync of mirrors) sync();
  };
  // Rebuilt rows keep the editor that belongs to the same draft object.
  const retainedFields = new WeakMap<
    object,
    Map<
      string,
      {
        field: ReturnType<typeof richField>;
        read: () => RichText;
        change: (value: RichText) => void;
      }
    >
  >();
  const retainedRichField = (
    owner: object,
    key: string,
    label: string,
    options: RichFieldOptions,
    read: () => RichText,
    change: (value: RichText) => void,
  ) => {
    let fields = retainedFields.get(owner);
    if (!fields) retainedFields.set(owner, (fields = new Map()));
    let entry = fields.get(key);
    if (entry) {
      entry.read = read;
      entry.change = change;
      entry.field.input.value = read();
      entry.field.moved();
      entry.field.label.textContent = label;
      entry.field.wrapper
        .querySelector('[role="toolbar"]')
        ?.setAttribute("aria-label", `${label} formatting`);
      return entry.field;
    }
    const field = richField(label, options);
    const created = { field, read, change };
    fields.set(key, created);
    field.input.addEventListener("input", () =>
      created.change(field.input.value),
    );
    const mirror = () => {
      field.input.value = created.read();
    };
    mirrors.add(mirror);
    onDisconnect(field.wrapper, () => {
      fields!.delete(key);
      mirrors.delete(mirror);
    });
    return field;
  };
  const editor = richField("Definition text", {
    main: true,
    multiline: true,
    structured: () => draft.structured,
    places: () =>
      draft.frameMode === "none"
        ? []
        : draft.places.map((place) => place.index),
    operands: () => draft.operands.map((operand) => operand.id),
    rows: 4,
    value: draft.text,
    labelClass: "sr",
  });
  editor.input.style.fontSize = "19px";
  const nextPlaceNumber = () =>
    Math.max(0, ...draft.places.map((place) => place.index)) + 1;
  const structured = checkbox(
    "Read circled numbers as place references",
    draft.structured,
    (value) => {
      // Literal mode turns the place references of every field into circled
      // characters as text. Links, code, and operands stay. The author sees
      // the list of fields with references first.
      const lost = value ? [] : literalLoss(draft);
      if (
        lost.length &&
        !confirm(
          `Literal mode turns the place references in ${lost.join(", ")} into circled characters as text, or into {place N} above 50. Links, code, and operands stay. Continue?`,
        )
      ) {
        structured.querySelector("input")!.checked = true;
        return;
      }
      switchMode(draft, value);
      syncMirrors();
      renderPlaces();
      refreshNumbering();
      saver.touch();
      refreshPreview();
    },
  );
  defSection.append(
    editor.wrapper,
    structured,
    p("Literal mode keeps circled characters and underscores as text.", "meta"),
  );
  const preview = el("div", {
    class: "sunk",
    style: "margin-top:8px",
    "aria-label": "Rendered definition",
    role: "region",
  });
  defSection.append(preview);
  const refreshPreview = () => {
    const { body, problems } = draftToBody(draft);
    preview.replaceChildren();
    if (body)
      preview.append(
        renderRichText(body.text, {
          language: draft.language,
          placeHref: null,
          className: "small",
        }),
      );
    // Every blocking problem is explained here, before the review step.
    const textProblems = problems.filter(
      (pr) => pr.blocking || pr.field === "text" || pr.field === "numbering",
    );
    for (const problem of textProblems) {
      const note = el(
        "p",
        { class: "notice", style: "margin-top:6px" },
        text(problem.message + " "),
      );
      if (problem.richFieldKey)
        note.append(
          button(
            "Convert references to literal text",
            () => {
              rewriteReferences(draft, () => "literal", true, [
                problem.richFieldKey!,
              ]);
              syncMirrors();
              renderPlaces();
              saver.touch();
              refreshPreview();
            },
            { class: "btn btn-quiet" },
          ),
        );
      const { row } = problem;
      if (row)
        note.append(
          button(
            `Go to ${row}`,
            () => {
              if (!focusRow(main, row)) navigate(rowPath(row));
            },
            { class: "btn btn-quiet" },
          ),
        );
      preview.append(note);
    }
  };
  mirrors.add(() => {
    editor.input.value = draft.text;
  });
  editor.input.addEventListener("input", () => {
    draft.text = editor.input.value;
    draft.definitionInitialized = true;
    draft.numberingApproved = false;
    saver.touch();
    refreshPreview();
    refreshNumbering();
  });
  // Glosses. Each gloss keeps its own language and sense.
  const glossRow = glossChips(
    draft.glosses,
    "",
    () => saver.touch(),
    () => draft.language,
  );
  defSection.append(glossRow);
  main.append(defSection);
  // Places.
  const placesSection = el("section", {
    "aria-labelledby": "pl-h",
    style: "margin-top:28px",
  });
  const placesHead = el("div", {
    style: "display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px",
  });
  placesHead.append(
    el("h2", {
      id: "pl-h",
      class: "section",
      style: "margin:0",
      text: "Places",
    }),
  );
  const arity = el("select", {
    class: "inline-select",
    "aria-label": "Number of places",
  });
  const arityOptions = (): { value: FrameMode; label: string }[] => [
    { value: "fixed", label: `exactly ${draft.places.length}` },
    {
      value: "variadic",
      label: `${draft.variadicMinimum} or more`,
    },
    { value: "context", label: "depends on context" },
    { value: "none", label: "unspecified structure" },
  ];
  const refreshArity = () => {
    arity.replaceChildren();
    for (const option of arityOptions())
      arity.append(
        el("option", {
          value: option.value,
          text: option.label,
          selected: option.value === draft.frameMode,
        }),
      );
  };
  arity.addEventListener("change", () => {
    draft.frameMode = arity.value as FrameMode;
    draft.fixedZeroApproved =
      draft.frameMode === "fixed" && draft.places.length === 0;
    // The numbers of a context frame can have gaps. The other frames have none.
    if (
      (draft.frameMode === "fixed" || draft.frameMode === "variadic") &&
      draft.places.some((place, i) => place.index !== i + 1)
    ) {
      numberInOrder();
      draft.numberingApproved = false;
    }
    if (draft.frameMode === "variadic") {
      draft.tail ??= { description: [], kind: "unspecified", hint: null };
    }
    saver.touch();
    renderPlaces();
    refreshPreview();
  });
  placesHead.append(arity);
  const role = el("select", {
    class: "inline-select",
    "aria-label": "Frame role",
  });
  for (const option of [
    { value: "predicate", label: "predicate" },
    { value: "constructed-predicate", label: "constructed predicate" },
  ])
    role.append(
      el("option", {
        value: option.value,
        text: option.label,
        selected: option.value === draft.frameRole,
      }),
    );
  role.addEventListener("change", () => {
    draft.frameRole = role.value as Draft["frameRole"];
    saver.touch();
    refreshPreview();
  });
  placesHead.append(role);
  placesSection.append(
    placesHead,
    p(
      "Unspecified structure publishes no frame. It does not mean zero places.",
      "meta",
    ),
  );
  const list = el("ol", { class: "place-list" });
  const tailBox = el("div");
  const numbering = el("div", {
    role: "region",
    "aria-label": "Place numbering",
  });
  const placeAdvice = el("div");
  placesSection.append(placeAdvice, list, tailBox, numbering);
  const refreshPlaceAdvice = () => {
    const note = placeCountNote(draft, () => {
      draft.placeCountNoteHidden = true;
      saver.touch();
      refreshPlaceAdvice();
      arity.focus();
    });
    placeAdvice.replaceChildren(...(note ? [note] : []));
  };
  /** Numbers the places in their order. Each reference follows its place. */
  const numberInOrder = () => {
    const moved = new Map(draft.places.map((pl, i) => [pl.index, i + 1]));
    draft.places = renumber(draft.places);
    rewriteReferences(draft, (n) => moved.get(n) ?? n);
  };
  const movePlace = (from: number, to: number) => {
    const [place] = draft.places.splice(from, 1);
    draft.places.splice(to, 0, place);
    numberInOrder();
    draft.numberingApproved = false;
    saver.touch();
    renderPlaces();
    refreshPreview();
  };
  const addPlace = () => {
    if (draft.places.length >= 256) {
      app.announce("A frame declares at most 256 places.");
      return;
    }
    draft.places.push(newPlace(nextPlaceNumber()));
    draft.fixedZeroApproved = false;
    if (draft.frameMode === "none") draft.frameMode = "fixed";
    draft.numberingApproved = false;
    saver.touch();
    renderPlaces();
    refreshPreview();
  };
  const placeRow = (place: DraftPlace, index: number): HTMLElement => {
    const li = el("li", { class: "place-row" });
    const marker = el("span", {
      style:
        "flex:none;display:flex;flex-direction:column;align-items:center;gap:4px",
    });
    marker.append(placeMarker(place.index, null));
    // Only a context frame can leave out a number, so only it takes a typed one.
    if (draft.frameMode === "context") {
      const idx = el("input", {
        type: "number",
        class: "field",
        "aria-label": `Place number ${place.index}`,
        min: "1",
        max: "65535",
        style: "width:5rem;padding:4px 8px",
      });
      idx.value = String(place.index);
      idx.addEventListener("change", () => {
        const previous = place.index;
        const next = Math.max(
          1,
          Math.min(65535, Number(idx.value) || previous),
        );
        // A number another place holds is refused before anything changes,
        // so two sets of references never merge.
        const taken = draft.places.find(
          (other) => other !== place && other.index === next,
        );
        if (taken) {
          idx.value = String(previous);
          app.announce(
            `Place ${next} is already declared (${editorText(taken.description, draft.structured).trim() || "without a description"}). Give that place another number first.`,
          );
          return;
        }
        place.index = next;
        // References to this place follow its new number.
        if (place.index !== previous) {
          rewriteReferences(draft, (n) => (n === previous ? place.index : n));
          syncMirrors();
        }
        draft.places.sort((a, b) => a.index - b.index);
        draft.numberingApproved = false;
        saver.touch();
        renderPlaces();
        refreshPreview();
      });
      marker.append(idx);
    }
    const grid = el("div", { class: "place-grid" });
    const description = retainedRichField(
      place,
      "description",
      `Description for place ${place.index}`,
      {
        multiline: true,
        structured: () => draft.structured,
        places: () =>
          draft.frameMode === "none"
            ? []
            : draft.places.map((place) => place.index),
        operands: () => draft.operands.map((operand) => operand.id),
        rows: 2,
        value: place.description,
        wrapperClass: "span-3",
        labelClass: "field-label",
      },
      () => place.description,
      (value) => {
        place.description = value;
        saver.touch();
      },
    );
    description.label.textContent = "Description";
    description.label.append(
      el("span", { class: "sr", text: ` for place ${place.index}` }),
    );
    const gloss = {
      wrapper: el(
        "div",
        { class: "span-3" },
        glossChips(
          place.glosses,
          ` for place ${place.index}`,
          () => {
            saver.touch();
            refreshPreview();
          },
          () => draft.language,
        ),
      ),
    };
    const kind = field(`Kind of thing for place ${place.index}`, {
      options: kindChoices,
      value: place.kind,
      wrapperClass: "",
    });
    if (place.kind === "custom" && place.hint)
      kind.input.querySelector<HTMLOptionElement>(
        'option[value="custom"]',
      )!.textContent = hintLabel(place.hint);
    kind.label.textContent = "Kind of thing";
    kind.label.append(
      el("span", { class: "sr", text: ` for place ${place.index}` }),
    );
    const customSlot = el("div", { class: "span-3" });
    const renderCustom = () => {
      customSlot.replaceChildren();
      if (place.kind === "custom")
        customSlot.append(
          hintEditor(
            place.hint ?? { alternatives: [], note: [] },
            draft.structured,
            (hint) => {
              place.hint = hint;
              saver.touch();
              refreshPreview();
            },
            draft,
            retainedRichField,
            place,
          ),
        );
    };
    kind.input.addEventListener("change", () => {
      place.kind = kind.input.value as KindChoice;
      // Custom stores the referent it shows. Clearing it later leaves no hint,
      // and a re-render never brings a phantom referent back.
      if (place.kind === "custom") place.hint ??= hintForChoice("object");
      else place.hint = null;
      saver.touch();
      renderCustom();
      refreshPreview();
    });
    const from = {
      wrapper: el(
        "div",
        { class: "span-3" },
        derivationEditor(
          place,
          draft.structured,
          () => {
            saver.touch();
            refreshPreview();
          },
          retainedRichField,
        ),
      ),
    };
    grid.append(
      description.wrapper,
      gloss.wrapper,
      kind.wrapper,
      from.wrapper,
      customSlot,
    );
    renderCustom();
    if (place.hint?.note.length) {
      const reason = el(
        "div",
        { class: "span-3 ai-hint-line" },
        renderRichText(place.hint.note, { placeHref: null }),
      );
      const aiRecord = draft.ai?.records.findLast(
        (r) => r.key === "places-glosses" && r.state === "accepted",
      );
      if (aiRecord)
        reason.append(
          button("How the assistant decided", () => inferenceLog(aiRecord), {
            class: "btn btn-quiet small",
          }),
        );
      const unsubscribe = assistanceVisibility(app, context).bind(reason);
      context.signal.addEventListener("abort", unsubscribe, { once: true });
      grid.append(reason);
    }
    const tools = el("div", {
      class: "place-tools",
      style: "display:flex;gap:2px;flex:none",
    });
    // The numbers order a context frame, so a move has no meaning there.
    if (draft.frameMode !== "context")
      for (const [arrow, name, to] of [
        ["↑", "up", index - 1],
        ["↓", "down", index + 1],
      ] as const)
        tools.append(
          button(arrow, () => movePlace(index, to), {
            class: "btn btn-quiet btn-icon",
            "aria-label": `Move place ${place.index} ${name}`,
            disabled: draft.places[to] ? undefined : "true",
            style: "text-decoration:none",
          }),
        );
    tools.append(
      button(
        "×",
        () => {
          const removed = place.index;
          const mentions = fieldsReferencing(draft, removed);
          if (
            mentions.length &&
            !confirm(
              `Place ${removed} is referenced in ${mentions.join(", ")}. Remove it anyway? Each reference to it becomes literal text, and references to higher places keep their meaning.`,
            )
          )
            return;
          draft.places.splice(index, 1);
          // Every reference keeps its referent: the removed place becomes
          // literal text, and outside a context frame higher places move down
          // with their references.
          const closesGap = draft.frameMode !== "context";
          rewriteReferences(draft, (n) =>
            n === removed ? "literal" : closesGap && n > removed ? n - 1 : n,
          );
          if (closesGap) draft.places = renumber(draft.places);
          if (
            draft.frameMode === "fixed" &&
            !draft.places.length &&
            !draft.fixedZeroApproved
          )
            draft.frameMode = "none";
          draft.numberingApproved = false;
          saver.touch();
          renderPlaces();
          refreshPreview();
        },
        {
          class: "btn btn-quiet btn-icon",
          "aria-label": `Remove place ${place.index}`,
          style: "text-decoration:none",
        },
      ),
    );
    li.append(marker, grid, tools);
    return li;
  };
  let approvedOnPage = false;
  let approvalMessage: HTMLParagraphElement | null = null;
  const refreshNumbering = () => {
    approvalMessage = null;
    numbering.replaceChildren();
    const { problems } = draftToBody(draft);
    const needs = problems.some((pr) => pr.field === "numbering");
    if (!needs) {
      if (
        draft.numberingApproved &&
        (approvedOnPage ||
          draft.places.length ||
          referenceFields(draft).some(
            (field) => referencedPlaces(field.get()).size > 0,
          ))
      ) {
        approvalMessage = p("Place numbering approved.", "meta");
        approvalMessage.tabIndex = -1;
        numbering.append(approvalMessage);
      }
      return;
    }
    const parts = definitionParts(draft.text);
    if (parts.some((part) => part.places.length))
      numbering.append(numberingParts(parts));
    numbering.append(
      el(
        "div",
        { class: "notice", style: "margin-top:10px" },
        text(
          "The definition references numbered places. Check that each number names the right place, then approve the numbering. Textual order never changes place order. ",
        ),
        button(
          "Approve the numbering",
          () => {
            const hadFocus = numbering.contains(document.activeElement);
            draft.numberingApproved = true;
            approvedOnPage = true;
            saver.touch();
            refreshNumbering();
            refreshPreview();
            if (hadFocus) approvalMessage?.focus();
          },
          { class: "btn" },
        ),
      ),
    );
  };
  const rebuildHooks: (() => void)[] = [];
  const renderPlaces = () => {
    syncMirrors();
    refreshArity();
    refreshPlaceAdvice();
    for (const hook of rebuildHooks) hook();
    list.replaceChildren();
    if (draft.frameMode === "none") {
      tailBox.replaceChildren();
      list.append(
        el("li", {
          class: "meta",
          style: "padding:8px 0",
          text: draft.places.length
            ? "Declared places stay in the draft but are not published while the structure is unspecified."
            : "No places declared.",
        }),
      );
    } else
      draft.places.forEach((place, index) =>
        list.append(placeRow(place, index)),
      );
    tailBox.replaceChildren();
    if (draft.frameMode === "variadic") {
      const minimum = field("Minimum number of places", {
        type: "number",
        value: String(draft.variadicMinimum),
        wrapperClass: "",
      });
      minimum.input.min = "0";
      minimum.input.max = "256";
      minimum.input.step = "1";
      minimum.input.addEventListener("input", () => {
        draft.variadicMinimum = Math.min(
          256,
          Math.max(0, Math.trunc(Number(minimum.input.value) || 0)),
        );
        saver.touch();
        refreshArity();
      });
      minimum.input.addEventListener("change", () => {
        minimum.input.value = String(draft.variadicMinimum);
      });
      const tailDescription = retainedRichField(
        draft,
        "tailDescription",
        `Places ${draft.places.length + 1} and on`,
        {
          multiline: true,
          structured: () => draft.structured,
          places: () =>
            draft.frameMode === "none"
              ? []
              : draft.places.map((place) => place.index),
          operands: () => draft.operands.map((operand) => operand.id),
          rows: 2,
          value: draft.tail?.description ?? [],
          placeholder: "what the repeated places are",
          wrapperClass: "",
        },
        () => draft.tail?.description ?? [],
        (value) => {
          draft.tail = {
            ...draft.tail,
            description: value,
            kind: draft.tail?.kind ?? "unspecified",
            hint: draft.tail?.hint ?? null,
          };
          saver.touch();
        },
      );
      const tailKind = field("Kind of thing for the repeated places", {
        options: kindChoices,
        value: draft.tail?.kind ?? "unspecified",
        wrapperClass: "",
      });
      tailKind.input.addEventListener("change", () => {
        draft.tail = {
          ...draft.tail,
          description: draft.tail?.description ?? [],
          kind: tailKind.input.value as KindChoice,
          hint:
            tailKind.input.value === "custom"
              ? (draft.tail?.hint ?? hintForChoice("object"))
              : null,
        };
        saver.touch();
        renderTailCustom();
        refreshPreview();
      });
      const custom = el("div");
      const renderTailCustom = () => {
        custom.replaceChildren();
        if (draft.tail?.kind === "custom")
          custom.append(
            hintEditor(
              draft.tail.hint ?? { alternatives: [], note: [] },
              draft.structured,
              (hint) => {
                draft.tail!.hint = hint;
                saver.touch();
                refreshPreview();
              },
              draft,
              retainedRichField,
              draft,
            ),
          );
      };
      renderTailCustom();
      const row = el("div", {
        style: "display:flex;flex-wrap:wrap;gap:12px 16px;margin-top:8px",
      });
      for (const f of [minimum, tailDescription, tailKind]) {
        f.wrapper.style.flex = "1 1 160px";
        row.append(f.wrapper);
      }
      tailBox.append(row, custom);
    }
    refreshNumbering();
  };
  renderPlaces();
  refreshPreview();
  const placeActions = el("div", {
    style:
      "border-top:1px solid var(--line);display:flex;flex-wrap:wrap;gap:0 4px;align-items:center;margin-top:8px",
  });
  placeActions.append(
    button("+ Add a place", addPlace, {
      class: "btn btn-quiet",
      style: "margin-left:-10px",
    }),
  );
  placesSection.append(placeActions);
  main.append(placesSection);
  // Named disclosures.
  const sections = el("div", {
    style:
      "margin-top:16px;display:flex;flex-wrap:wrap;gap:0 4px;flex-direction:column",
  });
  const open = (
    title: string,
    body: () => Node | Node[],
    summaryExtra?: string,
  ) => {
    const details = disclosure(
      summaryExtra
        ? el("span", {}, text(title + " "), text(summaryExtra, "meta"))
        : title,
      body,
    );
    if (full) details.open = true;
    sections.append(details);
    return details;
  };
  // Defaults and constraints.
  const renderDefaultsBody = () => {
    const box = el("div", { class: "stack" });
    if (!draft.places.length) box.append(p("Declare places first.", "meta"));
    for (const place of draft.places) {
      const block = el("div", { class: "sunk" });
      block.append(
        el(
          "p",
          { class: "small", style: "font-weight:640" },
          placeMarker(place.index, null),
          text(` place ${place.index}`),
        ),
      );
      const renderDefaults = () => {
        const holder =
          block.querySelector(".defaults") ?? el("div", { class: "defaults" });
        holder.replaceChildren();
        place.defaults.forEach((d: DraftDefault, i: number) => {
          const row = el("div", {
            style:
              "display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end;margin-top:6px",
          });
          const kind = field(`Default kind ${i + 1} for place ${place.index}`, {
            options: [
              { value: "conventional", label: "conventional" },
              { value: "suggested", label: "suggested" },
            ],
            value: d.kind,
            wrapperClass: "",
          });
          kind.input.addEventListener("change", () => {
            d.kind = kind.input.value as DraftDefault["kind"];
            delete d.fromParent;
            saver.touch();
          });
          const format = field(
            `Default format ${i + 1} for place ${place.index}`,
            {
              options: [
                { value: "lojban", label: "Lojban" },
                { value: "prose", label: "prose" },
              ],
              value: d.format,
              wrapperClass: "",
            },
          );
          format.input.addEventListener("change", () => {
            d.format = format.input.value as DraftDefault["format"];
            delete d.fromParent;
            saver.touch();
            renderDefaults();
          });
          const language = field(
            `Default language ${i + 1} for place ${place.index}`,
            { value: d.language, wrapperClass: "" },
          );
          language.wrapper.hidden = d.format !== "prose";
          language.input.addEventListener("input", () => {
            d.language = language.input.value;
            delete d.fromParent;
            saver.touch();
          });
          const value = field(
            `Default value ${i + 1} for place ${place.index}`,
            { value: d.text, wrapperClass: "", placeholder: "li pa" },
          );
          value.input.addEventListener("input", () => {
            d.text = value.input.value;
            delete d.fromParent;
            saver.touch();
          });
          const condition = retainedRichField(
            d,
            "condition",
            `Condition ${i + 1} for place ${place.index}`,
            {
              multiline: true,
              structured: () => draft.structured,
              places: () =>
                draft.frameMode === "none"
                  ? []
                  : draft.places.map((place) => place.index),
              operands: () => draft.operands.map((operand) => operand.id),
              rows: 2,
              value: d.condition,
              wrapperClass: "",
              placeholder: "when…",
            },
            () => d.condition,
            (value) => {
              d.condition = value;
              delete d.fromParent;
              saver.touch();
            },
          );
          const explanation = retainedRichField(
            d,
            "explanation",
            `Explanation of default ${i + 1} for place ${place.index}`,
            {
              multiline: true,
              structured: () => draft.structured,
              places: () =>
                draft.frameMode === "none"
                  ? []
                  : draft.places.map((place) => place.index),
              operands: () => draft.operands.map((operand) => operand.id),
              rows: 2,
              value: d.explanation,
              wrapperClass: "",
            },
            () => d.explanation,
            (value) => {
              d.explanation = value;
              delete d.fromParent;
              saver.touch();
            },
          );
          for (const f of [
            kind,
            format,
            language,
            value,
            condition,
            explanation,
          ]) {
            f.wrapper.style.flex = "1 1 140px";
            row.append(f.wrapper);
          }
          if (d.fromParent)
            row.append(
              el("p", {
                class: "meta",
                style: "flex:1 1 100%;margin:0",
                text: "From the original",
              }),
            );
          row.append(
            button(
              "Remove",
              () => {
                place.defaults.splice(i, 1);
                saver.touch();
                renderDefaults();
              },
              { class: "btn btn-quiet" },
            ),
          );
          holder.append(row);
        });
        block.append(holder);
      };
      renderDefaults();
      const constraints = constraintEditor(
        place.constraints,
        `for place ${place.index}`,
        draft,
        () => saver.touch(),
        place,
        retainedRichField,
      );
      block.append(
        el(
          "div",
          { class: "actions", style: "margin-top:6px" },
          button(
            `Add a default for place ${place.index}`,
            () => {
              place.defaults.push({
                kind: "conventional",
                format: "lojban",
                language: draft.language,
                text: "",
                condition: [],
                explanation: [],
              });
              saver.touch();
              renderDefaults();
            },
            { class: "btn btn-quiet" },
          ),
        ),
        constraints,
      );
      box.append(block);
    }
    const frameConstraints = constraintEditor(
      draft.frameConstraints,
      "between places",
      draft,
      () => saver.touch(),
      draft,
      retainedRichField,
    );
    box.append(frameConstraints);
    if (!full)
      box.append(
        p(
          "A missing default does not mean zo'e or an empty value. Version 1 does not execute conditions.",
          "meta",
        ),
      );
    return box;
  };
  const defaultsDetails = open("Defaults and constraints", renderDefaultsBody);
  const rebuildDefaults = () => {
    const body = defaultsDetails.querySelector(":scope > .body");
    if (!body) return;
    if (defaultsDetails.open) body.replaceChildren(renderDefaultsBody());
    else body.replaceChildren();
  };
  rebuildHooks.push(rebuildDefaults);
  open("Notes", () => {
    const notes = richField("Notes", {
      multiline: true,
      structured: () => draft.structured,
      places: () =>
        draft.frameMode === "none"
          ? []
          : draft.places.map((place) => place.index),
      operands: () => draft.operands.map((operand) => operand.id),
      rows: 3,
      value: draft.notes,
      labelClass: "sr",
      wrapperClass: "",
    });
    mirrors.add(() => {
      notes.input.value = draft.notes;
    });
    notes.input.addEventListener("input", () => {
      draft.notes = notes.input.value;
      saver.touch();
      refreshPreview();
    });
    return [
      notes.wrapper,
      p(
        "Notes can reference places with circled numbers in structured mode.",
        "meta",
      ),
    ];
  });
  open("Examples", () => {
    const box = el("div", { class: "stack" });
    const render = () => {
      box.replaceChildren();
      draft.examples.forEach((example: DraftExample, i: number) => {
        const row = el("div", {
          class: "sunk",
          style: "display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end",
        });
        const language = field(`Language of example ${i + 1}`, {
          value: example.language,
          wrapperClass: "",
        });
        language.input.addEventListener("input", () => {
          example.language = language.input.value;
          delete example.fromParent;
          saver.touch();
        });
        const textField = field(`Example ${i + 1}`, {
          value: example.text,
          wrapperClass: "",
          lang: "jbo",
          spellcheck: false,
        });
        textField.input.addEventListener("input", () => {
          example.text = textField.input.value;
          delete example.fromParent;
          saver.touch();
        });
        const translation = richField(`Translation of example ${i + 1}`, {
          multiline: true,
          structured: () => draft.structured,
          places: () =>
            draft.frameMode === "none"
              ? []
              : draft.places.map((place) => place.index),
          operands: () => draft.operands.map((operand) => operand.id),
          local: false,
          rows: 2,
          value: example.translation,
          wrapperClass: "",
        });
        mirrors.add(() => {
          translation.input.value = example.translation;
        });
        translation.input.addEventListener("input", () => {
          example.translation = translation.input.value;
          delete example.fromParent;
          saver.touch();
        });
        const notesField = richField(`Notes for example ${i + 1}`, {
          multiline: true,
          structured: () => draft.structured,
          places: () =>
            draft.frameMode === "none"
              ? []
              : draft.places.map((place) => place.index),
          operands: () => draft.operands.map((operand) => operand.id),
          local: false,
          rows: 2,
          value: example.notes,
          wrapperClass: "",
        });
        mirrors.add(() => {
          notesField.input.value = example.notes;
        });
        notesField.input.addEventListener("input", () => {
          example.notes = notesField.input.value;
          delete example.fromParent;
          saver.touch();
        });
        for (const f of [language, textField, translation, notesField]) {
          f.wrapper.style.flex = "1 1 180px";
          row.append(f.wrapper);
        }
        if (example.fromParent)
          row.append(
            el("p", {
              class: "meta",
              style: "flex:1 1 100%;margin:0",
              text: "From the original",
            }),
          );
        row.append(
          button(
            `Remove example ${i + 1}`,
            () => {
              draft.examples.splice(i, 1);
              saver.touch();
              render();
            },
            { class: "btn btn-quiet" },
          ),
        );
        box.append(row);
      });
      box.append(
        el(
          "div",
          { class: "actions" },
          button(
            "Add an example",
            () => {
              draft.examples.push({
                language: "jbo",
                text: "",
                translation: [],
                notes: [],
              });
              saver.touch();
              render();
            },
            { class: "btn btn-quiet" },
          ),
        ),
      );
    };
    render();
    return box;
  });
  open(
    "Etymology",
    () => {
      const etym = richField("Etymology", {
        multiline: true,
        structured: () => draft.structured,
        places: () =>
          draft.frameMode === "none"
            ? []
            : draft.places.map((place) => place.index),
        operands: () => draft.operands.map((operand) => operand.id),
        local: false,
        rows: 3,
        value: draft.etymologyText,
        labelClass: "sr",
        wrapperClass: "",
        hint: "Descriptive text without place references. Morphology notes from the Form step are added after it.",
      });
      mirrors.add(() => {
        etym.input.value = draft.etymologyText;
      });
      etym.input.addEventListener("input", () => {
        draft.etymologyText = etym.input.value;
        saver.touch();
      });
      const nodes: Node[] = [etym.wrapper];
      if (draft.compound)
        nodes.push(
          p(
            isZeiCompound(draft.compound)
              ? `Component words: ${draft.compound.components.map((c) => c.word.spelling).join(" zei ")}. Read-only.`
              : `Compound evidence: ${draft.compound.components.map((c) => `${c.word.spelling} (${c.rafsi})`).join(" + ")}${draft.compound.score !== null ? ` · score ${draft.compound.score}` : ""}. Read-only.`,
            "small",
          ),
        );
      if (draft.formation)
        nodes.push(
          p(
            `Formation evidence: ${draft.formation.method}${draft.formation.generated ? `, generated ${draft.formation.generated}` : ""}. Read-only.`,
            "small",
          ),
        );
      if (draft.compound || draft.formation) {
        const evidence = el("div", {}, ...nodes);
        evidence.append(
          button(
            "Remove formation evidence",
            () => {
              if (!removeFormationEvidence(draft)) return;
              saver.touch();
              evidence.replaceChildren(
                etym.wrapper,
                p(
                  'No structured formation evidence in this draft. "Use" in a builder saves it. Manual entry adds none.',
                  "meta",
                ),
              );
            },
            { class: "btn btn-quiet" },
          ),
        );
        return evidence;
      }
      if (!draft.compound && !draft.formation)
        nodes.push(
          p(
            'No structured formation evidence in this draft. "Use" in a builder saves it. Manual entry adds none.',
            "meta",
          ),
        );
      return nodes;
    },
    draft.compound
      ? `${draft.compound.components.map((c) => c.word.spelling).join(" + ")}, filled in`
      : undefined,
  );
  open("Sources", () => {
    const box = el("div", { class: "stack" });
    const render = () => {
      box.replaceChildren();
      draft.sources.forEach((source, i) => {
        const row = el("div", {
          class: "sunk",
          style: "display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end",
        });
        const label = field(`Source ${i + 1} label`, {
          value: source.label,
          wrapperClass: "",
        });
        label.input.addEventListener("input", () => {
          source.label = label.input.value.trim();
          delete source.fromParent;
          saver.touch();
        });
        const url = field(`Source ${i + 1} link`, {
          value: source.url ?? "",
          wrapperClass: "",
          placeholder: "https://",
        });
        url.input.addEventListener("input", () => {
          // The address path converts edge White_Space; no trim runs first.
          source.url = url.input.value || null;
          delete source.fromParent;
          saver.touch();
        });
        showSignedAddress(url.input);
        const event = field(`Source ${i + 1} record`, {
          value: source.event ?? "",
          wrapperClass: "",
          placeholder: "jve1:…",
        });
        event.input.addEventListener("input", () => {
          source.event = event.input.value.trim() || null;
          delete source.fromParent;
          saver.touch();
        });
        const locator = field(`Source ${i + 1} position`, {
          value: source.locator ?? "",
          wrapperClass: "",
        });
        locator.input.addEventListener("input", () => {
          source.locator = locator.input.value.trim() || null;
          delete source.fromParent;
          saver.touch();
        });
        for (const f of [label, url, event, locator]) {
          f.wrapper.style.flex = "1 1 150px";
          row.append(f.wrapper);
        }
        if (source.fromParent)
          row.append(
            el("p", {
              class: "meta",
              style: "flex:1 1 100%;margin:0",
              text: "From the original",
            }),
          );
        const fixed =
          draft.revisedImport &&
          (source.event === draft.revisedImport.event ||
            source.locator === "footer.publicDomainNotice");
        if (fixed)
          row.append(text("Required for a revision of imported text", "meta"));
        else
          row.append(
            button(
              `Remove source ${i + 1}`,
              () => {
                draft.sources.splice(i, 1);
                saver.touch();
                render();
              },
              { class: "btn btn-quiet" },
            ),
          );
        box.append(row);
      });
      box.append(
        el(
          "div",
          { class: "actions" },
          button(
            "Add a source",
            () => {
              draft.sources.push({
                label: "",
                url: null,
                event: null,
                locator: null,
              });
              saver.touch();
              render();
            },
            { class: "btn btn-quiet" },
          ),
        ),
      );
    };
    render();
    return box;
  });
  if (full) {
    open("Grammatical operands", () => {
      const box = el("div", { class: "stack" });
      const render = () => {
        box.replaceChildren(
          p(
            "Operands belong to a grammatical construction. They are not the numbered places of a relation.",
            "meta",
          ),
        );
        draft.operands.forEach((operand, i) => {
          const row = el("div", {
            class: "sunk",
            style: "display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end",
          });
          const id = field(`Operand ${i + 1} ID`, {
            value: operand.id,
            wrapperClass: "",
            placeholder: "bridi",
          });
          id.input.addEventListener("input", () => {
            operand.id = id.input.value;
            syncMirrors();
            saver.touch();
          });
          const category = field(`Operand ${i + 1} category`, {
            value: operand.category,
            wrapperClass: "",
            placeholder: "bridi, selbri, sumti, number",
          });
          category.input.addEventListener("input", () => {
            operand.category = category.input.value;
            saver.touch();
          });
          const description = richField(`Operand ${i + 1} description`, {
            multiline: true,
            structured: () => draft.structured,
            places: () =>
              draft.frameMode === "none"
                ? []
                : draft.places.map((place) => place.index),
            operands: () => draft.operands.map((operand) => operand.id),
            rows: 2,
            value: operand.description,
            wrapperClass: "",
          });
          mirrors.add(() => {
            description.input.value = operand.description;
          });
          description.input.addEventListener("input", () => {
            operand.description = description.input.value;
            saver.touch();
          });
          const minimum = field(`Operand ${i + 1} minimum`, {
            type: "number",
            value: String(operand.minimum),
            wrapperClass: "",
          });
          minimum.input.addEventListener("input", () => {
            operand.minimum = Math.max(0, Number(minimum.input.value) || 0);
            saver.touch();
          });
          const maximum = field(`Operand ${i + 1} maximum`, {
            value: operand.maximum === null ? "" : String(operand.maximum),
            wrapperClass: "",
            placeholder: "empty for no limit",
          });
          maximum.input.addEventListener("input", () => {
            operand.maximum =
              maximum.input.value.trim() === ""
                ? null
                : Math.max(0, Number(maximum.input.value) || 0);
            saver.touch();
          });
          for (const f of [id, category, description, minimum, maximum]) {
            f.wrapper.style.flex = "1 1 120px";
            row.append(f.wrapper);
          }
          row.append(
            button(
              `Remove operand ${i + 1}`,
              () => {
                draft.operands.splice(i, 1);
                syncMirrors();
                saver.touch();
                render();
              },
              { class: "btn btn-quiet" },
            ),
          );
          box.append(row);
        });
        box.append(
          el(
            "div",
            { class: "actions" },
            button(
              "Add an operand",
              () => {
                draft.operands.push({
                  id: "",
                  category: "",
                  description: [],
                  minimum: 1,
                  maximum: 1,
                });
                syncMirrors();
                saver.touch();
                render();
              },
              { class: "btn btn-quiet" },
            ),
          ),
        );
      };
      render();
      return box;
    });
    open("Labels", () => {
      const labels = stringListEditor(() => draft.labels, {
        rowLabel: (n) => `Label ${n}`,
        addLabel: "Add a label",
        hint: "One label per row. Labels have no ranking effect. Experimental or obsolete status belongs here.",
        changed: () => {
          formStatus.refresh();
          saver.touch();
          refreshPreview();
        },
      });
      syncLabels = labels.refresh;
      return labels.element;
    });
    open("Rafsi claims", () => {
      const box = el("div", { class: "stack" });
      const render = () => {
        box.replaceChildren(
          p(
            "Each claim is a separate signed record with its own author blessing of the word and rafsi pair. Publish compares claims with the downloaded package and names that snapshot. Missing package coverage is unknown.",
            "meta",
          ),
        );
        draft.rafsiClaims.forEach((claim, i) => {
          const row = el("div", {
            class: "sunk",
            style: "display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end",
          });
          const rafsi = field(`Rafsi ${i + 1}`, {
            value: claim.rafsi,
            wrapperClass: "",
            lang: "jbo",
            spellcheck: false,
          });
          rafsi.input.addEventListener("input", () => {
            claim.rafsi = rafsi.input.value;
            saver.touch();
            refreshPreview();
          });
          const rationale = richField(`Rationale for rafsi ${i + 1}`, {
            local: false,
            multiline: true,
            rows: 2,
            value: richValue(claim.rationale),
            wrapperClass: "",
          });
          rationale.input.addEventListener("input", () => {
            claim.rationale = rationale.input.value;
            saver.touch();
          });
          rafsi.wrapper.style.flex = "1 1 120px";
          rationale.wrapper.style.flex = "3 1 220px";
          row.append(
            rafsi.wrapper,
            rationale.wrapper,
            button(
              `Remove rafsi ${i + 1}`,
              () => {
                draft.rafsiClaims.splice(i, 1);
                saver.touch();
                render();
              },
              { class: "btn btn-quiet" },
            ),
          );
          box.append(row);
        });
        box.append(
          el(
            "div",
            { class: "actions" },
            button(
              "Add a rafsi claim",
              () => {
                draft.rafsiClaims.push({ rafsi: "", rationale: [] });
                saver.touch();
                render();
              },
              { class: "btn btn-quiet" },
            ),
          ),
        );
      };
      render();
      return box;
    });
    const developer = disclosure("Developer details", () => {
      const fixedFields = el(
        "section",
        {},
        el("h2", { class: "section", text: "Fixed fields" }),
        p(
          "License: CC0-1.0, https://creativecommons.org/publicdomain/zero/1.0/, attribution empty. The signed issuer identifies the contributor.",
          "small",
        ),
        p(
          "Origin: native. Legacy: null. The editor cannot fabricate import origin or another author's source evidence.",
          "small",
        ),
      );
      const frame = p("", "small");
      const inspector = el("pre", { class: "json" });
      const refreshInspection = () => {
        inspector.textContent = JSON.stringify(
          draftToBody(draft).body,
          null,
          2,
        );
        frame.textContent = `Word ID and event ID are derived at signing. Frame: ${draft.frameMode === "none" ? "null" : describeArity(draft.frameMode === "fixed" ? { mode: "fixed", count: draft.places.length } : draft.frameMode === "variadic" ? { mode: "variadic", minimum: draft.variadicMinimum } : { mode: "context" })}.`;
      };
      fixedFields.append(frame);
      for (const event of ["input", "change", "keydown", "click"])
        main.addEventListener(event, refreshInspection);
      refreshInspection();
      return [
        p(
          "A missing default does not mean zo'e or an empty value. Version 1 does not execute conditions.",
          "meta",
        ),
        fixedFields,
        el("h2", { class: "section", text: "JSON inspector" }),
        inspector,
      ];
    });
    sections.append(developer);
  }
  main.append(sections);
  for (const details of sections.querySelectorAll<HTMLDetailsElement>(
    "details[open]",
  ))
    details.dispatchEvent(new Event("toggle"));
  main.append(
    actionBar(saver, {
      back: {
        label: "Back",
        href: full
          ? draft.parents.length
            ? routes.definition(draft.parents[0])
            : formPath(draft)
          : formPath(draft),
      },
      primary: {
        label: "Review",
        action: async () => {
          saver.autosave(() => (draft.step = 5));
          if (!(await saver.flush())) return;
          navigate("/new/publish");
        },
      },
      extra: full
        ? []
        : [link("Full editor", "/new/editor", { class: "btn btn-quiet" })],
    }),
  );
  const row = route.params.get("row");
  if (row) {
    // The open sections add their content after this task.
    await new Promise((resolve) => setTimeout(resolve));
    if (!context.live()) return;
    focusRow(main, row, context.focus);
    // A reload does not move the author again.
    const params = new URLSearchParams(location.search);
    params.delete("row");
    replaceQuery(params);
  }
}

/** A chip list of glosses. Each gloss keeps its language and sense. */
function glossChips(
  glosses: DraftGloss[],
  suffix: string,
  changed: () => void,
  definitionLanguage: () => string,
): HTMLElement {
  const row = el("div", {
    style:
      "margin-top:10px;display:flex;flex-wrap:wrap;align-items:center;gap:8px",
  });
  const render = () => {
    row.replaceChildren(text("Glosses", "meta"));
    glosses.forEach((gloss, index) => {
      const chip = el("span", { class: "gloss-chip" });
      const shown = shownValue(gloss.text);
      chip.append(
        el("bdi", {
          text: shown + senseSuffix(gloss.sense),
          lang: gloss.language,
        }),
      );
      if (gloss.language) chip.append(text(` ${gloss.language}`, "meta"));
      if (gloss.fromParent) chip.append(text(" from the original", "meta"));
      chip.append(
        button(
          "×",
          () => {
            glosses.splice(index, 1);
            changed();
            render();
          },
          {
            class: "btn btn-quiet btn-icon",
            "aria-label": `Remove gloss ${gloss.text}${suffix}`,
            style: "min-height:44px;width:44px;padding:0;text-decoration:none",
          },
        ),
      );
      row.append(chip);
    });
    const add = el("input", {
      class: "field",
      "aria-label": `Add a gloss${suffix}`,
      placeholder: "add a gloss, Enter to add",
      style: "width:14rem;min-height:44px",
    });
    // The typed gloss is in the draft at once. Enter only makes its chip, so
    // leaving the field moves nothing under a press.
    let typed: DraftGloss | null = null;
    const store = () => {
      const value = add.value.trim();
      if (!value) {
        if (typed) glosses.splice(glosses.indexOf(typed), 1);
        typed = null;
        changed();
        return;
      }
      const languageMatch = value.match(
        /^([a-z]{2,8}(?:-[a-z0-9]{1,8})*):\s*(.+)$/u,
      );
      const language = languageMatch ? languageMatch[1] : definitionLanguage();
      const rest = languageMatch ? languageMatch[2] : value;
      const [textPart, sense] = rest.split(/\s*\(([^)]*)\)\s*$/);
      const gloss = {
        language,
        text: textPart.trim(),
        sense: sense?.trim() || null,
      };
      if (typed) Object.assign(typed, gloss);
      else glosses.push((typed = gloss));
      changed();
    };
    add.addEventListener("input", store);
    add.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "Escape" && typed) {
        add.value = "";
        store();
      }
      if (event.key !== "Enter") return;
      event.preventDefault();
      if (!typed) return;
      render();
      row.querySelector<HTMLInputElement>("input")?.focus();
    });
    row.append(
      add,
      text(
        "A sense in parentheses, such as great (in a property), is optional. A language prefix, such as fr: grand, sets the gloss language. Without one, the gloss keeps the current definition language.",
        "meta",
      ),
    );
  };
  render();
  return row;
}
/** The derivations of one place: source word, source place, exact definition, and explanation. */
function derivationEditor(
  place: DraftPlace,
  structured: boolean,
  changed: () => void,
  retain: RetainedRichField,
): HTMLElement {
  const box = el("div");
  const render = () => {
    box.replaceChildren(text(`Derivations of place ${place.index}`, "meta"));
    place.derivations.forEach((derivation, index) => {
      const n = index + 1;
      const row = el("div", {
        class: "place-grid",
        style: "margin-top:6px",
      });
      const word = field(
        `Source word of derivation ${n} for place ${place.index}`,
        {
          value: derivation.word,
          placeholder: "sinxa",
          wrapperClass: "",
          spellcheck: false,
          lang: "jbo",
        },
      );
      word.label.textContent = "Source word";
      word.label.append(
        el("span", {
          class: "sr",
          text: ` of derivation ${n} for place ${place.index}`,
        }),
      );
      word.input.addEventListener("input", () => {
        derivation.word = word.input.value;
        refreshMapping();
        changed();
      });
      const number = field(
        `Source place of derivation ${n} for place ${place.index}`,
        {
          value: derivation.place === null ? "" : String(derivation.place),
          type: "number",
          placeholder: "1",
          wrapperClass: "",
          hint: "Required. A word alone does not name a place.",
        },
      );
      number.label.textContent = "Source place";
      number.label.append(
        el("span", {
          class: "sr",
          text: ` of derivation ${n} for place ${place.index}`,
        }),
      );
      number.input.min = "1";
      number.input.max = "65535";
      number.input.addEventListener("input", () => {
        const value = number.input.value.trim();
        derivation.place = /^\d{1,5}$/.test(value) ? Number(value) : null;
        refreshMapping();
        changed();
      });
      const definition = field(
        `Source definition of derivation ${n} for place ${place.index}`,
        {
          value: derivation.definition ?? "",
          placeholder: "jve1:… (optional)",
          wrapperClass: "",
          spellcheck: false,
        },
      );
      definition.label.textContent = "Exact definition";
      definition.label.append(
        el("span", {
          class: "sr",
          text: ` of derivation ${n} for place ${place.index}`,
        }),
      );
      definition.input.addEventListener("input", () => {
        derivation.definition = definition.input.value.trim() || null;
        refreshMapping();
        changed();
      });
      const explanation = retain(
        derivation,
        "explanation",
        `Explanation of derivation ${n} for place ${place.index}`,
        {
          multiline: true,
          structured,
          local: false,
          rows: 2,
          value: derivation.explanation,
          wrapperClass: "span-3",
          placeholder: "optional, without place references",
        },
        () => derivation.explanation,
        (value) => {
          derivation.explanation = value;
          refreshMapping();
          changed();
        },
      );
      explanation.label.textContent = "Explanation";
      explanation.label.append(
        el("span", {
          class: "sr",
          text: ` of derivation ${n} for place ${place.index}`,
        }),
      );
      const mapping = el("p", {
        class: "meta span-3",
        text: `${derivation.word} ${derivation.place ?? "?"}${mappingKind(derivation.explanation) ? ` · ${mappingKind(derivation.explanation)}` : ""}`,
      });
      const refreshMapping = () => {
        mapping.textContent = `${derivation.word} ${derivation.place ?? "?"}${mappingKind(derivation.explanation) ? ` · ${mappingKind(derivation.explanation)}` : ""}`;
      };
      row.append(
        mapping,
        word.wrapper,
        number.wrapper,
        definition.wrapper,
        explanation.wrapper,
        button(
          "Remove",
          () => {
            place.derivations.splice(index, 1);
            changed();
            render();
          },
          {
            class: "btn btn-quiet",
            "aria-label": `Remove derivation ${n} for place ${place.index}`,
          },
        ),
      );
      box.append(row);
    });
    box.append(
      button(
        "Add a derivation",
        () => {
          place.derivations.push({
            word: "",
            definition: null,
            place: null,
            explanation: [],
          });
          changed();
          render();
          box.querySelector<HTMLInputElement>("input:last-of-type")?.focus();
        },
        {
          class: "btn btn-quiet",
          "aria-label": `Add a derivation for place ${place.index}`,
          style: "margin-top:6px;",
        },
      ),
    );
  };
  render();
  return box;
}

/** Each constraint keeps its paragraphs and rich nodes in a separate editor. */
function constraintEditor(
  values: RichText[],
  suffix: string,
  draft: Draft,
  changed: () => void,
  owner: Draft | DraftPlace,
  retain: RetainedRichField,
): HTMLElement {
  const box = el("div");
  const render = () => {
    box.replaceChildren();
    values.forEach((value, i) => {
      const ids = (owner.constraintIds ??= []);
      const key = (ids[i] ??= crypto.randomUUID());
      const input = retain(
        owner,
        `constraint:${key}`,
        `Constraint ${i + 1} ${suffix}`,
        {
          multiline: true,
          structured: () => draft.structured,
          places: () =>
            draft.frameMode === "none"
              ? []
              : draft.places.map((place) => place.index),
          operands: () => draft.operands.map((operand) => operand.id),
          rows: 2,
          value: value,
          wrapperClass: "",
        },
        () => values[i],
        (value) => {
          values[i] = value;
          owner.parentConstraints = owner.parentConstraints?.filter(
            (id) => id !== key,
          );
          changed();
        },
      );
      box.append(
        input.wrapper,
        ...(isParentConstraint(owner, i)
          ? [p("From the original", "meta")]
          : []),
        button(
          `Remove constraint ${i + 1} ${suffix}`,
          () => {
            values.splice(i, 1);
            owner.constraintIds?.splice(i, 1);
            changed();
            render();
          },
          { class: "btn btn-quiet" },
        ),
      );
    });
    box.append(
      button(
        `Add a constraint ${suffix}`,
        () => {
          values.push([]);
          changed();
          render();
        },
        { class: "btn btn-quiet" },
      ),
    );
  };
  render();
  return box;
}

/**
 * One value per row, with Add and Remove. No join or split rewrites a value, so
 * commas, empty strings and padding survive. A box that the author left or made
 * empty stays out of the array, and typed text loses its outer spaces. So an
 * empty value in the array comes from the parent, until the author edits its row.
 */
export function stringListEditor(
  get: () => string[],
  opts: {
    rowLabel: (n: number) => string;
    addLabel: string;
    hint?: string;
    placeholder?: string;
    changed: () => void;
  },
): { element: HTMLElement; refresh: () => void } {
  const box = el("div", { class: "stack" });
  const holder = el("div", { class: "stack" });
  /** The value of each row, or null for a row that signs nothing. */
  let rows: { value: string | null }[] = [];
  const store = () => {
    const values = get();
    values.splice(
      0,
      values.length,
      ...rows.flatMap((row) => (row.value === null ? [] : [row.value])),
    );
    opts.changed();
  };
  const addRow = (value: string | null) => {
    const row = { value };
    rows.push(row);
    const name = opts.rowLabel(rows.length);
    const f = field(name, {
      value: value ?? "",
      wrapperClass: "",
      placeholder: opts.placeholder,
    });
    f.wrapper.style.flex = "1 1 auto";
    const inherited =
      value !== null && !value.trim() ? p("From the original", "meta") : null;
    f.input.addEventListener("input", () => {
      row.value = f.input.value.trim() || null;
      inherited?.remove();
      store();
    });
    holder.append(
      el(
        "div",
        { style: "display:flex;gap:8px;align-items:flex-end" },
        f.wrapper,
        inherited,
        button(
          `Remove ${name}`,
          () => {
            rows = rows.filter((other) => other !== row);
            store();
            render(rows.map((other) => other.value));
          },
          { class: "btn btn-quiet" },
        ),
      ),
    );
    return f.input;
  };
  const render = (values: (string | null)[]) => {
    rows = [];
    holder.replaceChildren();
    // An empty list still offers one row to type in.
    for (const value of values.length ? values : [null]) addRow(value);
  };
  render(get());
  box.append(holder);
  if (opts.hint) box.append(p(opts.hint, "hint"));
  box.append(
    el(
      "div",
      { class: "actions" },
      button(opts.addLabel, () => addRow(null).focus(), {
        class: "btn btn-quiet",
      }),
    ),
  );
  return {
    element: box,
    // Typing in this editor refreshes the page around it. The focused row stays.
    refresh: () => {
      if (!holder.contains(document.activeElement)) render(get());
    },
  };
}
