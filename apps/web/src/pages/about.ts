/** About: what this dictionary is and what this server offers. */
import { el, p, link, text } from "../lib/dom.ts";
import type { RenderContext, Route } from "../app/router.ts";
import type { App } from "../app/context.ts";
import { getCapabilities, httpsUrl, selfPeer } from "../data/api.ts";

export async function aboutPage(
  _route: Route,
  context: RenderContext,
  _app: App,
) {
  const { main } = context;
  context.title("About");
  main.className = "";
  main.append(
    el("h1", { class: "page", text: "About jbovlacku" }),
    el(
      "div",
      { class: "stack", style: "margin-top:12px" },
      p(
        "Jbovlacku is a Lojban dictionary without a central editor. Contributors sign definitions, rafsi assignments, and judgments with their own keys. Readers choose whose judgments order the results they see.",
      ),
      p(
        "Independent servers exchange the same signed records. A word page shows every definition with its author and its score under the selected trust view. No definition is official by protocol.",
      ),
      p(
        "When you publish through this app, you release your own text under CC0 1.0. This covers definitions, revisions, rafsi rationales, profiles, and report explanations. Records from other apps can have other terms. Imported text keeps the terms of its source. Its rights or its author can be unknown. Each definition shows its own terms.",
      ),
    ),
  );
  main.append(el("h2", { class: "section", text: "This server" }));
  let loaded = false;
  let sourceUrl: string | null = null;
  try {
    const capabilities = await getCapabilities({ signal: context.signal });
    if (!context.live()) return;
    loaded = true;
    if (httpsUrl(capabilities.source_url))
      sourceUrl = capabilities.source_url;
    main.append(
      p(
        `${capabilities.server_id} at ${selfPeer.label}. Format version ${capabilities.versions.join(", ")}.`,
        "small",
      ),
      ...(httpsUrl(capabilities.policy_url)
        ? [
            el(
              "p",
              { class: "small" },
              text("Admission policy: "),
              link(capabilities.policy_url, capabilities.policy_url, {
                class: "touch-link",
                rel: "noopener noreferrer",
                target: "_blank",
              }),
            ),
          ]
        : []),
      p(`Accepted body kinds: ${capabilities.body_kinds.join(", ")}.`, "meta"),
    );
  } catch {
    if (!context.live()) return;
    main.append(p("Server details are unavailable right now.", "small"));
  }
  const sourceHeading = el("h2", {
    id: "source",
    class: "section",
    text: "Source and notices",
  });
  main.append(
    sourceHeading,
    p(
      "Jbovlacku software is licensed under the GNU Affero General Public License, version 3 (AGPL-3.0-only). Third-party components and bundled fonts keep their own licenses.",
      "small",
    ),
    ...(!loaded
      ? [p("The source address of this server did not load.", "small")]
      : []),
    el(
      "p",
      {
        class: "small",
        style:
          "display:flex;flex-wrap:wrap;align-items:center;column-gap:6px;row-gap:4px",
      },
      ...(sourceUrl !== null
        ? [
            link("Source code", sourceUrl, {
              class: "touch-link",
              rel: "noopener noreferrer",
              target: "_blank",
            }),
            text("·"),
          ]
        : []),
      link("Software license", "/notices/LICENSE.txt", {
        class: "touch-link",
        rel: "noopener noreferrer",
        target: "_blank",
      }),
      text("·"),
      link("Third-party notices", "/notices/", {
        class: "touch-link",
        rel: "noopener noreferrer",
        target: "_blank",
      }),
    ),
    p("This is a local prototype. It is not a public service.", "meta"),
  );
  if (location.hash === "#source") {
    sourceHeading.tabIndex = -1;
    if (context.focus(sourceHeading)) sourceHeading.scrollIntoView();
  }
}
