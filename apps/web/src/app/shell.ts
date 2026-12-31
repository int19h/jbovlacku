/**
 * The shared shell: header with search, "Add a word", the delivery marker,
 * and the identity link; the footer; and the status region.
 */
import { el, link, icon, sr, text, append, button } from "../lib/dom.ts";
import { navigate, routes, type Route } from "./router.ts";
import type { Session } from "./session.ts";
import type { DeliveryEngine } from "../data/delivery.ts";
import { headerModel } from "../data/delivery-summary.ts";
import { shortIdentity } from "../lib/format.ts";
import type { OutboxItem } from "../data/store.ts";

export interface Shell {
  main: HTMLElement;
  notices: HTMLElement;
  resetNoticeSpace: () => void;
  status: HTMLElement;
  /** Use "off" when an inline alert already reads the same text. */
  announce: (message: string, live?: "polite" | "off") => void;
  searchInput: HTMLInputElement;
  setViewLabel: (label: string) => void;
  /** Called when the search query changes while typing. */
}
export function buildShell(
  root: HTMLElement,
  session: Session,
  delivery: DeliveryEngine,
): Shell {
  const header = el("header", { class: "header" });
  const inner = el("div", { class: "header-inner" });
  const wordmark = link("jbovlacku", "/", { class: "wordmark" });
  const form = el("form", {
    role: "search",
    class: "search-form",
    action: "/search",
  });
  const searchInput = el("input", {
    id: "q",
    name: "q",
    type: "search",
    class: "search-input",
    autocomplete: "off",
    spellcheck: "false",
    placeholder: "Search words and meanings",
  });
  const clear = el(
    "button",
    {
      type: "button",
      class: "btn btn-quiet search-clear",
      "aria-label": "Clear search",
    },
    icon("close", "", 18),
  );
  clear.hidden = true;
  append(
    form,
    el("label", { for: "q", class: "sr", text: "Search words and meanings" }),
    icon("search", "search-icon", 20),
    searchInput,
    clear,
  );
  // Typing changes nothing but the field. The address and the results change on submit.
  searchInput.addEventListener("input", () => {
    clear.hidden = !searchInput.value;
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    navigate(
      routes.search(searchInput.value, session.preferences.definitionLanguage),
    );
  });
  clear.addEventListener("click", () => {
    searchInput.value = "";
    clear.hidden = true;
    searchInput.focus();
    if (location.pathname === "/search" || location.pathname === "/") {
      navigate(routes.search("", session.preferences.definitionLanguage), {
        replace: true,
      });
    }
  });
  const tools = el("div", { class: "header-tools" });
  const add = link(null, routes.add, { class: "btn btn-primary" });
  append(add, icon("plus", "", 18), text("Add a word"));
  const marker = link(null, routes.outbox, { class: "id-link undelivered" });
  const markerCount = el("span", { class: "count" });
  marker.append(icon("warn", "", 20), markerCount);
  marker.hidden = true;
  const identityLink = link(null, routes.localIdentity, { class: "id-link" });
  append(tools, add, marker, identityLink);
  append(inner, wordmark, form, tools);
  header.append(inner);
  const main = el("main", { id: "main" });
  const status = el("div", {
    class: "status",
    role: "status",
    "aria-live": "polite",
  });
  const footer = el("footer", { class: "footer" });
  const viewLink = link("Trust: site view", routes.trust);
  const footerInner = el(
    "div",
    { class: "footer-inner" },
    viewLink,
    link("Recent", routes.recent),
    link("Settings", routes.preferences),
    link("About", routes.about),
    link("Source", routes.source),
  );
  footer.append(footerInner);
  const recovered = el("section", {
    class: "shell-notice",
    "aria-label": "Rediscovered public record",
    "aria-live": "polite",
    hidden: true,
  });
  const notices = el("div", { class: "shell-notices" }, recovered);
  root.replaceChildren(header, main, notices, status, footer);
  const keepVisible = (limit = innerHeight) => {
    const active = document.activeElement;
    if (!notices.offsetHeight || !active || !root.contains(active) ||
        active.closest("dialog[open], h1") || getComputedStyle(notices).position !== "fixed") return;
    const box = notices.getBoundingClientRect();
    const { top, bottom } = active.getBoundingClientRect();
    if (notices.contains(active)) {
      notices.scrollTop += bottom > box.bottom ? Math.min(top - box.top, bottom - box.bottom) : top < box.top ? top - box.top : 0;
      return;
    }
    if (bottom > box.top && top > 0 && top < limit) scrollBy(0, Math.min(top, bottom - box.top));
  };
  let noticeHeight = 0, noticeSpace = 0, noticeTop = Infinity, viewHeight = innerHeight;
  const setSpace = (px: number) => ((noticeSpace = px) ? document.documentElement.style.setProperty("--shell-space", `${px}px`) : document.documentElement.style.removeProperty("--shell-space"));
  const fixedHeight = () => (getComputedStyle(notices).position === "fixed" ? notices.offsetHeight : 0);
  const syncNotices = () => {
    const next = fixedHeight();
    const nextTop = next ? innerHeight - next : Infinity;
    if (next !== noticeHeight)
      (noticeHeight = next) ? document.documentElement.style.setProperty("--shell-notices", `${next}px`) : document.documentElement.style.removeProperty("--shell-notices");
    if (next > noticeSpace) setSpace(next);
    if (nextTop < noticeTop || notices.contains(document.activeElement)) keepVisible(Math.min(noticeTop, viewHeight));
    noticeTop = nextTop;
    viewHeight = innerHeight;
  };
  new ResizeObserver(syncNotices).observe(notices);
  new MutationObserver(syncNotices).observe(notices, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
  addEventListener("resize", syncNotices);
  matchMedia("(max-height: 16em)").addEventListener("change", syncNotices);
  root.addEventListener("focusin", () => requestAnimationFrame(() => keepVisible()));
  const showRediscovery = async (identity = session.identity) => {
    if (!session.storageAvailable || !identity) return;
    const ids = await session.store
      .takeOwnRediscoveries(identity)
      .catch(() => []);
    if (!ids.length) return;
    recovered.hidden = false;
    recovered.replaceChildren(
      el("p", {
        text:
          ids.length === 1
            ? "A record you discarded from this browser reached a server after all. It is part of your public history."
            : "Records you discarded from this browser reached a server after all. They are part of your public history.",
      }),
      button(
        "Dismiss",
        () => {
          recovered.hidden = true;
        },
        { class: "btn btn-quiet" },
      ),
    );
  };
  session.store.onOwnRediscovery = (identity) => {
    void showRediscovery(identity);
  };
  session.subscribe(() => {
    void showRediscovery();
  });
  void showRediscovery();

  const renderIdentity = () => {
    identityLink.replaceChildren();
    if (session.backup) {
      const unlocked = session.unlocked;
      identityLink.append(
        icon(unlocked ? "unlock" : "lock", "", 18),
        el("bdi", { text: shortIdentity(session.backup.identity) }),
        sr(unlocked ? ", key unlocked" : ", key locked"),
      );
      identityLink.title = `${session.backup.identity}. Key ${unlocked ? "unlocked" : "locked"}.`;
    } else {
      identityLink.append(text("Your key"));
      identityLink.title = "Create or import a signing key";
    }
  };
  session.subscribe(renderIdentity);
  renderIdentity();
  const renderMarker = (items: OutboxItem[]) => {
    const count = headerModel(items.map((item) => delivery.summary(item)));
    marker.hidden = count === 0;
    markerCount.textContent = String(count);
    marker.setAttribute("aria-label", `${count} not delivered`);
    marker.title = `${count} not delivered`;
  };
  // The first page starts the first read, after the core is ready. A read
  // before that would start a send whose answer nothing can check.
  delivery.follow((_news, unfinished) => renderMarker(unfinished));
  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  let statusFrame = 0;
  const placeStatus = () => {
    if (!status.textContent) return;
    const { left, right, height } = status.getBoundingClientRect();
    const viewTop = visualViewport?.offsetTop ?? 0;
    const viewBottom = viewTop + (visualViewport?.height ?? innerHeight);
    const active = document.activeElement;
    const warning = main.previousElementSibling;
    const obstacles = [
      notices, footer, document.querySelector("dialog[open]"),
      warning?.matches(".notice[role=alert]") ? warning : null,
      active === document.body ? null : active,
    ].flatMap((element) => element ? [element.getBoundingClientRect()] : [])
      .filter((box) => box.height && box.right > left && box.left < right &&
        box.top < viewBottom && box.bottom > viewTop);
    const gap = 8;
    // The lowest slot starts above the window edge or above an obstacle.
    const top = [viewBottom, ...obstacles.map((box) => box.top)]
      .map((edge) => Math.floor(edge - gap - height))
      .filter((y) => y >= viewTop + gap &&
        obstacles.every((box) => y + height + gap <= box.top || y >= box.bottom + gap))
      .reduce((lowest, y) => Math.max(lowest, y), viewTop + gap);
    const position = `${top}px`;
    if (status.style.top !== position) status.style.top = position;
    statusFrame = requestAnimationFrame(placeStatus);
  };
  return {
    main,
    notices,
    resetNoticeSpace: () => { setSpace(fixedHeight()); syncNotices(); },
    status,
    searchInput,
    announce(message, live = "polite") {
      status.ariaLive = live;
      status.textContent = message;
      clearTimeout(statusTimer);
      cancelAnimationFrame(statusFrame);
      if (message) {
        placeStatus();
        statusTimer = setTimeout(() => (status.textContent = ""), Math.max(8000, message.length * 60));
      }
    },
    setViewLabel(label: string) {
      viewLink.textContent = label;
    },
  };
}
export function syncSearchField(shell: Shell, route: Route) {
  const query =
    route.path === "/search" || route.path === "/"
      ? (route.params.get("q") ?? "")
      : "";
  if (shell.searchInput.value !== query) shell.searchInput.value = query;
  shell.searchInput.nextElementSibling!.toggleAttribute(
    "hidden",
    !shell.searchInput.value,
  );
}
