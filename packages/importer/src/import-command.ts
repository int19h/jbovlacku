import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { initializeCore } from "../../core/src/index.ts";
import type { Roots } from "./index.ts";
import { parseProtocolJson } from "./storage.ts";
import { importDetailCapture, importSqlSnapshot, type SqlImportOptions } from "./sql.ts";

export async function runImportCommand(detail: boolean) {
  const args = process.argv.slice(2);
  const flags = new Map<string, string>();
  let sign = false;
  let lensiskuPublicDomain = false;
  let checkExisting = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--sign" && !sign) {
      sign = true;
      continue;
    }
    if (args[i] === "--lensisku-public-domain" && !lensiskuPublicDomain) {
      lensiskuPublicDomain = true;
      continue;
    }
    if (!detail && args[i] === "--check-existing" && !checkExisting) {
      checkExisting = true;
      continue;
    }
    if (
      ![
        ...(!detail ? ["--source"] : []),
        "--manifest",
        "--seed",
        "--roots",
        "--output",
        "--budget-bytes",
      ].includes(args[i]) ||
      flags.has(args[i]) ||
      !args[i + 1] ||
      args[i + 1].startsWith("--")
    )
      throw new Error(
        "The import command contains an unknown, duplicate, or incomplete flag.",
      );
    flags.set(args[i], args[++i]);
  }
  for (const flag of [
    ...(!detail ? ["--source"] : []),
    "--manifest",
    "--seed",
    "--roots",
    "--output",
  ])
    if (!flags.has(flag))
      throw new Error(`The import command requires ${flag}.`);
  if (!sign && !checkExisting)
    throw new Error(
      "This command signs a local proposal. Add --sign to use the supplied disposable seed.",
    );
  const output = resolve(flags.get("--output")!);
  const seedPath = resolve(flags.get("--seed")!);
  if (seedPath === output || seedPath.startsWith(`${output}${sep}`))
    throw new Error(
      "Keep the disposable seed outside the import output directory.",
    );
  await initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  );
  const seedText = (await readFile(seedPath, "utf8")).trim();
  if (!/^[0-9a-f]{64}$/.test(seedText))
    throw new Error(
      "The disposable seed file must contain 64 lowercase hexadecimal digits.",
    );
  const roots = parseProtocolJson<Roots>(
    await readFile(flags.get("--roots")!),
  );
  const budgetText = flags.get("--budget-bytes");
  if (
    budgetText !== undefined &&
    (!/^[1-9][0-9]*$/.test(budgetText) ||
      !Number.isSafeInteger(Number(budgetText)))
  )
    throw new Error("--budget-bytes must be a positive safe integer.");
  const started = performance.now();
  const options: Omit<SqlImportOptions, "sourcePath"> = {
    manifestPath: flags.get("--manifest")!,
    output,
    seed: Buffer.from(seedText, "hex"),
    roots,
    checkExisting,
    lensiskuPublicDomain,
    budgetBytes: budgetText === undefined ? undefined : Number(budgetText),
    estimate: (estimate) =>
      process.stderr.write(
        JSON.stringify({ stage: "before-signing", ...estimate }) + "\n",
      ),
    measurement: (measurement) =>
      process.stderr.write(
        JSON.stringify({ stage: "after-export", ...measurement }) + "\n",
      ),
  };
  const result = detail ? await importDetailCapture(options) : await importSqlSnapshot({ ...options, sourcePath: flags.get("--source")! });
  process.stdout.write(
    JSON.stringify({
      ...result,
      elapsed_seconds: (performance.now() - started) / 1000,
    }) + "\n",
  );
}
export const reportFailure = (error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
  process.exitCode = 1;
};
