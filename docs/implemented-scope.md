# Implemented scope

This document records what the software implements today. The specifications, starting with the [format specification](format.md) and the [frontend specification](frontend.md), define the target product. A behavior belongs here only after its tests pass.

Each section describes the implemented behavior of one area, with its known limits and unfinished parts. The last section lists further target features that have no implementation and are not named elsewhere in this document.

## Shared core and records

The Rust libraries implement canonical records, SSHSIG signatures, causal state, identity continuity, imported account controls, and exact ranking bounds.
Native and WebAssembly builds share the format rules. The TypeScript application uses generated WebAssembly bindings.
Full evaluation inputs and carrier imports reuse a bounded public-key cache.
Every record still applies the complete signature profile and equation, with the same rejection errors.
The [development guide](development.md#signature-verification) explains the cache and the verification cost example.

Each prepared input packs its authenticated actions and retained bodies into one arena of flat buffers and 32-bit handles. Each arena stores each distinct string once.
Accessors preserve exact JSON values, including malformed actions, null fields, and every accepted number form.
Evaluation and ranking read the compact values without reconstructing `serde_json::Value` trees. State, checkpoint, and host-record serialization keeps the existing JSON bytes.

The definition validator accepts omitted [optional definition fields](format.md#absent-fields-and-compatibility) and their explicit default values.
Readers and editors apply defaults to separate interpreted values. Stored bodies, exports, hashes, signatures, and event IDs retain the original signed content.
New definitions omit optional fields with default values. Required fields and imported source evidence remain required.
The signed lexical kind for fu'ivla is `fuhivla`. The browser uses one shared label helper to display "fu'ivla".
Raw JSON inspectors retain the signed label.
The validator rejects the earlier `fuivla` label without an alias.
A new version of each private projection forces backfill of stored validation results under the current schema.
Formation sources accept an omitted or null `word_ipa`. They reject `stem` and `ipa`, including null and empty values.

The shared core owns the [version 1 text and address rules](format.md#3-bytes-identifiers-and-signatures): the Unicode 16.0.0 tables, the frozen control and white space sets, the refusal of unassigned characters in Lojban spellings, and the HTTPS address grammar.
The web app, the assistance service, and both importers use the core to prepare a spelling and to check an address before they sign. The Unicode tables of the browser or of Node do not decide a signed spelling or an identifier.
An importer composes a source spelling but never trims it. It reports a row as unresolved if the core refuses its spelling, and it keeps the exact source bytes.
The [shared format vectors](../crates/jvc-core/tests/fixtures/README.md) compare the native core, the WebAssembly exports, the TypeScript facades, and the SQL importer.

The shared core accepts `entity`, `mass`, and `tuple` as retired tags in signed version 1 bodies.
Sorting and uniqueness compare signed tag strings. A retired tag can appear beside its current equivalent without an automatic merge.
`entity` means `referent`. `tuple` means `sequence`.
`mass` is an opaque legacy annotation outside the current tag tree and has no current alias.

The draft model preserves these hints for review.
Before a new signature, the author must replace retired tags with current standard or custom HTTPS tags, or remove them.
Explicit alias replacement preserves the note, abstractor, and relation arity. After that action, identical tags and alternatives appear once.

The shared core computes virtual place-conversion identifiers and converted definition content.
The evaluator admits and counts judgments on virtual definitions, and word ranking accepts conversion groups.
`GET /words/ID?spelling=FORM` serves converted virtual candidates with combined ranking, and `GET /virtual-definitions/ID` resolves exact virtual descriptors.
The signed definition page links to exact conversions under “Place conversions”.
The browser verifies the signed base, computes the text and place mapping locally and shows the exact site or personal score when available.
Word pages with a spelling show stored and converted definitions in one site or personal ranking.
“Place conversions” on the word page uses the visible definitions. Each converted card links to its signed base and its permanent page.
Personal rankings with spelling use separate jobs and results from plain reads.
Readers can endorse, oppose or clear a conversion from either page. Before signing, the browser checks the conversion again against the same signed revision.
All spellings share the judgment. Recent activity and the outbox link to the exact conversion. Retiring the base suspends the judgment, which the reader can still clear.

## Server and storage

The Node server listens before it loads the dictionary. Until it is ready, the API answers HTTP 503 with code `starting`, and readers get the browser application.
A ready server gives the same answer to each read that needs an evaluation until its first evaluation is complete.
A lock of the operating system lets one process at a time use a data directory. It ends with its process, so a crash never blocks the next start.
The [operator guide](operator.md) describes health checks, restarts, and the files of the data directory.

The Node.js server uses local object files and SQLite for admission, receipts, snapshots, search packages, and dictionary API reads.
`GET /api/v1/recent` serves rows recorded on the first public admission of a native definition or rafsi claim.
One command saves the dictionary, that log, the local policy, the loaded view and the spending records to one archive, also beside a running server.
Two more forms check an archive and build a new data directory from it offline. The [operator guide](operator.md#save-the-dictionary-and-restore-it) describes them.
No backup runs by itself, and no command sends an archive to another host.
Derived search package parts live in `package-parts/`, package manifests are served from memory, and parts outside cached package sets are deleted 60 minutes after their last reference.
The native `jvc` command reads, writes, validates, and merges dictionary carriers. It also reads exact committed Git trees locally.
Carrier reads and `jvc` file inputs have no total size quota by default. Optional local quotas can be set with the carrier `*_with_limits` forms. The `jvc --input-limit BYTES` flag applies only to direct FILE arguments, including `--selection FILE` and `--policy FILE` arguments. Carrier DIRECTORY and REPOSITORY reads use `ReadLimits`, not that flag. Per-file and per-record bounds stay in force, and JSONL inputs are read one record at a time.
The [carrier guide](../crates/jvc-carrier/README.md) describes canonical files, import selections, retention policies, and read limits.

The Node adapter serves the revised SQL import with 59,125 definitions in 44 languages.
The extraction omits derived vectors and cache fields from signed bodies.

HTTP admission rejects body values other than objects or null before it stores a record.
Schema-invalid objects remain available as signed content, and null keeps its missing-body meaning.

The server stores private compact records in the same transaction as admission, including offline loads and late bodies.
Cold evaluation, view changes, core upgrades, and checkpoint fallback reuse those records without another signature check or body hash.
A versioned backfill parses existing private data once. The browser authenticates its original records independently at sync or during a projection rebuild.
The first write after restart reconstructs retained envelopes from private event fields without reading their original objects.
A versioned golden fixture guards extraction changes. Undecodable derived rows emit diagnostics and trigger parse-only repair.
The SQL loader stages changed projections in bounded batches and commits them with accepted events.

One transaction writes an accepted event and its open snapshot version together.
A publication that changes no event writes no version row. The first write after an offline load compares no version row.
One durable format number covers the snapshot headers and the event version rows.
A new directory gets the number when it is created. The server and the offline commands refuse a directory with content and an absent or different number.
Projection rows of an older core version go in pages.
A stored pair of core versions marks that work done, so a start on a current directory scans neither projection table.
The server refuses the legacy single-table coordinator blob. It does not convert it.

HTTP dictionary writes carry a fair share for each signing key and each client network. The defaults are 30 envelopes a minute and 500 a day, and one setting applies to both scopes.
A writer that reaches a limit keeps its signed record, and the browser sends it again later. A refusal charges nothing and never moves its own deadline.
One active admission and 64 waiting places cover the three HTTP write routes, and a request refused there stores no object.
The public server accepts only action kinds from the one core catalog. Direct offline admission still retains unknown signed records.
`local-policy.json` lets the operator stop writes or refuse a key within ten seconds without a restart. Reads, search and AI help continue during a stop.
A rule for a text refuses new bodies within the same time. The next restart removes stored bodies and their derived copies. Signed envelopes and import selections stay. The [operator guide](operator.md#withhold-a-text) describes the steps and the copies that remain.
An optional `JVC_STORAGE_QUOTA_BYTES` counts the canonical bytes of the distinct objects the accepted inventory references. It is off by default, and nothing else limits the size of the dictionary.
The server receives complete headers within 15 seconds and the whole request within 60 seconds. A slow answer never cancels a write already in progress.

The [trust boundaries](frontend.md#trust-boundaries) state the trust assumption. The [development guide](development.md#initial-lensisku-data) explains the offline backfill command.

The evaluated checkpoint contains results and search packages. Its record inputs come from the separate compact store on restore.
The adapter uses separate Node worker threads for completed reads and new evaluation.
A worker thread runs code independently within the same process. At most two evaluation runtimes remain live.
After publication, the host releases the older runtime when its active calls finish.

It keeps that snapshot's completed state and packages in the bounded cache.
Pinned reads use those results without restarting evaluation. Word scores remain unavailable after the older runtime stops.
The next evaluation can evict the older cached result when it needs the slot.
A failed unpublished package job releases its configured-view protection while active calls keep their cache entries.
An alternate view can then use that slot after those calls finish. The completed snapshot keeps its protection.
Recomputing an older retained snapshot does not give it newer protection than the completed snapshot.
This also applies after a late body changes the snapshot without advancing the event position.
The cache uses the saved coordinator revision, including after restart, with snapshot ID as a fixed tie breaker.
Pinned reads load this revision before any unpinned current read.
Node also retains this order when newer accepted records wait behind a completed checkpoint.

Evaluation threads transfer state bytes without retaining another parsed JavaScript state. Judgment updates share unchanged result objects on the main thread.
After an accepted write, the main thread reads the new state, builds the search packages, and saves the checkpoint in [short slices](development.md#work-in-slices). Other requests get answers between two slices. The start of the server uses the same slices.

The adapter normally captures at most one checkpoint per minute. A failed live export can retry once immediately.
Shutdown closes idle connections and grants up to ten seconds for evaluation.
It saves the latest completed checkpoint before stopping its worker, without waiting for the capture interval.
Durable handlers and file operations can extend shutdown beyond that limit.

A faulted worker leaves completed results available on the main thread.
Word responses can report unavailable scores while a replacement restores in the background.

After a crash, the adapter can restore an older valid checkpoint and evaluate the later records.
If the checkpoint predates the stored materialized snapshot, interpreted API reads answer `starting` until catch-up ends.
Recovery does not expose that older checkpoint as the current public snapshot.
The [development guide](development.md#initial-lensisku-data) describes state reuse, checkpoint costs, and the measurement limits.

## Search

The search page uses one box and separate Lojban word, definition, and optional meaning groups.
Each group has its own pages and show all action. Known complete dictionary spellings put word matches first. Other queries put definitions first.
Pause periods, commas, and the `h` apostrophe alias count as the same complete dictionary spellings.

Version 3 packages store their ordering view once, with a status per entry. Other formats count as absent. Settings offers the usual Download action. A failed refresh leaves the saved package usable.
A chosen view that differs from the package view keeps Definitions first and explains that limit without asking for another download.

Meaning search uses inline consent for the named provider and scope. It stays absent when AI is off or the service is unavailable.
The prompt has Allow and Not now buttons. Details contains the fields sent, consent duration, profile, and lasting off choice.
"Not now" stops meaning search for this page, including a pending consent save. Stored provider consent stays available for later pages.
Pending and failed indexing remain visible beside meaning results. Search source at the end of the group contains its snapshot, view, and profile.
Back restores saved meaning results without another provider request. A failed matched-definition read retries without repeating inference.

With consent for the current provider, scope, task, and fields, "Meaning search on · Turn off" appears beside search. Before a meaning-search choice, that line is absent.
Consent for a different known provider or scope shows "Meaning search needs consent · Turn off".
An unknown or unavailable provider keeps the neutral "Meaning search · Turn off" line for saved consent. The line and consent details offer a lasting off choice. That choice keeps consent and other AI choices.
Discovery updates and failed saves keep focus on the off control unless the reader moves elsewhere.
When AI and a query profile are available, the on control returns beside search. Lexical counts and controls do not wait for meaning requests or definition reads.
Source metadata stays in Search source and snapshot. The first upload notice stays outside it before the request.
Local search reports when the package lacks status for the chosen view.

One screen-reader count region announces lexical groups in displayed order. Local counts include the full total and the shown count when rows remain hidden.
A settled meaning update includes those lexical counts before its meaning count. Smaller group headings show their counts on the same line.
Each expansion preserves keyboard focus. Search cards keep votes beside attribution and omit reviewer disclosures.
Word pages fold snapshot and view IDs into Source and scores. In the site view the disclosure also holds the local score comparison. Reading language lists show names and omit the test tag unless it is active.
Downloaded search packages permit local search without a request for each query. Version 3 packages carry authors, notes and rafsi for result rows.
They store the exact spelling and the glosses of each permitted place conversion. Server and saved searches find converted spellings and place glosses. A derived row links to the conversion and names its base.
Only the server resolves an alias through a short rafsi claim. Pattern searches and the lujvo part picker keep stored matches only.
The first writing step checks typed forms and nearby matches for conversions in the saved package or on the server with consent.
Authors can open the exact conversion, edit its signed base with the relevant place in focus, or continue writing separately.
The server check sends a typed conversion in the word request body. The draft stays in the browser.
A package has no per-language totals: any part, entry, or byte count downloads, and each part keeps its 4 MiB and 2,000-entry bound. Package manifests carry `Cache-Control: no-store`, and each part remains available for at least 60 minutes after the server last served a manifest that names it. An optional package download quota (`packageQuota`: parts, entries, bytes) can cap one download. It is off by default.

Local and server search share TypeScript morphology and match ranking. Compound cmavo match exact component sequences, contiguous runs, and ordered subsequences.
For example, `i seri'a bo`, `ise ri'abo`, and `iseri'abo` find the same compound. `i bo` also finds `iseri'abo`.

Exact and contiguous compounds keep cards for uncovered query words. With `ije` present, `ijebo klama` keeps cards for `bo` and `klama`.
Without a joined compound, `ijebo` shows `i`, `je`, and `bo`. Subsequence matches keep individual cards, and repeated words share one card.

Punctuation, digits, and `h` aliases also find a single recognized word. One-word prefix families precede containing compounds.
Long lists offer "Show all". Case and acute headword stress marks do not change match classes.

Queries permit 512 recognized words and 300,000 parser steps, with 128 phonemes per run. The index covers dictionary headwords through 256 bytes.
A limit notice preserves ordinary text search and states incomplete sequence coverage.
One work budget (200,000,000 work units) and one deadline (300,000 milliseconds) cover a whole local-search request in the style of the pattern-search bounds: package validation, index preparation, map building, query parsing, scanning, grouping, sorting, nearby ranking, response mapping and transfer, and the page-side reference rebuild. Before the first work charge, the unbudgeted list-shape pass checks the outer `entries` list and every row's `glosses`, `selmaho`, and `rafsi` lists across all rows so sparse or non-dense lists report an invalid package instead of a budget limit. After that list-shape pass, each budgeted stage charges its work before doing it, so an exhausted budget stops the next unit instead of letting a batch run past it. Scans, grouping, sorting, ranking, and mapping failures report the local-search limit message; preparation and validation failures report that the package index is too costly to build. The defaults complete an ordinary query on a package five times the base data. A configured `workLimit` or `deadlineMs` value overrides them. A valid large package is never reported as malformed: malformed input reports an invalid package, a package the device cannot fit reports that it does not fit (an allocation-failure message — `Array buffer allocation failed` or `out of memory` — or a storage quota error; an `invalid array length`, an engine string-capacity failure, or any other crash keeps the startup message), and a configured quota reports the quota. The server does not use this product budget: package building and remote search keep the existing server execution policy with the budget explicitly off.

Saved-package validation and search run in a static module worker. Search pages, nearby lookup, and lujvo part lookup share two prepared packages by distinct in-memory identity.
Local search transfers references for 20 results per group initially. Show all fetches only the remaining results through the 1,000-word browser limit. Displays cap what they render: part lookup shows at most 1,000 entries of one hit and names how many more the hit carries, the rafsi page shows at most 1,000 matching pairs, and the typed-word check shows the first 100 definitions with a Show all action that renders the rest in batches of 50. Actions use the whole set: lujvo Add records every definition and claim of the hit in one synchronous step, and the typed-word Show all renders every remaining definition.
Nearby lookup ignores late results after meaning or language edits and recovers when the current language package returns.
When no local package is usable, or local search cannot start, cannot prepare the package, or runs for five seconds without an answer, an in-app consent dialog lets nearby lookup use the server.
That consent names up to six query words, the host, and the definition language.
The server search sends one request for each word and pins the snapshot and view of the first answer.
The panel reports a server search while requests run, keeps results across edits that leave the words unchanged, and offers a retry after a failure.
Overlong queries and search-phase budget limits stay local.

The server prepares lexical indexes during package materialization, before completed snapshots become readable.
For the selected view it also indexes the publications by word, so a word read does not walk the publications of other words in the service.
The core ranks a word with one walk over all publications, and it calculates each different trust graph of the word once. It repeats a failed graph only when the descriptions of the failed graphs of that word pass 4 MiB.
Within one page session, `LocalStore.get` checks durable revision markers and retains at most two language snapshots in memory.
App writes and deletions write a new revision marker, so this tab's writes, another tab's app writes, and eviction by a third language cause the next read to read fresh from storage even when the snapshot ID is unchanged.
Page reload clears the session cache, so the next package read after reload reads fresh from storage, and every row passes the checks before a page uses the package. This catches raw storage edits that kept the revision marker and fail the checks that apply to that page.
The [search specification](frontend.md#4-search-and-reading) defines the bounds, ranking, and fallback rules.

Local and server search also share bounded pattern matching in WebAssembly.
`/.../` searches by an unanchored, case-insensitive regular expression. Globs use `*`, `?`, `@` for a vowel, and `$` for a consonant.
Globs match the whole spelling. `*` and `?` consume any character, including spaces and punctuation.
Literal `h` reads as an apostrophe. Matching ignores capitals and acute stress marks.
Meaning retrieval and rafsi claim previews use literal search. Natural-language questions keep ordinary text search with a short punctuation note.
Patterns return headword matches before retained rafsi matches, with normalized spelling order and a final word-ID tie break and the usual "Show all" behavior.

The rafsi page accepts the same patterns and keeps each matched assignment separate.
Version 3 packages supply bounded rafsi metadata.
The shared engine caps compilation, per-candidate work, and total work by compiled state count.

Node reuses two initialized workers and starts each task deadline after initialization.
The Node server admits two active pattern scans and eight waiting requests. Excess requests return HTTP 503 with a retry hint.
The browser retains its worker deadline.

Plain local cancellation preserves prepared packages. Canceling a running pattern stops its worker.
Invalid patterns and exhausted limits give explicit errors without partial results or a silent remote fallback.

A download keeps its requested language even when the language selector changes before it finishes.

## Reading pages

Search sits in the header of every page. Result rows show the headword, rafsi, type, highlighted definition text, attribution, and a net score with Endorse and Oppose arrows.
Word pages show every definition under the selected view, with place strips, revision notices, comparisons, source evidence, rafsi pair cards, and reviewer details.
After an HTTP 503 read failure, word and search pages offer Retry reading with the same URL and selected view.
A reading page that misses a part while the server starts shows one notice and reads itself again one time when the first evaluation is there. If the reader used the page, it offers Retry reading instead.

When a read loses part of a pinned page and the dictionary has moved to another snapshot, the page keeps what it shows and offers Update this page. It compares the manifest once when a failed part does not already prove expiry. The button follows the same rules as Retry reading for unsaved work. It opens the same address on the new snapshot, keeps the result depth and returns the reader to the same or a nearby entry unless they have already moved. Back can restore the new search answers. It offers a retry for an updated meaning search that did not finish. Recent submissions keeps paging by arrival.
A failed retry shows its retry number and announces the current error reason, including HTTP 500 and connection failures.
Revision comparisons group changes by readable fields and numbered places, with rich text and complete place and source details.
They align inserted and removed list items and keep exact structured values in closed disclosures.
Import evidence changes use a short presence or absence line. Comparisons still detect every change in the interpreted body.
Comparison fields follow reader order and show invisible controls as escapes. Nested lists align their changed items, with bounded alignment work and batches of 50 displayed changes. Sparse edits in long lists retain alignment within the edit budget. Keyboard batches focus the first new row, including the final batch.
Direct revision reads retry unavailable bodies on the next visit. A known missing body stays missing within its pinned snapshot.
Settings can show Zbalermorna beside Latin headwords on word and search pages. A local preference puts definitions with your judgments first without changing scores.

Remote lexical search, word pages, and downloaded language packages exclude definitions whose receipts are not effective.
Word pages and language packages retain effective deprecated definitions.
Remote search includes them through its retired-results filter and shows each publication's status.
Reads pinned to an earlier retained snapshot use that snapshot's state. Word pages and remote searches accept pins for the server's view.
The author of a native definition can retire and restore it from the word page and the definition page, also with a successor key after an accepted handover. One signed record settles a conflict between devices.
The card shows the status to every reader and shows the author the saved choice, its delivery and the known result. Rafsi claims and imported definitions have no such controls yet.

`/recent` shows that log to a reader with no key and no downloaded package.
The footer and an empty search link to it. A local package does not remove that empty-search link.
A nonempty query does not add that link. The page shows at most 20 matches, dates use UTC, and retired rows stay hidden until the reader asks for them.
Readers can combine the retired filter with `New words` and `Not yet reviewed by others`.
`New words` uses this server's arrival order across languages and imports.
`Not yet reviewed by others` uses valid judgments from other people in the site view.
The address keeps the filter choices when a reader reloads the page or goes back.

## Keys, identities, and delivery

The browser supports anonymous lookup, verified definition pages, encrypted key backups with a recovery test, and signed delivery with per-server receipts.
Public identity pages show the signed profile, counts, and activity. Trust actions offer a private rule or a public signed record.
Private trust and Ignore controls apply each addition or removal in one storage transaction, so concurrent unrelated choices remain saved.
A private choice saves the profile name on screen. The Trust page and the personal score details show that name with the fingerprint, and do not ask the server for the name of a person because of a private choice.
The local key edits its public profile, with a signed preview of the name, biography, and HTTPS links under the format limits. A rafsi pair link opens the pair's word and rafsi from the local search packages.
The browser keeps the key's own records that it fetched from a server, so later signatures read them locally. It handles at most 16,384 own events for each key and 64 concurrent branches. It refuses a signature that would take the key past the event limit. It also refuses to sign when the key has more than 64 branches. The browser groups judgments by target once per read and works out each choice when a page first asks for it. After a handover, the events of each earlier key have the same limit of their own.
The Not delivered page lists waiting and stopped records. The header marker counts the same records, and stopped rows offer Resume and Save as file. “Save them as a file” holds every record without a saved acceptance from each recipient, also one whose first send still runs or that another window signed.
Stopped records stay in the browser until the author resumes delivery. The page describes retry reasons only for waiting records.
Discard asks first and removes an unfinished stopped record only when no later local own record depends on it.
Compromise, transfer, and acceptance records must be delivered and cannot be discarded. Fully delivered records keep their signed bytes and receipts.
The storage transaction checks these rules again and restores retained predecessors to the frontier after a discard.
If authenticated server history later includes a discarded record, the browser restores its history and permits later signatures to follow it.
The app tells the author once that the record reached a server. The notice stays through navigation until dismissed.
Delivery looks up receipts before an uncertain retry. A valid Retry-After header sets a deadline when it arrives. The deadline sets the earliest start of the next automatic attempt for that recipient. It does not interrupt the attempt that received it. This tab keeps the latest deadline it sees for each recipient, including after read failures.
A cross-origin peer must expose Retry-After through CORS. The bundled service exposes it for allowed origins.
Try now and Resume can override the deadline for their own attempts. After a reload, either action can replace the one saved time, which no longer identifies the server deadline.
If the browser cannot save a delivery result, the open tab keeps that exact write with its original merge identity and retries only the local transaction, also offline and while the record is stopped. That recipient gets no new request until the write commits or a newer saved row supersedes it. Other recipients and records continue. A validated acceptance then needs no further request. Local retries never change a recipient's network time.
Each recipient has its own next network time. A manual action gives each eligible group member one turn per recipient. A turn at one recipient cannot serve another.
An action gives each unfinished predecessor its turn first. It trusts only rows that this tab read or saved during the action, and the send-mark transaction reads the predecessors again.
A failed read or unsaved result other than acceptance holds the child at that recipient. The child keeps its own network time.
Within this tab, Try now, Stop, Resume and Discard take their turns in call order for each record. Try now, Resume and Discard act on saved rows after the attempt in progress ends. While the record stays stopped, no new automatic send can start. A prior explicit action can still send after Stop returns. Try now and Resume retry pending writes once first. A Resume whose pending write still fails does not take effect. Discard resolves pending writes first. A record that every recipient accepted stays, including when an acceptance still needed saving. Stop, Resume and Discard report a missing target when their transaction finds no record.
A receipt-only attempt creates no send mark. A failed send-mark write sends nothing. Within this tab, the next automatic attempt still waits for the deadline from the lookup.
After reload, the browser schedules retries from saved outcomes and send marks. A reload loses an unsaved result. A later attempt can send the identical bytes once more.
If an envelope read fails, or its bytes do not parse, match or verify, the next attempt checks the receipt and envelope again and does not send. Only positive evidence ends the pending verification. A failed send-mark write after such evidence saves the evidence, and a later attempt rereads the row. A verified missing body, or a receipt for an envelope that does not match, permits an identical retry.
One automatic pass runs at a time and sends one request at a time. Explicit actions do not wait for it.
The header marker, the saved publication page, the outbox, the handover status and the line beside the judgment arrows draw from one delivery summary. They get rows and changes from the delivery engine without outbox reads of their own. They show a result that still needs saving, an unconfirmed outcome (including an unknown one), or a stopped record without promising an automatic lookup. Each signing action gives its records their first turn before automatic delivery starts for them. This includes a handover, a recovery and a compromise notice. The saved publication page shows one progress status during the first delivery, until a member fails or its result still needs saving. During its own Try now, the status stays until the last turn. After a failure, an automatic attempt changes only the lines of the records. Each action reports on every record that it names. After the last turn it reads each unfinished record again, so a receipt that another tab saved is in the report. A missing member or a record without recipients supplies no proof of delivery.
When the server history read fails at the network level, times out, or answers 502, 503 or 504, signing can use complete saved history if the read reported no head still missing here. A large error body keeps the 502, 503 or 504 status for this rule. The setting “Sign from history saved in this browser only” also requires complete saved history. A key made here can sign its first record offline. A key restored on a fresh browser waits for a complete home server read.
Publish and Try now attempt eligible unfinished recipients even when the browser reports offline. Resume must first save every pending result for its record. While the browser reports offline, an attempt asks for the receipt first. A network failure of that lookup keeps the stored outcome and any deadline from the response headers, so Try now leaves a refused record refused. A lookup that gets an error answer other than 404 is retried and never counts as a refusal; for a record that was never sent, an error answer or an answer without a usable receipt lets the send go ahead. Before each send, the browser stores a send mark with a random attempt ID, and a record that was not a first send becomes unknown with an attempt due, so a page closed during the send leaves a receipt lookup. The same transaction decides whether the attempt may send: not when the record is accepted or another attempt stored an outcome or mark meanwhile. An outcome replaces a mark when the mark is its own attempt's, when a valid receipt shows acceptance, or when its attempt read that mark and nothing changed after the read; a later attempt's new mark replaces it under the same read rule. A denied attempt writes nothing. Two tabs can still race in two narrow windows until one tab sends each record (issue #142); no signed work is lost. If the outbox shows a refusal after the server accepted the record, Try now retrieves the receipt. After a duplicate send, the outbox already shows delivery. A timeout or dropped connection during the send makes the outcome unknown, and the next attempt asks for the receipt first. Resume clears the stop and schedules the next attempt with or without a reported connection. Resume makes a refused outcome unknown so that the record is retried. Resume itself leaves every other outcome as it is, such as a header stored without its body; the attempt that follows applies the rules above.
Saved publication pages keep receiving delivery updates after a reload and stop listening when the author leaves the page.
Updates keep focus on delivery controls, and a press that already started on one works once. If its record finished during the press, it does nothing. Updates announce only short status changes, and no step of an automatic attempt after a failure. Try now stays disabled through the group retry and final refresh. On the Not delivered page, Try now of a record is not available while this tab works for that record.
If storage cannot be read, the saved page keeps known records and offers Retry reading. It reports missing records only after a successful read.
Delivered records leave the list but keep their receipts in retained history. With no waiting or stopped records, the page shows a short empty state.

Open tabs check browser storage for saved judgments, trust choices, private rules, delivery status and the selected key. They check again when they come back into view.
Personal scores and order, new public rows and counts, and forms for the selected key update when the reader opens the page again.

Signing needs localhost or HTTPS. A plain HTTP address on another host supports reading only.

A planned handover creates and tests a successor key, shows the old key's heads from every configured peer, searches for an existing transfer, and saves the transfer, the acceptance, and the encrypted successor key in one transaction before upload. Partial upload reads "Old key retired, acceptance waiting", and retries reuse the stored events.
Canceling an unlock discards its pending key after decryption. Lock, page closure, and identity replacement also invalidate pending unlocks.
Authenticated own history also disables ordinary signing after a backup restore or discovery in another tab.
Malformed lifecycle actions do not disable signing.
A compromise notice previews the retained and excluded records of a chosen causal frontier, blocks on missing history, and needs explicit approval for an empty frontier. Ordinary signing from a retired or compromised key is refused.
A word answer lists the definitions and rafsi claims that a transfer or a compromise notice cuts off in `outside_retained_history`. It lists those that wait for an undecided cutoff in `cutoff_pending`. Both name definitions and rafsi claims apart. The word page shows both lists, also when no definition counts. The record page, the recent activity of a key, the rafsi card and the History disclosure say why such a record does not count now. They also name the IDs that a notice skipped. See the [text table](frontend.md#records-that-a-cutoff-touches).
Search results, recent changes and saved packages leave both kinds of records out and do not say so. A rafsi page and a pair link find only words and pairs with a claim that counts. A package marks the rafsi list of a word as complete with `rafsi_complete` also when a claim of the word is cut off or waits.
The page of a claim, a vote or a notice explains a cutoff from its receipt. A receipt is for the selected view of the server. If the reader chose another view, that page shows only the reason codes.
A definition can also wait because an earlier record of its own key is missing. The word answer does not list it if it does not wait for a cutoff decision, and only its record page gives the reason code. The word page and the editor then say only that the server lists no definition in this view.
A word answer with a spelling lists stored records and references to converted definitions separately. The browser uses the references to read the signed bases.

Before lifecycle signatures, peer history scans include accepted records that still wait for evaluation.
The browser pins each scan to the peer's accepted snapshot and authenticates its signed lifecycle evidence.
These raw history reads start no evaluation. Own-history loads also use the accepted snapshot, on every page and before every signature.
Only the check of earlier handovers of the own key reads the last completed snapshot.
When an own-history load fails, these pages show the choices from the history saved in this browser. The word pages and the Trust page mark an absent choice as unknown. An identity page shows only the choices that it found.
If an accepted snapshot expires, the browser starts the scan again, with at most three attempts under the original limits.
Repeated expiry leaves the peer scan incomplete and blocks the signature.
Only a successful scan restores discarded server records. Lifecycle commits compare its stored heads and reject discarded predecessors or later head changes. If the stored heads change while an own-history load reads the saved records, the load reads them again. The reported heads always belong to the records.

After publication, the browser shows a pending notice until the accepted records reach the evaluated word view.
After a profile publication, the profile page waits for that evaluated view before it requests the new claim.
The key page and public profile check live receipts after a reload before they show a pending notice.
A newly observed completion refreshes older cached profiles. Later visits reuse the cache after this page session observes the completion.
Stored local completion evidence prevents repeated receipt reads and preserves the admission receipt.
Current profile reads use page cancellation, cache only successful responses, and offer Refresh after a read failure.
Receipt checks, equivalent-envelope reads, and polling share one fifteen-second limit and stop when the reader leaves.
Profile notices carry the status role. Refresh moves focus to the new heading or the failure notice.
The key page keeps all local controls available while its profile loads in the background.
Definitive receipt failures use separate unconfirmable evidence and permit normal profile reads.
Their notice appears once per session when the browser records the outcome and offers no Refresh action.
Stored completion or unconfirmable evidence keeps later loads quiet.
If the evidence cannot be stored, a later page load can read the receipt again and show the notice again.
HTTP 408 and 429 responses remain transient. Local marker failures do not relabel completed edits.
Public profiles skip restoration for identities that are not current or retired local keys.
After the reader's own record is accepted, a fresh word read waits for that record in both views.
These waits stop after fifteen seconds and preserve accepted delivery evidence for another refresh.
A full-dictionary evaluation can outlast that wait. A refresh reuses the accepted record without another signature.

## Lensisku import

The importer prepares signed proposals from pinned local Lensisku definition details and SQL snapshots. Repeat imports reuse signed records and retain source evidence.
It converts supported explicit x-place forms and preserves unknown fields as unknown. It does not infer individual votes.
The versioned conversion preserves exact source text, records Unicode scalar spans, and declares observed indices without a fixed arity claim.

Finished delimited places can convert before prose dashes and inside gloss brackets. The surrounding punctuation stays text.
They also accept adjacent Han, Hiragana, Katakana, and Hangul characters. Other scripts retain their letter boundaries.

Quotations, component variables, notes, and etymology remain literal.
The Lojban quotation guard preserves nested quotes and quoted closing markers.
Mathematical expressions stay literal when the [finite operator guards](format.md#placeholder-conversion-during-import) recognize them.
List pages schedule detail reads from the last successful observation, including retries for unresolved definitions. Only detail responses supply public signed evidence.
Detail supplies no numeric author evidence or place keyword numbers or languages. The writer uses the definition language for glosses and reports that inference.
The capture command saves the public responses and pins the journal run for offline import. Changes without a new timestamp can escape a list scan. An operator can request a fresh detail by ID.
The importer records unknown rights by default. Both commands accept `--lensisku-public-domain` for the exact Lensisku origin.
The run manifest records the choice. The notice covers new definitions, notes, glosses, and etymology and does not prove historical consent.
Reused definitions keep their signed rights. Both commands propose `simple-routes-shun-v1` with `work` set to `200000`.

The committed Node adapter test uses one signed profile event. Public import tests write local captures by hand.

The SQL fixture retains four source definitions in English, French, and Russian, with available version history and numbered keywords.
SQL extraction streams COPY blocks and joins source rows on disk. It retains separate language tags and separate word-level and definition-level rafsi evidence.
Every table that the importer reads needs a complete COPY block.
Present tables without declared counts are accepted with an unknown-count notice. The importer does not change the archived manifest.
Absent tables and declared logical row deficits leave dependent definitions unresolved and preserve their selected publications and known baselines.
Grouped split records count once, so extra physical lines cannot hide a missing record.
If a keyword table contains malformed rows, definitions without well-formed mapping rows remain unresolved instead of acquiring known empty glosses.
A mapping with missing or extra fields, or a split mapping, keeps the whole table incomplete.
This also applies when a fragment names an existing definition.
If a damaged mapping has no owner in the capture, the whole mapping table remains incomplete even when its row count matches.
A complete empty table can still establish a real source change.
Unsupported rows receive unresolved notices. The source archive keeps the original manifest and records the digest and path of the external dump.
Split rows retain their owner across breaks in different fields. The size estimate counts new publications separately from staged observations.
The SQL `--check-existing` mode requires a copied journal in fresh scratch output and refuses an existing proposal.

An offline command loads signed carriers, their selection, and their view into a Node data directory. Repeat loads preserve receipt positions.
The loader sets no total event or carrier-record limit. Optional `--max-admitted-events` and `--max-carrier-records` quotas are off by default.
Both import commands estimate size before signing and measure the proposal afterward. An operator can set an optional budget with `--budget-bytes`.
Node startup restores the loaded view and its explicit state work budget. The server and loader require exclusive access to that directory.
Full-capture runs remain separate development evidence, not part of the committed fixture tests.
The [importer guide](../packages/importer/README.md) describes its input, journal, signing command, and limits.

Model-assisted import conversion remains unfinished.
Known official and experimental rafsi produce separate unreviewed imported claims, subject to the active definition gate.
Captured usernames supply display attribution without establishing numeric authorship.

## Authoring

The guided wizard has five steps: Meaning, Type, Form, Places, and Publish. The full editor opens every authoring section and permits manual headword and type entry.
Manual authoring works without AI. Publish signs the definition, a separate author blessing, selected rafsi claims, and their pair blessings as one locally persisted group.
Meaning placeholders restart at 1 after each semicolon. Explicit circled numbers and `{place N}` reserve their numbers within each part.
Blanks take the free numbers in order. The count is the highest place number, and the Places step previews each part before approval.
Meaning treats only a backslash before a circled numeral as an escape. It preserves every other backslash.
The Places step and the full editor offer hideable advice above three declared places, with firmer text above five.
A repeating tail counts once. The advice applies to every word type and never blocks publication or enters signed records.
Revise copies a publication into a new draft with its exact parent and keeps every field: links, code, operands, literal circled characters, every gloss with its language and sense, every derivation, and the frame role. The page names the only changes a native revision makes. A revision of imported text cites the authenticated parent and copies its notice once if the parent supplies the exact Lensisku evidence.

Rich-text fields use accessible ProseMirror editors. Places and operands appear as named inline chips. Code and links keep separate inline nodes. Untouched fields retain their exact stored values.
Word-link and derivation spelling advice never blocks a format-valid reference. Invalid references show plain error sentences.

Editor dialogs use surface colors, rounded corners, a soft shadow, and a visible backdrop in both themes.
Cancel sits to the left of the primary action, including at 360px.
The rich editors change the stored node tree directly. CR is a carriage return. LF is a line feed. CRLF is their two-character sequence.
Editing prose, code, or a link label changes CR and CRLF in that node to LF.
If an edit combines prose fragments into one stored string, that complete string uses LF.

The LF rule also applies to composition, paste, deletion, undo, and redo. Untouched nodes keep their exact text.
Changing only a link target keeps its label unchanged. New prose joins nearby text while untouched saved boundaries stay exact.

Character, word, line, selection, and cut requests use editor commands.
Composition deletion can stay native inside one mapped text node.
These commands join saved paragraphs without turning inline line breaks into paragraph breaks.
Partial deletions and text replacements keep surviving code and link labels in their original node types and keep their link targets.
Enter preserves those containers when it splits a paragraph. Inside code and link labels, Enter and Shift+Enter insert LF.
Cut copies selected text before deletion.

Blank paragraphs stay editable. Edited fields omit whitespace-only paragraphs from saved drafts and published records.
Edited empty optional fields stay absent. Untouched fields keep their exact values on loading, save, and publication.

Place-row updates with unchanged field values preserve the caret and undo history. An external reference rewrite starts new history, so undo cannot restore removed or renumbered references. Pointer focus keeps the clicked caret position. A word link stays a word link when its spelling starts with `https://`.

The toolbar inserts places 1 to 3 directly. More places opens a six-column grid with places 4 to 50 and identifies declared places. The Word link control and labeled dialogs insert word links and code, and Edit link changes an existing target or label. Accessible link names include their targets.

The toolbar uses one tab stop with arrow-key navigation. The definition toolbar stays visible. Other toolbars follow the editor in display and keyboard order. They appear while their field group has focus and keep their space reserved.
Toolbar dialogs return focus to a visible invoker or the editor. New link labels use one line, with selected line breaks changed to spaces.
Existing multiline labels use multiline editing. Target-only edits retain their exact stored label.
The place grid contains native buttons and scrolls within the viewport height. Keyboard guidance is available to screen readers. The operand control follows current declarations and stays hidden when no operand exists. The same editor supports HTTPS links and operand references.

Typing `___` inserts the next free place, and `__N__` inserts place N from 1 through 50. Typed circled numbers also insert places. A semicolon restarts automatic numbering. Backspace restores the characters immediately after conversion. Literal mode keeps circled numbers and underscores as text. It preserves code and links.

Paste reads only plain text. Clipboard content without plain text leaves the selection unchanged. Paste inside code or a link label stays in that node. Pasted circled numbers elsewhere stay literal unless the author chooses references. Pasted markup and underscores stay literal.

Copy retains readable place glyphs and operand names. Removing a place keeps the referent of every other reference. The shared core checks the finished body before Publish is enabled, and every blocking problem names its field.

AI frame generation supports up to 16 consecutive places. Manual frames support explicit gaps and more than 16 places. The guard counts blanks with explicit Meaning numbers and prefers current definition places. Numbers above 16 or with gaps require manual declarations before separate gloss and type suggestions.

The authoring wizard fills untouched definitions from Meaning and asks for place-numbering approval.
It preserves edited definitions and deliberate clears recorded by the current editor. Older empty drafts without that record can refill.
Meaning keeps escape help behind a disclosure and shows custom language entry only for Other.
The full editor preselects detected forms and preserves explicit type choices.
Its closed Developer details disclosure contains fixed fields, the default explanation, and the live JSON inspector.

Reading pages load no ProseMirror code or CSS. Authoring pages load the editor on demand.
Whitespace-only text stays empty for required definitions, report explanations, biographies, and manual formation reasons.

Chromium and Firefox tests cover keyboard deletion and simulated deletion input without a key event.
The simulated tests include events that cannot be canceled and later changes to the browser document.
The editor command determines the saved result in those tests.
Chromium tests also simulate text composition with an input method editor.
Real macOS, Android, and iOS keyboard tests remain pending. Safari/WebKit editor behavior and physical screen-reader announcements remain untested.
Word links and place derivations use the shared format rules. Valid uppercase references retain their exact targets and do not block publication.
The editor reads version 2 drafts. If it cannot open a draft, it explains why and leaves the stored value in the browser.

### Word forms, lujvo, and gismu

The lujvo builder says whether a candidate spelling is taken in the local package and on the server.
The rafsi page lists known assignments across words from version 3 packages, and the claim page signs a claim with its pair blessing.
New submissions of own text in the wizard, rafsi claim preview, profile preview, and abuse-report preview show the shared linked CC0 1.0 notice before signing without a checkbox. Judgments, trust choices, and account links show no CC0 notice.
The lujvo builder offers short rafsi, gismu stems, whole gismu, whole-word parts under the extended profile, locks, CLL scores, recovered parts, and every competing rafsi claim from the local package.
Pressing Enter in “Add a part” activates an exact match or a single visible row or as-entered form, ignores repeated events from a held key, and announces when several words match.
When another tab saves or removes a search package, the Type, Lujvo, and Gismu wizard steps never open again by themselves. Each step keeps its current state and shows one notice with the button “Use the current packages”.
In Gismu evidence mode, the Type link passes `start=1` to set the manual form and selection from the typed headword on entry and removes `start` from the URL so reloads keep a later choice.
Both builders accept saved-package inventories of any size without charging linear inventory setup against the candidate conflict work budget.
A combination above 128 bytes leaves shorter candidates available.
The bounded rejected list shows parse failures before examples of overlong spellings.
If several parts share the same competing rafsi claim, the builder shows one acknowledgment for that claim.
A word entered on Meaning gets local form detection and an exact identity lookup in the selected language package.
Saved package readers reject lists with empty slots or extra properties.
They also reject packages with more than 64 distinct rafsi for one word ID or a rafsi longer than 128 UTF-8 bytes.
The lujvo builder checks its source limits before it saves component evidence.

Headword analysis lowercases author input, so capitals do not mark stress. Authors must write word breaks explicitly.
Acute accents mark cmevla display stress on vowels or consonants, as in `dján`, `ĺénan`, and `ḿa'an`.
Definitions and imported source records keep their accented spelling. Identity, search, matching, and morphology ignore those marks.
Different definitions of one name can retain different display stress. Their shared word ID does not merge the definitions or their judgments.
The wizard and `zei` builder preserve accented names and check the plain identity for existing definitions.
Automatic `zei` construction normalizes case, commas, apostrophe aliases, and edge periods while retaining acute marks.
Restored compounds and rafsi pages group accent variants by word ID. Rafsi claim bodies use plain source spellings.
The wizard blocks accented rafsi before signing and keeps the entered text until the author changes it.
Zbalermorna display converts the plain spelling. Foreign text without a word parse stays literal.
Accents on other recognized words block authoring. They do not change the grammar or make a vowel-final form into a name.
A remote exact-word check requires consent for that word and language. Missing coverage stays visible.
Type confirmation opens Places for a typed gismu or fu'ivla, source linking for a lujvo, and Form for the other kinds.
The typed lujvo path locks the exact analyzed parts and joins, including [optional hyphens and experimental forms](morphology.md).
It preserves the entered spelling through publication, including case, commas, and framing periods. Source choices and exact definitions stay editable.
Unknown source fields stay blank. Authors can link every source to save compound evidence, or continue with no compound metadata.

Typed `zei` chains use whole component words as source links. The source form stays fixed, and authors can select an exact definition.
Components before the last `zei` can include one word followed by `bu`, as in `denpa bu zei sance`.
The final component must be one word, so `sance zei denpa bu` is not a lujvo.
These links need no rafsi and carry no construction score. Publication and revision preserve the selected definitions and entered spelling.
The imported spelling `zo si si zei fa'o` remains unsupported because it falls outside the [component rules](morphology.md#zei-lujvo-linking).

A changed or cleared typed spelling restores ordinary builder rows. A generated replacement reopens with editable rows.
A replacement typed lujvo starts fresh analysis, including a return to an earlier spelling before the builder reopens.
A private origin marker distinguishes typed analysis from ordinary rafsi locks. Meaning visits and evidence removal preserve ordinary row editing.

Saved rows with unknown origin stay editable and keep their signed version, boundaries, and matching joins.
Spelling corrections preserve restored joins and compatible author-linked sources, exact definitions, and claims.
Restored older profiles preserve accepted case, commas, and apostrophe variants after an exact match with the core construction.
Released restoration stays released through reopening, reload, and rafsi relocking.
Removing every row from a published revision starts a complete signed restoration on the next matching builder visit.
It restores sources, locks, profile, and exact joins together, including `bangu'y'ismu` and `sairzba`.

Fresh typed analysis uses matching signed or restored profile evidence instead of a private ordinary profile choice.
Profile history survives visits to other typed words and removal of compound evidence.
An unsupported historical reading keeps ordinary profile choices across reopening and reload.
AI component acceptance creates clean ordinary rows. Conditional Undo restores prior construction and preserves later author edits.
Component-only suggestions and evidence-only gismu Use preserve typed identity and the later replacement confirmation.
Replaced evidence does not create a new spelling review. Retained annotations and earlier review marks stay intact.

A [state model](typed-headword-state.md) defines the shared transitions and their invariants.
Seeded event sequences exercise those transitions with typed, legacy, and published-revision drafts.
The event model inventories all production writers. Its seeded sequences include AI component and source apply and Undo.
They also include gismu Use, manual Form Use, source synchronization, and all rafsi choices.
Its preservation checks compare interpreted definition defaults while keeping real evidence edits and signed source bytes distinct.

Historical fallback rows follow the current word and retry missing sources after a package download. Unresolved retries keep an authored ordinary profile.

Unconfirmed type detection follows spelling corrections after confirmation of any evidence loss.
Forward wizard links and direct Form or builder entry confirm the selected type. Cancellation keeps the previous type and evidence.
A confirmed type stays selected, and completed type review clears its notice.

New lujvo builders use the extended profile. Manual boundary controls for a generated spelling remain a target change.
The CLL profile retains required-only construction and version 2. New extended construction and recognition use version 4.
Saved extended versions 2 and 3 reopen with their original rules and component boundaries. Unknown versions stay unsupported.
The extended profile permits `mz`, consonantal-syllable borrowings, and the experimental rafsi rules. The CLL and extended version 2 profiles retain their earlier rules.
Source-language evidence scores a normalized gismu while its headword and evidence binding keep the typed bytes.
The gismu generator offers the CLL 1987, CLL 1995, and Ilmen presets with pinned sources, custom weights, exact scores, tied ranks, per-language contributions, root and rafsi conflicts, and manual forms without fabricated evidence.
The core and builders keep the optional full pronunciation, `word_ipa`, in signed formation sources.
Draft reload preserves private `stem` and `ipa` values. Neither enters a signed formation source.
Publication keeps each source row's word, `word_ipa`, scoring input, weight, and notes.
New signatures omit unknown `word_ipa` values. Retained signed bodies and private revision markers preserve original field presence without copying it into fresh source rows.
Known weights, including zero, survive regardless of private `stem` or `ipa` values.
Revise also keeps a signed source that names only a language, including an empty or whitespace-only word with null input and weight.
The gismu source editor has seven readable columns inside its own scrolling region at 360 and 1280 CSS pixels.
Each Remove action includes a row number and names its source language when known, including after a custom language edit.
The names stay unique for alternatives and rows with no language yet.
It keeps pronunciation and stem evidence separate from scoring letters.
It preserves original IPA inputs and shows that conversion to scoring letters is unavailable.
Source notes stay editable when assistance is off. The publication review shows all signed source evidence.
Source edits also update the publication copy after form selection. Descriptive edits keep the recorded scores.
Changes to scoring inputs block publication until the author selects the form again or removes its evidence.
Unrelated suggestions remain usable, and pending calculations cannot attach an older score to new inputs.
Reopening a signed source with a null algorithm input preserves that evidence.
The [morphology profiles](morphology.md) name the rules and versions that the metadata records.
Word recognition, segmentation, lujvo construction, and gismu generation run in TypeScript without WebAssembly initialization.
New authoring uses a committed Peggy grammar and generated parser. The earlier profiles retain their exact recognizer in TypeScript.
The parser reads `y`, pure `y` runs, and `ie'o` as ordinary cmavo. It splits compound cmavo without dictionary matching.
For example, `taia` is `tai .a`, and `i'ecu'i` is `i'e cu'i`. Magic words do not execute word operations.
Accepted CgV names and borrowings carry a warning about current BPFK morphology from the same parse.
The Form, Type, and full editor screens report selected-kind mismatches as the author types.
A mismatch blocks client signing unless the author selects a matching type, Other, or an explicit experimental classification.
Dictionary admission keeps word shape outside record validity.
The morphology package recognizes single place-conversion spellings and names their candidate base forms, which the word and search pages use.

## AI assistance

Optional AI assistance offers suggestions for type, components, lujvo, cmavo class, source words, definition text, places, and glosses.
The browser asks for consent before it sends draft fields. Suggestions need manual acceptance and support undo.
Type suggestions can ask one question without changing the selected type, or name another possible type with its own reason.
The server finds up to 30 related public definitions through lexical search and checks existing-word suggestions against the same snapshot.
An existing-word suggestion can start an additional definition or a revision with an improved definition and undo.
Both actions preserve the earlier draft. A place conversion opens the existing word page with its converted form and creates no publication.
Adding a definition preserves every current field and marks spelling-dependent evidence for review.
Revision actions show the ordinary notice about license and origin changes. Their exact parent and improved text keep the usual acceptance and undo flow.
Saved-draft links survive wizard navigation and reload. Atomic returns consume the restored row and keep all other saved drafts reachable.
Leaving a restore before its storage transaction starts cancels the switch and keeps both drafts.
A newer navigation takes priority while a save waits. A refused Back keeps the current page, its URL, and unsaved edits.
If a later navigation also refuses, it restores the shown URL. A cancelled kind dialog keeps the editor saving later edits.
The saver stops only when navigation commits. If a concurrent edit blocks a restore, the URL keeps its `resume` request while the saved row remains available.
The page then says why no draft opened, lists the saved drafts, and links to the current draft. The saved-draft link can retry the request and preserves the newer current draft.
A saved-draft link whose row another tab consumed names that and opens no other draft. A failed read or write names the draft that did not open and offers “Try again”.
An independent saved index also keeps those links after publication, replacement, discard, and ordinary revisions.
Links that ask for a word, a translation, a meaning, or a revision never remove work from a current draft. A different current draft opens a choice, and starting the requested one keeps the current draft in the saved list.
A private mark names the revision of a new draft that the app itself wrote. While that is the stored revision, the draft gives way without a choice and leaves no saved row. The first edit removes the mark for good, and every save that is not a known automatic one makes it invalid.
“Keep both copies” after a conflict between two tabs moves the other version to the saved list and makes the copy on the page current.
The new draft and the saved list change in one transaction. A newer edit in another tab, a failed parent load, or a failed save leaves every stored draft unchanged.
Meaning can restore a saved draft without creating a new current draft first. Earlier orphaned saved rows migrate into the index.
Existing-word actions also remain available after type acceptance.
Related retrieval keeps up to three exact-spelling senses in editorial order and scans each lexical query once.
Query cleanup keeps inner apostrophes. Logs distinguish lexical, semantic-profile, and absent retrieval.
Related public definitions do not expand remembered consent. Semantic retrieval for type suggestions remains pending.
Type requests use the shared word analysis API to send compound cmavo parts. Their private logs record the morphology profile and version.
Source acceptance replaces earlier AI notes and preserves authored notes. A changed suggested word requires review of retained source evidence.
Marked fields stay read-only until Keep or Clear. A type change that removes the formation also removes its review marks.
Explicit evidence removal keeps the marks for reused source values. Undo restores required marks with returned values and preserves later review choices.
Keep never overwrites a different Notes paragraph.
Source previews read current rows after a weight preset change. Private note ownership choices do not mark suggestions stale.
Component suggestions keep selected exact source definitions.
Place mappings also preserve exact definitions for repeated component words.
The model keeps studied names such as `klama[2]`. Ambiguous repeated definitions require an `unclear` mapping.
Turning assistance off reaches other open tabs and cancels their active jobs.
Settings shows when the assistance choice reaches browser storage and reports a failed save.
The assistance checkbox keeps keyboard focus and ignores repeated input while its save runs.
Internal navigation waits up to two seconds for pending preference writes, then continues while storage keeps working.
A visible notice explains a pending save. The app announces late success and every save failure after navigation too.
Reload or exit warns while a write remains pending. A failed save keeps the committed preference and permits navigation.
A late save keeps the page that the reader chose. Earlier save completions preserve newer control choices.
The empty shell announcement region stays available to assistive software. Fast assistance saves use inline feedback without a toast.
The inline assistance status also stays available while empty and announces a fast save.
A failed assistance save uses one live status region. A result after navigation uses the shell status.
The first-signature dialog shows storage errors inside the dialog and permits another attempt.
Browser tests cover these outcomes, focus, saved off-state reloads, and receipt waits on fresh word reads in both views.
The assistance tests bind delayed capability responses to held requests and cover an older response that finishes during a newer hold.

### Server assistance

The private attempt log offers Markdown and JSON export. Signed publications omit AI logs.
The Node server offers operator-controlled assistance, off by default, with server-held keys and bounded private jobs.
It reserves costs before admission and enforces server and network spending limits that survive a restart.
IPv6 limits also count /48 prefixes. The Node server stores spending ledgers in SQLite.
The host service also admits bounded embedding batches through the same spending ledger, with places of their own beside the AI tasks.
Caller cancellation during embedding admission prevents dispatch and removes any unsent reservation.
Its provider adapter pins `qwen/qwen3-embedding-8b` to an explicitly selected compatible route through OpenRouter, with fallback and redirects disabled.
Fresh profiles default to Nebius. A declared Nebius/SiliconFlow compatibility set preserves existing Nebius profile IDs and vectors.
Operator and server requests prefer SiliconFlow. Operators can choose Nebius with `run --route nebius`.
Compatibility probes follow the request route under the unchanged 0.0005 tolerance.
DeepInfra remains a separate fresh-profile choice, with measured repeat differences that exceed that tolerance.
Invalid embedding configuration disables embedding alone and preserves generation.
Interrupted operations retain unknown-cost charges after restart. Errors after reservation carry their operation IDs.
Completed operator batches with known costs share hourly ledger rows, and so do the completed meaning searches of each network, while recent diagnostics retain their individual charges.
Mocked capacity tests cover two 59,129-input index runs, 8,192 assistance history rows, and a subsequent generation job.
Mocked tests cover provider validation, caller departure, unknown charges, deadlines, and interrupted reservations after restart.
The host can create fresh application profiles and derive bounded `definition-json-v1` and `literal-query-v1` inputs.
Separate private semantic rows retain complete interpreted evidence and bind each input to its original event and body hash.
The full state export and word status responses use version 2. Account evidence lives in each account's control row.
A publication can refer to that row even when its view disables account authority. The word page reads only the local status for badges.

Admission commits semantic rows and compact evaluation rows together. Evaluation and checkpoint restore never load semantic rows.
Recipe inputs preserve literal imported markers and mathematics. They exclude top-level notes, etymology, and import evidence.
The codecs encode unit vectors as little-endian float32.
They reject invalid dimensions, nonfinite values, incorrect byte lengths, and vectors outside the unit norm tolerance.
Only provider output receives normalization.

A discarded result returns a clear status. Spending failures distinguish pending costs, timed limits, and requests that cannot fit.
The default spending share admits every enabled operation at each reasoning effort, with decision reports enabled or disabled.
Each task uses an output cap based on recorded prompt tests. An explicit operator limit replaces the automatic caps.
Every output limit stays at or below 20,480 tokens, including explicit limits and decision reports.

Mocked providers cover the request and correction loop. These tests do not establish live model accuracy.
The [development guide](development.md#optional-ai-assistance) gives the configuration and retention limits.

### Meaning search host

The Node host stores vectors and exact event, envelope, body, input, and extraction bindings in a separate SQLite database.
A new index has layout version 1. An index without that version stays unchanged. Meaning search stays off.
Its [operator command](semantic-search.md) prepares eligible definitions in bounded pages and records indexing costs in the shared ledger.
Operators can reuse a stored compatible profile and its exact-input vectors with `prepare --profile`.
Before document writes, operator runs probe retained profile references on their selected request route.
Sent batches retain their route for later analysis.
Operator runs support up to 32 concurrent requests and 128 inputs per fresh batch, with adaptive concurrency and an optional cost ceiling.
Ordinary server requests keep their existing slot, input, and spending limits.
Equal inputs share a vector under the same complete profile. Distinct publications retain their own associations.

The job saves each operation link before dispatch. Interrupted sent batches need an explicit linked retry and keep their earlier charges.
The `retry --all` command selects eligible failed or ambiguous batches across all pages for one paused job.
It skips older attempts that no longer own their inputs. An ambiguous retry can repeat paid work.
Saved claim positions avoid scans of completed inputs. Active batches reserve vector capacity before provider admission.
Over-limit inputs retain their exclusion reasons while the remaining generation can complete.

Resumed adaptive runs start at concurrency one only for unresolved ambiguous batches, saved 429 retry selections, or an active cooldown.
Completed batches alone do not lower the starting concurrency.
They reduce concurrency once per failure wave and grow it after eight successful batches.
Three consecutive timeout waves without a completed batch stop fresh work. Timed-out batches still require explicit retry.
HTTP 429 retries respect `Retry-After` through bounded waits without an invocation-wide retry count or total wait cap.
They retain each earlier charge.
The saved cooldown for each profile and request route survives restart and has a one-hour cap. Operators can clear it without changing batches or charges.
Known usage remains available even when a returned model or vector is invalid.
Mocked tests cover partial progress, restart, failures, retirement, atomic publication, rollback, and explicit removal of current pointers.

The Node host serves meaning searches from compatible published vectors with exact event bindings in the requested snapshot and view.
New definitions remain pending while unchanged definitions stay searchable. Optional background indexing uses the same host budgets without stopping dictionary reads.
`JVC_SEMANTIC_ROUTE` selects a compatible route for server queries and background indexing.
`JVC_SEMANTIC_STORE_ASSOCIATIONS`, `JVC_SEMANTIC_STORE_VECTORS`, and `JVC_SEMANTIC_STORE_BYTES` set the derived-store quotas.
An omitted quota is off. The operator command uses the same values.

Stale event bindings count as pending. Operator status compares every binding field against the retained snapshot.
Background indexing rebuilds stale associations after an extraction change, even within the same snapshot.

After a completed repair, the server reads coverage directly and repeats the read if its storage revision changes.
If current coverage still contains pending targets, the server saves a one-hour repair wait for that snapshot.
A newer snapshot or due held inputs bypass this repair wait on the next cycle.
The server saves a repair wait only when current coverage requests a repair during that cycle.
A completed due-input retry leaves the next cycle free to rebuild stale extraction bindings.
Provider cooldowns, budget windows, and other failure waits keep their own deadlines.

The preceding generation serves still-valid hits until the replacement publishes. Unchanged input bytes reuse stored vectors without another embedding call.
Matching associations with input errors or failed provider attempts still count as failed.
When every valid input has a stored vector, `input_limit` errors trigger no provider probe and keep their failed counts.

Background jobs retry transient failures with bounded backoff and linked retries. They preserve earlier charges and wait for provider cooldowns and budget windows.
Paid or unknown probe failures receive three retries, then a one-hour cooldown. Their counts and deadlines survive server restarts.

Exhausted batches split into individual inputs. Failing inputs wait one hour while healthy inputs and newer snapshots proceed.
Input holds preserve retry counts, prior batch links, and deadlines across restarts and snapshots. Due inputs return without a new snapshot.
An unsettled earlier transport does not restart a completed pass. Other ready inputs and newer snapshots can still proceed.

Oversized requests split before dispatch. Permanent refusals use long cooldowns and log only state changes. Operator CLI recovery remains manual.

Cold coverage yields between bounded metadata pages. Concurrent requests share coverage work, and partial coverage stays cached until index progress changes.
Ordinary generation and public profile reads do not scan parked inputs. Operator diagnostics yield between pages of at most 128 holds.

Generation retirement yields between bounded deletion transactions and resumes interrupted cleanup.
Cleanup reclaims unfinished idle background jobs after their current, rollback, and background pointers end.
Operator status lists generations for the same profile and view through separate diagnostic pages.
Operators can unpublish and retire an idle background generation, including a suspended profile, without retaining its background pointer.

Each client network can hold at most one scan worker. Empty or absent networks share that same limit.
The API rejects malformed language tags and retains the required coverage fields.
`GET /embedding-profiles` reports coverage and query availability. `POST /search/semantic` returns definition events with cosine distances.

Two worker threads scan bounded vector pages and keep only the requested best results. Lexical reads remain available during inference and scans.

The persistent query cache stores complete profile hashes, exact input hashes, and vectors. Concurrent cache misses share one computation.
Cache hits require no provider request or spending reservation. Each search still filters the selected view and excludes inert definitions.

Public reference probes detect model drift before new query computations. A detected mismatch suspends that profile, including its cached queries.
Cancellation stops the caller's wait. Admitted embedding work still settles and can fill the shared cache without a replacement request.

Offline browser meaning search remains unfinished. An unconfigured host reports meaning search as unavailable.

## Ranking and views

The server's selected view is the only view in its `served_views` list.
Public reads return HTTP 422 with `view_not_offered` for other views, including requests for older snapshots. The server checks the view before evaluation. Signed records, bodies and accepted history remain readable.
The Trust page checks the list before it saves a signed view choice.
A refusal names the view and offers one action to return to the server's view. Mine and its private choices stay saved.
A signed view names `simple-routes-bounds-v1`, `simple-routes-shun-v1`, or `simple-routes-shun-f64-v1` as its calculation profile.
The float profile supports admission, row preparation, propagation, decisions, and owned session word results in Rust.
Its [current limits](#f64-profile-limits) describe synchronous calls and owned tasks.
The pages name the profile of each supported result and its route rule. An unknown profile leaves scores unavailable.
Site calculation metadata uses the digest of canonical JSON null for its absent overlay. An explicit empty overlay keeps its own digest.
The Node server prepares the public base once per evaluation and shares the word inputs with the personal view when requested.
A separate worker runs the site ranking with no overlay. It accepts up to 16 MiB for the base and 4 MiB for the word.
The reply limit is 4 MiB. Smaller delivery limits do not lower these limits.
Readers wait up to one second for ranking. A calculation can continue for up to 60 seconds from admission.
Each live evaluation keeps its last answer that finished after the readers left. Only a matching word, ordered conversion groups and reviewer option can use it.
When the session ends, its ranking worker stops and the server discards the answer and credit.
If the host omits a ranking, the word and direct virtual responses carry `ranking_failure`.
The site view keeps event order after applying “My judgments first” and reads the word again on the next visit. The personal view keeps and uses complete public inputs.
The server also gives version 2 public ranking inputs of a word and the version 2 ranking base of a snapshot and view.
Version 2 omits empty arrays and false flags on the wire, and `GET /words/ID?spelling=FORM` includes conversion groups when the word has converted candidates.
In the personal view, the browser requests `inputs=1` on score-bearing word reads from the home server and loads `/api/v1/ranking-base` on demand.
It builds the version 2 overlay in memory from the saved private preferences and the current session identity.
It adds the current identity with allocation 1 only when its continuity group has no allocation or private root change.
Zero allocations and removals also prevent that addition. It applies private blocks and public shuns as local blocks.

A dedicated Web Worker loads WebAssembly at its first ranking and runs `PersonalRanker` over the base, the word inputs, and the overlay.
`PersonalRanker` restores omitted version 2 defaults and refuses version 1 or unknown input versions.
The page keeps two recent bases and up to 64 results in memory. A timeout takes one result slot until retry or eviction.
Each evaluation session and personal ranker can reuse credit or a graph failure across words in both exact profiles.
Each word still reports the work of its own successful graphs and computes its own scores and evidence.
The worker retains at most two `PersonalRanker` instances and frees an evicted instance.
The ranker runs one job at a time. It stops the worker after 60 seconds of calculation or when the last caller leaves. Waiting jobs get a new worker.
The page checks the current key and private choices again before using a reply. If they changed, it asks again for the current settings. Leaving the pinned page cancels its request.
The personal view writes nothing to IndexedDB, `localStorage`, or browser caches, and it sends no request when a private choice or key changes.
A missing input, a missing base, or an unsupported input version leaves personal scores unavailable with an exact reason and offers the site view without substituting site scores.
The browser database `jbovlacku` starts at version 1. The app does not read a database of an earlier development build. A newer database is refused and stays unchanged, and an old tab stops when a newer version opens.

Under the phone condition (390 by 844 viewport, 6x CPU restriction on the page thread) over the 89,688-record, 31,667-word English snapshot, prototype first-word ranking took 0.35 to 1.03 seconds.
Later words and private-choice changes took 9 to 32 milliseconds, with 35 to 56 MiB of renderer PSS growth and zero persistent storage.
In that version 1 timing run, the base was 330 bytes and core word inputs had a 502-byte median and a 3,764-byte p99.
With the 36-actor `run2` synthetic activity capture, the base was 34,258 bytes and version 1 word inputs had a 3,825-byte p99.
First-word ranking there took 0.32 to 0.96 seconds, and later words took 28 to 284 milliseconds.
In version 2 over the 31,667-word snapshot, the base stays 330 bytes and HTTP `ranking_inputs` has a 751-byte median and a 4,535-byte p99 (1,093-byte p99 gzipped).

<a id="f64-profile-limits"></a>

The signed `simple-routes-shun-f64-v1` profile has schema admission, rational-first row preparation, and a Rust propagation kernel.
Owned Rust tasks retain their graph and numerical workspace between bounded calls.
The Rust API returns approximate actor estimates, work counters, margin details, support and threshold decisions, and stable layers.
It counts tiny propagated terms that it flushes to zero and keeps structural zeros separate from computed zeros.
The existing evaluation session also supports [bounded float graph preparation](../crates/jvc-runtime/README.md).
Setup admission uses measured index-entry costs. It has no default whole-dictionary quota. A caller can set record, envelope, or source-byte quotas. The default setup-unit budget grows with the index counts. Source hashing has a separate time limit.

It supports owned word-result slices, float decisions, optional reviewer details, and a bounded serialized word cache.
Ready tickets retain their bytes for a fixed 60 seconds under the 32 MiB session budget.
Fixed deadline markers survive evaluation-worker repair when the logical session owner retains the cache.
Preparation shares its authenticated state, applies effective receipts and private overlays, and binds the selected policy without another input owner.
It returns graph metadata only. The synchronous `rankWord` operation explicitly rejects the float profile.

Jobs and app capability remain unavailable. Exact ranking never substitutes float arithmetic.
When the site cannot run the profile, word pages say “Ranking was not calculated.”
The Trust page describes its shun route rule, but float scores remain unavailable.

Core definition rankings exclude definitions without effective receipts.
Exact context resolution scans publications once and looks up judgments only for matching targets.
It indexes private replacements and weights by resolved actor pairs without changing eligibility or ranking rules.
Rafsi eligibility uses effective publication evidence and preserves missing-data uncertainty.
Resolved cutoffs and transfers keep their publication exclusions when another cutoff is pending.
Otherwise, pending compromise cutoffs suspend definition and rafsi receipts. Suspended publications do not prove an inactive rafsi assignment.
When evaluation reaches a resource limit, the manifest keeps raw synchronization and signed view inspection available and marks package downloads unavailable.
The browser does not load or save an unconfigured server view as a signed policy.

## Interface design and accessibility

The [web UI design](ui-design.md) defines the layouts. The reading, identity, trust, delivery, authoring, and builder screens follow it.
The built Node app keeps Type and trust card labels separate from their descriptions.
Draft placeholders have no extra underline, and helper text does not shift neighboring controls.
Each custom place alternative keeps its hint below the Tags field and shows a separate boundary.

Page completion preserves explicit control focus and the reader's focus choices during loading.
The Edit public profile link focuses Name unless the reader first chooses another control.
Activity completion preserves the editor or reader focus.

One shared rule gives links and interactive controls a target of at least 44 by 44 CSS pixels.
It covers buttons, fields, disclosure summaries, focusable regions, editable regions, and the app's ARIA actions.
Source code marks complete prose sentences and structured place markers with the reason for their inline exception.
Compact checkbox and radio glyphs use their enclosing labels as targets. The audit requires one label for each such input.
Native inputs with external labels keep their own full target.

A static test reads all web source files and rejects unapproved target overrides and prose markers without reasons.
It accepts direct DOM helpers and literal styles.
It rejects opaque style changes, hidden interactive classes, and aliases of the prose helper.
Its failing fixtures cover CSS and inline overrides, raw markup, hidden prose, and inputs without labels.
It rejects table rows and cells as target display types, and direct style assignments.

The rich text renderer marks a paragraph only when each link has visible words in its own complete sentence.
The sentence test keeps `e.g.` and `cf.` inside their sentences and rejects links after a separate sentence.
Other rich text links keep the default target.
Place circles keep equal dimensions of 1.45em beside word links. Numeric badges can be wider.
The audit measures linked and unlinked place markers in body text and 21px definition prose.

Browser tests measure controls at 1280 and 360 CSS pixels, including new controls without a target class.
They cover populated builders, key states, delivery records, expanded place fields, compound words, rafsi claims, public profiles, and key handovers.
They measure retired-key reporting, trust without a key, delivered outbox links, and the untested-backup action on Publish.
They check sentences in the first-signature dialog, identity continuity, and Publish root, component, and competing claim notices.

## Measurements and known limits

The [ranking measurements](../crates/jvc-rank/README.md) cover eleven synthetic scenarios in native Rust and WebAssembly.
The weighted sixteen-actor case takes 8.119 seconds in WebAssembly despite zero completed expansion work.
The expansion budget does not bound total CPU time. These measurements do not establish performance for real community graphs.
Local ranking from public ranking inputs runs the same `jvc_rank::rank` function as the server's site view.
Its time depends on the public trust graph rather than the size of the dictionary.
Under the phone condition, synthetic dense graphs with 36 actors and 169 random rules take 21 to 36 seconds on a two-definition word.
They take 532 to 538 seconds on a 29-definition word, with 119 to 142 MiB of renderer PSS.
Slow rankings do not block public reads on the page, and the reader can switch to the site view.

The state work budget counts logical units across layout, dependency setup, closure construction, lifecycle, registers, retention, accounts, certificates, and downstream passes. One unit stands for one record, one dependency edge, one propagated missing ID, one range a union copies, or one evaluator inner-loop step.
The default work budget is `10,000,000 + 256 * records + 16 * predecessors + selection_ids`.
The `predecessors` term counts each `previous` ID on each record, whether the named record is present or absent.
If several records name the same missing record, each reference adds to the allowance.
The `selection_ids` term counts the IDs in each distinct valid import selection that the selected view names.

The full formula applies when the selection scan completes, even if the work budget or range cap later causes refusal.
If invalid selections stop the scan early, the allowance includes only the valid selections that the scan reached.
If the event quota or a record arena error prevents evaluation, the allowance includes no selection IDs.
An explicit traversal limit overrides the default.
Use `Limits.traversal`, the `state_traversal_limit` field in the loaded view, or the Node loader flag to set it.
`Limits.events` serves as an optional event quota. The evaluator sets no event quota by default.

Ancestry range metadata is also capped, and a history past the cap fails with `resource_unavailable` at any budget. The cap counts the range storage that the closures the graph keeps would have in a fresh full build of the same records. Those closures are the ones in the ancestry caches and the compromise cutoffs. In that layout, a closure with at most one range is stored inline and counts nothing, and a closure with more ranges counts 16 bytes plus 8 bytes per range. A live state keeps its original layout and holds appended records separately, so one of its closures can hold a different number of ranges than the count assumes. A live append still charges each new closure at its range count in a fresh layout, which is why a live state and a restored state report the same total. Temporary sets do not count: the unions inside one closure computation, `maxima` merges and carry closures. The cap is 64 MiB plus 1,024 bytes per record (`67,108,864 + 1,024 * records`). A record that a session appends raises the cap by its own 1,024 bytes, as a full evaluation of the same records would. No limit or host setting changes the cap. Because the cap grows with the record count, padding a history with plain records lets a larger part whose ranges grow faster than linearly evaluate. Each padding record raises the cap by 1,024 bytes, so the extra room is linear in the input, and the design accepts it. A padding record can raise the counted storage by more than 1,024 bytes when its key sorts between two blocks that existing closures join, because it splits the ranges of those closures. These figures assume that the old key's history and the successor's history are each a single chain without side branches. For other histories the count follows the number of ranges in each closure, under the per-closure rule. For example, take a key whose block comes right before its successor's block, with the transfer last in the old block and the acceptance first in the successor's block. One root record whose key sorts between those two keys then adds 2,112 bytes to a history in which the successor signs its acceptance and 32 more records. For example, two chains of one key whose record IDs alternate evaluate alone up to 1,913 pairs, with 46.5 MiB resident. Next to a 300,000-record plain chain of another key they evaluate up to 5,437 pairs, where the work budget refuses the next pair. That state keeps 689.5 MiB resident, and the plain chain alone keeps 431.4 MiB. The cap is computed in 64-bit arithmetic. On a 32-bit target it stops at 4 GiB minus 1 byte from 4,128,768 records, and a 32-bit build runs out of memory before its count of kept storage reaches that value.
Each stored range costs 8 bytes. A fragmented history (for example interleaved chains of one issuer) can therefore use more ancestry memory than the old bitset representation, and an input past the cap returns `resource_unavailable` where the old representation still evaluated it. Results are unchanged for every input under the cap when the work budget covers the work.
The Node loader can retain an explicit traversal budget for a local import.
A larger traversal budget does not remove memory limits.

Evaluation work is bounded by this budget across ancestry construction and the evaluator's inner loops, including register maxima, retention and cutoffs, policy and selection scans, account claim and certificate loops, and downstream passes. One linear pass or copy per operation over state that the host already supplied and keeps (the retained records, the record arena, a retained overlay, inherited import selections, and option strings) is input handling, and the budget does not count it. Nothing in the evaluator bounds this retained state beyond the size of the input that supplied it. `Limits.events` does not limit retention: a state over the quota still keeps its records, and only its evaluation is refused.

A complete chain of 600,000 merge records fit the default budget in a native release run.
Each merge named the preceding 64 records of the same issuer once that many records existed.
Its work grew by 649 units per added merge after startup, with an allowance of 1,280 units per merge.
Fragmented ancestry, missing IDs, and account, policy, or status work can exhaust the budget, even when total work grows linearly.
See the [wide predecessor measurement](../crates/jvc-state/VALIDATION.md#wide-predecessor-lists) for the fixture and its memory use.

In a fresh full layout, each issuer occupies one block.
Within a complete chain, the layout places each predecessor before the records that name it.
In that layout, if an issuer has one complete chain and no links to other issuers, each ancestry cache stores one contiguous range per record.
This holds even if a record names up to 64 earlier records on the chain.
The cap counts zero bytes for these inline ranges.

A live append can store new record IDs outside the ranges.
A compromise cutoff with an empty `safe` list has zero ranges.
The examples below use the fresh full layout to count bytes against the cap.

Branches that a merge combines at each step count 32 bytes for most records in each kept cache: such a record keeps the earlier steps as one range and its own position as a second. For example, 16 devices of one key in lockstep, where each record names all 16 records of the step before, keep about 30 bytes per record with one cache. A chain on a key after that key's transfer counts nothing, because its closures stay in the key's own block. These figures assume that the old key's history and the successor's history are each a single chain without side branches. For other histories the count follows the number of ranges in each closure, under the per-closure rule. A record on the successor key after one accepted transfer reaches two intervals, one per key, in each of two link modes. If the two intervals touch in the fresh layout, they form one range and the record counts nothing. That happens when the old key's block comes right before the successor's block, the transfer is the last record of the old block, and the acceptance is the first record of the successor's block. If a gap separates them, each of the two link modes keeps two ranges, and the record counts 64 bytes. Further transfers follow the same per-closure rule: a closure counts 0 bytes with at most one range and 16 + 8r bytes with r ranges otherwise. So a further transfer that leaves each of the two closures with one range more costs 64 bytes per later record when the closures go from one range to two, and 16 bytes when they already have two or more. The cap stays ahead of these charges at any size while each record's kept closures hold fewer than about 120 ranges together. For example, one actor can have up to about 60 accepted key transfers whose intervals stay separate. With more such transfers, a long enough history refuses. The other records decide whether the cap or the work budget refuses it first. A history whose ranges grow with its record count still refuses. For example, take a chain of 3,500 records in which each record has one child that is never merged, and give each child an ID that sorts right after its parent's ID. Each chain closure then skips every earlier child, and the 7,000 records fill the cap. If all chain IDs sort before all child IDs, and the child IDs sort in the order of their parents, each chain closure keeps one range and counts nothing. Each child closure keeps two ranges, its parent's chain and itself, and counts 32 bytes, so the 7,000 records keep 112,000 bytes and evaluate. If the child of the last chain record sorts first among the children instead, that child follows its parent directly and keeps one range, so the records keep 111,968 bytes.

The server, worker, and Wasm artifacts at `fedfec3` match the earlier measurement at `b6c0354`.
That run restored its checkpoint in 22.68 seconds. A later restart took 29.33 seconds.
The repaired host measurement uses `5aefd15`, with 59,125 imported definitions in 44 languages.
Its checkpoint restart took 7.07 seconds. Recovery after the core digest changed took 70.72 seconds.

| Visible write      | Reviewed host, `b6c0354` | Repaired host, `5aefd15` |
| ------------------ | -----------------------: | -----------------------: |
| Trust choice       |                  30.37 s |                   8.38 s |
| Native publication |                  46.71 s |                   9.53 s |
| Judgment           |                  35.51 s |                   5.39 s |

The reviewed host peaked at 4.25 GiB. Three of 91 sampled word reads reached their three-second deadline.
Twelve health probes reached their one-second deadline.

The repaired host peaked at 3.94 GiB. All 96 sampled dictionary reads completed within three seconds.
Between its first write and final visible result, 89 of 90 health probes succeeded. One reached its one-second deadline.

These runs differ in inventory and concurrent work. They do not isolate the effect of one fix.
These runs predate the short slices of the work after a write.
Interval ancestry stores a complete history chain as one range per record, with range metadata capped at 64 MiB plus 1,024 bytes per record. Overlapping runtimes still require several GiB. These measurements do not establish a latency guarantee.

[Issue 9](https://github.com/int19h/jbovlacku/issues/9) tracks ranking CPU limits.
[Issue 11](https://github.com/int19h/jbovlacku/issues/11) tracks state evaluation beyond the local corpus.
[Issue 10](https://github.com/int19h/jbovlacku/issues/10) tracks URL serialization and invisible headword characters.

## Test notes

The browser tests wait for the shared core before they prepare signed fixtures.
Controlled tests keep delivery acceptance, word-view readiness, and AI control readiness separate.
Saved-draft return tests wait for the restore transaction and retain the original prose through reload.
Revision comparison tests wait for the rendered word page and initialized core, including delayed startup.
The development guide lists local tests. Their scope does not establish full specification conformance or public deployment readiness.

## Target features without an implementation

The transfer editor, meaning search in the authoring wizard, and cross-posting to Lensisku remain target features.

The complete `jvc` command catalog in the format specification remains a target interface.
The [development guide](development.md) describes the implemented native commands.
