import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  OPEN_WRITE_POLICY,
  type WritePolicy,
} from "../../../packages/service/src/write-gate.ts";

/** The file name in the data directory. A text editor and a rename suffice. */
export const POLICY_FILE = "local-policy.json";
/** How often the contents are compared, so a replacement applies within 10 s. */
const POLL_MS = 2000;
const KEY = /^ed25519:[0-9a-f]{64}$/;
const HASH = /^sha256:[0-9a-f]{64}$/;
const SINCE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** A rejection names the failing field, never the private reason text. */
export class PolicyError extends Error {
  constructor(public field: string) {
    super(`local-policy.json field ${field} is invalid`);
  }
}

function fail(field: string): never {
  throw new PolicyError(field);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const exact = (
  value: Record<string, unknown>,
  required: readonly string[],
  allowed: readonly string[],
  field: string,
) => {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) fail(`${field}.${key}`);
  for (const name of required) if (!(name in value)) fail(`${field}.${name}`);
};

/** One list of rules. Each names a subject, a private reason and a date. */
function rules(list: string, value: unknown, name: string, pattern: RegExp) {
  if (!Array.isArray(value)) fail(list);
  const subjects = new Set<string>();
  value.forEach((entry, index) => {
    const at = `${list}[${index}]`;
    if (!isRecord(entry)) fail(at);
    exact(entry, [name, "reason", "since"], [name, "reason", "since"], at);
    const subject = entry[name];
    if (
      typeof subject !== "string" ||
      !pattern.test(subject) ||
      subjects.has(subject)
    )
      fail(`${at}.${name}`);
    if (typeof entry.reason !== "string" || [...entry.reason].length > 500)
      fail(`${at}.reason`);
    if (
      typeof entry.since !== "string" ||
      !SINCE.test(entry.since) ||
      !Number.isFinite(Date.parse(entry.since))
    )
      fail(`${at}.since`);
    subjects.add(subject);
  });
  return subjects;
}

/** Parse the whole policy or reject it. No part of a bad file is applied. */
export function parseLocalPolicy(text: string): WritePolicy {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    fail("(json)");
  }
  if (!isRecord(value)) fail("(root)");
  exact(
    value,
    ["version", "writes", "refused_keys"],
    ["version", "writes", "refused_keys", "refused_bodies"],
    "(root)",
  );
  if (value.version !== 1) fail("version");
  if (value.writes !== "open" && value.writes !== "stopped") fail("writes");
  return {
    writes: value.writes,
    refusedKeys: rules("refused_keys", value.refused_keys, "key", KEY),
    refusedBodies: rules(
      "refused_bodies",
      value.refused_bodies === undefined ? [] : value.refused_bodies,
      "hash",
      HASH,
    ),
  };
}

/** The policy of a directory that no server uses now. No file means open. */
export async function readLocalPolicy(directory: string): Promise<WritePolicy> {
  try {
    return parseLocalPolicy(
      await readFile(join(directory, POLICY_FILE), "utf8"),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return OPEN_WRITE_POLICY;
    throw error;
  }
}

export interface PolicyHost {
  current(): WritePolicy;
  /** Resolves once a usable policy is in place. An absent file means open. */
  firstLoad(): Promise<void>;
  /** Read the file again now, for the end of a long initialization. */
  refresh(): Promise<void>;
  close(): void;
}

/**
 * The local policy of one data directory. While running it keeps the last good
 * policy even if the file vanishes; clearing it needs the valid empty policy.
 */
export function watchLocalPolicy(
  path: string,
  log: (line: string) => void = (line) => console.log(line),
): PolicyHost {
  let policy = OPEN_WRITE_POLICY;
  let lastText: string | undefined;
  let lastError: string | undefined;
  let started = false;
  // Only the very first look may read absence as open writes. After any
  // rejection the server waits for a valid file, even a missing one.
  let firstLook = true;
  let timer: NodeJS.Timeout | undefined;

  const apply = (text: string) => {
    const next = parseLocalPolicy(text);
    policy = next;
    lastText = text;
    lastError = undefined;
    log(
      JSON.stringify({
        event: "policy_loaded",
        writes: next.writes,
        refused_keys: next.refusedKeys.size,
        refused_bodies: next.refusedBodies.size,
      }),
    );
  };
  const reject = (field: string) => {
    if (lastError === field) return;
    lastError = field;
    log(
      JSON.stringify({
        event: "policy_rejected",
        file: POLICY_FILE,
        field,
      }),
    );
  };
  const read = async (): Promise<void> => {
    const first = firstLook;
    firstLook = false;
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        if (first) {
          started = true;
          lastText = undefined;
          log(
            JSON.stringify({
              event: "policy_absent",
              file: POLICY_FILE,
              message:
                "No local-policy.json is present, so writes are open. Deleting the file loses the policy across restart.",
            }),
          );
        }
        // Otherwise the last good policy stays in force, and a start that has
        // seen a bad file keeps waiting for a valid one.
        return;
      }
      reject("(read)");
      return;
    }
    if (text === lastText) {
      // A revert to the last good file ends the previous rejection, so a later
      // break of the same kind is logged again.
      lastError = undefined;
      return;
    }
    try {
      apply(text);
      started = true;
    } catch (error) {
      if (error instanceof PolicyError) reject(error.field);
      else reject("(json)");
    }
  };

  return {
    current: () => policy,
    refresh: read,
    firstLoad: async () => {
      // One startup loop. A bad first load keeps the process alive and unready
      // until a valid file appears; the poll begins only after that.
      await read();
      while (!started) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        await read();
      }
      timer = setInterval(() => void read(), POLL_MS);
      timer.unref?.();
    },
    close: () => {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
