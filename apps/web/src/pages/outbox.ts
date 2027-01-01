/** Not delivered: unfinished records, retries, stop, export, and resume. */
import { el, p, link, text, button, download } from "../lib/dom.ts";
import { clockTime, dayMonth } from "../lib/format.ts";
import { actsOn, redraw } from "../lib/redraw.ts";
import type { RenderContext, Route } from "../app/router.ts";
import type { App } from "../app/context.ts";
import {
  announce,
  outboxModel,
  recipientLabel,
  type OutboxControl,
  type OutboxRow,
} from "../data/delivery-summary.ts";
import type { Envelope } from "../model/types.ts";
import {
  exportLines,
  labelIndex,
  ownEvidence,
  resolvedLabel,
  type OutboxItem,
} from "../data/store.ts";

export async function outboxPage(
  _route: Route,
  context: RenderContext,
  app: App,
) {
  const { main } = context;
  context.title("Not delivered");
  main.className = "surface-outbox";
  if (!app.session.storageAvailable) {
    main.append(
      el("h1", { class: "page", text: "Not delivered" }),
      p(
        "Browser storage is unavailable, so no local records can be shown.",
        "notice",
      ),
    );
    return;
  }
  const heading = el("h1", {
    class: "page",
    text: "Not delivered",
    tabindex: "-1",
  });
  main.append(heading);
  const intro = el("p", { class: "muted", style: "margin:6px 0 20px" });
  const list = el("ol", { "aria-label": "Unfinished records" });
  const empty = el("p", { class: "small" });
  const readProblem = el("div", { class: "notice", hidden: true });
  let currentItems: OutboxItem[] = [];
  // Null after a failed read. Undefined before the first read ended.
  let own: Envelope[] | null | undefined;
  let unreadable = false;
  const model = (items = currentItems) =>
    outboxModel(
      items.map((item) => app.delivery.summary(item)),
      own ?? null,
    );
  /** The rows for a file. Another window can have signed since the last read. */
  const stored = () => app.delivery.items().catch(() => currentItems);
  const exportActive = button(
    "Save them as a file",
    async () =>
      download(
        `jbovlacku-undelivered-${Date.now()}.jsonl`,
        exportLines(model(await stored()).file.items),
        "application/x-ndjson",
      ),
    { class: "btn btn-quiet" },
  );
  const before = el("span");
  const after = el("span");
  const exportLine = el(
    "p",
    { class: "small", style: "margin-top:16px", hidden: true },
    before,
    exportActive,
    after,
  );
  main.append(readProblem, intro, list, empty, exportLine);
  const retained = el("details", {
    class: "disclosure",
    style: "margin-top:24px",
    hidden: true,
  });
  const retainedSummary = el("summary");
  const retainedBody = el("div", { class: "body" });
  const exportAll = button(
    "Export every retained record",
    async () =>
      download(
        `jbovlacku-records-${Date.now()}.jsonl`,
        exportLines(await stored()),
        "application/x-ndjson",
      ),
    { class: "btn btn-quiet" },
  );
  retained.append(
    retainedSummary,
    retainedBody,
    el("div", { class: "actions", style: "margin-top:8px" }, exportAll),
  );
  main.append(retained);
  /**
   * Does what a control says to the newest state of its record. A button stays
   * while the list changes, so it holds only the ID of the record.
   */
  const act = async (name: OutboxControl, id: string) => {
    const row = model().rows.find(({ record }) => record.row.id === id);
    if (!row?.controls.includes(name)) return;
    const { delivery } = app;
    switch (name) {
      case "try":
        if (row.busy) return;
        return app.announce(announce.tryNow(await delivery.tryNow(id)));
      case "stop":
        return app.announce(announce.stop(await delivery.stop(id)));
      case "resume":
        return app.announce(announce.resume(await delivery.resume(id)));
      case "export":
        return download(
          `jbovlacku-record-${id.slice(5, 17)}.jsonl`,
          row.record.row.transport + "\n",
          "application/x-ndjson",
        );
      case "discard": {
        if (
          !confirm(
            "Discard this local signed record and its receipts? This cannot be undone. This does not retract a copy that a server already holds.",
          )
        )
          return;
        const result = await delivery.discard(id);
        if (!result.error) app.own.invalidate();
        app.announce(announce.discard(result));
      }
    }
  };
  const render = () => {
    if (!context.live() || own === undefined) return;
    const items = currentItems;
    const failed = unreadable;
    const { rows, reasons, file, delivered } = model();
    const focused = document.activeElement as HTMLElement | null;
    const focusId = focused?.closest<HTMLElement>("[data-outbox-record]")
      ?.dataset.outboxRecord;
    const nodes = rows.map((entry) => row(entry, act));
    // A change above or below a pressed control can move it too. So the rest
    // of the page follows the list.
    redraw(list, nodes, () => {
      rows.forEach(({ busy }, index) =>
        list.children[index]
          .querySelector('[data-outbox-action="try"]')
          ?.setAttribute("aria-disabled", String(busy)),
      );
      readProblem.hidden = !failed;
      intro.hidden = exportLine.hidden = rows.length === 0;
      intro.textContent = reasons;
      empty.textContent = rows.length || failed ? "" : "No unfinished records.";
      before.textContent = file.before;
      after.textContent = file.after;
      retainedSummary.textContent = `Retained records (${delivered.length} delivered)`;
      retained.hidden = delivered.length === 0;
      redraw(retainedBody, retainedRecords(items, delivered));
      // The focused control can leave with its row or its state. A press that
      // held back this draw can have moved the focus since then.
      if (
        !focusId ||
        focused!.isConnected ||
        document.activeElement !== document.body
      )
        return;
      const replacement = [
        ...main.querySelectorAll<HTMLElement>("[data-outbox-record]"),
      ].find((node) => node.dataset.outboxRecord === focusId);
      const next = replacement?.querySelector<HTMLElement>("button, a");
      (next && (!retained.contains(next) || retained.open)
        ? next
        : heading
      ).focus();
    });
  };
  readProblem.append(
    p("This browser could not read the saved records."),
    button("Retry reading", () => app.delivery.invalidate(), { class: "btn" }),
  );
  const unsubscribe = app.delivery.watch(async (items, failed, kind) => {
    currentItems = items;
    unreadable = failed;
    // Discard needs the graph of the own history. It is as old as the list.
    if (kind === "all" || (kind === "unreadable" && own === undefined))
      own = await Promise.all([app.store.list<Envelope>("ownhistory"), app.store.ownPages(ownEvidence)])
        .then((rows) => rows.flat(), () => null);
    render();
  });
  context.signal.addEventListener("abort", () => unsubscribe());
}
/** The last delivered records, and a line for a browser without records. */
function retainedRecords(items: OutboxItem[], delivered: OutboxItem[]) {
  if (!items.length) return [p("No signed records in this browser.", "small")];
  if (!delivered.length) return [];
  const labels = labelIndex(items);
  const ol = el("ol", { class: "small" });
  for (const item of delivered.slice(-50).reverse()) {
    const { subject, action, href } = resolvedLabel(item, labels);
    const li = el("li", { class: "row", "data-outbox-record": item.id });
    li.append(
      el(
        "span",
        { class: "t" },
        el(
          "span",
          {},
          el("strong", { text: subject }),
          text(` ${action}`, "meta"),
        ),
        el("small", {
          text: Object.entries(item.peers)
            .map(
              ([peerId, peer]) =>
                `${recipientLabel(item, peerId)}: delivered${peer.receipt ? `, interpretation ${peer.receipt.interpretation}` : ""}`,
            )
            .join(" · "),
        }),
      ),
    );
    if (href) li.append(link("open", href, { class: "small" }));
    ol.append(actsOn(li, item.id));
  }
  return [ol];
}
const CONTROLS: Record<OutboxControl, string> = {
  try: "Try now",
  stop: "Stop retrying",
  resume: "Resume",
  export: "Save as file",
  discard: "Discard",
};
function row(
  { record, label, lines, controls }: OutboxRow,
  act: (name: OutboxControl, id: string) => unknown,
) {
  const item = record.row;
  const li = el("li", { class: "row", "data-outbox-record": item.id });
  const info = el("span", { class: "t" });
  const signed = item.signedAt ? new Date(item.signedAt) : null;
  const when = signed
    ? Date.now() - signed.getTime() < 20 * 3600 * 1000
      ? clockTime(signed)
      : dayMonth(signed)
    : "";
  info.append(
    el(
      "span",
      {},
      el(
        "strong",
        { style: "font-weight:650;font-size:17px" },
        label.href.startsWith("/virtual-definition/")
          ? link(label.subject, label.href)
          : el("bdi", { text: label.subject }),
      ),
      text(` ${label.action}${when ? ` · ${when}` : ""}`, "meta"),
    ),
    ...lines.map((line) => el("small", { text: line })),
  );
  li.append(
    info,
    ...controls.map((name) =>
      button(CONTROLS[name], () => act(name, item.id), {
        class: `btn${name === "try" || name === "resume" ? "" : " btn-quiet"}`,
        "data-outbox-action": name,
      }),
    ),
  );
  // Every control of the row acts on this record and on nothing else.
  return actsOn(li, item.id);
}
