import { onePress } from "../lib/double-press.ts";
import type { App } from "../app/context.ts";
import { expandFocus } from "../app/focus.ts";
import {
  navigate,
  rememberState,
  routes,
  type RenderContext,
} from "../app/router.ts";
import {
  RequestError,
  getCapabilities,
  getManifest,
  loadDefinition,
  selfPeer,
} from "../data/api.ts";
import {
  embeddingProfiles,
  semanticSearch,
  type SemanticContext,
  type EmbeddingProfile,
  type SemanticResult,
} from "../data/semantic-search.ts";
import { button, describe, el, icon, link, p } from "../lib/dom.ts";
import { retryTime } from "../lib/format.ts";
import { richTextToText } from "../model/richtext.ts";
import {
  eventId,
  hashId,
  wordIdValid,
  type SearchHit,
} from "../model/types.ts";
import { wordId } from "../../../../packages/core/src/browser.ts";

import {
  meaningSearchDataScope as dataScope,
  meaningSearchTask as task,
  meaningSearchConsented,
  meaningSearchScope,
  onMeaningSearchOff,
  saveMeaningSearchOff,
} from "./meaning-privacy.ts";
interface SavedMeaning {
  query: string;
  language: string;
  snapshot: string;
  view: string;
  choice: string | null;
  profile: string;
  profileInfo: EmbeddingProfile;
  provider: string;
  scope: string;
  result: SemanticResult;
  count: number;
  displayed: { position: number; hit: SearchHit }[];
}
function savedMeaning(
  query: string,
  language: string,
  choice: string | null,
): SavedMeaning | null {
  const saved = history.state?.dictionaryMeaning as SavedMeaning | undefined;
  if (
    !saved ||
    saved.query !== query ||
    saved.language !== language ||
    saved.choice !== choice ||
    !hashId(saved.snapshot) ||
    !eventId(saved.view) ||
    !hashId(saved.profile) ||
    saved.profileInfo?.id !== saved.profile ||
    typeof saved.provider !== "string" ||
    typeof saved.scope !== "string" ||
    !saved.result ||
    saved.result.snapshot !== saved.snapshot ||
    saved.result.view !== saved.view ||
    saved.result.profile !== saved.profile ||
    !Array.isArray(saved.result.hits) ||
    saved.result.hits.length > 100 ||
    !Number.isSafeInteger(saved.count) ||
    saved.count < 0 ||
    saved.count > saved.result.hits.length ||
    !Array.isArray(saved.displayed) ||
    saved.displayed.length > saved.count ||
    saved.displayed.some(
      (row, index) =>
        !Number.isSafeInteger(row.position) ||
        row.position < 0 ||
        row.position >= saved.count ||
        saved.displayed
          .slice(0, index)
          .some((prior) => prior.position === row.position) ||
        !wordIdValid(row.hit?.word_id) ||
        row.hit.word_id !== saved.result.hits[row.position]?.word ||
        row.hit.definitions?.[0] !== saved.result.hits[row.position]?.event,
    )
  )
    return null;
  return saved;
}

const busyCodes = new Set([
  "embedding_busy",
  "billing_network_busy",
  "billing_pending",
]);
/** Meaning search has its own inline consent and never blocks lexical results. */
export async function meaningSearchGroup(
  host: HTMLElement,
  query: string,
  language: string,
  pinned: SemanticContext | null,
  choice: string | null,
  app: App,
  context: RenderContext,
  renderHit: (hit: SearchHit, source: SemanticContext) => HTMLElement,
  expansion: {
    busy: () => boolean;
    run: (work: () => Promise<void>) => Promise<void>;
    changed: () => void;
    summary: (message: string) => void;
  },
) {
  if (
    !context.live() ||
    app.session.preferences.useAiAssistance === false ||
    app.session.preferences.useMeaningSearch === false
  )
    return;
  const group = el("section", {
    class: "result-group",
    "aria-labelledby": "meaning-heading",
  });
  group.hidden = true;
  host.append(group);
  const canceled = new AbortController();
  const signal = AbortSignal.any([context.signal, canceled.signal]);
  const live = () => context.live() && !signal.aborted;
  let consentVersion = 0;
  let savingConsent = false;
  let savingOff = false;
  let declined = false;
  let consentActions:
    | { accept: HTMLButtonElement; off: HTMLButtonElement }
    | undefined;
  const refreshConsentActions = () => {
    if (!consentActions) return;
    consentActions.accept.disabled = savingConsent || savingOff;
    consentActions.off.disabled = savingOff;
  };
  const unsubscribeOff = onMeaningSearchOff(context, (pending) => {
    savingOff = pending;
    if (pending) consentVersion++;
    refreshConsentActions();
  });
  const unsubscribe = app.session.subscribe(() => {
    if (
      app.session.preferences.useAiAssistance === false ||
      app.session.preferences.useMeaningSearch === false
    ) {
      canceled.abort();
      group.remove();
      expansion.summary("");
      expansion.changed();
    }
  });
  context.signal.addEventListener("abort", unsubscribe, { once: true });
  context.signal.addEventListener("abort", unsubscribeOff, { once: true });
  try {
    let saved =
      !context.update?.depth && (context.restoringHistory || context.readRetryAttempt || context.again)
        ? savedMeaning(query, language, choice)
        : null;
    const consented = (provider: string, scope: string) =>
      meaningSearchConsented(app, provider, scope);
    if (saved && !consented(saved.provider, saved.scope)) saved = null;
    let source: SemanticContext;
    let profile: EmbeddingProfile;
    let provider: string;
    let scope: string;
    let server: string;
    if (saved) {
      source = { snapshot: saved.snapshot, view: saved.view };
      profile = saved.profileInfo;
      provider = saved.provider;
      scope = saved.scope;
      server = selfPeer.label;
    } else {
      const capabilities = await getCapabilities({ signal });
      if (!live() || !capabilities.features.semantic_search) return;
      if (pinned) source = pinned;
      else {
        const manifest = context.update?.manifest ?? await getManifest({ signal });
        const view = choice ?? manifest.view;
        if (!view || !eventId(view)) return;
        source = { snapshot: manifest.snapshot, view };
      }
      const profiles = await embeddingProfiles(source, language, { signal });
      const available = profiles.find(
        (item) =>
          item.query_available &&
          capabilities.embedding_profiles.includes(item.id),
      );
      if (!live() || !available) return;
      profile = available;
      provider = profile.label;
      scope = meaningSearchScope(capabilities.server_id, profile.id);
      server = `${selfPeer.label} (${capabilities.server_id})`;
    }
    if (!live()) return;
    const status = el("span", { class: "count", tabindex: "-1" });
    const body = el("div");
    group.append(
      el(
        "div",
        { class: "result-group-heading" },
        el("h2", {
          id: "meaning-heading",
          text: "Similar in meaning",
        }),
        status,
      ),
      body,
    );
    group.hidden = false;
    const setStatus = (message: string, summary = message) => {
      if (status.textContent !== message) status.textContent = message;
      status.setAttribute("aria-label", summary);
      status.hidden = !message;
      expansion.summary(summary);
    };
    const allowed = () => consented(provider, scope);
    const run = async (focusAfter = false) => {
      if (!live() || !allowed() || declined || savingOff) return;
      const provenance = el(
        "details",
        { class: "disclosure small" },
        el("summary", {}, icon("chevron", "chev"), "Search source"),
        el(
          "div",
          { class: "body", style: "overflow-wrap:anywhere" },
          p(`Server: ${server}. Provider: ${provider}.`),
          p(`Meaning snapshot: ${source.snapshot}. View: ${source.view}.`),
          p(`Profile: ${profile.id}`),
          ...profile.limitations.map((limitation) => p(limitation)),
        ),
      );
      body.replaceChildren(provenance);
      setStatus("Searching for similar meanings.");
      try {
        const result =
          saved?.result ??
          (await semanticSearch(query, language, source, profile.id, {
            signal,
          }));
        if (!live()) return;
        if (result.coverage.pending || result.coverage.failed)
          provenance.before(
            p(
              `${result.coverage.indexed} of ${result.coverage.eligible} definitions are indexed. ${result.coverage.pending} ${result.coverage.pending === 1 ? "is" : "are"} pending indexing. ${result.coverage.failed} failed indexing.`,
              "meta",
            ),
          );
        const rows = el("div");
        const controls = el("div", { class: "end-line" });
        provenance.before(rows, controls);
        const displayed = new Map<number, SearchHit>(
          saved?.displayed.map((row) => [row.position, row.hit]),
        );
        let offset = 0;
        let loading = false;
        const remember = () =>
          rememberState({
            dictionaryMeaning: {
              query,
              language,
              ...source,
              choice,
              profile: profile.id,
              profileInfo: profile,
              provider,
              scope,
              result,
              count: offset,
              displayed: [...displayed].map(([position, hit]) => ({
                position,
                hit,
              })),
            } satisfies SavedMeaning,
          });
        const refresh = () => {
          group.setAttribute("aria-busy", String(loading));
          for (const retry of rows.querySelectorAll<HTMLButtonElement>(".meaning-retry"))
            retry.disabled = loading || expansion.busy();
          setStatus(
            `· ${displayed.size}${offset > displayed.size ? `, ${offset - displayed.size} unavailable` : ""}`,
            `${displayed.size} meaning ${displayed.size === 1 ? "result" : "results"}${offset > displayed.size ? `, ${offset - displayed.size} unavailable` : ""}.`,
          );
          controls.replaceChildren();
          if (offset < result.hits.length) {
            controls.append(
              p(loading ? "Loading more meaning results…" : `${result.hits.length - offset} more meaning results.`, "meta"),
            );
            for (const [label, limit] of [
              ["Show more", 20],
              ["Show all", 100],
            ] as const)
              controls.append(
                button(label, async (event) => {
                  if (loading || expansion.busy() || !live()) return;
                  const moveFocus = expandFocus(event.currentTarget, controls, context.focus);
                  const first = offset;
                  await expansion.run(() => reveal(limit));
                  const retry = Array.from(rows.children).slice(first)
                    .map((slot) => slot.querySelector<HTMLButtonElement>(".meaning-retry")).find(Boolean);
                  moveFocus(retry ?? rows.children[first]?.querySelector<HTMLElement>(".hw") ?? null);
                }),
              );
            for (const control of controls.querySelectorAll("button"))
              control.disabled = loading || expansion.busy();
          }
          if (offset === 100)
            controls.append(
              p(
                "Meaning search shows at most 100 definitions. Refine your search for other results.",
                "meta",
              ),
            );
        };
        const renderRow = (hit: SearchHit) => {
          const row = renderHit(hit, source);
          row.dataset.key = `meaning:${hit.definitions[0]}`;
          const permanent = link(
            "Matched definition",
            routes.definition(hit.definitions[0]),
            { class: "meta" },
          );
          const metadata = row.querySelector(".hit-attribution");
          if (metadata) metadata.append(permanent);
          else row.append(permanent);
          return row;
        };
        const readRow = async (position: number, slot: HTMLElement) => {
          const hit = result.hits[position];
          try {
            let retained = displayed.get(position);
            if (!retained) {
              const record = await loadDefinition(hit.event, source.snapshot, {
                signal,
              });
              if (!live()) return;
              if (
                !record.body ||
                record.body.language !== language ||
                wordId(record.body.word) !== hit.word
              )
                throw new Error("Meaning result definition is unavailable.");
              retained = {
                word: record.body.word,
                word_id: hit.word,
                definitions: [hit.event],
                definition_count: hit.definition_count,
                match: "token",
                preview: {
                  event: hit.event,
                  word_kind: record.body.classification.kind,
                  plain_text: Array.from(richTextToText(record.body.text))
                    .slice(0, 240)
                    .join(""),
                  full_text: richTextToText(record.body.text),
                  status: "active",
                },
              };
              displayed.set(position, retained);
            }
            slot.replaceChildren(renderRow(retained));
          } catch (error) {
            if (!live()) return;
            const notice = p(
              `Meaning result unavailable: ${describe(error)}`,
              "notice",
            );
            const retry = button("Retry reading", async (event) => {
              if (loading || expansion.busy() || !live()) return;
              const moveFocus = expandFocus(event.currentTarget, slot, context.focus);
              retry.disabled = true;
              await expansion.run(async () => {
                await readRow(position, slot);
                if (!live()) return;
                remember();
                refresh();
              });
              moveFocus(slot.querySelector<HTMLElement>(".hw,button"));
            }, { class: "btn meaning-retry", disabled: loading || expansion.busy() });
            slot.replaceChildren(notice, retry);
          }
        };
        const reveal = async (limit: number) => {
          if (loading || !live()) return;
          loading = true;
          refresh();
          try {
            const end = Math.min(result.hits.length, offset + limit);
            for (; offset < end; offset++) {
              const slot = el("div");
              rows.append(slot);
              await readRow(offset, slot);
              if (!live()) return;
            }
          } finally {
            loading = false;
            if (live()) {
              remember();
              refresh();
              expansion.changed();
            }
          }
        };
        const count = saved?.count ?? context.update?.depth?.meaning ?? 20;
        saved = null;
        await reveal(count);
        if (!result.hits.length)
          rows.append(p("No similar meanings in this index.", "small"));
      } catch (error) {
        if (!live()) return;
        saved = null;
        const recovery = el("div", { ...onePress, class: "stack-s" });
        if (
          error instanceof RequestError &&
          error.status === 429 &&
          error.retryAt !== null
        ) {
          const busy = busyCodes.has(error.code ?? "");
          const time = retryTime(error.retryAt, !busy);
          // A place is often free much earlier than the time of these codes.
          const line = busy
            ? `Meaning search is busy. Try again ${time}, or sooner.`
            : error.code === "billing_network_limit"
              ? `Meaning search is used up for your network ${time}.`
              : `Meaning search is not available ${time}.`;
          setStatus("", line);
          recovery.append(p(line, "notice"));
        } else setStatus(`Meaning search failed. ${describe(error)}`);
        if (!context.viewRefused?.()) {
          const temporary = error instanceof RequestError && error.status === 503;
          recovery.append(
            button(temporary ? "Retry reading" : "Try meaning search again", () => void run(true)),
          );
        }
        provenance.before(recovery);
      } finally {
        if (live()) {
          expansion.changed();
          if (focusAfter && document.activeElement === document.body)
            context.focus(body.querySelector<HTMLElement>(".hw,button") ?? status, { preventScroll: true });
        }
      }
    };
    const consent = (focus = false) => {
      consentVersion++;
      setStatus("", "");
      const notice = el("div", {
        class: "notice",
        role: "group",
        "aria-label": "Meaning search consent",
      });
      const accept = button(
        "Allow",
        async () => {
          if (!live() || savingConsent || savingOff) return;
          const current = ++consentVersion;
          declined = false;
          savingConsent = true;
          refreshConsentActions();
          try {
            if (!allowed())
              await app.session.setPreferences({
                aiConsents: [
                  ...app.session.preferences.aiConsents,
                  { provider, scope, tasks: [task], dataScope },
                ],
              });
            if (live() && current === consentVersion) await run(true);
          } catch (error) {
            if (live() && current === consentVersion) {
              setStatus(describe(error));
              expansion.changed();
            }
          } finally {
            savingConsent = false;
            refreshConsentActions();
          }
        },
        { ...onePress, "aria-label": "Allow meaning search" },
      );
      const turnOff = button("Turn off meaning search", async () => {
        if (!live() || savingOff) return;
        const writing = saveMeaningSearchOff(app, context);
        const current = consentVersion;
        try {
          await writing;
          if (context.live())
            navigate(location.pathname + location.search, { replace: true });
        } catch (error) {
          const failure = `The saved meaning search choice is unchanged. ${describe(error)}`;
          if (!live()) return;
          if (current === consentVersion) {
            setStatus(failure);
            expansion.changed();
          } else app.announce(failure);
        }
      }, onePress);
      consentActions = { accept, off: turnOff };
      refreshConsentActions();
      notice.append(
        p(
          `Find similar meanings too? Your search text goes to ${server} and ${provider}.`,
        ),
        el(
          "div",
          { class: "meaning-consent-actions" },
          accept,
          button(
            "Not now",
            () => {
              consentVersion++;
              declined = true;
              consentActions = undefined;
              setStatus("Meaning search is off for this page.");
              const enable = button("Enable meaning search", () =>
                consent(true), onePress,
              );
              body.replaceChildren(enable);
              enable.focus();
              expansion.changed();
            },
            { ...onePress, class: "btn btn-quiet" },
          ),
        ),
        el(
          "details",
          { class: "disclosure small" },
          el("summary", {}, icon("chevron", "chev"), "Details"),
          el(
            "div",
            { class: "body", style: "overflow-wrap:anywhere" },
            p(`Server: ${server}. Provider: ${provider}.`),
            p(`Profile: ${profile.id}`),
            p(
              "Task: find similar meanings. Dictionary fields sent: search query, definition language, snapshot, view, profile, and result limit of 100.",
            ),
            p(
              "The provider receives the search query for embedding. This browser remembers consent for this provider and scope for future search queries.",
            ),
            p(
              "Turn off meaning search here, or turn off AI assistance in Settings. Lojban and definition searches remain available.",
            ),
            turnOff,
          ),
        ),
      );
      body.replaceChildren(notice);
      if (focus) accept.focus();
    };
    if (allowed() && !savingOff && consentVersion === 0) {
      if ((context.restoringHistory || context.readRetryAttempt) && history.state?.dictionaryMeaning === null)
        body.append(button("Try meaning search again", () => void run(true), onePress));
      else await run();
    }
    else consent();
  } catch {
    group.remove();
  } finally {
    if (group.hidden) group.remove();
  }
}
