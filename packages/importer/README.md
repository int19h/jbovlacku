This importer prepares signed proposals offline from pinned Lensisku SQL dumps or public definition details. A proposal carries definitions, rafsi claims, an import selection and a view. The view publisher decides whether to adopt the selection.

## Public details

Run `npm run build:core` to build the required Wasm files before you capture, sign, or load.
Capture the public responses in a new directory for each batch. Pass the directory that holds the proposal journal, or a new proposal directory for a first import.

```sh
npx tsx packages/importer/src/capture-cli.ts \
  --journal .cache/import-sql \
  --output .cache/capture
```

Capture needs no signing key. It reports the candidate count and a time estimate before it reads details. It pauses one second between requests by default. Use `--pause-ms` to change the pause. Add `--refresh-id ID` for each known correction that needs a fresh answer.

If capture stops, run the same command in the same capture directory. It reuses completed responses. Follow any retry time in the error. Wait for `manifest.json` before importing or changing the journal. Read its diagnostics before adopting a proposal.

- The manifest pins the last committed journal run, or 0 for a new journal.
- `catalog` is the language response. `pages` lists the list responses in request order. `details` lists the detail responses and adds the requested numeric `id` to each entry.
- Each response entry has a `file` relative to the manifest, the exact `url`, `retrieved_at` as an ISO date and time, `sha256` with a `sha256:` prefix, and the HTTP `status`. Keep exact response bytes, including error responses when available. Omit a detail entry if there is no response.
- Scan from page 1 with `source_langid=1&sort_by=created_at&sort_order=asc&per_page=100`. Follow the returned size and total and include every score. Stop at a failed page. Repeat a scan that reports gaps, conflicts, or a changed total before adoption.
- The list schedules reads only. A definition is a candidate when there is no successful observation or when its word, language, type, selma'o, text, notes, jargon, etymology, or time differs from the last successful observation. It also retries unresolved IDs. A changed official rafsi set requires the other listed definitions of the same word.
- A detail must match the listed ID and comparison fields and include both keyword arrays and both separate rafsi fields. An empty keyword array means known empty. Null rafsi means no assignment. Failed, missing, incomplete and conflicting details leave the previous selection and comparison values in place. The report names their IDs.

Use a persistent importer seed file with 64 lowercase hexadecimal digits. Keep it outside the output directory and use it for every repeat. Use a JSON roots file with explicit identity allocations or `[]`.

```sh
npx tsx packages/importer/src/cli.ts \
  --manifest .cache/capture/manifest.json \
  --seed .cache/import-input/importer-seed.hex \
  --roots .cache/import-input/roots.json \
  --output .cache/import-sql \
  --sign
```

Use the same output directory and importer seed file as for SQL. The manifest and exact response files enter the archive before the journal commits. A signed detail names its own response digest. List files stay in the archive for diagnostics. The journal refuses a capture pinned to a different run. Repeating the exact last committed detail manifest with the same rights choice can finish an interrupted export.

After signing, follow [Load a signed proposal](#load-a-signed-proposal) to load it into the Node data directory.

Only SQL supplies numeric authorship and keyword languages. Detail keeps place keywords in their original order and leaves their numbers and languages unknown. The writer uses the definition language for glosses and records this inference. Both commands skip wiki, phrase, nalvla and non-Lojban source words. Both accept `--lensisku-public-domain` for the exact Lensisku origin.

### Limits of a public scan

Pages share no transaction. Absence does not establish deletion. A normal save updates `time` in whole seconds, so two saves in one second can hide a keyword-only edit. An official rafsi edit updates only the definition that was edited. Bulk repairs can leave times unchanged too. The October V176 migration moved rafsi without updating `time`. In a journal seeded from the September dump, this can hide changes to gismu and cmavo, source type IDs 1 and 2. Use `--refresh-id` for known corrections. A later dump can supply more evidence.

At the observed size of 60,928 rows, budget 610 list pages, one catalog and one request per detail candidate. A full detail scan adds up to 60,928 requests, about 17 hours at one per second, and still supplies no place numbers or keyword languages.

Run the fixture tests with `npx tsx --test packages/importer/test/*.test.ts`.

## SQL snapshots

The SQL command streams PostgreSQL COPY blocks and joins source rows through a temporary SQLite database.
If a damaged mapping has no captured definition owner, the importer treats the whole mapping table as incomplete.
An equal declared row count cannot establish complete gloss evidence in that case.
A mapping with missing or extra fields, or several fragments, has no reliable owner, even when a fragment names a captured definition.
A full-width malformed mapping can keep per-definition handling when its owner ID parses cleanly and names a captured definition.
It reads the dump as data. It never executes SQL from the dump.
The extraction uses the source language table and retains separate tags such as `en`, `en-simple`, and `en-bpfk`.
Wiki pages, phrases, and nonwords remain outside the lexical import.
Unrepresentable rows remain in the source archive with unresolved notices.

The source origin for SQL dumps and public details is `https://lensisku.lojban.org`.
Use the same output directory and importer key for both extraction commands.
Both commands share one `journal.sqlite`, keyed by the source origin and numeric definition ID.
Their extraction identifiers remain distinct. A snapshot type does not create a second source identity.
Numeric account evidence uses that same origin.
Each imported body retains authored source fields, available version rows, keyword indices, dates, and separate word-level and definition-level rafsi.
Derived vectors and caches remain only in the source archive, except for cached usernames retained as separate display evidence.
Each body records these limits. The numeric definition author still comes from `definitions.userid`.
Explicit x-place forms receive a context frame, without a fixed arity claim. Known official and experimental rafsi produce separate imported claims.
Each claim names its source field and remains unreviewed without an automatic endorsement.

The sanitized SQL dump contains no aggregate definition scores or individual votes.
Keyword-placement scores remain separate source evidence.
An importer signature establishes neither historical authorship nor rights to distribute source content.
Rights stay unknown by default. To cite Lensisku’s notice, add `--lensisku-public-domain` to either command.
The option applies to new definitions and their notes, glosses, and etymology. It applies only to the exact Lensisku source origin.
The notice records what the importer reports about the source. It does not prove historical consent.
A reused definition keeps its signed rights.

The SQL command accepts the pinned archive TOML manifest or an extraction manifest in JSON.
It compares the source digest and byte length before extraction.
The manifest `url` is a signed HTTPS address or a local `file:` URL. A `file:` URL stays in the archive, and the signed records name no address for it.
The source archive retains the original manifest and a reference to the exact external dump.
It also saves the run manifest with `lensisku_public_domain` and `notice_sha256`. Keep both manifests.
Keep the external dump available at that path. The proposal does not contain a copy of its source bytes.
Use a distinct immutable file for each later SQL snapshot.
The command refuses a new digest at a path that an earlier archive reference uses.

Use the persistent importer seed file and an explicit roots file, as for the detail command.
From the repository root, run the SQL command with your local input paths:

```sh
npx tsx packages/importer/src/sql-cli.ts \
  --source /path/to/lensisku-public-data.sanitized-v3.sql \
  --manifest /path/to/lensisku-public-data.manifest.toml \
  --seed .cache/import-input/importer-seed.hex \
  --roots .cache/import-input/roots.json \
  --output .cache/import-sql \
  --sign
```

The output includes `carriers.jsonl`, `import-selection.json`, `selected-view.json`, `proposal.json`, and `journal.sqlite`.
Keep the journal with the proposal. Repeat imports reuse the retained envelopes.
The JSON report names unresolved rows and groups them by reason.
Read its `incomplete` field before loading the proposal. A saved proposal can contain unresolved source rows.
Malformed related rows leave affected definitions unresolved and preserve their prior selections.
Every table that the importer reads needs a terminated COPY block, including empty tables, history, and attribution relations.
An absent table or a logical row deficit against a declared count makes dependent definitions unresolved.
The report shows a notice for each incomplete table. It keeps physical counts in `table_rows` and logical counts in `logical_table_rows`.
One grouped malformed record counts as one logical row. Its extra physical lines cannot hide a missing record.
The importer accepts present tables with unknown counts and reports each unknown count without changing the archived manifest.
For example, a present `natlangwordbestplaces` table without a declared count does not by itself make the import incomplete.
If `keywordmapping` contains any malformed row, definitions without well-formed mapping rows remain unresolved instead of receiving known empty glosses.
Definitions with well-formed mapping rows retain the checks for malformed rows under their own owner or an unreadable owner.
The reader groups matching adjacent short fragments into one malformed record and reports every physical location.
It retains the first fragment's fields without repairing or signing the damaged record.
For keyword mappings, split records and unequal field counts cannot establish an owner.
The field count spans every fragment, including breaks in different source fields.
Each group stays within 64 physical rows and 32 MiB of decoded field bytes.
An adjacent damaged row with its own identifier prefix remains a separate logical row.
An unreadable lookup row blocks definitions that reference its missing key, rather than the whole snapshot.
An unpaired owner row without a readable owner still makes that dependent table incomplete.

The calibrated estimate before signing includes staging, the existing journal, proposed carriers, journal growth, temporary reserves, and a projected loaded copy.
Claim planning uses the staged selections plus prior selections that remain after absent or unresolved source rows.
New claim keys are deduplicated before the budget decision. The estimate reports their count in `new_rafsi_claim_count`.

Before estimating, the importer counts staged definitions that need a new publication under its ordinary reuse rules.
New carrier bytes and the loaded-copy projection include new definitions, new claims, and one new view.
Observation growth still uses every staged definition row.

It uses measured SQL v2 costs and file-allocation allowances. It is not a strict filesystem upper bound.
The estimate has no budget by default.
Pass `--budget-bytes N` to either command, or `budgetBytes` to the library call, to set an optional budget.
Only then does the command stop when the estimate exceeds that budget, before it signs any publication.
The final output compares measured proposal files with their estimate and reports a miss above ten percent.
It labels the projected loaded copy separately because extraction does not create that copy.

If you compare an existing proposal, copy its journal into a new scratch output directory.
Add `--check-existing` to the SQL command for that directory.
The command refuses an output directory that contains `carriers.jsonl` or `source-archive`.
It refuses before writing to the journal, so a retained proposal stays unchanged.
This mode reparses the full source, refuses every new signed publication or view, and retains the original envelopes.
It writes observations and exported proposal files only in that scratch directory.
For another comparison, copy the retained journal into another new scratch directory.
Its estimate covers the proposal and staging only. It also has no budget unless you pass `--budget-bytes`.
It does not load or start a service. Compare the exported carriers before using the result.

Both commands use the same rule to keep, return to, or publish a definition.
The journal keeps each publication's comparison values separately from its signed record.
SQL can add place numbers and keyword languages to those values.
If only earlier publications match and several fit, the importer keeps the selection and reports the ambiguity.
Failed and ambiguous rows do not enter the successful observation history.

Both commands propose a view with `simple-routes-shun-v1` and `work` set to `200000`.
A public shun stops influence that reaches its target through the shunner. Independent routes still count.

Both commands append a run record and retain separate observations for source reversions.
The SQL extraction continues to stream carriers and use disk storage for joins.
The journal indexes observations by record and run.
The journal uses the format name `jbovlacku-import-ledger-v4`.
After an interruption, run the same command again. The operating system releases the lock when the stopped process exits.
SQLite rolls back an unfinished commit. If the commit finished, the command can rebuild the proposal from that commit.
The report names selected or waiting IDs that are still out of date, including absent IDs and imported definitions that left lexical scope.

If a directory contains an older import journal, start with a new output directory.
Keep the old files as a record of the earlier import.

## Load a signed proposal

The offline loader admits an existing signed proposal into a Node data directory.
It requires no signing key. It authenticates the carriers and retains their exact signed meaning.
It admits the selection and selected view together, then saves that view for Node startup.
Repeat loads reuse accepted event positions and objects.

Stop the Node server that uses the target directory before loading it.
The server and loader hold an exclusive operating-system lock on `.node-data-lock.sqlite`, with holder metadata in `.node-data-lock.owner`.
When a process stops or crashes, the kernel releases that lock automatically, so no manual cleanup step is needed.

From the repository root, run the loader with your proposal and target paths:

```sh
npx tsx packages/importer/src/load-cli.ts \
  --proposal .cache/import-sql \
  --data .cache/node \
  --state-traversal-limit 1000000000
JVC_DATA_DIR="$PWD/.cache/node" npm run start
```

The explicit traversal limit raises the core's state work budget for this local data directory.
It does not change signatures, causal order, ranking rules, or other core limits.
Large imports also need enough memory. A higher work budget does not guarantee successful evaluation.
The loader saves this limit in `loaded-view.json` with the selected view and selection.
Without the flag, a new directory retains the core's default limit.
`JVC_VIEW` overrides the saved view. `JVC_STATE_TRAVERSAL_LIMIT` overrides the saved traversal limit.

The loader has no limit on the number of admitted events in a data directory and no limit on the number of carrier records in a proposal.
Each carrier record still has its per-record byte limit.
An operator can set optional quotas with `--max-admitted-events N` and `--max-carrier-records N` on the load command, or with `maxAdmittedEvents` and `maxCarrierRecords` in the library call.
A quota is off by default. When a quota is set and the load passes it, the loader stops and names the configured limit.
A host that cannot fit the data fails with a physical error, such as out of memory or a full disk. That is not a loader quota.
The loader reads carriers one at a time and stages verified records in batches of 256.
One final transaction promotes the staged records and the accepted events together.
Memory use still grows with the whole data directory, so size the host for the full dictionary plus the proposal.
The loader loads the complete coordinator state before it reads carriers.
It does not deep-copy that state, and it builds no index over the whole dictionary before loading.
It keeps the changed events, their IDs, new journal entries, and small per-proposal body maps beside the loaded state.
At commit it builds one shallow copy of the event map and journal that shares the retained event objects.
A proposal that changes every event therefore holds the loaded state, the changed events, and the commit copy at the same time.
Retained-body checks can also build a set of the content tokens that retained events map to bodies.
That set holds one small token per retained body, not a copy of each event.

The loader requires exclusive local access. It is not an online import endpoint.
Source account management, cross-post marker reconciliation, and model-assisted place conversion remain outside this importer.


## Places, rafsi, and attribution

Extraction versions `lensisku-detail-fidelity-v1` and `lensisku-sql-fidelity-v3` use the `explicit-x-places-v8` conversion recipe.
The [format specification](../../docs/format.md#placeholder-conversion-during-import) defines its supported forms and limits.
The importer preserves exact source strings and records each converted span with Unicode scalar offsets.
It declares observed indices in a context frame. It does not infer a complete place list.

Finished delimited forms allow adjacent Han, Hiragana, Katakana, and Hangul characters, including their script-specific combining marks.
CJK punctuation needs no separating spaces. Other scripts retain their letter boundaries, including Latin ordinals and genitives.
Bare forms, digits, and mathematical guards keep their existing boundaries.
Extra math closers immediately after a finished form keep that form literal.

The `lu` guard preserves nested quotations and skips closing markers protected by `zo`.
The `lo'u` guard ends at its first unprotected `le'u` and skips tokens protected by `zo`.
Neither `lo'u` nor `lu` inside that guard protects `le'u`.
Inside either guard, `zoi` or `la'o` keeps the uncertain remainder literal with a warning.
Unresolved boundaries take the same conservative path.

Clear parenthetical marker mentions stay ordinary text. An ASCII-started `zo` token stops before a CJK continuation.

Notes, etymology, examples, source history, component variables, and quoted relations remain literal.
Mathematical expressions use the finite guards in the format specification.

Known `official_rafsi` and `experimental_rafsi` tokens create separate `rafsi.publish` records under the importer's key.
SQL official claims cite `valsi.rafsi` with a word record. Experimental claims cite `definitions.rafsi` with a definition record.
Detail claims cite the corresponding field of their source answer. Official claims use the word ID and experimental claims use the definition ID.
The importer selects these claims with their definitions and retains exact envelopes for repeat imports.
A removed source assignment leaves its old claim retained but outside the current import selection.
The existing definition gate still applies. A claim needs an active eligible definition for its word.
Both kinds start active and unreviewed. Publication supplies no endorsement or ranking privilege.
A token present in both fields retains separate source claims for the same pair.

SQL `cached_username` and detail `username` supply names for display only.
The pinned [Lensisku cache migration](https://github.com/lojban/lensisku/blob/38eb956ad81138b52a4ac1d2f77589548e49cde9/migrations/V156__cached_glosswords_pipe_separator.sql#L61-L79) joins names through `definitions.userid`.
Source references identify those fields. SQL bodies retain display lookup references separately from numeric account evidence.

The source field `cached_username` remains in `legacy.original.definitions`. Importer-made lookup metadata stays outside `legacy.original`.
A username alone never supplies an account number or author controls.

SQL `time` supplies the source timestamp as its original seconds string.
The browser uses that timestamp before `created_at`, which can date a later database migration.
Unknown dates stay absent. The Source disclosure keeps each original date label.

The proposal's `fidelity` report counts fully converted, partly converted, blocked, and untouched selected definitions.
A fully converted definition contains converted places and no remaining recognized variable patterns in its main text.
A partly converted definition contains both.

A blocked definition contains no converted places but has a recognized own-place candidate, even inside protected literal text.
Candidates use `x_N` or `x_{N}` within the supported range, outside longer ASCII identifiers. They need not pass the conversion guards.
An untouched definition has neither converted places nor recognized own-place candidates. Component-only patterns remain in this category.

The report also counts unconverted patterns, named definitions, and selected rafsi claims by source field.
These counts describe the selected output, including publications reused from an earlier extraction.
A routine repeat import does not rewrite old signed bodies to apply new software.
Use an explicitly authorized new proposal when the operator needs a fresh extraction.
