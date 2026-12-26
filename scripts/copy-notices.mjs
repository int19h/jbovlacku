import assert from "node:assert/strict";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const application = process.argv[2];
assert(
  application === "web" || application === "server",
  "Choose the web or server build output.",
);
// The optional second argument selects the build directory.
const output = process.argv[3]
  ? resolve(process.argv[3])
  : join(root, "apps", application, "dist");
const destination = join(output, "notices");
const sources = [
  ["LICENSE", "LICENSE.txt"],
  ["docs/dependencies.md", "dependencies.md"],
  ["docs/third-party-notices.md", "third-party-notices.md"],
  ["packages/morphology/THIRD-PARTY-NOTICES.md", "morphology-notices.md"],
  [
    "packages/core/generated/rust-standard-library-notices.html",
    "rust-standard-library-notices.html",
  ],
  ["apps/web/public/fonts/NOTICE.txt", "font-notices.txt"],
  ["apps/web/public/fonts/OFL.txt", "font-license.txt"],
];
await mkdir(destination, { recursive: true });
await Promise.all(
  sources.map(([source, name]) =>
    copyFile(join(root, source), join(destination, name)),
  ),
);
await writeFile(
  join(destination, "index.html"),
  `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>License and dependency notices</title>
<body>
<h1>License and dependency notices</h1>
<p>Jbovlacku software is licensed under the GNU Affero General Public License, version 3 (AGPL-3.0-only). The other files preserve the licenses and attribution for third-party libraries, ported morphology rules, and bundled fonts in this package.</p>
<ul>
<li><a href="LICENSE.txt">Jbovlacku software license (AGPL-3.0-only)</a></li>
<li><a href="dependencies.md">Dependency guide</a></li>
<li><a href="third-party-notices.md">Full dependency notices</a></li>
<li><a href="morphology-notices.md">Morphology notices</a></li>
<li><a href="rust-standard-library-notices.html">Rust standard library notices</a></li>
<li><a href="font-notices.txt">Font attribution</a></li>
<li><a href="font-license.txt">Font license</a></li>
</ul>
<p>Third-party notices apply to their own components. None of these software or font licenses assign a license to dictionary content.</p>
</body>
</html>
`,
);
console.log(`Dependency notices copied to ${destination}.`);
