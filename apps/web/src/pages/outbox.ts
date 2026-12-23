/** Not delivered: unfinished records, retries, stop, export, and resume. */
import { el, p, link, text, button, describe, download } from "../lib/dom.ts";
import { clockTime, dayMonth } from "../lib/format.ts";
import type { RenderContext, Route } from "../app/router.ts";
import type { App } from "../app/context.ts";
import {
  outboxModel,
  recipientLabel,
  type OutboxControl,
  type OutboxRow,
} from "../data/delivery-summary.ts";
import type { Envelope } from "../model/types.ts";
import { labelIndex, resolvedLabel, type OutboxItem } from "../data/store.ts";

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
  const exportLine = el("p", {
    class: "small",
    style: "margin-top:16px",
    hidden: true,
  });
  main.append(readProblem, intro, list, empty, exportLine);
  let currentItems: OutboxItem[] = [];
  let undelivered: OutboxItem[] = [];
  const exportActive = button(
    "Save them as a file",
    async () =>
      download(
        `jbovlacku-undelivered-${Date.now()}.jsonl`,
        await app.delivery.exportLines(undelivered),
        "application/x-ndjson",
      ),
    { class: "btn btn-quiet" },
  );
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
        await app.delivery.exportLines(currentItems),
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
  // Null after a failed read. Undefined before the first read ended.
  let own: Envelope[] | null | undefined;
  let unreadable = false;
  const render = () => {
    if (!context.live() || own === undefined) return;
    const items = currentItems;
    readProblem.hidden = !unreadable;
    const focused = document.activeElement as HTMLElement | null;
    const focusedRow = focused?.closest<HTMLElement>("[data-outbox-record]");
    const focusId = focusedRow?.dataset.outboxRecord;
    const focusAction = focused?.dataset.outboxAction;
    const model = outboxModel(
      items.map((item) => app.delivery.summary(item)),
      own,
    );
    const { delivered } = model;
    undelivered = model.file.items;
    intro.hidden = model.rows.length === 0;
    intro.textContent = model.reasons;
    list.replaceChildren(...model.rows.map((entry) => row(app, entry)));
    empty.textContent =
      model.rows.length || unreadable ? "" : "No unfinished records.";
    exportLine.hidden = model.rows.length === 0;
    exportLine.replaceChildren(
      text(model.file.before),
      exportActive,
      text(model.file.after),
    );
    retainedSummary.textContent = `Retained records (${delivered.length} delivered)`;
    retained.hidden = delivered.length === 0;
    const labels = labelIndex(items);
    const nodes: Node[] = [];
    if (delivered.length) {
      const ol = el("ol", { class: "small" });
      for (const item of delivered.slice(-50).reverse()) {
        const li = el("li", { class: "row", "data-outbox-record": item.id });
        li.append(
          el(
            "span",
            { class: "t" },
            el(
              "span",
              {},
              el("strong", { text: resolvedLabel(item, labels).subject }),
              text(` ${resolvedLabel(item, labels).action}`, "meta"),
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
          link("open", item.label.href, {
            class: "small",
            "data-outbox-action": "open",
          }),
        );
        ol.append(li);
      }
      nodes.push(ol);
    }
    if (!items.length)
      nodes.push(p("No signed records in this browser.", "small"));
    retainedBody.replaceChildren(...nodes);
    // Keep the disclosure and restore a replaced control without moving focus
    // away from any control that survived this update.
    if (focused && !focused.isConnected && focusId) {
      const replacement = [
        ...main.querySelectorAll<HTMLElement>("[data-outbox-record]"),
      ].find((node) => node.dataset.outboxRecord === focusId);
      const control = [
        ...(replacement?.querySelectorAll<HTMLElement>(
          "[data-outbox-action]",
        ) ?? []),
      ].find((node) => node.dataset.outboxAction === focusAction);
      const nextFocus =
        control ?? replacement?.querySelector<HTMLElement>("button, a");
      (nextFocus && (!retained.contains(nextFocus) || retained.open)
        ? nextFocus
        : heading
      ).focus();
    }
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
      own = await app.store.list<Envelope>("ownhistory").catch(() => null);
    render();
  });
  context.signal.addEventListener("abort", () => unsubscribe());
}
function row(app: App, { record, label, lines, controls }: OutboxRow) {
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
        el("bdi", { text: label.subject }),
      ),
      text(` ${label.action}${when ? ` · ${when}` : ""}`, "meta"),
    ),
    ...lines.map((line) => el("small", { text: line })),
  );
  li.append(info, ...controls.map((name) => control(app, item, name)));
  return li;
}
function control(app: App, item: OutboxItem, name: OutboxControl) {
  const quiet = {
    class: "btn btn-quiet",
    "data-outbox-action": name,
  };
  switch (name) {
    case "resume":
      return button(
        "Resume",
        async () => {
          try {
            await app.delivery.resume(item.id);
            app.announce(
              "Delivery resumed with the same signed bytes and recipients.",
            );
          } catch (error) {
            app.announce(
              app.delivery.hasPendingWrite(item.id)
                ? "This browser still needs to save a delivery result. The row shows the latest state."
                : describe(error),
            );
          }
        },
        { ...quiet, class: "btn" },
      );
    case "export":
      return button(
        "Save as file",
        () =>
          download(
            `jbovlacku-record-${item.id.slice(5, 17)}.jsonl`,
            item.transport + "\n",
            "application/x-ndjson",
          ),
        quiet,
      );
    case "discard":
      return button(
        "Discard",
        async () => {
          if (
            !confirm(
              "Discard this local signed record and its receipts? This cannot be undone. This does not retract a copy that a server already holds.",
            )
          )
            return;
          try {
            await app.delivery.discard(item.id);
            app.own.invalidate();
            app.announce(
              "Discarded the local signed record and its receipts. Server copies stay public.",
            );
          } catch (error) {
            app.announce(describe(error));
          }
        },
        quiet,
      );
    case "stop":
      return button(
        "Stop retrying",
        async () => {
          // A Stop that did not save leaves automatic delivery active. Say so.
          try {
            await app.delivery.stop(item.id);
          } catch (error) {
            app.announce(`Stop did not take effect. ${describe(error)}`);
            return;
          }
          app.announce(
            "Stopped. The signed record and its receipts stay in this browser. Stop affects only this record. Records that depend on it keep their own state; use the controls on their rows. This does not retract a public record or cancel a request already in flight.",
          );
        },
        quiet,
      );
    case "try": {
      const tryNow = button(
        "Try now",
        async () => {
          if (tryNow.getAttribute("aria-disabled") === "true") return;
          tryNow.setAttribute("aria-disabled", "true");
          try {
            const result = await app.delivery.tryNow(item.id);
            const after = result ? app.delivery.summary(result) : null;
            app.announce(
              !after
                ? "This record is no longer in this browser's outbox."
                : after.delivered
                  ? "Delivered."
                  : after.accepted
                    ? "The server accepted this record. This browser still needs to save the receipt."
                    : after.saving
                      ? "This browser still needs to save a delivery result. The row shows the next step."
                      : after.unconfirmed
                        ? "Delivery is unconfirmed. The row shows the next step."
                        : "Still not delivered. The row shows the latest outcome.",
            );
          } catch (error) {
            // A result that still needs saving is not a delivery failure.
            app.announce(
              app.delivery.hasPendingWrite(item.id)
                ? "This browser could not save a delivery result yet. It keeps trying. The row shows the next step."
                : describe(error),
            );
          } finally {
            tryNow.removeAttribute("aria-disabled");
          }
        },
        { ...quiet, class: "btn" },
      );
      return tryNow;
    }
  }
}
