This importer prepares signed proposals from pinned local Lensisku JSON captures and SQL snapshots. A proposal contains attributed definitions, rafsi claims, an import selection, and a view. An import selection lists the exact publications that the view accepts.

## REST captures

The current extraction supports the audited definitions-list endpoint and English language ID 2. The two-row fixture comes from the pinned 2,429-row capture. Its provenance file names the full capture digest and explains the derived sample.

The importer signs the extraction with the supplied disposable key. Numeric author evidence comes from an explicit `user_id` field or the audited endpoint's numeric `user_id` filter. A username alone does not establish account authorship.

Authored strings and source number tokens remain in `legacy.original`. Source fields with endpoint placeholders remain unknown in the lexical digest. This recipe marks `official_rafsi`, `experimental_rafsi`, `rafsi`, `gloss_keywords`, and `place_keywords` unavailable in the pinned listing.

REST extraction `lensisku-list-fidelity-v3` omits derived, display, and viewer-specific fields from new publications.
The omitted fields include `embedding`, `similarity`, `can_edit`, `user_vote`, `comment_count`, `has_image`, `sound_url`, `langrealname`.
It also omits `metadata`, `processed_text`, `canonical_word`, and `cached_*` fields.
The legacy limitations name those fields. Their exact values remain in the archived capture.
The extraction keeps source scores, authored restrictions, dates, and numeric account evidence.
Joined usernames supply display names with separate source references. They never establish numeric source authorship.

New observations retain an archive reference and exact field coverage instead of another copy of the raw row.
Earlier signed publications and observations remain unchanged.
A compatible capture can reuse an earlier publication. A later known-field edit creates a new publication under the current extraction.

Text remains literal rich text with a null frame. The importer does not infer place structure, place keyword indices, or individual votes. It preserves rafsi fields at their source locations without publishing automatic rafsi claims.

Known rafsi fields split on ASCII whitespace. Non-ASCII whitespace stays inside its original token and receives a review notice. Manifest-unavailable fields supply no known lexical value.

A missing, null, or manifest-unavailable `type_name` leaves the row unresolved. The importer preserves its exact source and prior selection until the type is known. A present unsupported type maps to `other` with an explicit source limitation.

This extraction records classification as one atomic lexical field. It also requires an explicitly fetched `selmaho` field with a string or null value. Missing or manifest-unavailable `selmaho` leaves the row unresolved until that classification evidence is complete.

Rights remain unknown because the capture contains no rights statement. An importer signature does not grant permission to distribute the text. The local proposal does not establish public contribution terms.

Run the tests from the checkout root:

```sh
npx tsx --test packages/importer/test/*.test.ts
```

The tests use the operating system's temporary directory by default. Set `JVC_TEST_ROOT` to choose another test directory. Each test run removes the temporary directories that it creates.

Create an external file that contains a disposable seed as 64 lowercase hexadecimal digits. Create a roots file that contains the operator's explicit array of identity allocations, or `[]`. Keep the seed outside the output directory.

The manifest names `source`, `url`, `retrieved_at`, `sha256`, `extraction`, `recipe`, and `unavailable_fields`. Use `extraction: "lensisku-list-fidelity-v3"` and `recipe: "lensisku-definitions-list-v1"`. The optional `expected_rows` field makes the row count mandatory.
`source` must be a canonical HTTPS origin, and `url` must be a [signed HTTPS address](../../docs/format.md#3-bytes-identifiers-and-signatures) at that origin. The importer signs both values without a repair, so it refuses another form before it signs a record.
It composes each source spelling with the Unicode tables of the format, and it never trims one. A spelling or rafsi that the format refuses leaves its row unresolved.

For this local example, put the disposable seed and roots files in `.cache/import-input`.
The output goes into a separate directory. These paths are examples, not capture provenance.
Run the importer from the checkout root with the source file, manifest, seed, roots, and output paths:

```sh
npx tsx packages/importer/src/cli.ts \
  --source packages/importer/fixtures/lensisku-sample.json \
  --manifest packages/importer/fixtures/lensisku-sample.manifest.json \
  --seed .cache/import-input/disposable-seed.hex \
  --roots .cache/import-input/roots.json \
  --output .cache/import-sample \
  --sign
```

The output includes `carriers.jsonl`, `import-selection.json`, `selected-view.json`, `proposal.json`, and `journal.sqlite`. The source archive keeps the exact bytes and manifest by digest. The carrier contains all retained publication envelopes and their bodies.

The journal is the local record of imported source versions. A repeat run reuses its original signed envelopes and view. Keep the journal with the proposal when you resume an import.

The command saves and flushes the exact source before it commits the SQLite journal. It commits the journal before it writes dependent output files. A repeat run can rebuild incomplete output files from the committed journal.

Existing source files remain immutable at their hash paths. The command refuses conflicting archive bytes. Protocol configuration and journal files use the core JSON parser, which rejects duplicate keys and unsafe numbers.

Changed known lexical fields create revisions with valid parent links. Source reversions reuse an earlier matching publication. Missing fields and absent rows never erase prior evidence or prove source deletion.

The importer keeps the current publication if all jointly known fields agree.
Otherwise it returns to an earlier publication only if exactly one fits.

The importer retains the chosen prior revision's richer field evidence. Different coverage does not establish that omitted fields stayed unchanged. The archived observation preserves the poorer capture as separate evidence.

If the current publication conflicts and multiple earlier publications match, the report marks the reversion unresolved. The current selection and richer evidence remain unchanged. This result does not assert which historical revision the partial capture represents.

Problem rows remain in the exact source archive. The report marks the proposal incomplete and names each unresolved row's source ID, source position, and reason. Valid rows continue through the same batch.

Exit status 0 means that the command saved a proposal. The proposal can still contain unresolved rows.
Before you submit a proposal, read the `incomplete` field and unresolved rows in the JSON output.
Automated callers must inspect this output instead of using exit status alone.

Identical duplicate source rows count once. Conflicting duplicate IDs receive explicit conflict notices and produce no new publication for that ID. Existing selections remain unchanged for conflicted or unrepresentable rows.

New field coverage becomes an archived enrichment observation. It does not automatically create a historical author edit. The report records additions, revisions, reused publications, source reversions, enrichment, and absent rows.

The default proposal disables account controls and declares no account witnesses. The supplied roots remain an explicit operator choice. Legacy scores never become influence allocations.

If the journal is missing while prior output remains, the command stops. Rebuild the journal from retained source evidence and envelopes before another import. If a process leaves `.import-lock`, settle that process before you remove the exact lock directory.

A leftover import selection or source archive also requires explicit recovery. This includes an interruption after the source becomes durable but before the journal commits. Archived source alone cannot prove that no prior signed output escaped.

This command does not implement automatic journal reconstruction. Recover the old envelopes and journal before you resume. Choosing a new output directory is an operator decision with possible duplicate-publication risk when old envelopes cannot be recovered.

The REST command requires a complete local capture instead of fetching live pages. It does not claim that absent rows represent authenticated deletions.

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

The SQL and REST source origin is `https://lensisku.lojban.org`.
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
Rights stay unknown by default. To cite Lensisku’s notice, add `--lensisku-public-domain` to the SQL command.
The option applies to new definitions and their notes, glosses, and etymology. It applies only to the exact Lensisku source origin.
The notice records what the importer reports about the source. It does not prove historical consent.
The list command has no notice option. A reused definition keeps its signed rights on either command.

The SQL command accepts the pinned archive TOML manifest or an extraction manifest in JSON.
It compares the source digest and byte length before extraction.
The manifest `url` is a signed HTTPS address or a local `file:` URL. A `file:` URL stays in the archive, and the signed records name no address for it.
The source archive retains the original manifest and a reference to the exact external dump.
It also saves the run manifest with `lensisku_public_domain` and `notice_sha256`. Keep both manifests.
Keep the external dump available at that path. The proposal does not contain a copy of its source bytes.
Use a distinct immutable file for each later SQL snapshot.
The command refuses a new digest at a path that an earlier archive reference uses.

Use an external disposable seed and an explicit roots file, as for the REST command.
From the repository root, run the SQL command with your local input paths:

```sh
npx tsx packages/importer/src/sql-cli.ts \
  --source /path/to/lensisku-public-data.sanitized-v3.sql \
  --manifest /path/to/lensisku-public-data.manifest.toml \
  --seed .cache/import-input/disposable-seed.hex \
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
The estimate has no budget by default, so the SQL command does not stop for total size.
Pass `--budget-bytes N` to the SQL command, or `budgetBytes` to the library call, to set an optional budget.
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
The REST adapter reads the shared SQLite journal into memory.
The SQL extraction continues to stream carriers and use disk storage for joins.
The journal indexes observations by record and run.
The journal uses the format name `jbovlacku-import-ledger-v3`.
If a write stops before commit, SQLite can roll it back when the importer opens the journal.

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

Extraction versions `lensisku-list-fidelity-v3` and `lensisku-sql-fidelity-v3` use the `explicit-x-places-v8` conversion recipe.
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
REST claims cite the corresponding field of their source definition.
The importer selects these claims with their definitions and retains exact envelopes for repeat imports.
A removed source assignment leaves its old claim retained but outside the current import selection.
The existing definition gate still applies. A claim needs an active eligible definition for its word.
Both kinds start active and unreviewed. Publication supplies no endorsement or ranking privilege.
A token present in both fields retains separate source claims for the same pair.

SQL `cached_username` and REST `username` supply names for display only.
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
