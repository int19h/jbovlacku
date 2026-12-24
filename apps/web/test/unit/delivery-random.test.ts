// Random sequences against the real delivery engine, the real signer and the
// real summary functions. A seed gives the events, so a run can repeat.
//
// `Ledger` keeps its own record of what the page can know: the rows that it
// read or saved, each failed step with its time, each open request and
// transaction, and each action of the user. It never asks the engine. The
// rules compare the readers and the requests with this record:
//
// - M1. After the work settled, each reader shows the current rows and facts.
// - M2. The count, the list and the file hold the records that the ledger
//   expects.
// - M3. Each shown outcome is the one that the store or an unsaved result
//   proves. The report of an action holds each acceptance that the store had
//   when the last turn began, also one of another tab.
// - M4. An announcement says what the store holds. After a refused Discard
//   the page shows why the record stays.
// - M5. Only real work shows as work. A publication with an unfinished member
//   that failed before shows no progress.
// - M6. Each shown time is the time of the next operation, and nothing stays
//   due while the page is idle.
// - M7. No forbidden request goes out. The rig checks each one. In an action
//   of the user, no record passes an earlier one that had no turn.
// - M8. At the end, the clock alone delivers every record that is not stopped
//   and not refused. Resume and Try now deliver the others.
// - M9. After that, time alone causes no read and no request.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { OutboxItem, PeerDelivery } from "../../src/data/store.ts";
import {
  announce,
  type ActionResult,
} from "../../src/data/delivery-summary.ts";
import type { Envelope } from "../../src/model/types.ts";
import {
  barrier,
  brokenBody,
  json,
  nav,
  pair,
  rig,
  type Action,
  type Request,
  type Rig,
  type Seen,
  type Work,
} from "./delivery-rig.ts";
import { drawAll, type Drawing } from "./delivery-readers.ts";

const RETRY = 15_000;
/** The text of each storage error in the rig. */
const FAULT = "Test storage quota.";
type Answer = "yes" | "no" | "maybe";
const isDone = (row: OutboxItem) =>
  Object.values(row.peers).length > 0 &&
  Object.values(row.peers).every(({ state }) => state === "accepted");
const without = <T>(map: Map<string, T>, id: string) => {
  for (const key of map.keys()) if (key.startsWith(id)) map.delete(key);
};

/** An outcome that the page could not save. */
type Waiting = {
  outcome: PeerDelivery;
  before?: PeerDelivery;
  failures: number;
  at: number;
};
/** An action of the user. The numbers count the events of the ledger. */
type Run = {
  ids: string[];
  start: number;
  end: number;
  /** The last event before the turn of the last record. */
  turn: number;
  /** The furthest record with work, and the pairs with an attempt. */
  reached: number;
  worked: Set<string>;
  /** The commit of a Resume. */
  resumed: boolean;
  /** Records that the page saw as stopped since the start. */
  stopped: Set<string>;
};
/** What the page can know, from the requests and transactions alone. */
class Ledger {
  known = new Map<string, { version: number; row?: OutboxItem }>();
  open = new Set<Work>();
  waiting = new Map<string, Waiting>();
  /** The same with those that a newer row replaced. Their saves still run. */
  private replays = new Map<string, Waiting>();
  /** Results that another tab replaced before their first save, which failed. */
  private replaced = new Set<string>();
  markFailed = new Map<string, number>();
  readFailed = new Map<string, number>();
  listFailed: number | undefined;
  /** Attempts without an end, by the ID of their send mark. */
  attempts = new Map<string, string | undefined>();
  /** Pairs whose request or mark ended in this step. */
  ended = new Set<string>();
  runs = new Map<Action, Run>();
  /** The last action for the same records. */
  last = new Map<string, Run>();
  private clock = 0;
  /** The last event that gave the page a row, and the last try of a pair. */
  private looked = new Map<string, number>();
  private tried = new Map<string, { at: number; run?: Run }>();
  /** Signed groups whose first turns started. */
  started = new Set<string>();
  constructor(private w: Rig) {}

  rows() {
    return [...this.known.values()].flatMap(({ row }) => (row ? [row] : []));
  }
  action(action: Action, runs: boolean) {
    if (action.tab !== "page") return;
    if (runs) {
      const { ids } = action;
      const [start, turn] = [this.clock, this.clock];
      const worked = new Set<string>();
      const run: Run = {
        ...{ ids, start, end: Infinity, turn },
        ...{ reached: -1, worked, resumed: false, stopped: new Set<string>() },
      };
      this.runs.set(action, run);
      this.last.set(ids.join(), run);
      for (const id of ids) this.started.add(id);
    } else {
      const run = this.runs.get(action);
      if (run) run.end = this.clock;
      this.runs.delete(action);
    }
  }
  private order(action: Action, id: string) {
    const order = (id: string) =>
      this.known.get(id)?.row?.order ?? this.w.records.get(id)?.order ?? 0;
    return [...action.ids].sort((a, b) => order(a) - order(b)).indexOf(id);
  }
  observe(work: Work, seen: Seen) {
    if (work.tab !== "page") return;
    const { id } = work;
    const change = work.type === "write" ? work.change : undefined;
    const peer = work.type === "request" ? work.request.peer : change?.peer;
    const key = id && peer ? pair(id, peer) : undefined;
    const run = work.action && this.runs.get(work.action);
    this.clock++;
    const sends = work.type === "request" || change?.kind === "mark";
    if (work.open) {
      this.open.add(work);
      if (run && work.type === "request") this.passes(run, id!, peer!);
      if (key && sends) this.tried.set(key, { at: this.clock, run });
      if (run && id && work.action!.ids.includes(id)) {
        run.reached = Math.max(run.reached, this.order(work.action!, id));
        // An action saves the old results first, and Resume changes the row.
        // The attempts come later.
        const saves =
          change?.kind === "other" ||
          (change?.kind === "outcome" &&
            change.after!.attempt === this.replays.get(key!)?.outcome.attempt);
        if (key && !saves) run.worked.add(key);
      }
      if (!key) return;
      // One attempt of a record runs at a time, so an older one ended.
      if (work.type === "request" || change?.kind === "mark")
        for (const other of this.attempts.keys())
          if (other !== key && other.startsWith(id!))
            this.attempts.delete(other);
      if (!this.attempts.has(key)) this.attempts.set(key, undefined);
      return;
    }
    this.open.delete(work);
    if (key && sends) this.tried.set(key, { at: this.clock, run });
    for (const [id, version, row] of seen) this.learn(id, version, row);
    if (run && run.reached < run.ids.length - 1) run.turn = this.clock;
    const now = Date.now();
    if (work.type === "read") {
      if (work.failed) this.readFailed.set(id!, now);
      else this.readFailed.delete(id!);
    } else if (work.type === "list")
      this.listFailed = work.failed ? now : undefined;
    else if (work.type === "request") {
      this.ended.add(key!);
      // Without a connection, no send follows a lookup.
      if (!nav.onLine && work.request.kind !== "post")
        this.attempts.delete(key!);
    } else if (work.type === "write") {
      const { kind, before, after } = work.change;
      if (key && !work.failed) this.replaced.delete(key);
      if (kind === "mark") {
        this.ended.add(key!);
        if (work.failed) {
          this.markFailed.set(key!, now);
          this.attempts.delete(key!);
        } else this.attempts.set(key!, after!.sendAttempt);
      } else if (kind === "none") {
        // The attempt found another state and sent nothing.
        for (const [key, mark] of this.attempts)
          if (key.startsWith(id!) && !mark) this.attempts.delete(key);
      } else if (kind === "outcome") {
        this.attempts.delete(key!);
        if (after!.state !== "queued") this.markFailed.delete(key!);
        const last = this.replays.get(key!);
        const again = last?.outcome.attempt === after!.attempt;
        if (work.failed) {
          const failures = again ? last!.failures + 1 : 1;
          const waiting = {
            outcome: after!,
            before: again ? last!.before : before,
            failures,
            at: now + Math.min(1000 * 2 ** (failures - 1), RETRY),
          };
          this.replays.set(key!, waiting);
          this.waiting.set(key!, waiting);
        } else if (again) {
          this.replays.delete(key!);
          this.waiting.delete(key!);
        }
      } else if (work.failed) {
        if (key) this.replaced.add(key);
      } else if (work.action?.kind === "Resume") {
        if (run) run.resumed = true;
        without(this.markFailed, id!);
        this.readFailed.delete(id!);
      }
    }
  }
  private learn(id: string, version: number, row?: OutboxItem) {
    this.looked.set(id, this.clock);
    if (row?.stopped) for (const run of this.runs.values()) run.stopped.add(id);
    const known = this.known.get(id);
    if (known ? version < known.version : !row) return;
    this.known.set(id, { version, row });
    for (const [key, { outcome, before }] of this.waiting) {
      if (!key.startsWith(id)) continue;
      const stored = row?.peers[key.slice(id.length + 1)];
      // A later attempt of another tab replaced this result.
      const stands =
        stored &&
        stored.state !== "accepted" &&
        (outcome.state === "accepted" ||
          stored.sendAttempt === outcome.attempt ||
          (stored.attempt === before?.attempt &&
            stored.sendAttempt === before?.sendAttempt));
      if (!stands) this.waiting.delete(key);
    }
  }

  /**
   * The recipient had an attempt since the action started, or in an action
   * that still ran then. An action joins the turn of another one.
   */
  private had(run: Run, key: string) {
    const last = this.tried.get(key);
    return !!last && Math.max(last.at, last.run?.end ?? 0) > run.start;
  }
  /** An earlier record needs its turn before a later one gets a request. */
  private passes(run: Run, id: string, peer: string) {
    // The decision comes before the first request of the attempt.
    if (this.had(run, pair(id, peer))) return;
    const row = this.w.records.get(id)!;
    for (const earlier of this.w.records.values()) {
      const key = pair(earlier.id, peer);
      if (
        earlier.group === row.group &&
        earlier.order < row.order &&
        !earlier.stopped &&
        earlier.peers[peer]?.state !== "accepted" &&
        !this.had(run, key) &&
        !this.replays.has(key) &&
        !this.readFailed.has(earlier.id) &&
        !run.stopped.has(earlier.id)
      )
        this.skipped.push(`${id} at ${peer} passes ${earlier.id}`);
    }
  }
  skipped: string[] = [];
  /** The page looked at the record in the last turn, or it tried to. */
  current(run: Run, id: string) {
    return this.readFailed.has(id) || (this.looked.get(id) ?? 0) > run.turn;
  }

  private works(key: string, named = false) {
    return [...this.open].some(
      (work) =>
        (work.type === "request" &&
          pair(work.id!, work.request.peer) === key) ||
        // A mark that finds another state changes nothing. It names no peer.
        (work.type === "write" &&
          (work.change.kind === "none"
            ? !named && key.startsWith(work.id!)
            : pair(work.id!, work.change.peer!) === key)),
    );
  }
  /** Real work for one recipient, also between two steps of its attempt. */
  phase(key: string): boolean {
    return (
      this.works(key) ||
      this.ended.has(key) ||
      (this.attempts.has(key) &&
        [...this.open].some(({ type }) => type === "read"))
    );
  }
  /** An open event names the recipient, or its turn must come. */
  tries(id: string, peer: string) {
    return this.works(pair(id, peer), true) || this.turn(id, peer) === "yes";
  }
  /** The recipient has a turn of a user's action to come. */
  turn(id: string, peer: string): Answer {
    let answer: Answer =
      this.w.facts.signing.has(id) && !this.started.has(id) ? "yes" : "no";
    for (const [action, { reached, worked }] of this.runs) {
      if (!action.ids.includes(id)) continue;
      const index = this.order(action, id);
      if (index > reached) return "yes";
      if (index < reached || worked.has(pair(id, peer))) continue;
      const peers = Object.keys(this.known.get(id)?.row?.peers ?? {});
      const later = peers.slice(peers.indexOf(peer) + 1);
      if (!later.some((other) => worked.has(pair(id, other)))) answer = "maybe";
    }
    return answer;
  }
  private held(id: string): Answer {
    if (this.w.facts.signing.has(id)) return "yes";
    // The retry of a save holds no other recipient.
    const own = [...this.open].filter(
      (work) =>
        work.id === id &&
        (work.type === "request" ||
          (work.type === "write" &&
            !this.replays.has(pair(id, work.change.peer ?? "")))),
    );
    if (own.length) return "yes";
    return this.open.size || this.runs.size ? "maybe" : "no";
  }
  /** An earlier record keeps this one from the recipient. */
  behind(row: OutboxItem, peer: string, now = Date.now()): boolean {
    return this.rows().some((earlier) => {
      const stored = earlier.peers[peer];
      if (
        earlier.group !== row.group ||
        earlier.order >= row.order ||
        earlier.stopped ||
        !stored ||
        stored.state === "accepted"
      )
        return false;
      const waiting = this.waiting.get(pair(earlier.id, peer));
      if (waiting) return waiting.outcome.state !== "accepted";
      return (this.readFailed.get(earlier.id) ?? -RETRY) + RETRY > now;
    });
  }
  /** The next automatic attempt, if nothing else is in the way. */
  due(row: OutboxItem, peer: string): number {
    const key = pair(row.id, peer);
    const after = (at?: number) => (at === undefined ? 0 : at + RETRY);
    return Math.max(
      row.peers[peer].nextAttempt ?? 0,
      after(this.markFailed.get(key)),
      after(this.readFailed.get(row.id)),
      after(this.listFailed),
      this.w.facts.deadlines.get(key) ?? 0,
    );
  }
  outcome(row: OutboxItem, peer: string) {
    if (this.replaced.has(pair(row.id, peer))) return undefined;
    const stored = row.peers[peer];
    const waiting = this.waiting.get(pair(row.id, peer))?.outcome;
    if (stored.state === "accepted") return "delivered";
    if (waiting)
      return waiting.state === "accepted"
        ? "accepted, not saved"
        : waiting.state === "refused"
          ? "refused, not saved"
          : "result not saved";
    if (stored.verifyReceipt) return "verifying";
    if (stored.state === "missing-body") return "missing body";
    if (stored.state !== "queued") return stored.state;
    return stored.sendAttempt &&
      this.attempts.get(pair(row.id, peer)) !== stored.sendAttempt
      ? "send started"
      : "never sent";
  }
  private firstSend(row: OutboxItem, peer: string): Answer {
    const { id } = row;
    const key = pair(id, peer);
    const { attempts, failure } = row.peers[peer];
    const due = this.due(row, peer);
    // The timer of a wait has a moment to run after its time.
    const before = Date.now() - 250;
    const waited = due > before || this.behind(row, peer, before);
    const waits = due > Date.now() || this.behind(row, peer);
    if (waited !== waits || this.replaced.has(key)) return "maybe";
    if (
      this.outcome(row, peer) !== "never sent" ||
      attempts ||
      failure ||
      this.markFailed.has(key) ||
      this.readFailed.has(id) ||
      this.w.facts.deadlines.has(key) ||
      row.stopped ||
      !nav.onLine ||
      waits
    )
      return "no";
    if (this.phase(key)) return "yes";
    const turn = this.turn(id, peer);
    const held = this.held(id);
    if (turn === "yes" || held === "no") return "yes";
    return turn === "no" && held === "yes" ? "no" : "maybe";
  }
  listed(row: OutboxItem): Answer {
    if (isDone(row)) return "no";
    const sends = Object.keys(row.peers)
      .filter((peer) => row.peers[peer].state !== "accepted")
      .map((peer) => this.firstSend(row, peer));
    if (!sends.length || sends.includes("no")) return "yes";
    return sends.includes("maybe") ? "maybe" : "no";
  }
  /** The page runs nothing for delivery now. */
  get idle() {
    return !this.open.size && !this.runs.size && !this.w.facts.signing.size;
  }
}

/** The text of a drawing without its times. A page does not count down. */
const timeless = (text: string) =>
  text.replace(/(Next (?:save attempt|receipt check|try)) [^.]*\./g, "$1.");
const shape = (drawing: Drawing) => ({
  count: drawing.count,
  records: drawing.records.map(({ row, pairs }) => ({
    row,
    // No text names what is in the way of a delivered record.
    pairs: pairs.map(({ text, obstacle, ...rest }) => ({
      ...rest,
      obstacle: rest.outcome === "delivered" ? undefined : obstacle,
      text: timeless(text),
    })),
  })),
  list: drawing.outbox.rows.map(({ record, controls }) => ({
    id: record.row.id,
    controls,
  })),
  reasons: drawing.outbox.reasons,
  groups: [...drawing.groups].map(([, { headline, explanation }]) => ({
    headline,
    explanation,
  })),
  handovers: [...drawing.handovers].map(([, { headline }]) => headline),
});

/** A text with this asks the user for a step. */
const ASKS = "until you try again";
type Mode = "healthy" | "503" | "429" | "422" | "dropped" | "cut";
const MODES: Mode[] = ["healthy", "503", "429", "422", "dropped", "cut"];

export async function runSeed(t: TestContext, seed: number, length = 25) {
  let state = seed * 0x9e3779b9;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let z = Math.imul(state ^ (state >>> 15), 1 | state);
    z = (z + Math.imul(z ^ (z >>> 7), 61 | z)) ^ z;
    return ((z ^ (z >>> 14)) >>> 0) / 2 ** 32;
  };
  const below = (n: number) => Math.floor(random() * n);
  const pick = <T>(items: readonly T[]) => items[below(items.length)];
  t.mock.method(crypto, "getRandomValues", (bytes: Uint8Array) => {
    for (let index = 0; index < bytes.length; index++)
      bytes[index] = below(256);
    return bytes;
  });
  let ids = 0;
  t.mock.method(crypto, "randomUUID", () => `${seed}-${++ids}`);

  const w = rig(t, { early: true });
  const events: string[] = [];
  const broken: string[] = [];
  const breaks = (rule: string, text: string) => {
    if (!broken.some((other) => other.startsWith(`${rule}:`)))
      broken.push(`${rule}: ${w.at()}: ${text}`);
  };
  const name = (id: string) => [...w.versions.keys()].indexOf(id);

  // The servers. A request gets its answer from the mode of its recipient.
  const modes = new Map<string, { mode: Mode; after?: string }>();
  w.control.respond = async (request: Request) => {
    const { mode, after } = modes.get(request.peer) ?? { mode: "healthy" };
    const { kind } = request;
    if (mode === "503" || mode === "429") return json(Number(mode), {}, after);
    if (mode === "422" && kind === "post")
      return json(422, { code: "refused", message: "Refused" });
    if (mode === "dropped" && random() < 0.5) throw new TypeError("dropped");
    const answer = await w.answer(request);
    if (mode === "dropped") throw new TypeError("dropped");
    return mode === "cut" ? brokenBody(answer.status) : answer;
  };
  // Storage, and the work that the test keeps open.
  const faults = { writes: "", list: false, read: false, history: false };
  const failing = (kind: string) =>
    faults.writes === "all" || faults.writes === kind;
  w.control.failWrite = () => faults.writes === "all";
  w.control.failCommit = () => faults.writes === "all";
  w.control.failOutcome = () => failing("outcome");
  w.control.failMark = () => failing("mark");
  w.control.failList = () => faults.list;
  w.control.failRead = () => faults.read;
  w.control.failHistory = () => faults.history;
  let holding: Work["type"] | undefined;
  const gates: (() => void)[] = [];
  w.control.hold = ({ type }) => {
    if (type !== holding) return;
    holding = undefined;
    const gate = barrier();
    gates.push(gate.open);
    return gate.opened;
  };

  // The page: its ledger and its readers.
  let ledger = new Ledger(w);
  const expected = new Map<string, string[]>();
  let shown: Drawing | undefined;
  let unreadable = false;
  let rows: OutboxItem[] | undefined;
  /** The own history that the outbox page read last. */
  let own: Envelope[] | null = null;
  w.control.action = (...event) => ledger.action(...event);
  w.control.observe = (work, seen) => {
    // A publication box shows a group that this tab signed.
    if (work.type === "commit" && work.tab === "page" && !work.open && !work.id)
      for (const [id, , row] of seen)
        if (row)
          expected.set(row.group, [...(expected.get(row.group) ?? []), id]);
    ledger.observe(work, seen);
  };
  const current = () =>
    drawAll(
      w.engine,
      ledger
        .rows()
        .sort(
          (a, b) =>
            a.signedAt - b.signedAt ||
            a.group.localeCompare(b.group) ||
            a.order - b.order,
        ),
      own,
      expected,
    );
  const checkDraw = (drawing: Drawing) => {
    /** Some refused recipient waits for the user, and this tab does nothing. */
    let waits = false;
    for (const { row, pairs } of drawing.records)
      for (const { peerId, work, text } of pairs) {
        const key = pair(row.id, peerId);
        const real = ledger.phase(key);
        const label = `${name(row.id)} at ${peerId}`;
        if (
          work === "turn" ? ledger.turn(row.id, peerId) === "no" : work && !real
        )
          breaks("M5", `${label} shows ${work} without work`);
        const request = [...ledger.open].find(
          (open) =>
            open.type === "request" &&
            pair(open.id!, open.request.peer) === key,
        );
        if (request && (!work || work === "turn" || work === "mark"))
          breaks("M5", `${label} hides its open request: ${text}`);
        const tries = ledger.tries(row.id, peerId);
        if (tries && text.includes(ASKS))
          breaks("M5", `${label} asks for another try: ${text}`);
        waits ||=
          !row.stopped && row.peers[peerId].state === "refused" && !tries;
      }
    if (!waits && drawing.outbox.reasons.includes(ASKS))
      breaks("M5", "the paragraph asks for another try");
  };
  const openPage = () => {
    ledger = new Ledger(w);
    shown = rows = undefined;
    unreadable = false;
    const { engine } = w;
    const draw = () => {
      if (engine !== w.engine || !rows) return;
      shown = drawAll(engine, rows, own, expected);
      checkDraw(shown);
    };
    engine.subscribe(() => {
      throw new Error("A listener failed.");
    });
    const { store } = w;
    engine.watch(async (items, failed, kind) => {
      if (engine !== w.engine) return;
      if (!failed || items.length) rows = items;
      unreadable = failed;
      draw();
      if (kind !== "all") return;
      const history = await store.list("ownhistory").catch(() => null);
      own = history as Envelope[] | null;
      draw();
    });
    engine.start();
  };

  /** Compares what the readers show now with the ledger. */
  const sample = () => {
    ledger.ended.clear();
    for (const text of w.violations.splice(0)) breaks("M7", text);
    for (const text of ledger.skipped.splice(0)) breaks("M7", text);
    if (!shown) return;
    const now = Date.now();
    const listed = new Set(
      shown.outbox.rows.map(({ record }) => record.row.id),
    );
    if (listed.size !== shown.count) breaks("M2", "the count is not the list");
    const known = ledger.rows();
    for (const row of known) {
      const answer = ledger.listed(row);
      if (answer !== "maybe" && listed.has(row.id) !== (answer === "yes"))
        breaks("M2", `${name(row.id)} listed: the ledger says ${answer}`);
    }
    const file = shown.outbox.file.items;
    const waiting = known.filter((row) => !isDone(row));
    if (
      file.length !== waiting.length ||
      waiting.some(({ id, transport }) =>
        file.every((line) => line.id !== id || line.transport !== transport),
      )
    )
      breaks("M2", `the file has ${file.length} of ${waiting.length} records`);
    for (const { row, pairs } of shown.records) {
      const saved = ledger.known.get(row.id)?.row;
      if (!saved) {
        breaks("M3", `${name(row.id)} is gone and still shown`);
        continue;
      }
      for (const { peerId, outcome, next, work, obstacle, held } of pairs) {
        const label = `${name(row.id)} at ${peerId}`;
        const right = ledger.outcome(saved, peerId);
        if (!right) continue;
        if (outcome !== right)
          breaks("M3", `${label} shows ${outcome}, not ${right}`);
        const result = ledger.waiting.get(pair(row.id, peerId));
        const at = result?.at ?? ledger.due(saved, peerId);
        if (next && Math.max(next.at, now) !== Math.max(at, now))
          breaks(
            "M6",
            `${label} shows ${next.kind} at ${next.at}, not at ${at}`,
          );
        const named = obstacle && obstacle.kind !== "wait";
        if (right !== "delivered" && !next && !work && !named && !held)
          breaks("M6", `${label} has no next step`);
      }
    }
    const saved = (id: string) => {
      const row = w.records.get(id);
      return row !== undefined && isDone(row);
    };
    const failed = (id: string) => {
      const row = ledger.known.get(id)?.row;
      return Object.keys(row?.peers ?? {}).some((peer) => {
        const outcome = ledger.outcome(row!, peer);
        return (
          outcome &&
          outcome !== "delivered" &&
          (ledger.markFailed.has(pair(id, peer)) ||
            !["never sent", "send started"].includes(outcome))
        );
      });
    };
    for (const [group, { status }] of shown.groups) {
      const ids = expected.get(group)!;
      if (status === "delivered" && !ids.every(saved))
        breaks("M3", "a publication is delivered without its receipts");
      if (status === "in progress" && ids.some(failed))
        breaks("M5", "a publication hides a failure behind the next attempt");
    }
    for (const [group, { complete }] of shown.handovers)
      if (complete && !expected.get(group)!.slice(0, 2).every(saved))
        breaks("M3", "a handover is complete without its receipts");
  };
  w.control.step = sample;
  /** Compares the last drawing with a new one, and looks for a lost wake. */
  const settled = () => {
    sample();
    if (!ledger.idle) return void due.clear();
    checkRefused();
    if (unreadable !== (ledger.listFailed !== undefined))
      breaks("M1", `the read notice is ${unreadable}`);
    // A timer has a moment to run after its time, so this waits for it.
    const justDue = shown?.records.some(({ pairs }) =>
      pairs.some(({ obstacle }) => {
        const at = obstacle && "at" in obstacle ? obstacle.at : Infinity;
        return at <= Date.now() && at >= Date.now() - 250;
      }),
    );
    if (rows && !justDue)
      try {
        assert.deepEqual(shape(shown!), shape(current()));
      } catch (error) {
        breaks("M1", String((error as Error).message).slice(0, 900));
      }
    const late = Date.now() - 1000;
    const free = new Map<string, number>();
    for (const [key, { at }] of ledger.waiting)
      if (at < Date.now()) {
        free.set(key, due.get(key) ?? Date.now());
        if (free.get(key)! < late) breaks("M6", `the save of ${key} is late`);
      }
    if (nav.onLine)
      for (const row of ledger.rows())
        for (const [peer, stored] of Object.entries(row.peers)) {
          const key = pair(row.id, peer);
          if (
            stored.state === "accepted" ||
            stored.state === "refused" ||
            row.stopped ||
            ledger.waiting.has(key) ||
            ledger.behind(row, peer) ||
            ledger.due(row, peer) > Date.now()
          )
            continue;
          free.set(key, due.get(key) ?? Date.now());
          if (free.get(key)! < late)
            breaks("M6", `${name(row.id)} at ${peer} is due and nothing runs`);
        }
    due = free;
  };
  /** Pairs that are due while nothing runs, with the start of that time. */
  let due = new Map<string, number>();
  /** Moves the clock from timer to timer. */
  const pass = async (ms: number) => {
    const until = Date.now() + ms;
    do {
      await w.flush();
      settled();
    } while (w.tick(until));
    await w.flush();
    settled();
  };

  /** Compares the report of an action and its announcement with the store. */
  const checkReport = (
    { members, error }: ActionResult,
    what: "sign" | "try" | "resume" | "stop" | "discard",
    text: string,
    run?: Run,
  ) => {
    for (const { id, record } of members) {
      const row = w.records.get(id);
      const current = !run || ledger.current(run, id);
      const says = typeof record === "string" ? record : record.delivered;
      if (says === "gone" ? row : says === true && !(row && isDone(row)))
        breaks("M3", `the report says ${says} for ${name(id)}`);
      if (says === "not read" && !ledger.readFailed.has(id))
        breaks("M3", `the report did not read ${name(id)}`);
      if (says === false && !current && (!row || isDone(row)))
        breaks("M3", `the report misses the end of ${name(id)}`);
    }
    const [{ id }] = members;
    const known = ledger.known.get(id)?.row;
    const right =
      what === "sign"
        ? text === "published" || text === "saved"
        : what === "stop"
          ? error || !known || known.stopped
          : what === "discard"
            ? error || !w.records.has(id)
            : what === "resume"
              ? !text.startsWith("Delivery resumed") ||
                run!.resumed ||
                !known?.stopped
              : !text.includes(FAULT) ||
                members.some(({ record }) => record === "not read");
    if (!right) breaks("M4", `${what} of ${name(id)} says: ${text}`);
  };
  /** A Discard that storage refused, with the state of the store then. */
  let refused: { id: string; store: string } | undefined;
  const stored = () => JSON.stringify([...w.versions]);
  const checkRefused = () => {
    if (!refused) return;
    const { id, store } = refused;
    refused = undefined;
    const row = w.records.get(id);
    if (stored() !== store || unreadable || !own || !row) return;
    const line = shown?.outbox.rows.find(({ record }) => record.row.id === id);
    const right = !row.stopped
      ? undefined
      : w.hasDependent(id)
        ? "dependent"
        : "leaf";
    if (!isDone(row) && line?.discard !== right)
      breaks("M4", `${name(id)} shows ${line?.discard}, not ${right}`);
  };

  // The events. Each control is one that the page offers now.
  let second: ReturnType<Rig["openSecond"]> | undefined;
  let signed = 0;
  const start = (what: string, run: () => Promise<unknown>) => {
    events.push(`${w.at()} ${what}`);
    void run().catch(() => {});
  };
  const sign = (count: number, peers: string[], tab?: typeof second) => {
    const items = Array.from({ length: count }, () => ({
      action: { kind: "identity.profile" },
      body: { name: `Record ${++signed}`, bio: [], links: [] },
    }));
    const run = () =>
      w.signer(peers, tab as Rig | undefined).signer.publish(items, peers);
    start(`${tab ? "tab 2 " : ""}signs ${count} for ${peers}`, async () => {
      if (tab) return tab.run(run);
      const { engine } = w;
      const result = await run();
      if (engine !== w.engine) return;
      const text = announce.signed(result, "published", "saved");
      const ids = result.members.map(({ id }) => id);
      checkReport(result, "sign", text, ledger.last.get(ids.join()));
    });
  };
  const offered = (control: string) =>
    (shown?.outbox.rows ?? []).filter(({ controls }) =>
      (controls as string[]).includes(control),
    );
  const command = (control: "try" | "stop" | "resume" | "discard") => {
    const row = pick(offered(control))?.record.row;
    if (!row) return false;
    act(control, row.id);
  };
  const act = (control: "try" | "stop" | "resume" | "discard", id: string) => {
    const method = control === "try" ? "tryNow" : control;
    start(`${method} ${name(id)}`, async () => {
      const { engine } = w;
      const work = engine[method](id);
      const run = ledger.last.get(id);
      const result = await work;
      if (engine !== w.engine) return;
      const explicit = control === "try" || control === "resume";
      const says = control === "try" ? "tryNow" : control;
      const text = announce[says](result);
      checkReport(result, control, text, explicit ? run : undefined);
      if (control === "discard" && result.error && !text.includes(FAULT))
        refused = { id, store: stored() };
    });
  };
  const tabCommand = () => {
    second ??= w.openSecond();
    const { engine, run } = second;
    const row = pick([...w.records.values()].filter((row) => !isDone(row)));
    if (!row) return false;
    const method = pick(
      row.stopped
        ? (["resume", "resume", "discard", "tryNow"] as const)
        : (["tryNow", "tryNow", "stop"] as const),
    );
    start(`tab 2 ${method} ${name(row.id)}`, () =>
      run(() => engine[method](row.id)),
    );
  };
  const note = (what: string, change: () => void) => {
    events.push(`${w.at()} ${what}`);
    change();
  };
  const release = () => {
    holding = undefined;
    for (const open of gates.splice(0)) open();
  };
  const choices: [number, () => unknown][] = [
    [4, () => sign(1 + below(4), random() < 0.5 ? ["a"] : ["a", "b"])],
    [4, () => command("try")],
    [2, () => command("stop")],
    [3, () => command("resume")],
    [2, () => command("discard")],
    [
      2,
      () => {
        const [group, model] = pick([...(shown?.groups ?? [])]) ?? [];
        if (!group || !model!.failed) return false;
        const ids = expected.get(group)!;
        start(`Try now for group ${group}`, async () => {
          const { engine } = w;
          const work = engine.deliverGroup(ids);
          const run = ledger.last.get(ids.join());
          const result = await work;
          if (engine !== w.engine) return;
          checkReport(result, "try", announce.groupRetry(result) ?? "", run);
        });
      },
    ],
    [
      6,
      () => {
        const mode = pick(MODES);
        const peer = pick(["a", "b"]);
        const after =
          (mode === "503" || mode === "429") && random() < 0.6
            ? String(1 + below(90))
            : undefined;
        note(`${peer} answers ${mode} ${after ?? ""}`, () =>
          modes.set(peer, { mode, after }),
        );
      },
    ],
    [3, () => note("servers work", () => modes.clear())],
    [
      3,
      () => {
        const writes = pick(["all", "outcome", "outcome", "mark"]);
        note(`writes fail: ${writes}`, () => (faults.writes = writes));
      },
    ],
    [
      2,
      () => {
        const kind = pick(["list", "read", "history"] as const);
        note(`${kind} fails`, () => (faults[kind] = true));
      },
    ],
    [
      5,
      () =>
        note("storage works", () =>
          Object.assign(faults, {
            writes: "",
            list: false,
            read: false,
            history: false,
          }),
        ),
    ],
    [
      3,
      () => {
        const type = pick([
          "request",
          "request",
          "write",
          "read",
          "list",
          "commit",
        ] as const);
        note(`the next ${type} stays open`, () => (holding = type));
      },
    ],
    [3, () => note("open work ends", release)],
    [
      2,
      () =>
        note(nav.onLine ? "offline" : "online", () => w.setOnline(!nav.onLine)),
    ],
    [1, () => note("the page shows", () => w.show())],
    [2, () => start("a page change", () => w.engine.invalidate())],
    [
      1,
      () =>
        note("reload", () => {
          w.reload();
          openPage();
        }),
    ],
    [3, tabCommand],
    [
      1,
      () => {
        second ??= w.openSecond();
        sign(1, ["a"], second);
      },
    ],
  ];
  const total = choices.reduce((sum, [weight]) => sum + weight, 0);

  openPage();
  await pass(0);
  sign(2, ["a", "b"]);
  for (let count = 0; count < length && broken.length < 3; count++) {
    // An event can come in the middle of the work of the last one.
    if (random() < 0.5) {
      const ms = random() < 0.5 ? below(60_000) : 250 + below(2_000);
      await pass(ms);
      events.push(`${w.at()} after ${ms} ms`);
    } else
      for (let turns = below(12); turns > 0; turns--)
        await new Promise((resolve) => setImmediate(resolve));
    // Some events need a control that no page offers now.
    for (let tries = 0; tries < 5; tries++) {
      let at = below(total);
      if (choices.find(([weight]) => (at -= weight) < 0)![1]() !== false) break;
    }
  }

  // The faults stop, and the clock moves. No command helps.
  events.push(`${w.at()} the faults stop`);
  second?.close();
  modes.clear();
  Object.assign(faults, {
    writes: "",
    list: false,
    read: false,
    history: false,
  });
  release();
  if (!nav.onLine) w.setOnline(true);
  // The user closed the other tab, so this one is in front again.
  if (second) w.show();
  await pass(4 * 3_600_000);
  const unfinished = () =>
    [...w.records.values()].filter((row) => !isDone(row));
  for (const row of unfinished())
    if (
      !row.stopped &&
      Object.values(row.peers).every(({ state }) => state !== "refused")
    )
      breaks("M8", `${name(row.id)} is not delivered by the clock alone`);
  for (const { id, stopped } of unfinished()) {
    void w.engine[stopped ? "resume" : "tryNow"](id).catch(() => {});
    await pass(60_000);
  }
  await pass(4 * 3_600_000);
  for (const [id, row] of w.records)
    for (const [peer, { state }] of Object.entries(row.peers))
      if (state !== "accepted" || w.server(id, peer).holds !== "full")
        breaks("M8", `${name(id)} ends ${state} at ${peer}`);
  // Nothing is left to do, so the time alone causes no read and no request.
  const before = [w.reads.list, w.reads.get, w.requests.length];
  await pass(4 * 3_600_000);
  const idle = [w.reads.list, w.reads.get, w.requests.length];
  if (idle.join() !== before.join())
    breaks("M9", `an idle page goes from ${before} to ${idle} reads`);
  if (shown && (shown.count || shown.outbox.rows.length || unreadable))
    breaks("M8", "a reader does not show the end");
  if (ledger.waiting.size || w.timers)
    breaks(
      "M8",
      `${ledger.waiting.size} saves and ${w.timers} timers are left`,
    );
  for (const text of w.violations.splice(0)) breaks("M7", text);
  return { events, broken };
}

const SEEDS = process.env.DELIVERY_SEEDS?.split(",").map(Number);
for (const seed of SEEDS ??
  Array.from({ length: 200 }, (_, index) => index + 1))
  test(`random sequence ${seed}`, async (t) => {
    const { events, broken } = await runSeed(t, seed);
    assert.deepEqual(broken, [], `the events were:\n${events.join("\n")}`);
  });
