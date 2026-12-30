# Jbovlacku web frontend

This specification defines target behavior for the web app and Node server.
The [implemented scope](implemented-scope.md) describes what the prototype does today.
The [repository specification](format.md) defines signed events, structured content, identity continuity, and ranking.
Its field names and authority rules take precedence over illustrative interface copy here.
The [UI design](ui-design.md) defines the visual system and twelve screen layouts.
These documents define target behavior, not completed frontend implementation.

## 1. Product boundary

The app supports dictionary lookup, submissions, revisions, rafsi claims, and editorial trust.
A reader can search and browse without an identity. Public actions require a key controlled by that contributor.
The app never asks a server to hold or generate the contributor's private signing key.
It provides no phrasebooks, collections, wiki pages, or mailing-list archives.

The first release must make ordinary lookup and a short definition easy.
Structured places are available during creation, but unknown types and defaults never block a literal definition.
Public trust is visible and inspectable. It does not become a required account-creation ceremony.

## 2. Shared application and hosting design

The browser contains the interface, signer, local drafts, local search, and shared format core.
The project runs the dictionary API on a single Node.js host.

The application uses a Rust core with native and WebAssembly builds, plus a shared TypeScript HTTP service layer.
The Rust core contains canonical records, signatures, causal state, and ranking.
A shared TypeScript package provides word recognition and deterministic word builders.
The browser and Node server consume its WebAssembly build. The CLI can use the native build.
The Node service supplies storage, transaction coordination, queues, secrets, clocks, and outbound HTTP.
The implementer must establish dependency licenses and runtime compatibility before reusing jbotci code.

Behavioral compatibility does not grant permission to copy a dependency. Preserve the license of every reused component.

The server runs on a supported Node.js release and ships as a Docker image, plus a direct installation package.
It serves the web assets and API, stores immutable content on a persistent volume, and uses local SQLite for indexes and receipts.
The operator supplies a data directory, listen address, public origin, peers, selected view, and optional inference configuration.
A single-instance deployment needs no Redis, object-storage service, or cloud database.
An optional S3-compatible adapter can replace local object files. It is not required for basic operation.

The SQLite coordinator owns receipt order and snapshot-pointer updates. Its database and files use the same persistent deployment volume.
A backup captures immutable objects, the receipt journal, configuration, and a consistent SQLite snapshot. Search indexes remain rebuildable.
Shutdown stops admission, completes or rolls back local transactions, and checkpoints pending jobs for restart.
Health endpoints distinguish process liveness from readiness after migrations and state recovery.

The server holds no contributor signing keys. An operator key can sign service statements and derived-artifact manifests.
Local storage can deduplicate bodies independently of the Git carrier's inline representation.

Envelope objects use representation hashes. Each snapshot maps event IDs to the exact envelope variants committed by its manifest.

The service layer implements admission, snapshot-building, import, peer-sync, and inference jobs.
The job store persists inputs, checkpoints, cancellation requests, and outcomes. Retries reuse immutable input IDs.
A builder writes all new immutable objects before it advances the snapshot pointer.
Failed builds leave the preceding complete snapshot current. Search and word responses never mix snapshot versions silently.

Indexes can lag accepted writes. The API exposes accepted and materialized cursors separately.
Durable receipt journals survive an index rebuild. Local arrival order never becomes dictionary chronology.

Peer lists remain operator choices. Scheduled jobs exchange canonical records and selected optional derived artifacts.
Native Git publication is an optional mirror job. The Node host can run that mirror locally.

A mirror that shares its source storage is not an independent replica.

Static hosting supports reading, local signing, drafts, and deterministic word builders.
Persistent shared submissions require a writable peer or file export. The app remains usable with AI and semantic search disabled.
Long calculations use bounded jobs and explicit resource errors. Job execution never changes the signed format.

### Trust boundaries

A home server is a server that the client trusts for computed answers.
The origin that supplies the client code is a home server. A server that the client is configured to read dictionary answers from is also a home server.
Under static hosting, the client trusts the files at the origin that supplies the code.
A configured delivery peer that is not also a home server is another peer. This holds for the receipts and own-history scans that the client reads from it.
A client check cannot protect a reader against a malicious code origin, because that origin can supply different client code.
The reader also trusts each server that they choose for dictionary reading. A reader who does not trust a server uses another server or runs one.

The client accepts every answer that a home server computes. Examples are word and search responses, scores, publication and virtual statuses, account evidence, search packages, virtual previews, identity summaries, and receipts.
The client does not need to recompute or cross-check these answers to check the server.
A home-server answer can have a valid shape and still hold content that the server's own code cannot produce. A finding that needs such content is not a defect.
The shape of an answer is its field types, its required fields, and the references between parts of that one answer.
A reference to a part that the answer does not hold is a wrong shape. The client then rejects the answer or shows that part as unavailable.
The client checks the shape of each answer that it processes or renders. An answer with a wrong shape must not crash the page.
A proxy error or a version mismatch can cause such an answer. A crash on a wrong shape is a defect.

Trust in a home server covers its computed answers. It does not cover the content of records that it relays.
Other people wrote that content. The client renders and parses it as untrusted text, in the same way as provider output.

When the client reads raw signed records, it verifies the event ID, the canonical JSON, the header signature, and the body hash and byte length.
It does this for records from a home server too, because signed records move between peers.
Within one evaluated read and its follow-up requests, such as pagination and account evidence, the client keeps one snapshot and one view.
A page that combines separate sources labels the snapshot and view of each source and never mixes them silently.
These rules protect against cache and request races in the client. They are not checks of the server.

The client does not trust data from other peers. It accepts a signed record from another peer only after it verifies that record.
It treats an unsigned answer from another peer as that peer's claim.
Before the client uses a record that such an answer names, it fetches and verifies that record.
A multi-page scan of another peer keeps the snapshot that its first page found.

Local ranking for the personal view exists to keep private trust choices on the device. It is not a check of the home server.
The home server supplies the public ranking inputs. The browser checks their shape and binding.

A server has no home server, and it trusts no other server's evaluated state.
It admits records from a peer through record admission and recomputes every digest.
An operator can trust a vector producer or a peer's embedding cache by configuration. That trust covers vector values only. The receiving server still applies the artifact checks at entry.

Each program trusts the storage that it and its own tools write.
For the browser, this storage is the storage of the app origin, such as IndexedDB and service-worker caches, in all tabs, workers, and builds.
For the server, this storage is its data directory and its configured object store.
The server, the offline loader, the backfill command, and the semantic indexing command write this storage under the same lock.
Code that can change that storage can also read or replace the signing keys and the other data in it. So a check against a deliberate edit protects nothing.
A program does not check its own storage for deliberate edits.
It checks the version of each stored format that can change between builds.
It checks integrity where a partial write or corruption can give a wrong result without an error.
SQLite and IndexedDB transactions prevent partial writes. They do not detect later corruption.
Races between tabs, workers, or concurrent requests over the same storage are ordinary defects. This rule does not cover them.

If a check fails on a derived or downloaded item, the program discards that item and gets it again.
The browser downloads the item again. The server rebuilds the item from its original records.
If a check fails on an item that exists only in that storage, the program keeps the item and reports the failure.
In the browser, examples are keys, drafts, private trust choices, and records that wait for delivery.
On the server, examples are original records and receipts.
Damage to the server's original records needs a restore from a trusted backup.

A deliberate edit of browser storage can give wrong results only to the person who made it.
Anything that such a browser sends to a server is untrusted input at the server API.
Other sections require more checks of a program's own storage. Examples are the saved package checks and the semantic index checks.
Those checks and their failure handling are allowed.
This section takes precedence over them. A finding about a missing check of that kind is not a defect.

Checks against untrusted input belong at the places where that input enters a program.
These places are record admission, peer exchange, responses from other peers, and imports.
They also include files, links, URL parameters, and pasted text that a user supplies, and requests to the server API.
They also include responses to outbound requests from the server or the browser, such as AI providers and the Lensisku bridge.
Command-line tools apply the same checks to the carrier files, directories, Git repositories, and dumps that they read.

### Service contracts

| Port                  | Required behavior                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------ |
| Object storage        | Read by hash, retain immutable bytes, and report missing or locally withheld objects separately. |
| Admission coordinator | Deduplicate event IDs and commit receipts atomically before acknowledging storage.               |
| Snapshot pointer      | Publish one complete snapshot through a compare-and-swap transaction.                            |
| Index storage         | Rebuild from retained records and identify the snapshot indexed.                                 |
| Job storage           | Persist work and retries without repeating an already acknowledged external write.               |
| Vector index          | Search one named embedding profile and expose its coverage.                                      |
| Provider adapter      | Make bounded inference requests with server-held provider credentials.                           |

The vector backend can scan retained vectors exactly or use a bundled local index. Backend indexes are disposable accelerators.
The portable vector artifacts remain available independently of that backend. A cloud index is never the only retained vector copy.
The release tests exchange snapshots and vector artifacts between independent Node servers and compare their logical results.

## 3. Interface structure and appearance

The search column has a maximum width of 40rem. Word pages use 44rem, and the wizard uses 64rem.
The header and footer use a centered 64rem container.
A comparison can use the wider wizard container when its content needs it.
A desktop comparison can use two columns. A narrow screen stacks those columns without horizontal page scrolling.
At 360 CSS pixels, ordinary controls and prose must fit the viewport.

Use Noto Sans for all ordinary controls, metadata, and definition prose. Do not use Noto Serif for definitions.
The reference font stack is Noto Sans, STIX Two Math, Crisa, Verdana, sans-serif.
Dedicated mathematical symbols put STIX Two Math first. This prevents a prose font from taking precedence over mathematical glyphs.

Zbalermorna text puts Crisa first, followed by Noto Sans and the math fallback. Ordinary interface text keeps Noto Sans first.
An orthography preference changes rendering, not signed word spellings. Preserve accessible Latin text and an explicit copy-format choice.
Self-host the required font files, script subsets, and symbol glyphs. Include each font's license with its files.
The gismu generator includes Noto Sans Devanagari, Noto Sans Arabic, and Noto Sans SC for native source words.
Do not fetch fonts from a third party during ordinary page use.

Use 16px body text, 1.5 line spacing, and a restrained size scale.
Use neutral surfaces, thin separators, and one accent color. Support light and dark themes from the system preference.
Do not rely on color to distinguish support, opposition, withdrawal, or conflicts.

Search stays prominent. Metadata remains secondary. Notes, source details, and history use named disclosure buttons.
Advanced fields appear on demand. They remain reachable by keyboard and visible in the full publication preview.
No modal dialog is required for ordinary reading, expanding notes, or switching definition language.

Every page includes the wordmark, labeled search field, “Add a word,” delivery marker when needed, and local identity link.
With an existing key, the identity link shows the lock state with an accessible label.
Without a key, it reads “Your key” and opens `/identity` for creation or import. Navigation alone never generates a key.
The delivery marker counts distinct waiting and stopped records listed on Not delivered, never attempts or network requests.
Waiting records include offline failure, refusal, and unknown delivery. Stopped records stay in the list and count.
Ordinary transient sends and accepted index lag remain excluded.
One record with unfinished delivery at several peers counts once. Its per-peer outcomes remain separately visible.
The footer links to the active trust view, Settings, About, and Source. Settings opens `/preferences`, and Source opens `/about#source`.
The search page starts with results for the current query, without an introduction.
There is no general activity feed, chat, discussion control, or icon-only navigation.
Short explanations appear where the user takes the relevant action. Critical state, conflicts, and errors remain visible.

The app provides these addressable routes:

| Route                       | Surface                                                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `/search?q=...&lang=en`     | Search results and filters.                                                                                                                |
| `/word/<word-id>?lang=en`   | All definitions and rafsi claims for a word.                                                                                               |
| `/conversion/<encoded-base-spelling>/<se-or-te-or-ve-or-xe>?lang=en` | A computed place conversion of a base word. |
| `/virtual-definition/<virtual-id>?base=E&conversion=te&rule=place-conversion-v1` | One exact virtual target and its verifiable base descriptor. |
| `/definition/<event-id>`    | One immutable definition revision.                                                                                                         |
| `/rafsi/<encoded-spelling>` | Assignments and conflicts for a rafsi.                                                                                                     |
| `/identity/<encoded-key>`   | Public identity claims and activity.                                                                                                       |
| `/new`                      | New definition editor.                                                                                                                     |
| `/review`                   | Optional review queue.                                                                                                                     |
| `/trust`                    | Public decisions and private view controls.                                                                                                |
| `/identity`                 | Local key, backup, transfer, and loss controls.                                                                                            |
| `/outbox`                   | “Not delivered,” with waiting and stopped records. The header marker counts both. A direct visit shows an empty state when neither exists. |
| `/preferences`              | Settings, in groups: Languages, Assistance, Search, Appearance, Servers, and Your data.                                                    |

Every route preserves browser back and forward behavior. Query changes use replace-state while typing, then a stable navigation state when selected.
A word address can also contain an encoded spelling instead of the word ID. The shared core composes that spelling to NFC and does not trim it. The host's own Unicode tables take no part.
Links to a publication always retain its exact event ID. A default word link does not pretend to pin a particular revision.

## 4. Search and reading

The header provides search on every page. The initial page shows the current results and a quiet definition-language selector above them.
The initial definition language is English. The active view link appears in the footer.
The interface language and definition language are separate preferences.
A user can read English definitions through a Russian interface, for example.
Search begins without identity generation, cookie consent for optional tracking, or a key prompt.
The baseline includes no third-party analytics.

The browser downloads a compact search package for the selected language from a stated snapshot.
It performs ordinary headword, gloss, and text searches locally after that download.
A remote search mode remains available for large languages or limited devices. Settings contains the local or remote mode choice.
Before its first remote query, the app states that queries reach the named server.
A change of mode does not silently upload previously local query history.
Local mode keeps word and definition queries in the browser. Consented meaning search still sends each new query to the server and provider.
When remembered consent matches the current provider, scope, task, and fields, the line beside the box reads “Meaning search on · Turn off”.
Before the reader makes a meaning-search choice, the line is absent.
If the current provider is known but saved consent does not match, the line reads “Meaning search needs consent · Turn off”. This keeps the lasting off action available before renewed consent.
With saved consent and AI assistance on, an unknown or unavailable provider keeps the neutral “Meaning search · Turn off” line.
A later refresh retries failed discovery. Discovery updates keep focus on the off control if it still holds focus.
After a failed save, focus stays with the off control unless the reader chooses another element.
The Turn off control keeps the accessible name “Turn off meaning search”.
That action saves a lasting search preference, separate from provider consent and the general AI preference.
While it is off, new queries and reloads show no meaning consent or results and send no meaning request.
After an explicit off choice, “Meaning search off · Turn on” offers to restore that search preference when a query profile is available.
The Turn on control keeps the accessible name “Turn on meaning search”. Applicable provider consent is still required.
The closed Search source and snapshot disclosure contains “Local search package from snapshot…” or “Searched on…”.
The first remote-upload notice stays visible before the request. Segmentation limits remain visible outside the disclosure.
“Searched on…” requires at least one successful remote response. A failed or offline attempt uses the neutral “Search server: …” label.

Search normalization affects lookup only. It never rewrites signed spellings or definition text.
Use NFC, case folding, and explicit apostrophe aliases in search indexes.
Case differences do not change match classes or their order.
Headword matching ignores acute cmevla stress marks. Accented and plain queries find the same word identity.
Each result keeps the display spelling of its selected definition. Alternative definitions can retain different stress marks.
A normalized exact headword match uses the same class as its display spelling.
Rank result classes in this order: exact headword, exact gloss, exact component sequence, contiguous sequence, headword prefix, gloss prefix, ordered subsequence, then token matches.
Ordinary text queries keep their existing lexical class order.
Canonical converted spellings use these same classes, including prefix, token, and subsequence matches.
Within one match class, matching stored headwords rank before virtual spellings. The class order still takes precedence over that preference.
A grouped word card gets stored priority only when a stored candidate supplies its match in that same class.
Other ties retain the ordinary spelling and ID order. Thus `te` shows stored matches before virtual matches within each shared class.
Server pagination retains every hit. The browser keeps its documented display limits and reports remaining hits.

A query written as `/.../` selects regular expression matching. It matches anywhere in a headword unless the query supplies anchors.
For example, `/^ba/` matches a start, and `/nu$/` matches an end.
A query that contains `*`, `?`, `@`, or `$` selects a glob, which matches the whole spelling.
`@` matches one vowel from `aeiouy`. `$` matches one consonant from `bcdfgjklmnprstvxz`.
`?` matches one character. `*` matches any run of characters, including an empty run.
Both wildcards consume digits, Unicode characters, spaces, commas, and pause periods. `*zei*` can find `ci zei tuple`.
Other characters in a glob match literally. A period in `ba.ba*` is a literal period.
In glob literals, `h` reads as an apostrophe. Thus `*'i` and `*hi` return the same results.
Patterns ignore capitals and acute stress marks in candidate spellings. They preserve every displayed spelling.
Meaning text, nearby retrieval, and type assistance always use ordinary literal search. Rafsi claim previews always compare literal spellings.
A query with spaces and one final `?` uses ordinary text search. Other symbols in that sentence remain literal text.
The search page explains that it treats the final question mark as punctuation. A query that starts with `/` still requires expression delimiters.

Regular expressions use Rust `regex` syntax with case-insensitive matching.
Written literal characters gain the same acute-stress and `h` aliases, including single literals inside character classes.
Written combining acute marks disappear from literal sequences, including marks on consonants without a precomposed form.
Escaped acute marks and character-range endpoints keep their expression meaning.
Escapes, properties, named groups, flags, and character-range endpoints retain their regular expression meaning.
For example, `\D` retains its non-digit meaning, and `\x68` remains an escaped literal `h`.
Look-around, backreferences, empty expression bodies, disabled case folding, invalid syntax, and excessive compilation return `pattern_invalid`.

Pattern mode returns `headword-pattern` results before `rafsi-pattern` results. Each class sorts by normalized spelling, then word ID.
Spelling comparison uses stable ordinal order across hosts. It does not depend on the host locale.
It uses no gloss, definition-text, segmentation, or component fallback. One card groups every matching definition of a word.
Headword matches take precedence when a word also has a matching rafsi.
Both classes use the ordinary pages and “Show all” limit. Pattern mode leaves the ordinary segmented-search classes unchanged.
The rafsi page accepts the same patterns. It shows each matched spelling with its word and retains conflicting assignments separately.
The rafsi page retains at most 1,000 matched pairs across its languages. A visible notice reports any cut.
Conflict notices group by normalized rafsi spelling and list different stored spellings. Pair identifiers still use each raw stored spelling.
When coverage is limited, claimant counts say “At least”. The page does not claim that a retained count is complete.
It shows 20 assignment cards first. “Show all” reveals the remaining retained cards without another match scan.

Rafsi patterns use retained claim bodies and the 64-spelling limit per word in version 3 packages.
The rafsi page reports missing packages or incomplete coverage. It never treats absent metadata as no claims.

Patterns permit at most 256 UTF-8 bytes, including expression delimiters. Compilation permits at most 32 levels of nesting.
The generated expression permits at most 4,096 UTF-8 bytes after glob expansion.
The shared engine caps each compiled NFA at 2,097,152 bytes. An NFA is a graph of matching states.
The PikeVM engine visits each active state at most once per input byte. It retains Unicode classes, properties, and word boundaries.
Common counted classes, such as `/^\w{3,8}$/` and `/^\w{10,}$/`, remain available.

One query permits 32,000,000 work units across eligible headwords and retained rafsi spellings.
Each candidate consumes its compiled state count multiplied by its normalized UTF-8 byte count plus one.
For ASCII candidates, the count includes only states reachable through ASCII transitions in that same compiled graph.
Non-ASCII candidates use the full state count. This cost reduction does not rewrite Unicode classes.

A candidate above 262,144 work units returns `pattern_timeout` before matching.
Repeated definitions consume work again. Work exhaustion returns no partial results, even when a clock does not advance.
One long word with nested repetition can finish safely. A larger corpus can exhaust the aggregate budget.
Expanded optional repetitions can exceed the per-candidate bound before any scan.

The browser runs patterns in its existing static search worker. After preparation, each pattern request has a 1,000 millisecond execution deadline.
Deadline expiry terminates that worker and returns `pattern_timeout`.
Cancellation of a running pattern also terminates it. Termination rejects other pending requests and clears that worker's prepared packages.

Cancellation of a plain or queued request rejects that consumer and keeps the worker. A canceled queued pattern skips its scan.
If a canceled pattern starts before its cancellation arrives, the browser terminates that running scan.
A later search starts a fresh worker when needed. Failed local patterns never upload their query as a fallback.
The error message reads “Pattern search reached its time or work limit. Use a shorter or more specific pattern.”

Node runs pattern compilation and scanning in a worker thread, outside the request thread.
At most two initialized pattern workers run, and eight requests wait.
Successful scans release their task capacity immediately and keep their worker for later requests.
Workers retain initialized WebAssembly. Each request still filters and copies candidates, because that array has no reusable version identity.

The parent starts a 1,000 millisecond task deadline after the worker reports that initialization is complete.
That deadline includes compilation and scanning. Queue waiting and initialization precede it.
Initialization has a separate 5,000 millisecond limit. Failure to initialize reports a service failure, not a pattern limit.
Task deadline expiry, active cancellation, and worker errors stop that worker. A later task can start a replacement.
Queued cancellation removes that task. Server shutdown settles all requests and stops idle and active workers.

On the server, excess pattern requests return HTTP 503 with `search_busy` and `Retry-After: 1`.
The message reads “Pattern search is busy. Try again shortly.” A shorter pattern does not remove this temporary admission limit.
The server returns no partial results after a limit failure.

Both local and server search split the query with the TypeScript text segmenter in `packages/morphology`.
Each search index derives a component array for every headword that parses entirely as two or more cmavo.
For example, `iseri'abo` has components `[i, se, ri'a, bo]`.
The queries `i seri'a bo`, `ise ri'abo`, and `iseri'abo` find that exact sequence.
A contiguous match contains every headword component in one uninterrupted run of a longer query.
For example, `mi klama i seri'a bo` finds `iseri'abo`.
An ordered subsequence keeps the query components in order within a longer compound, with gaps allowed.
For example, `i bo` and `se ri'a` find `iseri'abo`. Reversed or missing repeated components do not match.
A shorter query inside a compound uses this class even when its components are adjacent.
Ordinary prefix families precede compounds that contain a one-word query such as `se`.
A complete component relation keeps the subsequence class even when the compound starts with the query.
For example, `se'a` and `selbri` precede `sefa'e` for `se`. A literal headword prefix never promotes that compound.
A partial query without a full component relation still uses ordinary prefix matching, including `sef` for `sefa'e`.
A foreign or invalid run breaks a contiguous match. It never joins recognized words across that run.
Only a complete query of cmavo can supply the shorter sequence or an ordered subsequence.

Search returns exact headword cards for recognized query words outside matched exact or contiguous compound spans.
For example, with `ije` present, `ijebo` shows `ije` and a card for `bo`.
The query `ijebo klama` also keeps `klama`. The query `le nu klama` keeps `klama` after `lenu`.
If no compound joins, `ijebo` shows `i`, `je`, and `bo`, and `taia` shows `tai` and `a`.
Subsequence matches never suppress individual word cards.
This fallback includes a single recognized word beside a foreign run, brivla, and names.
It keeps query order and groups repeated word identities into one card, including repeated words outside a covered span.
It keeps alternative matching definitions and never creates a definition for an absent headword.
A complete single-word query uses the segmenter's canonical reading as an exact headword alias.
Thus `klama.`, `(klama)`, `.i`, `1`, and `riha` find `klama`, `klama`, `i`, `pa`, and `ri'a` respectively.
Ordinary whole-query matches precede fallback cards. Canonical aliases apply only to exact matches.
Prefix lookup uses the typed spelling after normal case, stress, and apostrophe normalization. It can ignore pause and comma characters, but never rewrites digits or `h`.
Both modes use the same matcher. Server eligibility, language, and retirement filters apply before query-span coverage.
Local packages retain their stated status limits.

The shared search box can read short English phrases as Lojban cmavo.
For example, `to go` can also return cards for `to` and `go`, and `so no` can find `sono`.
An exact headword or gloss for the whole query always precedes those sequence hits.

The component index exists only in memory. Package rows and persistent server index rows do not store that component index.
The shared matcher rejects impossible cmavo shapes before parsing. It retains at most 4,096 parsed normalized spellings in a process-local LRU cache.
An LRU cache removes the least recently used item when it reaches its limit.

Each immutable server package array also retains its prepared entry index through a weak reference.
A changed definition snapshot uses new entries and rebuilds its text and component index during package materialization.
Package construction and rebasing complete that index before publication. Checkpoint restore prepares recovered entries before readiness.

The first search of a completed package does no headword parsing. Preparation still consumes CPU once during materialization.
Inline or historical reads that must construct a package still include that work. Completed-package timings do not promise total HTTP latency. Unchanged spellings reuse the bounded morphology cache.
The server's existing package and evaluation lifetimes bound those prepared indexes.

Browser storage records a revision marker beside each language package in the same transaction as its write or deletion.
`LocalStore.get` checks the revision marker and, when needed, reads the stored package in one readonly transaction.
Each `LocalStore` instance retains at most two language snapshots that have a string revision, evicting the least recently used entry when a third language is cached.
While a language stays in that two-language cache and its stored revision is unchanged, repeat `LocalStore.get` calls can reuse the retained snapshot without reading the package again.
This tab's writes and deletions, a new revision written by another tab, and eviction by a third language all drop cached data so the next read reads fresh from storage.
A database version change clears the cache and closes the connection.
Later reads in that page fail until the page reloads.
`LocalStore.listPackages` reads all stored packages without revision markers and supplies no reuse evidence.
A missing legacy revision supplies no reuse evidence.
A page uses a freshly read package only after the package header, storage-key language tag, and every row pass validation for that language. No whole-package verdict is persisted in storage.
Settings, the rafsi pair route, the saved version 1 check in rafsi package loading, the `/rafsi` and `/claim` lookups, the Meaning typed-word check, and the wizard conflict inventory apply the full package and row rules on the main thread without a request budget. Those rules include exact field sets, strictly ascending event order, version 2 attribution shapes, `search_status` and `search_view` pairing, spelling checks, dense list shapes, and rafsi claim limits.
Search and Meaning nearby check only the package header, storage-key language tag, dense list shapes, and row field shapes on the main thread during client transfer (lujvo part lookup searches a package that already passed the wizard inventory).
The search worker then applies the full package and row rules (including spellings, rafsi claim limits, exact field sets, strictly ascending event order, and `search_status` and `search_view` pairing) under the request budget after the list-shape pass before returning results.
A failed download leaves the saved package and revision unchanged.

A package save reads the revision before its download starts. It writes only when that revision is still the current one, and the check and the write are one transaction. So a save never overwrites a Remove or another save that finished after it started. A Remove always wins over a save that started earlier.
A Refresh acts only on a package that is still saved when the Refresh starts. When the package is gone, the Refresh downloads nothing and says that the package is no longer saved. Download is the way to add it again.
A rafsi lookup downloads the current package for each of its languages. When browser storage is available, it saves a version 2 package under the same revision check. It does not save a package that the reader removed. A later Download saves it again.

A saved package list must have a value at every index and no extra properties.
This rule covers entries, glosses, selma'o names, and rafsi.
Attribution dates form a map from names to strings.
Client transfer, structural reuse comparison, the search worker, Settings, the saved version 1 check in rafsi package loading, `/rafsi` and `/claim` lookups, and the conflict inventory check the outer `entries` list and every row's `glosses`, `selmaho`, and `rafsi` lists in one pass before any budget charge or content measurement.
Saved version 2 packages on the rafsi pair route and `packageWordEntries` (`createPackageWordIndex`) have no request budget, check the outer `entries` list up front, check each row's nested lists during the row walk, and withhold all results if any row fails.
For lists with a format cap (`glosses` up to 8,192 items and `rafsi` up to 64 items), the list check rejects an over-cap length before inspecting own keys.
For lists without a format cap (`entries` and `selmaho`), and for capped lists within their cap, the list check inspects actual own keys rather than sampling indices, so any hole, extra own property, or sparse huge length rejects the entire package as invalid rather than reporting a budget failure.
After that list-shape pass succeeds, the worker and client transfer charge per-row content work to the request budget, checking each row's own field shapes before charging that row and metering uncapped `selmaho` lists and attribution date maps, while direct readers apply the same row rules without a request budget.

In a version 2 package, all rows for one canonical word ID can list up to 64 distinct rafsi.
Each rafsi must fit a signed claim: a valid plain spelling of at most 64 UTF-8 bytes.
The app counts the exact strings during row validation.
The lujvo builder also checks the 128-byte component spelling limit before it saves a source.
A longer dictionary spelling remains eligible for search.
An unusable source leaves the draft available for manual editing.

One static module worker validates and searches saved packages outside the main thread.
Download hashing and entry checks retain their existing download path.
It retains two prepared packages by distinct in-memory identity. Within one page session, repeated queries on a retained snapshot reuse its prepared index directly with no new full IndexedDB read and no structural comparison while that snapshot remains in the two-entry caches. A distinct fresh clone with the same durable revision shares that preparation only after content equality against the trusted snapshot succeeds within the request budget, checking row order, exact container prototypes, own array keys, holes, and worker fields. Comparison walks both copies per reference with no pair memo. It charges only the cold path's per-row units, or zero units for an empty package. It caps each row's walk at 40 steps plus six times that row's cold-path units. Comparison and fallback stay within twice the cold path's work for the same input, including zero rows. Equal content with a different internal sharing pattern still counts as equal within that cap, and a hand-edited package with shared parts costs the same per-reference work as the cold path, so a small configured work limit can refuse it. An unequal copy, or a comparison that exceeds the per-row cap, declines reuse and takes the cold path to validate and prepare the package under a new in-memory identity. Only an exhausted request budget ends the request with a preparation-limit error.
Page reload closes that worker and clears the session package cache. The first search after reload reads, transfers, validates, and prepares the saved package again, catching out-of-band storage edits made while an earlier page stayed open that fail validation.

Nearby lookup in the meaning step and part lookup in the lujvo builder use the same worker and prepared index.
Each nearby call reads the package for its current language, including an empty meaning. A missing package never disables later local lookups.
Changes to the meaning or language invalidate pending results and errors before the next debounced lookup starts.
The worker ranks all nearby query lists before selecting six rows.
Nearby lookup sends each selected word as the reader typed it, and the worker lowercases the word after the length check.

Ordinary local search transfers up to 20 rows per lexical group initially, so two groups can transfer 40 rows.
Show all requests only the remaining rows within each group's limit of 1,000 hits.
Replies include total counts and entry references into the exact package captured by that request. They never copy full definition records back to the page.
These references preserve matching alternatives, definition order, selected previews, and display spellings.

An empty search page validates its saved package before displaying its snapshot.
The worker owns its prepared-package cache. A new package travels with the first request, so an ordinary cold search needs one reply.
Worker replies report the actual retained keys, even when the requesting consumer is canceled.
A per-worker revision prevents an older reply from replacing newer cache knowledge.
The client also tracks transfers that still wait for acknowledgment, so other requests can reuse their preparation.

A queued transfer does not evict a confirmed warm key. On a cache miss, the client retries once with its captured package.
Rejected packages keep their validation error.
Worker startup or execution failure reports an error without sending a local query to a server.
An invalid saved package retains the earlier disclosed remote fallback.

Part lookup failures keep “Add as entered” available for recognized forms.
The interface marks the dictionary lookup as unavailable.

A query permits 16,384 UTF-8 bytes, 512 recognized words, and 300,000 parser steps.
Each query run permits 128 normalized phonemes. The headword index permits 256 bytes and 256 phonemes, with 300,000 parser steps per headword.
These bounds support full-size dictionary headwords without raising the ordinary text segmenter's default run limit.
If query segmentation reaches a limit, search uses ordinary text matching without partial component results.
If a headword reaches its indexing limit, ordinary matching remains available and sequence coverage is incomplete.

The response and interface expose either limit through `segmentation: "limited"`.
The interface preserves that notice through pagination and browser Back.

One work budget and one deadline cover a whole ordinary local-search request, in the style of the pattern-search bounds: package validation, index preparation, map building, query parsing, scanning, grouping, and sorting.
The default budget is 200,000,000 work units. Before the first work charge, the unbudgeted list-shape pass checks the outer `entries` list and every row's `glosses`, `selmaho`, and `rafsi` lists across all rows, as specified in the saved-package list rules above, so a sparse or non-dense list fails as invalid rather than reporting a budget limit. After that list-shape pass, a validated, prepared, transferred, or scanned entry costs `1 + items + ceil(chars / 64)`, where items counts its glosses, rafsi spellings, selmaho names, and attribution dates, and chars counts the characters of its spelling, plain text, event ID, issuer, gloss texts and senses, rafsi spellings, selmaho names, and attribution strings. All other work costs one unit each: a component comparison, a map insertion, a sort comparison, a morphology parser step, or a mapped reply reference. The query itself costs `ceil(length / 64)` units, and the reply transfer charges each mapped reference once more, plus `max(1, ceil(length / 64))` units for each matching rafsi string. A component-comparison block reserves its upper bound before it runs, and each comparison that runs is also counted. Nearby ranking, response mapping, and the page-side reference rebuild charge the same budget. That budget is a bound, not an exact meter: after the list-shape pass, every budgeted unit of work is either charged before it runs, or bounded by a constant factor of work already charged in the same request, or bounded by a fixed per-request or per-item cap. Uncharged overhead inside those classes does not block a request. A local search query accepts at most 4,096 UTF-16 code units, counted on the spelling that the reader typed, before lowercasing or normalization. A longer query is refused with a typed too-long error before any detector, transfer, parsing, or matching reads it, so every per-query step is bounded by that fixed cap. Lowercasing and normalization make a string longer by at most a small constant factor. Search, nearby lookup, and part lookup refuse only after the worker accepts the saved package, so an unusable package keeps its own error and, on the search page, its server fallback. The rafsi page has no server fallback, so it refuses an over-long rafsi before it looks for a package. Server search keeps its own query limits. For example, measuring an entry walks its fields in proportion to the charged content units (and stops an exhausted walk partway); splitting the query reads at most the capped query above; the grouped hit set holds at most one entry per returned row (and the definitions group, which never uses it, skips building it); each rendered preview reads at most 480 units.
The default deadline is 300,000 milliseconds from the start of the request, including any package transfer the request carries.
The defaults complete an ordinary query on a package five times the base data. A configured `workLimit` or `deadlineMs` value overrides them.
A scan, grouping pass, sort, nearby ranking, or response mapping that exceeds either reports “Local search reached its work or time limit. Use a shorter or more specific query.”
A preparation or validation stage that exceeds either reports that the package index is too costly to build on this device and suggests server search instead.

Sequence matching never enumerates query subsets.
For E entries, Q query tokens, and H maximum headword components, its comparison cost is O(E × (Q + H)).
Tokens include foreign barriers. Consecutive barriers count once, so Q is at most 1,025 under the word limit.
H is at most 256 under the headword byte limit. Linear prefix tables find contiguous matches, and one forward pass finds ordered subsequences.
Index construction has at most 300,000 parser steps per candidate headword. Warm searches reuse the prepared package index.
Fresh server snapshot objects can reuse only the bounded spelling cache, while unchanged package objects reuse the full index.
The [sequence measurement script](../scripts/measure-segmented-search.ts) reports linear comparison counts with 100 query words.
The [package measurement script](../scripts/measure-package-search.ts) measures server lexical search after materialization, including filtering and grouping.
The optional [browser measurement](../apps/web/test/search-measure.test.ts) measures actual search and nearby routes with stored packages and main-thread CPU counters.

Within a class, use lexical relevance and stable word-ID order. Search ordering does not consume editorial scores.
The word page uses the format's definition layers and attributed score calculations. Show alternative definitions instead of collapsing them into one word-level score.
In the personal view, the word page shows its definitions before the local ranking finishes. When the ranking finishes, the page updates the existing definitions in place. It never rebuilds a definition, a judgment control, or a disclosure. A personal result always belongs to the snapshot and view of the word content.
The word page shows the spelling immediately. If the word answer is still waiting after one second, the page says “Reading definitions…”. A fast answer does not show that sentence.
The address names the language to read. If the address has no language, the page uses the saved definition language. When the signed header says that the language matches, the page reads that definition body. It does not read another language until the reader chooses that language or All.
The order on the page is the order of the whole word, limited to the chosen language. Each definition keeps one place in that order. The page shows a text only after it checks the signature, the hash, the size and the format.
A failed definition stays in its place. That place says “Could not load this definition.” It also shows a short record id, the reason, and “Retry reading”. A failed claim stays in its pair and says “Could not load this claim.” with the same parts. Retry uses the same path as the first read. A definition retry reads the header first. When the signed language matches the page, that retry reads the body. If the body is missing from the snapshot, retry reads the whole word again. If the snapshot has expired, the retry uses the page update below.
If the word answer fails, the page says “Could not load this word.” and the reason, and it offers “Retry reading”. It does not offer to add a definition. A successful word with no definitions still offers that link. A word that the server is still preparing keeps its own “Refresh the word” action.
A loaded card shows its kind. The page does not show a word-wide kind line, or a line about composition, until every definition body on the word is valid. “See also” uses only the texts on the page. Its heading stays “See also”.
The All count is the number of definitions on the word. A language count stays hidden until every definition header has arrived. The count includes a definition whose body failed. If every header arrives and none use the chosen language, the page changes to All and reads the remaining texts.
After the page knows the rafsi and the word spelling, it offers a vote on that pair. A pair that the page cannot name has no vote.
A text that arrives later does not rebuild a card that is already shown. The reader keeps focus, a selection and an open disclosure. A press in the scored part of the page holds the next layout change until the press ends. After the header of a revision arrives, an open History gains a link to that revision.

The personal view on the word page and the definition page has three states: scores not ready, ranked, and personal scores unavailable. While scores are not ready, a note appears after 1 second and offers “Use the site view.” When personal scores are unavailable, a note gives the reason and offers another attempt or “Use the site view.” In the personal view, a search row and a rafsi card show their judgment control before the ranking ends. They update the score in place when the ranking finishes.

Each personal calculation gets 60 seconds once it starts. Time spent loading the base or waiting for another word does not count.
If time runs out, the page says “Ranking was not calculated. The personal ranking took too long.” It offers “Retry” on the word, definition, search row or rafsi pair.
The next word can run. As long as the browser remembers the timeout, only “Retry” starts that same calculation again.
The page applies the score order by itself only while the reader has not focused, selected, pressed, typed, or scrolled into the definitions since the page was shown. A reorder moves the existing nodes and never removes the focused one from the page.
After reader input, the order stays, and the page offers “Show in score order”. While it is offered, every sentence on the page that describes the order of definitions describes the order on screen. That button applies the order and moves focus to the first definition. The definition shows a visible focus ring after a pointer or keyboard activation, until focus leaves it.
While a judgment for a target is being signed or delivered, Endorse, Oppose and the actions in Score details for that target stay disabled.
After the record is saved, Endorse and Oppose stay disabled, and Score details offers no action, until they show the judgment from a history read that holds the record.
A claim or a publication signs the literal blessing that its preview names. It does not wait for another delivery.
The arrow and unlock prompt show the action that a press approves. The signer compares that action with the authenticated history that supplies its parents.
If the history changes what the press means, the app shows the current judgment and says that it signed nothing.
Each page takes the reader's own judgments and public trust choices from one authenticated read of the reader's history.
When the home server cannot be read, the page reads the history saved in this browser. That history holds every record that this browser signed or fetched, in every tab and after a reload.
A target with no record in the saved history then shows as unknown, not as absent. The next page that the reader opens asks the server again.
A read that does not reach the whole history shows the choices that it holds and marks the others as unknown. The Trust page says that choices can be missing. Such a read lasts for one page.
When the browser saves a signed record, every part of an open page that shows the reader's own choices reads again, for every action that signs. These parts are the arrows, Score details, the Trust page lists and the choices line of an identity page. A discarded record no longer shows.
When such a part is drawn again, a button or a link whose action did not change stays on the page. This is also true when its row changes or moves to another list. The reader keeps the focus, and a press that already started on it works once.
If the action changed, the press does nothing. A press never acts on another record that moved under the pointer.
The arrows show the signed choice in every state of its delivery. A line beside them describes the delivery of the current heads of that judgment. The line goes after every recipient accepted them. “Not delivered yet” means that a record needs only a send. If delivery is stopped, refused, not possible or not confirmed, the line says so and names the Not delivered page. The line comes from the delivery summary and follows each later outcome on the open page.
A delivery outcome changes only this line. Only a history read changes the judgment that a page shows. A saved clear removes the obsolete Clear action.
If the history for signing is incomplete, the app refuses the judgment. The app can sign from the history saved in this browser. An arrow for a target with no judgment in that history then signs the value of the arrow. The page shows that judgment as unknown before the press.

For the current key, the app first reads heads from its home server and follows the signed parent links. If it needs more records, it reads accepted envelopes in pages and saves each verified page before it asks for the next.
The app keeps unfinished history across reloads. If the server loses the snapshot, the app reads fresh heads and uses the saved position as a hint. A Retry after a missing record also starts with fresh heads.
Saved unfinished history from the current key’s home read blocks signing in every tab, including offline. A read that fails while a reported head is still missing stops the signing attempt. A later attempt uses the saved history. Signing can resume after the app finds all parents of the known branches.
If a history read takes more than one second, the app shows Stop at the bottom edge without moving the page. The saved count appears when the read reports it. A fast read shows nothing. If the read stops, the notice appears at once with the reason and a Retry button. A screen reader hears a long read once and hears the cause of a stop. The notice stacks with the page status notice and the rediscovered-record notice in one bottom region that leaves at least half the window free and covers no focused control. Each request has its own 20-second limit.
When this browser saves a handover or accepts a transfer during recovery, it can follow the signed link offline and while the server still shows an older snapshot. A suspension or a different successor stops the check.
After a confirmed transfer, the browser saves the earlier key's signed records page by page. It follows the transfer and its predecessors for inherited choices. A stopped read keeps its saved pages. An inherited choice stays unknown until the browser can establish it. A choice made by a newer key is available as soon as its history is complete. A signature that needs an unknown choice waits. A definition signed by the current key can be retired while the earlier history loads.
Moving to another page or saving a newer choice keeps the earlier read in progress. Stop keeps the choices already known. The word page counts saved earlier choices in its first order. The order stays in place while the page says whether the earlier choices are still loading or were not loaded.
A status choice for an own definition uses the same history, the same signing path and the same rules for saved history.
A judgment names its target through the waiting page, the unlock prompt and the first-signature notice. A definition shows its word, language and sentence, excerpted when long with the full text one press away; a rafsi pair shows its rafsi and word. The exact IDs stay under “Details”. The notice button reads “Sign endorsement”, “Sign opposition” or “Clear judgment”. A definition card with no readable text draws no Endorse or Oppose, even when own judgments conflict, but keeps Clear for a judgment of one's own, so taking back stays possible.
A search row names the whole definition text once the row holds it. Where only a shortened preview is there, the choice says so and never calls it the full text. Reading the whole text adds no request for a person who only searches.
For a profile, a rafsi claim, an abuse report or a [publication](#step-5-review-and-publication) — what a person writes and previews — an edit, Cancel, leaving the page, going back or a newer attempt ends the signing attempt, and nothing of an ended attempt is signed at any step: the history read, the unlock prompt, or the first-signature notice. While the unlock prompt or the first-signature notice is open, leaving signs nothing. A pressed judgment arrow is itself the decision: its target and value cannot change afterwards, so the judgment is signed even if the reader goes on to the next page at once. A judgment or a public trust choice that waits for a new key is signed after the person creates or imports the key. It waits as long as the person stays on the key page.
The card shows a saved choice that the snapshot of the page does not contain yet. It never changes the public status, the score or the order for that choice, and it offers no second signature.
The card also names an unfinished delivery of the latest own status record, with a link to the outbox. That line follows the outbox alone, so it stays when the home server already shows the choice and another server still lacks the record.
A judgment never needs information about trusted people.
An open Score details disclosure starts to follow history changes before its first read finishes.
Score details uses the same known judgment as the arrows. Before signing a Clear or conflict choice, the signer checks that the approved register heads still match.
When scores arrive while focus is in the note for personal scores that are not ready, the note stays until focus leaves it. Its text changes at once to “Personal scores are shown.” When the page then displays no score, for example because no definition loaded, the text is “The personal ranking finished.”
Typo suggestions and rafsi decomposition are labeled suggestions, not silent spelling corrections.

Each result uses a dense row with three content lines and a thin separator.
The first line contains the linked headword, italic rafsi, type, and selma'o when applicable.
The second line contains definition prose, place markers, and highlighted matches.
The third line contains linked author attribution, a known date, and the judgment arrows with net score.
Signed headers contain no creation timestamp. Source dates require provenance.
A receipt date reads “Seen …” and identifies the receiving server in its details.
It never implies the original creation date. Unknown dates remain omitted.
Identity activity can use receipt chronology for navigation, never causal conflict resolution.
The activity says “Reported” only for a report. For a withdrawal it says “Withdrew the report about”. The number beside the profile counts report records, so it includes withdrawals.
A text link labeled “notes” opens existing notes.
A lexical row shows the definition with the strongest match for its word in that group.
At equal match rank, an active definition comes before every other one. Event IDs break ties after that.
If the word has several definitions, a separate line links the count to its word page from the first draw.
Online, each result carries the count from its search snapshot. It is the same as All on the word page, including other languages, retired definitions, and definitions that did not match.
A failed word read leaves the count in place. The local count names the definitions in the download.
An online row with a count link uses the ranking layers from its existing word read. In the personal view it uses the personal ranking layers instead.
If another definition is alone in the first layer, “See first” links to it on the count line. A tie or unavailable order gives no link.
The headword and its details wrap across the full row. A late “See first” link leaves the preview, focus, and row positions in place.
One search box shows three groups with visible headings: Lojban words, Definitions, and Similar in meaning.
There is no search-class or meaning-mode switch.
Lojban words includes headword, segmented, pattern, and rafsi matches. Definitions includes gloss and text matches.
A word can appear in both groups when it matches both. Each group keeps its own match-class order and alternatives.
When every space-separated query word has a known complete spelling in the eligible language index, Lojban words comes first.
Otherwise, Definitions comes first. A known complete query also puts Lojban words first.
Known spellings include stored headwords, canonical converted spellings, and established conversion aliases whose virtual rows pass the eligibility and retired-results filters.
Case, acute stress, and apostrophe aliases follow the headword rules above.

For this test, remove pause periods and commas and read `h` as an apostrophe in each complete spelling.
Do not segment a query word into cmavo. Other punctuation and unknown words do not count as known spellings.
A compound cmavo spelling counts only when the dictionary holds that complete spelling as a headword.
An established `tervecnu` alias counts without a stored `tervecnu` headword when its virtual row passes those same filters.
An inactive alias counts only with the retired-results filter. An unavailable or unresolved alias never counts.

For example, known `lo` and `ve` never make `love` a known query word. Known `mi` and `klama` make `mi klama` known.
The forms `mi klama.`, `.i mi klama`, `coi, do`, `la .alis.`, and `kihe` count when their complete words exist.

Server ordering applies its language, effective-receipt, eligibility, and retired-results filters before that test.
For virtual rows, receipt and eligibility checks resolve their authenticated base. They never require a synthetic virtual receipt.
Local ordering uses view-bound evidence in version 3 packages from the same snapshot. It follows the same eligibility and retired-results rules.

A package without status for the chosen view cannot establish known words in that view. The page puts Definitions first when it cannot establish the query words.
One notice explains the missing status. For an older package, it links to Settings to download a new package.
For a package that covers another view, it links to Settings to use server search. Local search keeps the query in the browser.
For the selected view, known retired definitions only match when “Include retired results” is on.
A stronger retired match can supply the preview when the filter includes it. Both online and downloaded rows label a retired preview “Retired result”.
If the package has no status for the selected view, local search keeps those matches. The same notice says that it cannot tell which definitions are retired.
Pattern queries show only Lojban words.

Similar in meaning uses `POST /search/semantic` after one inline consent in the search page, without a modal.
The prompt reads “Find similar meanings too? Your search text goes to [server] and [provider].” Its two visible buttons are Allow and Not now.
A closed Details disclosure names the server, provider, task, profile, and fields sent. The reader can open it before Allow.
It explains that consent covers this query and future search queries. Details also contains the lasting “Turn off meaning search” choice.
Remembered consent applies only to that provider and scope, under section 16. Declining keeps ordinary search available.
“Not now” stops meaning search for this page, including a pending consent save. It keeps stored provider consent for later pages.
Either off control blocks a pending Allow action before its save finishes. A failed off save keeps consent and off retry available.
The reader must press Allow again before that canceled acceptance can start meaning search.
A failed off save announces the failure once while its page remains active. After Not now, the group keeps its page-decline text while the announcement explains the failed save.
A save that fails after navigation makes no announcement on the new page.
When AI assistance is off, or the server lacks `features.semantic_search` and a `query_available` profile, this group is absent.
An absent group leaves no gap. Pending or failed indexing appears as a coverage note beside meaning results.

In local mode, meaning search reads a server snapshot that can differ from the downloaded lexical package.
The meaning group ends with a closed Search source disclosure. It contains the server, provider, snapshot, view, profile ID, and profile limits.

Back restores the saved meaning response, displayed rows, snapshot, view, profile, and expansion count without another inference request.
Restoration requires the same query, language, view choice, and remembered provider and scope consent.
If incomplete lexical history requires newer remote lexical results, saved meaning results still keep their saved snapshot.
The meaning group's Search source disclosure shows that separate snapshot and view. Back never starts another inference request to align those snapshots.
A fresh reload checks current capabilities, profile, and consent instead of restoring the saved meaning group.
Similarity never becomes an editorial score.

Each group offers pagination and “Show all” with its remaining count. The page offers “Missing a word for this? Add it,” and a retired-results filter.
One click reveals all remaining local hits or fetches remote pages in sequence, up to the browser limit of 1,000 hits per lexical group. Meaning search retains at most 100 definitions and pages them locally.
Only one expansion runs at once. Navigation cancels it, and repeated cursors or results stop it.
Each lexical group shows its own loading or failure state. A failed group does not prevent the other group from loading.
One screen-reader-only count region announces settled lexical counts in displayed group order as soon as both lexical groups finish.
Local counts state the full total and the shown count when rows remain hidden, including at the browser limit.
Lexical counts, expansions, Add it, and the retired filter never wait for meaning requests or matched definition reads.
Each settled meaning update includes the last settled lexical counts before its meaning count, including while a lexical expansion waits.
Each consent action, retry, or expansion announces its own settled results once.
Search cards put judgment controls at the right end of their attribution row.
Meaning results keep “Matched definition” inside the attribution, before the judgment controls. They have no reviewer disclosure or visible reviewer count.
Each group shows its count beside its heading. Group statuses remain visible ordinary text without a second visible copy.
Each count has the full count sentence as its accessible name. It uses the same wording as the live announcement.
After expansion, focus moves to the first new row. A failed or empty expansion keeps focus on its retry, remaining control, or group status.
A failed meaning definition read offers Retry reading for that definition. This retry retains successful rows and sends no inference request.
A rafsi lookup identifies the related word, for example “cku ← cukta,” and exposes competing assignments when present.
Rafsi lookup does not silently pick an unresolved assignment.
A single unreviewed definition remains visible. A lack of endorsements is not a negative judgment.
A rejected or deprecated result remains available through an explicit filter and its permanent publication link.

A word page shows one language at a time. The reader changes language with the tabs or with All. Each publication retains its own frame and attribution.
Ranking selects a presentation layer, not one universal meaning. The UI does not call a lower-ranked sense false because another sense exists.
The full definition block shows notes, etymology, glosses, places, examples, sources, parent revisions, and history.
Reading language lists show names instead of raw tags, including Lojban, Klingon, Tok Pisin, and Guaspi. The lists omit the test tag unless it is the active language.
Language tabs show a count after every definition header has arrived. Until then each count stays hidden. Each block includes a permanent revision link, reviewer disclosure, place strip, and “Revise” action.
A proposed revision includes a notice and “Compare.” A place strip without descriptions offers “Add descriptions.”
After the definitions, offer “Add a definition,” “Add a translation,” and related word links.
A closed Source and scores disclosure follows the word content. It contains snapshot and view IDs.
Personal score-availability warnings remain visible without opaque identifiers. Detailed identifiers remain in the disclosure.
Source disclosures retain original text, Lensisku attribution, numeric account evidence when known, and the importer signer.
No “official” badge appears. Organizations use ordinary identities and endorsements.
The intended baseline curator uses an ordinary key and actual signed endorsements of baseline publications.
Its inclusion in the initial site view requires an approved roster, allocation, and identity name.
A placeholder such as “LLG” never establishes authorship, endorsements, or an approved trust root.
An importer never signs an endorsement as that curator or changes original source-author attribution.

The client renders all imported text as inert content. It never evaluates HTML, remote scripts, or executable TeX.

Circled place markers link to their place rows, under the inline target rules in section 13.
Screen readers hear “place 1” rather than an unexplained symbol.
For indices above 20, render an outlined numeric badge. Its accessible name uses the same rule.
A marker's numeric identity comes from the token, not its glyph or position in the sentence.

Literal circled characters remain literal text. A reader can inspect the structured representation when needed.

### Place conversions

A virtual definition is computed content with its own judgment target.
A place conversion creates one by exchanging base place 1 with place 2, 3, 4, or 5 through `se`, `te`, `ve`, or `xe`.
The [format rule](format.md#virtual-place-conversions) defines `place-conversion-v1`, its `jvv1:` identity, and the signed judgment descriptor.
The shared Rust and WebAssembly core supplies identical converted content and IDs. A browser never invents a separate conversion algorithm.
The virtual has no publication event, stored body, signer, or signature.
It competes with native and imported definitions under the ordinary editorial calculation. It starts with no implicit author blessing or weight.

#### Content and availability

Each virtual uses one exact base publication. It never combines competing base definitions or follows a mutable latest-revision pointer.
The core interprets defaults without changing authenticated base bytes.
It exchanges the place objects and every outer-frame integer reference once, including references inside the moved annotations.
It takes the new top-level glosses only from the base place that becomes place 1.
Source-place indices, nested relation arities, operand cardinalities, literal text, code, and foreign variables keep their original meanings.
The reader retains classification, examples, formation, rights, and legacy information as base evidence. It never claims a new signed body for that evidence.

Only the frame cases in the format rule produce virtuals:

- A fixed predicate frame must contain the target place. Its count stays unchanged.
- A variadic predicate frame must declare both exchanged places in its prefix, with `k <= minimum`. Its minimum and repeated tail stay unchanged.
- A context predicate frame must declare both exchanged places. Its gaps and incomplete scope stay unchanged.
- A null or constructed-predicate frame supplies no automatic virtual.

The canonical converted spelling must also fit the format's word limit.
An invalid conversion has no candidate or zero-score placeholder. For a three-place frame, both `ve` and `xe` are absent.
The reader explains the unavailable conversion and links to “Describe the base places”.
An unspecified frame reads “This definition does not describe its places.” Missing content remains a separate availability state.
The app never extends arity, invents a repeated-tail declaration, or guesses a literal variable's scope.
If literal place notation remains, show “Literal place notation stays as source text.”

A base word page lists conversion links under “Place conversions”. It does not add the virtual definition blocks to the base's definition list.
Each link names the converted form and its new place 1 glosses. At most four forms appear per exact base event.
An available conversion opens its converted word page. An unavailable item explains the missing place or frame information.

#### Identity, spelling, and pages

The descriptor contains the exact base event, conversion, and `place-conversion-v1` rule.
The [format](format.md#virtual-place-conversions) defines its canonical bytes and domain-separated hash.
Display aliases, the snapshot, and the reader's trust view never change that target ID.
One `te vecnu` virtual therefore appears under the same ID on the `te vecnu` and `tervecnu` pages.
Those placements share judgments, scores, reviewer counts, and permanent links. They do not merge independently stored word identities or definitions.

The canonical route is `/conversion/<encoded-base-spelling>/<conversion>?lang=en`.
For example, `/conversion/vecnu/te?lang=en` opens the converted word page with the heading `te vecnu`.
An unstored canonical conversion uses the word lookup with its canonical word ID and `spelling=te vecnu`.
Optional `definition`, `snapshot`, and `view` parameters pin the exact base event, snapshot, and editorial view.
The page makes sure that a pinned base matches the spelling and language. It never substitutes another revision after failure.
Without a base pin, it shows every eligible computable alternative for that base word in the selected language.
A `form=tervecnu` parameter keeps the requested spelling after the same morphological analysis establishes it.
That alias page reads `GET /words/WORD_ID` for the alias word ID and includes stored `tervecnu` definitions and its matching virtuals.
The client supplies `spelling` on every word page read. Without `spelling`, the response contains no virtuals.
If the snapshot has no stored definition of the word, the `word` of the response is the requested spelling.
The server requires its NFC word object to hash to `WORD_ID`. A mismatch returns HTTP 400.

The word response owns the combined `layers`, `scores`, `virtuals`, and `virtual_statuses`. Clients never concatenate independently ranked layer lists.
It applies status precedence first, with deprecated candidates after active candidates, and excludes unavailable candidates from layers.
For active candidates, the format's [comparison across contexts](format.md#bounded-calculation) subtracts separate score intervals when their weighted context graphs differ.
The virtual keeps its canonical converted context. A stored alias definition keeps its own word context, with no third calculation or transferred score.

An exact virtual link uses `/virtual-definition/<virtual-id>?base=E&conversion=te&rule=place-conversion-v1`.
It can also pin `snapshot` and `view`. The client recomputes the ID from the descriptor before accepting that link.
The page fetches and authenticates the base before presenting a locally computed definition or preparing a judgment.
A missing base keeps the exact target visible with an availability explanation. It never redirects to a different definition.
An expired snapshot follows the ordinary expiry flow without changing the target or descriptor.

A converted word page combines its ordinary native definitions, ordinary imports, and matching virtual definitions in the normal editorial layers.
Imported definitions remain visible as full candidates. There is no automatic collapsed import group or semantic duplicate verdict.
Morphology identifies a possible spelling relationship. It does not establish that a separately written sense has the same meaning.
A native lujvo with its own meaning remains an ordinary definition and records no conversion relationship.
The page links related converted spellings without copying their stored definitions into another word identity.

Conversion-shaped lujvo start with `sel`, `ter`, `vel`, or `xel` under the chosen morphology profile.
Analysis must recover the first rafsi and the complete base with its joins. Removing three letters is insufficient.
For example, `selbri` requires the assignment from `bri` to `bridi`.
A compound base requires the remaining component sequence as a whole.
Recognition tests two candidates in order: the normalized tail after the first rafsi and its join, and the remaining parts rebuilt by profile bonding.
A candidate counts only when the profile parses it back as a non-`zei` lujvo with the exact remaining part texts.
Current automatic recognition excludes conversion chains and arbitrary phrases.
A single cmavo with a predicate frame is a base like a brivla.
A phrase whose base is a `zei` compound counts as one base word.
Recognition excludes a `zei` compound that contains the conversion.
The snapshot supplies the rafsi evidence. Missing evidence and parser limits produce an unavailable analysis, not a guessed base.
Automatic spelling recognition is separate from the core's deterministic frame transformation. An exact descriptor can still identify an experimental base with an explicit predicate frame.
When a short rafsi names several established bases, show their evidence in separate groups and offer an explicit base choice.
Each base event supplies its own virtual ID. A shared surface spelling never merges their judgments.

#### Reviews, authorship, and base changes

A virtual block says “Derived from” with the exact base revision and its source author.
Its detail says “This definition is computed from the base. The base author did not sign the converted text.”
For imports, source author and importer remain separately inspectable. An unknown source author stays unknown.
The block has its own Endorse, Oppose, Clear my judgment, score, and reviewer disclosure.
Their exact target is the virtual ID, with the descriptor required by the format. Base judgments never supply these values.
Before a first signature or an unlock wait, retain the virtual ID and descriptor. Afterward, resume that exact target.

A reader can judge an unsigned virtual because the judgment's issuer signs that opinion.
The derived content itself acquires no signer, root allocation, automatic author judgment, or inherited support.
Public and personal calculations apply ordinary influence, scope, continuity, and conflict rules to its explicit reviewers.
The virtual's score context uses its canonical converted word and base language on every alias page.
A stored lujvo still uses its own word context. The format's different-context comparison rule applies when those graphs differ.
A word-scoped block on the base alone does not silently become a block on the converted word.
Matching shuns and blocks remove actor influence and routes. They do not erase the virtual merely because that actor authored the base.
Base eligibility, lifecycle authority, status, and content-retention rules still determine whether its content can appear.

Apply the format's starting order within each active layer to candidates known to have no judgment from a person with influence.
Order stored imports first, then stored native definitions and reviewed-frame virtuals, then unreviewed-frame virtuals.
Within each group, full target ID decides presentation order.
Candidates with influential judgments or unresolved score or reviewer evidence keep their positions.
A native published predicate frame is its author's review claim. An imported frame requires `legacy.conversion.review: "reviewed"` for this preference.
Those claims establish no expertise guarantee. This order adds no numerical score or reviewer.
Without a computable virtual, an ordinary imported definition stays in the candidate list and keeps its category.

A new base revision creates a new virtual target. Judgments stay with the old base revision and never move automatically.
When a known revision exists, the old block says “A newer base revision is available” and links to it separately.
The page retains the exact old content, score, and target. An unavailable child does not replace that content or establish a new preferred revision.
Deprecating or retracting the base deactivates its virtual's judgments. Restoring eligibility reactivates those same judgments.
The format's [base-state table](format.md#identity-eligibility-and-authorship) defines score status, layers, virtual eligibility, and package status for every base state.
An `inactive` virtual has a known deprecated base and readable converted content. It sorts after active candidates and stays out of the starting order.
Deactivated judgments supply no score or effective direct-reviewer count. They remain inspectable as history and resolve normally after restoration.
Withheld or missing base bytes make the virtual unavailable. A cached converted copy never bypasses a content refusal.
Virtuals have no separate Retire or Restore control. Those actions apply to the controlled base publication.

#### Search and indexing

Lexical search indexes the virtual's converted text and its own top-level glosses.
For example, `buyer` finds `te vecnu` through the base place 3 gloss. The queries `te vecnu` and `tervecnu` find the same virtual target.
This works without a stored definition for either spelling. An empty new-place gloss list stays empty and does not borrow the base glosses.
The same morphology rules resolve spelling aliases and ambiguous bases in local and remote search.
Group matching alternatives under the requested converted spelling. Do not repeat a word card for every base revision or alias.
Search previews identify virtual content and link to its converted page or exact virtual target.
Ordinary match classes and limits apply. Pattern search scans stored headwords and rafsi without enumerating virtual spellings.
Prefix, token, and subsequence matching on canonical converted spellings remain enabled.
Within each class, matching stored headwords precede virtual spellings under the section 4 rule. Pagination preserves all hits.

The single search box places virtual definitions in the same three groups as stored definitions:

- Lojban words includes matches on the canonical converted spelling or an established alias through ordinary headword and component rules.
- Definitions includes matches on the converted text and new place 1 glosses. For example, `buyer` finds `te vecnu` here.
- Similar in meaning includes each indexed virtual through its own converted vector, under the same consent, profile, snapshot, and coverage rules.

A virtual can appear in several groups when it matches each group. Its target and judgments stay the same across groups.
Each group retains its own match order, alternatives, pagination, and limits. Pattern queries keep the stored-headword and rafsi rule above.
Known-word ordering uses complete converted spellings and established aliases only when their candidates pass the selected view's ordering filters.
Inferred cmavo pieces, unresolved bases, and unavailable morphology evidence never establish a known spelling.
Local ordering requires the same snapshot-bound morphology evidence and `search_view` as the package's `search_status` values.
Missing evidence keeps the ordinary Definitions-first notice and never triggers a query upload.

Search packages use the version 3 contract below. They retain the descriptor, exact base body hash, converted fields, and sufficient morphology evidence.
Before it signs a judgment on a virtual, the client computes the virtual from its authenticated base.
A home server's package rows are trusted answers. No synthetic event, body hash, or issuer stands in for a virtual.
Earlier prelaunch packages must be rebuilt for this feature. There is no compatibility fallback that guesses missing places.
A missing package still permits a consented download or manual reading. It never silently uploads a local query.

Semantic indexing embeds each eligible virtual separately through the named profile's exact converted input recipe.
It uses the virtual target, descriptor, exact base body hash, and computed input hash. It never labels the base vector as the virtual's vector because they seem similar.
Exact profile and input-byte equality still permits ordinary vector deduplication with a separate association for each target.
Semantic similarity does not prove a place permutation or replace deterministic spelling recognition and gloss search.
Changing the base event or conversion-rule version creates a new target association. Identical input bytes can still have the same input hash.
Status or selection changes deactivate entries under the same snapshot rules as ordinary definitions.
Index jobs bound work and expose coverage for eligible stored and virtual targets. They never activate invalid permutations or mix snapshots.

#### Editing and accessibility

Typed headwords and `existing.conversion` use the same core resolver. An offer reads “Use te vecnu” for either supported spelling.
It opens the converted word page and preserves the current draft. It creates no publication or automatic judgment.
“Edit base places” starts a native revision of the exact base in its original place order and opens its relevant descriptions and glosses.
For `te vecnu`, the editor focuses base place 3 and says “You are editing vecnu. Its place 3 supplies te vecnu.”
The preview states that publication creates a new virtual target and retains old judgments on the old target.
The normal review, rights notice, saved-draft handling, and Publish action apply.
A different intended meaning uses “Write a different meaning for tervecnu” and an ordinary lujvo draft, or Other for a multiword form.
The editor never copies a pure permutation into a separate stored definition merely to change its gloss or description.

Accessible headings identify the virtual, converted spelling, and base in Latin text under every orthography.
The place table exposes the full mapping, such as “Converted place 1, base place 3”, without hover.
Inline markers announce converted place numbers and link to converted rows. Their numeric tokens establish their identity.
Judgment controls expose the exact virtual target and ordinary pressed, conflicted, pending, and unavailable states.
A newer-base notice links to the newer target without moving keyboard focus or changing a pending judgment.
Conversion selection uses the noninterrupting status region and preserves browser Back.
All mappings, candidate states, source links, review details, and edit actions remain reachable at 360 CSS pixels and under zoom.

### Recent submissions

The footer link `Recent` opens `/recent`.
When a local package is present, an empty search still shows the link `Recent submissions`.
A failed or empty result for a nonempty query does not show that link.
`/recent/more` is unavailable. `/review` stays reserved. `/` stays the search page.

```text
Recent submissions
This list shows new definitions, revisions and rafsi claims in all languages. The newest arrivals appear first.
Seen shows when this server first accepted the record. The list does not use a date from the author. Bulk loads do not appear here.
New submissions can take time to appear.
A word is new if this server had no definition of it before.
Include retired results
New words
Not yet reviewed by others
Refresh
New definition
Revision
Rafsi claim
RAFSI for WORD
Signed by KEY
Seen YYYY-MM-DD HH:mm UTC
Receipt details
Received by SERVER at TIME.
Retired
Status conflict
Status uncertain
Status unavailable
Loading recent submissions…
Loading older submissions…
No submissions match this filter.
There are no submissions yet.
No matching submissions in this part of the list.
Show older submissions
End of the list.
Could not load recent submissions. Try again.
Could not load older submissions. Try again.
Try again
```

A claim row shows the rafsi, then `for`, then the word spelling.
An active row has no status badge.
Lojban spellings and rafsi use `lang="jbo"`.
`Show older submissions` keeps the reading place.
Focus moves to the first new row.
On the last page, focus moves to the first new row of that page.
A failed older page keeps the rows and the place.
A new request replaces the request in flight. The loading message of the replaced request goes away, and its button works again.
If the list is empty with all filters off, the page also asks for the list with `retired=1`.
It says `There are no submissions yet.` only when that list is empty too.

`GET /api/v1/recent` returns the newest qualifying rows for the completed snapshot and the site view.
The page address stores the filters as `retired=1`, `new=1`, and `unreviewed=1`.
Each filter starts off. Readers can combine them.
The request sends only the filters that are on.
It sends `after` only for an older page.
Any other address parameter stays on the page and is not sent.
A filter with a value other than `1` stays off.

`New words` shows an original definition when its record arrived first for the word ID.
Earlier definition records count in every language, even if they came from an import or are now retired.
`Not yet reviewed by others` shows definitions and revisions.
It leaves out a record when the site view has a valid endorsement or opposition from someone other than its author.
The site view joins keys that belong to the same person. A judgment counts even when it adds no weight to the score.
A cleared judgment leaves no review. A revision uses judgments on that revision. Unknown evidence leaves the record in the list.

`after` is the list number. A bad value returns HTTP 400 with code `bad_cursor`.
The response fields are `items` and `next`.
Each item has `event`, `kind`, `spelling`, `language`, `rafsi`, `issuer`, `status`, `admitted_at`, and `server`.
`kind` is `definition`, `revision`, or `rafsi`.
`next` is a list number or null.
One response holds at most 20 items.
The server examines at most 100 log rows for that response.
The response sets `Cache-Control` to `no-store`.
A reader with no key can call this route.
The kind links to `/definition/E`, also for a rafsi claim.
When the item has a language, the word link uses that language.
The rafsi links to `/rafsi/RAFSI`.
The key link does not load a profile.
The page draws a spelling that the server accepted.
A failed older page keeps the rows already shown and retries the same list number.
A malformed page does the same.
The page never shows the raw error. It does not call that failure an empty list.
Each page shows the present status of its rows.
A new row that arrives between pages does not repeat or skip a row, and the page shows no extra message.
Refresh loads the list from the start and does not add a history entry.
The page does not poll. It does not store rows in a search package. It does not invent rows while offline.

## 5. Add a definition

The app offers a guided wizard and an advanced editor over the same local draft.
The wizard exposes ordinary language and previews. The advanced editor exposes structured fields, without requiring raw JSON editing.
Switching modes preserves every field. It never flattens structured values into prose or discards an unsupported annotation.
An optional JSON inspector remains read-only until the user deliberately enters a raw-edit mode.

The editor uses the [definition field defaults](format.md#absent-fields-and-compatibility) when it opens a publication or restores a draft.
An omitted optional field produces its defined empty or unspecified value. The app never fills it from another definition or a parent revision.
The raw inspector and source export preserve the authenticated body, including its original field presence.
Before signing, the writer omits optional fields whose interpreted values equal their defaults unless explicit evidence rules require them.
Receipt retries resend the exact stored record. They never add or remove fields from an already signed body.

A reader can draft before generating an identity. Only publication requires the signing key.
The step bar reads Meaning, Type, Form, Places, Publish.
“Skip to the full editor” opens step 4 with every authoring section open.
One closed “Developer details” disclosure sits at the bottom.
It contains the missing-default explanation, Fixed fields, and the read-only JSON inspector.
That editor also permits manual headword and type entry.
It preselects a recognized form when the type is empty or follows automatic detection.
An explicit type choice stays selected after spelling changes. Skipping a builder never skips publication validation.
Each step saves the draft in this browser and exposes its save state.
“Saved in this browser” means that storage holds exactly the text on the page. An edit during a save is saved next, also if the author takes it back.
A typed gloss is in the draft and in the preview at once. Enter makes its chip and empties the field. Escape or an empty field takes the gloss out again.
Text in “Add a part” of the lujvo builder stays in the draft until the author adds or removes it. Review warns that it is not a part of the word. “Go to Add a part” puts the focus in the field. When the parts of the word are fixed, the field shows only while it holds a text.
Some fields act only when the author leaves them, because each step of the typing would rebuild or renumber rows: a source word or rafsi of a part, and the number of a place. They also act when the author goes to another page.
Until then the draft holds the typed text. If the page goes away without the author, for example in a crash, a place number is applied when the draft opens, and a source word or rafsi when the lujvo builder opens. Until the builder opens, Review names that text.
A question of the browser whether to leave, and a hidden page, only save. They change nothing on the page.
A number field accepts a whole number in its range. Any other text stays in the field and in the draft, also after a reload. The field says what is wrong, Publish is blocked, and Review leads to the field. The preceding value never replaces the text. An empty field counts only where it has a meaning: no limit for the maximum of an operand, no weight for a source row, and 1 for the denominator of a weight.
A place number that another place holds stays typed in the same way until that number is free.

### Step 1: meaning and nearby definitions

The first step asks for a freeform definition and its language. A headword is optional at this point.
“Other language tag” appears only when the language select reads “Other”.
The select keeps focus when the field appears. Hidden custom text never overrides a selected language.
While Other has no custom text, the saved language and its review state stay unchanged.
The optional “Lojban word” field keeps a spelling that the author already chose.
The shared core trims the format's edge white space, composes the spelling to NFC with the format's Unicode tables, and derives the plain spelling for word identity. The host's own Unicode tables take no part.
The core refuses a character that Unicode 16.0.0 does not assign. The form then names the character and blocks signing.
It analyses that plain form locally with `analyzeWord`. Analysis lowercases input, while the draft keeps the entered display spelling.
Acute stress marks are permitted only on cmevla, including name components of a `zei` lujvo.
An acute on a recognized nonname or a misplaced acute blocks signing, including an experimental classification.
An unknown spelling with a valid name mark follows the ordinary experimental classification rules.
An accented spelling requires the `cmevla` classification, or `lujvo` under the format's [bounded `zei` rule](format.md#definition-payload).
The app compares its `wordId` with the local language package. Remote lookup requires explicit consent for that word and language.
An existing word shows “Already exists”, its linked word page, its first 100 definitions with a Show all action when it has more, and “Add a definition”.
Conversion-shaped typed headwords also follow the [place conversion flow](#place-conversions), without an AI request.
The conversion offer reads “Use te vecnu” for either `te vecnu` or an unambiguous `tervecnu` analysis.
The author can inspect the conversion, edit the base places, or write a different meaning through the ordinary lujvo or Other path.
The offer never asserts semantic equivalence from spelling alone. An unavailable analysis preserves the draft and explains its missing evidence.
The author can continue with another definition of that word. Without a usable local package, the page says “No usable local package is available for this language.”
That note stays true beside a server result. A failed server check says that the word could not be checked on this server.
An in-app dialog asks before the server check, and a failed server check offers a retry without another dialog.
A local package only establishes presence or absence in its named language and snapshot.

The author can use `___` for argument placeholders, but ordinary prose also works.
Underscores are an editor convention. The draft retains their spans without assigning final place numbers automatically.
The app preserves this original meaning draft separately from the current editable definition.
Each `;` restarts placeholder numbering at 1. The place count is the highest number used in any part.
Unescaped circled numerals `①` through `㊿` and `{place N}` name explicit place numbers.
Within each part, blanks take the free numbers in order, including when explicit numbers appear after the blanks.
A closed help disclosure explains the escape rule in Meaning.
Only a backslash before a circled numeral is an escape in Meaning. It keeps that numeral literal.
Every other backslash stays as typed, including doubled backslashes and backslashes before brackets, braces, or backticks.
A backslash before `{place N}` stays literal and does not escape that place reference.
The “N placeholders found” message reports places, rather than placeholder occurrences.
Before approval on the Places step, the author sees each part and the places that it uses.

The nearby-definition panel uses its local lexical package by default. It does not inherit remote upload from the ordinary search setting.
If the package is missing, or if a local check runs for five seconds without an answer, the panel offers a server search or continued manual editing. No private draft uploads passively.
An explicit remote lexical request opens an in-app dialog that names the server, the definition language, and up to six query words.
After consent, the panel sends one request for each word, pins the snapshot and view of the first answer, and ranks the combined results.
Edits that keep the same words and language keep the results without new requests. A failed run offers a retry without another dialog.
A “by meaning” choice enables the selected semantic-search profile after consent.
The panel shows exact words, definitions, and languages beside each result.

For stored definitions, the best match offers “Add a definition” and “Revise this one.” Other stored matches offer “Use this word.”
A virtual match offers “Use te vecnu”, with its actual converted spelling, and “Edit base places” under the [virtual editing rules](#editing-and-accessibility).
These actions open the conversion or revise its exact signed base in the original place order. They preserve the current draft.
The panel never offers plain Add or Revise on a virtual or stores a pure permutation as a new definition.

Similarity is a suggestion, not proof that the meaning already exists. The author can choose an existing word or continue with a new word.
Choosing a stored definition offers adding a sense or revising that signed definition. It never silently overwrites it.

The primary button reads “New word” and remains available even when similar entries exist.

A remote semantic query sends draft text outside the browser. Before the first request, disclose the selected server and embedding provider.
The author can use lexical search instead. An unavailable semantic service never blocks the wizard.
The app does not automatically transmit old local drafts after the operator enables a new provider.
Remote draft searches use POST bodies, not draft text embedded in navigable URLs.

### Step 2: word type

Ask which word type the author wants. Explain all eight types: gismu, lujvo, cmavo, fu'ivla, cmevla, compound cmavo, letteral, and other.
Other covers a fixed phrase or another form. The Other card exposes compound cmavo and letteral as separate choices.
“Recommend a type” is an optional AI action. Its result includes a short explanation and does not select the type without acceptance.
The explanation uses the language of the meaning. A meaning in Lojban gets an English explanation.
A second possible type has its own reason after “Also possible: TYPE.” Acceptance applies only the main type.
When the meaning gives too little information, the suggestion asks one question and offers Try again without Use this.
That question keeps the selected card and every formation field.

The server finds related public definitions inside the type job from the original meaning, independently of Step 1 searches.
The lexical fallback uses up to six distinct query words. It removes whole-token place marks and punctuation at token ends and keeps inner apostrophes.
It ranks words by matching query count, then summed search positions, then stable word ID.
Each query scans the dictionary once with the same match tiers and order as ordinary lexical search.

Up to three current definitions of the prepared typed spelling come first.
They follow ordinary editorial layers when available. Within one layer, exact gloss matches count three, gloss prefixes two, and definition-text matches one.
The sum over query words decides relevance. Equal relevance uses full target-ID order across signed and virtual hits.

These exact senses keep separate candidate entries. Later lexical hits omit their spellings and every other duplicate spelling.
The list excludes selected context events, including a virtual whose signed base is in that context. It holds at most 30 candidate entries.

The virtual-entry form described here is target behavior that the current [prompt files](../prompts/README.md#request) do not yet implement.

Stored entries supply their type and definition text without notes.
A virtual entry identifies its computed content, full target ID, descriptor, and exact signed base event and word.
It supplies the converted definition and the base's original definition separately. Its base classification is labeled as provenance, not the virtual's own classification.
A supplied definition above 500 Unicode code points is cut and marked as truncated.

The inference log records the snapshot and full target IDs in list order.
For each virtual hit, it also records the descriptor and signed base event. A stored hit's target is its publication event.
It records lexical retrieval with its query words, semantic retrieval with its profile ID, or none when no search runs.
The service sends its own spelling analysis when a spelling is present and records the morphology version in the log.

The type prompt retains its approved `fuivla` identifier. The service translates between it and the app's `fuhivla` identifier at the type boundary.

The model uses only supplied references. The service maps a virtual reference to its descriptor's signed base event for `existing.event`.
For that hit, `existing.word` is the exact base spelling, and `existing.conversion` is the descriptor's conversion.
The model must never return a virtual ID where the answer contract requires a signed event, including `existing.event`.
The service rejects such an answer. Any `existing.revised_definition` for a virtual hit describes the signed base in its original place order.

For a stored hit, the existing-word block links to the word and offers Add a definition when the current definition fits.
An improved definition appears with Revise this one. This action creates a local revision with the exact publication as its parent.
The editor shows the same notice as ordinary Revise about changes to CC0, imported legacy content, and native origin.
The improved text starts as a separate suggestion. Use this applies it with persistent Undo.
For a conversion, such as `te vecnu`, the block offers Use te vecnu instead of Add a definition.
That action uses `existing.conversion` to resolve the virtual target from the exact `existing.event` and `existing.word`.
It opens the converted page, preserves the current draft, and creates no publication or judgment. The page offers “Edit base places”.
The client makes sure that the resolved base and frame support that conversion. A failed resolution keeps the suggestion and exposes the missing evidence.
It never falls back to Add a definition for a pure reordering.
For a conversion with an improved base definition, offer “Revise vecnu” with the actual base spelling and original place order.
Adding or revising saves the previous draft separately and offers Return to the saved draft.
Add a definition copies every current field and uses the Step 1 spelling-change action. It preserves notes, places, glosses, sources, and evidence for review.
An independent private `saved-index` row holds saved-draft links through every wizard route and reload.
Current drafts hold a display copy only. Publication, replacement, discard, and ordinary revisions preserve the independent index in their transaction.
Without a current draft, Meaning shows the saved links and an explicit Start a new definition action.
Resuming in that state consumes the saved row without creating a blank archive. It requires that no other tab started a current draft.
The first index read migrates earlier `saved:` rows, including orphaned rows with no current draft or backlink.
Export drafts excludes the tagged index metadata and preserves earlier draft export formats.
Returning also saves the draft that it leaves and consumes the restored saved row in one transaction.
Other saved drafts remain linked. A failed or conflicting switch leaves every stored draft unchanged.
No existing-word action publishes content.
Use this for the proposed type remains available so that the author can continue with a new word.
After type acceptance and reload, the existing-word block and its actions remain available beside Undo.
A typed spelling preselects its detected type. The author confirms it with one action or selects another type.
Word form alone cannot distinguish cmavo, compound cmavo, letterals, and experimental classifications.
Unknown analysis shows its diagnostics and permits an experimental type.

With a typed gismu or fu'ivla, type confirmation opens Places.
A typed gismu shows nonblocking identical, final-vowel, and similar-consonant warnings beside confirmation, with links to every known conflicting word.
Publish repeats that conflict review. Missing inventory coverage remains visible.
An optional link opens the gismu builder at `/new/gismu?evidence=1&start=1` for source-language evidence without replacing an equivalent typed spelling.
The `start=1` parameter sets the manual form and selection from the typed headword once and leaves the URL, so a reload keeps a later choice.
Scoring uses the normalized form. The headword and its evidence binding keep the exact typed bytes.
A different normalized candidate requires replacement confirmation.
A typed lujvo opens the component builder. Cmavo, compound cmavo, letterals, cmevla, and other kinds open Form with the spelling filled in.
The author can also enter an existing or custom spelling and continue manually.
Changing the spelling updates detection and marks incompatible retained evidence for review.
It preserves the type the author chose. An unconfirmed automatic type follows the new detection after the usual evidence-loss confirmation.
Cancellation keeps the previous type and evidence, and marks the type for review.
Selecting or confirming a type clears the type-review notice.
Forward step links, the full-editor link, and direct Form or builder entry confirm the selected type too.

A changed or cleared spelling exits the previous typed-lujvo mode.
A replacement lujvo starts a fresh analysis, even when the author restores an earlier spelling before reopening the builder.
Fresh analysis uses the morphology profile from matching signed or restored evidence.
A private ordinary profile choice does not change that typed profile.

That analysis preserves author-linked sources, exact definitions, and claims for compatible rafsi.
Matching compound evidence supplies missing sources before dictionary suggestions do.
The [headword state model](typed-headword-state.md) defines the private fields, events, and invariants.

Changing type preserves the prose and annotations. The app identifies formation fields that no longer apply and asks before removing them.

### Step 3A: lujvo builder

The builder contains ordered component rows, a candidate spelling, the current definition, and the preserved original meaning.
For a typed lujvo, analysis supplies one component sequence.
When a rafsi has several known source assignments, the author chooses its intended source word.
A missing source stays blank. The author must link every source to save compound metadata.
“Continue without compound metadata” preserves the spelling and saves no compound attribution.

Every rafsi locks to its exact typed form, including full forms. Every boundary locks to its exact typed join, including optional hyphens.
The only candidate is the typed spelling. The builder links source words and exact definitions without changing that spelling.
Fixed typed layout requires an exact construction under the selected evidence profile.
If a historical profile cannot construct that spelling, ordinary profile controls remain available.

The fallback shows the current word's analyzed parts. Missing sources permit another analysis after a local package becomes available.
Type, the lujvo builder, and the gismu generator read the saved search packages when they open.
When another tab saves or removes a search package, the step never opens again by itself and instead shows a notice with the button “Use the current packages”.
Repeated unresolved analysis preserves an ordinary profile that the author already chose.

A spelling accepted from the ordinary builder keeps editable component rows when the builder reopens.
An explicit private marker identifies rows that typed analysis created. Rafsi locks and Meaning edits never create that marker.

Saved rows without this origin marker stay editable, including after removal of compound evidence.
They retain the signed morphology version, source boundaries, and matching joins.
On first restoration without compound metadata, saved joins require matching spelling, locked parts, and complete analyzed boundaries.
After restoration, joins and the exact spelling belong to their original rows, rafsi, and morphology profile.
A spelling edit or removal of metadata keeps that association.
A corrected headword can therefore recover its exact candidate, including case, commas, framing periods, and optional joins.

Changing those rows, their order, their rafsi, or their morphology profile returns restored construction to automatic choices.
That release persists through later builder visits and reloads.
It remains released if the author restores an earlier lock or replaces rows with identical rafsi.
If every row is removed from a published revision, the next builder visit starts a complete restoration from matching signed evidence.
That restoration recovers sources, locks, profile, and exact joins together. It clears the former release and ordinary profile choice.
Partial rows do not start that restoration. A spelling mismatch defers it until the signed spelling returns.
The builder asks before an accepted candidate replaces a different entered headword.

Accepted AI component suggestions create ordinary editable rows without inherited typed or restored construction.
A suggested lujvo spelling uses ordinary selection semantics.
Component-only suggestions keep the current headword's typed identity. A later Use still asks before replacing that headword.
Undo restores the prior rows and their construction while the affected fields still match the accepted suggestion.
It preserves later author edits under the same conditional Undo rules.
Gismu acceptance also updates headword state before it binds generation evidence.
Evidence-only gismu acceptance keeps equivalent typed bytes and their typed identity across repeated visits.
Form replacements mark retained evidence and annotations for review. Evidence discarded by that same action cannot add a new spelling review.

The typed path must reproduce every valid analyzed lujvo byte for byte, including extended `'y'` joins and irregular forms.
The gismu and lujvo builders ask before replacing any spelling that the author typed.
Authors can add dictionary words, enter recognized fu'ivla, reorder components, remove rows, or lock a particular rafsi.
Component search includes cmavo and fu'ivla. It never filters the inventory to gismu alone.
Each row shows source definitions and distinguishes listed assignments from automatically available long forms.
A component can name a specific source definition without claiming that every sense of that word contributes the same meaning.

The default chooses the lowest score under CLL's lujvo scoring algorithm for forms that its table covers.
Equal scores use lexical order for stable presentation, with no claim of linguistic superiority.
Show the numerical construction score separately from editorial support for rafsi assignments.
A locked rafsi remains locked when another component changes. The app explains any resulting invalid combination.

Required joining characters come from the selected morphology rules. The builder defaults to automatic joins, without optional hyphens.
The author can choose an optional hyphen at each boundary where the selected profile permits it.
The boundary control offers automatic joins and each permitted explicit choice, including no optional hyphen.
An explicit choice cannot remove a required hyphen or add a join that the selected profile rejects.
The preview separates joining characters from component rafsi and identifies each required or optional hyphen.

An optional hyphen can increase the construction score. The builder accepts that choice and scores the exact selected spelling.
It never substitutes a shorter spelling during selection, draft restoration, or publication.
The lowest-score default remains available through the automatic join controls.

Optional hyphens follow the selected parser rules, such as the [PEG morphology rules](https://mw.lojban.org/papri/BPFK_Section:_PEG_Morphology_Algorithm).
The app never describes an optional variant as output from the original [CLL 4.11 algorithm](https://lojban.github.io/cll/4/11/).
That algorithm adds only required hyphens. A profile that adds optional construction choices needs a new version.
Existing profile versions retain their construction rules.

The draft stores explicit join choices separately from rafsi choices.
Back navigation, reloads, and editor changes preserve each choice while the same adjacent components remain compatible.
A component change or reorder can invalidate a join choice. The app marks that boundary for review and explains the incompatible choice.
It requires a new explicit choice or a return to automatic joins before the builder accepts that candidate.
It never silently removes an invalidated choice or changes the author's prose.

Every gismu row offers its permitted long forms as well as listed short rafsi.
A complete five-letter gismu belongs in a final position under the classic rules. A nonfinal long form uses the appropriate stem.
Fu'ivla rows offer the valid long form even when short assigned rafsi also exist.
The builder also accepts recognized fu'ivla without an existing dictionary entry. Invalid or uncertain analysis remains visible.

A cmavo needs a supported combining form. Its classification alone does not create one.

Arbitrary long fu'ivla forms use an explicitly named extended morphology profile, based on the audited jbotci behavior.
That profile must specify its joins, segmentation rules, and treatment of forms outside the CLL scoring table.
The initial extended scorer uses the CLL formula and rank zero for an otherwise unlisted component shape, as jbotci does.
It labels that extension. It never presents the extra rank rule as text from CLL.
The implementation records pinned morphology and scorer versions in the formation metadata and ships fixtures for each supported extended form.

The builder must analyse its output as one word and recover the intended component sequence under the same profile.

An unresolved or conflicting short rafsi requires an explicit choice. A low construction score does not establish that its assignment is accepted.
Show all known competing assignments, including lower-ranked claims. Never copy jbotci's strongest-standing-only summary as a complete conflict list.
The author can choose another form, keep the intended conflict with acknowledgment, or return to component selection.
A proposed new rafsi assignment is a separate optional signed action.

“Suggest components” and “Suggest a lujvo” are separate optional AI actions.
Suggestions use the current meaning and declared component constraints. Deterministic tools still generate, score, and analyse proposed spellings.
“Draft definition for this form” sends the original meaning, current prose, selected components, source definitions, and chosen spelling after consent.
The returned text appears beside the existing text. The author accepts a replacement or selected edits, with undo.

Changing the lujvo never silently regenerates a human-edited definition or transfers endorsements from another revision.

### Step 3B: gismu generator

The generator shows a language profile with editable source-word and weight rows.
Authors can choose a documented preset or supply their own languages and nonnegative weights. At least one weight must be positive.
A choice of a preset keeps every source row of its languages, alternatives too, and adds a row for each missing language. Only the weights and the names of the languages change.
If a row with work has a language that the preset leaves out, the page refuses the choice and names the language. An unused row of another preset goes away.
A profile name never hides the resolved numerical weights. Zero-weight rows remain visible but contribute nothing.
The default new-run scorer uses CLL letter matching and normalizes positive weights by their sum.

The structured metadata retains the entered weights, the normalization rule, and the exact inputs used for scoring.
Historical profiles preserve their own normalization semantics. The UI never compares differently scaled raw scores without a label.

Each source row separates native spelling from the Lojbanized input used by the letter scorer.

The table shows these columns: Language, Weight, Word, Said, Stem, Stem said, and Letters. Word is the native spelling. Said is the pronunciation of the whole word with its stress. Stem is the part of the word that the letters come from. Stem said is the pronunciation of the stem. Letters is the scoring input.

The pronunciation is there so that speakers of the language can check the word later and propose a better one. Only the letters count toward the score. Stress is shown and is never scored.

The signed formation source keeps Word as `word` and Said as `word_ipa`.
Language and Weight use `language` and `weight`. Accepted Notes enter the signed `notes` field.
Stem and Stem said stay private as `stem` and `ipa` in the draft and AI log. Neither enters the signed body.

If `input` is null, Letters stays empty. For `format: "lojbanized"`, Letters shows the exact `input.text`.

For `format: "ipa"`, Letters shows a preview from the recorded versioned conversion rule when the app supports that rule.
Otherwise, Letters stays empty and the app shows that conversion is unavailable. The app keeps the original IPA algorithm input visible beside Letters.
That input stays distinct from the stem pronunciation `ipa`. The app never guesses or fills `ipa` from it.
The preview preserves the original stored `input` bytes.

The signed `word_ipa` field is optional. An absent or null value means unknown and stays empty when a signed record opens.
The private `stem` and `ipa` fields are optional and survive draft reload and export.
When a signed record opens, Stem and Stem said start empty.
The app never guesses a missing stem or pronunciation from the scoring input.

The scoring input, `word_ipa`, `stem`, and `ipa` stay independent in draft rows.
An author can keep known scoring letters without a stem or either pronunciation.

IPA input requires an explicit, versioned conversion and a preview of the resulting scoring input.
One source word per language is the simple-mode default. Advanced mode can add alternatives under an explicitly selected aggregation rule.
An unfinished row does not acquire an invented source word or weight.

“Suggest source words” is optional AI assistance for the selected profile.
The profile action selects every source row, including every alternative and rows with filled or empty Word fields.
The app makes exactly one request per selected row. The individual row action selects only the row that the author chose.
The model returns the word, its sense, its stem, the pronunciation of the word and of the stem, the scoring letters, and a note.

The `sources` answer check requires `ipa` whenever the model gives non-null `sounds`.
Step 7 in `sources.task.txt` derives scoring letters from the stem IPA.
If the model cannot give `ipa`, `sounds` must be null and the note must explain why.
A null model answer never clears a value that the author entered.

The author accepts each row or a reviewed set. Missing suggestions keep existing rows and values rather than dropping a language.
A language with no single word for the meaning keeps its row and its Word field unchanged, or empty when it had no word.
The assistant's explanatory note appears under the row before acceptance.
Sources remain attributed suggestions until the author accepts them. The model cannot claim dictionary evidence that the app did not retrieve.

The deterministic generator returns candidate spellings, total scores, per-source contributions, potential rafsi, and conflict information.
Authors can select a lower-scoring candidate or enter a form manually. The UI never requires the top-ranked result.
An optional explanation can record pronunciation, ergonomics, a preferred rafsi, or another reason for the selection.
Manual or nonalgorithmic gismu remain possible without fabricated generation metadata.

The conflict view reports every known identical gismu, final-vowel conflict, and CLL similar-consonant conflict, with the source snapshot and rule.
It also reports every known competing assignment for each proposed short rafsi, across all word types.
Missing coverage is labeled unknown. Existing code that returns one collision is insufficient for this interface.
A collision does not reject the word. Before submission, the author explicitly acknowledges each group of unresolved conflicts.

A new collision discovered after a refreshed snapshot invalidates the corresponding acknowledgment.
A possible rafsi is not a reserved or assigned rafsi. The author selects any desired assignment actions separately.

### Step 3C: cmavo and other words

The manual Form screen provides spelling, attributed morphology notes, Back, and “Use <form>.”
For cmavo, ask for selma'o and offer an optional AI suggestion with its explanation.
Direct navigation from type selection to Places preserves manually entered spelling, classification, and notes.
An unknown or proposed selma'o is permitted as an attributed claim. It is not a parser installation request.
The advanced details distinguish grammatical operands from the numbered places of a relation that a construction forms.

Fu'ivla, cmevla, and other word types allow manual spelling and notes, with attributed morphology assistance when available.
A morphology disagreement remains a warning rather than a protocol rejection. The author can proceed with an explicit experimental classification.
The wizard does not pretend that all word types use the gismu or lujvo algorithms.

### Step 4: places, glosses, and supporting fields

The author edits the current definition alongside a place table. All structured fields remain available without AI.
Each place row provides Description, Gloss, Kind of thing, and From.
Kind of thing edits the complete type_hints format, including alternatives, custom tags, abstractors, relation arity, and notes. If the relation arity is “none” or “depends on context”, Count is off.

The example choices anything (referent), event, property, number, and unspecified are shortcuts, not a closed schema.
Anything (referent) writes `referent`, which includes events, numbers, and other referents.
A place with several alternatives shows them together in the field, such as “event or number”.

The tags field of an alternative holds one tag per line, under the label “Tags for alternative N” and the hint “One tag per line. Commas belong to the tag.”
Typing, change, conversion, and redisplay use the same lines, for a place and for the tail.
A comma inside an HTTPS tag stays part of that tag. The signed array keeps its sorting and uniqueness, and each resulting tag shows on its own line.
Selecting Custom stores the `referent` alternative it shows. Clearing that alternative leaves no hint, and a later redisplay never brings a phantom `referent` back.
A type note keeps its hint even when the last alternative is cleared; signing then asks the author to “Add an alternative or remove this note.”

Labels and selma'o use one value per row with Add and Remove, not a comma-separated field.
A join or split never rewrites a value, so the commas, empty strings, and padding of a parent survive. Typed text loses its outer spaces.
A box that the author left empty or made empty signs nothing. An empty value of the parent shows “From the original” and stays until the author edits its row.

An older signed hint can contain retired tags. The reader and draft preserve its alternatives without rewriting them.
Before a new signature, the editor names each retired tag and requires deliberate replacement with a current tag, or removal.
This also applies to saved custom hints.

`entity` means `referent`. `tuple` means `sequence`.
`mass` is an opaque legacy annotation outside the current tag tree and has no current alias.
The problem offers “Replace entity with referent” or “Replace tuple with sequence” as an explicit action.
These actions preserve the hint's abstractor, relation arity, and note. After replacement, identical tags or alternatives appear once.

For `mass`, the author chooses a current tag or removes the annotation. The editor does not choose a replacement.
The reassurance about the original signed body appears only for an unchanged alternative retained from that body's hint.

From edits derivation entries with a source word, optional exact source definition, source place, and explanation.
The frame controls support fixed, variadic, context-dependent, and unspecified structure.
A fixed or variadic frame numbers its places in the order of the rows. After a move or a removal, each reference follows its place.
Only a context-dependent frame takes a typed place number, because only its numbers can have gaps. Its rows follow their numbers and have no move buttons. A change to a fixed or variadic frame numbers the places again.
Defaults and constraints, Notes, Examples, Etymology, and Sources use named disclosures.
The full editor also exposes grammatical operands, classification, labels, and every other publication field.
Fixed license values, derived identifiers, and generated provenance remain read-only.
Showing every field does not permit changing import origin or claiming another author's evidence.
The app offers numbered place insertion, descriptions, glosses, expected values, defaults, constraints, examples, notes, and etymology.

On entry to Places or the full editor, the app fills an untouched, empty definition when Meaning contains text.
It proposes place declarations and asks only for numbering approval before publication.
An explicit zero-place choice keeps its empty frame and approval flag during this fill.

After approval, focus moves from the removed button to the approval paragraph, including when no places are declared.

The app never replaces existing definition text.
It preserves deliberate clears recorded by the current editor.
An older empty draft without that record can refill because the app cannot distinguish a deliberate clear from untouched text.

Repeated references can name the same place. Textual order does not determine final place order.

Each rich field uses an accessible editor over the stored node tree. Places and operands are inline chips. Code, word links, and web links are separate inline nodes.
The toolbar provides places 1 to 3 directly. More places opens a six-column grid with places 4 to 50.
Each grid cell contains a native button. Each button inserts its place and closes the grid.
The grid fits the viewport height and scrolls internally. Focused rows stay visible, including at 360 by 360 CSS pixels.
Tab leaves the grid and closes it. Declared places have an accent outline and the accessible name “Place N, declared”.
Arrow keys move within the grid. Home and End move to its first and last place. Escape closes it and returns focus to More places.
Place controls show bold digits inside drawn circles. Every standalone control retains a 44px target.

Word link, Web link, and Insert code open labeled dialogs.
Editor dialogs use `--surface`, a `--line2` border, a 16px radius, and the soft shadow `0 20px 60px rgba(0,0,0,.18)`.
Their backdrop is `#0008`. Cancel precedes the primary action, which stays on the right.
The Word link control has the accessible name “Word link, link a Lojban word”. New link labels use a single-line input.
Line breaks in a selected new label become spaces, as the dialog explains.
Editing an existing multiline label uses a multiline field and preserves its line breaks as LF after a label edit.
A target-only edit preserves the exact stored label, including an existing multiline label.
A word link retains its word type even when its spelling starts with `https://`.
A link's accessible name includes its label and target. Edit link changes an existing link through a labeled dialog.

The toolbar is one tab stop. Left, Right, Home, and End move between its controls.
The definition toolbar stays visible above its editor.
Other rich-field toolbars follow their editor, so forward Tab reaches them after editor focus reveals them.
They appear while their field group has focus, with their space reserved.
Closing a toolbar dialog returns focus to its visible invoker, or to the editor when the invoker is unavailable.
The operand insertion control stays hidden until an operand exists.
Operand changes refresh every retained editor's insertion controls.
Toolbar keyboard guidance is available to screen readers through its accessible description.
The full `___` and `__N__` hint appears once under the definition, rather than under every rich field.
A toolbar insertion appends when the field never received focus.
A web link, source, license, profile link, or custom type tag needs a [signed HTTPS address](format.md#3-bytes-identifiers-and-signatures).
The form keeps a valid address exactly as typed. Before conversion it trims Unicode `White_Space` at both ends of a typed address, including U+00A0 and U+0085. U+FEFF is not `White_Space` and stays. A pasted trailing U+00A0 disappears; a typed `%C2%A0` stays. The form never composes the URL text.
It converts any other typed address with the [URL parser](https://url.spec.whatwg.org/#concept-basic-url-parser) of the browser, and then replaces each character outside the format's grammar with its UTF-8 percent encoding.
For example, `https://e/a b` becomes `https://e/a%20b`.
The form never removes a user name or password. It refuses an address that holds them, and it refuses an address that no conversion makes valid.
The same path converts tags, sources, profile links, and rich links, including paste, direct submit, and reopened drafts.
Each field shows the converted address, and the preview lists every web address that the record will hold. The signature covers exactly those addresses.
If an address has no valid form, the form names the field and blocks signing. A restored draft goes through the same check.

The editor preserves adjacent saved nodes, empty labels, paragraph boundaries, and every unchanged field.
Typing and line or paragraph insertion across nodes preserve the type and link target of each unselected suffix.
At the start of a code node or link label, chip insertion places the chip before that node. New prose joins nearby text unless an untouched saved boundary separates it.

CR is a carriage return. LF is a line feed. CRLF is their two-character sequence.

When an author edits prose, code, or a link label, CR and CRLF in that text node become LF.
This rule applies to every input and edit command, including composition, undo, and redo.
If an edit combines prose fragments into one stored string, that complete string uses LF.
Text nodes that the author does not edit keep their exact text. Changing only a link target keeps its label unchanged.

Blank paragraphs stay in the live editor for the caret and undo history.
Only edited fields omit whitespace-only paragraphs on save and publication, including leading, interior, and trailing paragraphs.
Untouched fields keep their exact stored values, including whitespace-only paragraphs.
An edited empty field remains `[]`, and an edited empty optional field stays absent from publication.

Loading a saved single blank paragraph keeps its stored value until the first edit.
After an edit, undo uses the edited-field rules and returns the canonical empty value.
Updating place rows with unchanged field values preserves each retained editor's caret and undo history.
A reference rewrite changes the affected field's value and starts a new history at the document end.
Undo in that field cannot restore references that the rewrite removed or renumbered.
Pointer focus and an existing native selection keep their chosen caret position.
For a retained field whose value did not change, an editor repairs its native caret only after its wrapper moves, when no pointer or native selection chooses another position.

If an authoring page, profile editor, rafsi editor, or report editor fails to load, show an accessible error with a heading and Reload.
Keep saved drafts unchanged. A report action permits only one pending editor load.

An explicit mode change starts a new undo history and keeps the caret when the visible document stays equal.
Text needs no markup or escapes.
Typed TeX backslashes, brackets, braces, and backticks stay literal. A backslash before a typed place stays literal beside the place chip.

In structured editing, typed circled numerals `①` through `㊿` insert place references. The Unicode ranges are separate, so conversion uses a lookup table.
Typing `___` inserts the next free place from 1 through 50 in the current semicolon part. Each `;` restarts the count.
Existing explicit places reserve their numbers throughout that part. Typing `__N__` inserts place N, from 1 through 50, on the final underscore.

Backspace immediately after conversion restores the typed characters. Ordinary undo and redo also work.
The rules run after input and after an IME commits text. They do not run inside code or link labels, on paste, or in literal mode.
One committed insertion completes tokens in text order, as incremental typing does. Text after a completed token remains after its chip.
An unrelated insertion does not convert an earlier complete literal token.

Native paragraph insertion follows the same command as Enter, including when the browser reports only its completed input.
Inside code and link labels, that command inserts a line break within the node.
An ambiguous input with several target ranges preserves the complete value and asks the author to select one range and retry.
During composition, the editor keeps the live text node until text entry settles.
A boundary deletion waits for settlement and applies once only when its mapped range retains the exact selected content and container markup.
Text inserted at its boundaries stays outside the deletion. Changed selected content cancels the deletion.
The complete committed text settles before a deferred deletion. Undo of that deletion restores the committed document.
Dirty recovery replays a known composition-start selection with the complete commit and preserves untouched neighbors.
An explicit noncomposing input can settle a missing end event. A timer never ends active composition.
Cancellation, replacement text, or superseding input cancels that deferred deletion. An uncertain operation asks the author to finish text entry and retry.
The retry notice is announced after recovery and its first resuming input. A later successful edit clears the notice.
The persistent polite announcement region receives repeated failures separately. This DOM behavior does not establish physical screen-reader announcements.
Native history intents use editor undo and redo, including input-only browser commands. Restored literal tokens stay literal.
A matching paired completion cannot apply history twice. An unchanged nonauthoritative completion, including a synthetic orphan, cannot consume a newer edit.
A real native redo command can use model redo even when its browser DOM remains unchanged.
Browser native history availability can change after DOM recovery. Keyboard editor undo and redo use the retained model history.
Replacement input needs one mapped range and non-null text. Ambiguous mapped intents and dirty input-only replacement preserve the authoritative value and request a retry.
An unchanged orphan replacement completion leaves the value unchanged without another retry notice.
These protocol rules do not establish which sequences physical keyboards or IMEs emit.

Paste reads only plain text. Clipboard content without usable plain text leaves the selection unchanged.
Paste inside code or a link label stays within that node, including line breaks and circled numerals.
HTML and editor markup stay inert text.
Outside code and link labels, whitespace-only blank lines separate pasted paragraphs. Runs of blank lines make one paragraph break.

When pasted text contains circled numbers, the editor offers literal text or explicit circled-number conversion. It never converts pasted underscores into places.
Literal mode turns place references into circled characters after confirmation. It keeps links, code, and operands as separate nodes.

Returning to structured mode restores exact untouched values. Edited literal text reads circled characters as places again.
It also reads `{place N}` for indices 1 through 65,535. Out-of-range notation remains literal text.
In literal mode, removing or moving a place updates unchanged fields to keep their saved references aligned.
The separate original Meaning field keeps its narrow backslash escape for circled numerals and its numbering proposal.

AI frame generation supports at most 16 consecutive places. The guard uses current place nodes, or the effective Meaning numbering when none exists.
Meaning numbering includes blanks and explicit numbers. Numbers above 16 or with gaps require manual declarations first.
A context-dependent frame can declare only the explicit numbers. Missing numbers gain no invented descriptions.

Existing declared frames use the separate gloss and type tasks, without the 16-place generation limit.
Removing a declared place requires removal, replacement, or literalization of every reference to it.

A null frame means unspecified structure. The wizard never substitutes a guessed zero-place frame.

The Places step and the full editor show a place-count note for every word type with more than three declared places.
Count the declared numbered places. A repeating tail counts as one place.
Null frames and operand places of constructed predicates do not count.
The note never blocks Next or Publish and asks for no acknowledgment.
The author can hide it for the current draft. This choice and the note leave no trace in signed records.

For four or five places, the heading is “Does every place belong?” and the text is:

> A place stays in the meaning even when nobody says it. Only zi'o removes it. That is why a container with no lid is not a botpi, whose x4 is the lid. Keep the places that the idea cannot do without, and add other details when needed with a tag such as sepi'o ("using tool").

For six or more places, substitute the count for N in “Are all N places needed?” and use this text:

> Few good definitions have more than five places, because a word with that many is hard to use. A place stays in the meaning even when nobody says it, and only zi'o removes it. Keep the places that the idea cannot do without, and add other details when needed with a tag such as sepi'o ("using tool").

“More about places” explains that an omitted place is zo'e, the value that the speaker means.
It cites CLL 7.7 and explains that zbasu still has a maker. zi'o makes a different relation, also under CLL 7.7.
A modal adds a place to any bridi without changing the numbered ones, under CLL 9.5.
Examples include BAI tags sepi'o, ma'e, and bau, and fi'o with any selbri.
The help gives bamri as a good four-place example: x1 buys x2 from x3 for price x4.

“Suggest places and glosses” is an optional AI action based on the current meaning, word form, component evidence, and existing draft annotations.
The AI keeps every explicit participant with its number and order. It proposes additional places only when every use implies them.
If an explicit participant fails that test, the AI keeps it and flags the doubt in `reason`.
It puts modal tag offers and reasons for each place after the third in `reason`, outside place descriptions and definition text.
When the request supplies no tag name, the AI describes the detail and says that a modal tag can add it.
It names only Lojban words and tags that the request supplies.
The result proposes typed fields and identifies unresolved mappings. The author reviews the rendered text and table before accepting changes.
The definition of the whole word decides the meaning and the types. Component definitions only identify which role a place plays. Any word form that follows the selected morphology rules is accepted, including lower-scoring rafsi and optional hyphens.
A type suggestion gives one to three alternatives for a place, each with a short reason. A line under the row lists each alternative and its reason. `unclear` means that the definition does not describe the place. An empty hint then reads “unspecified”. An existing hint stays unchanged.

For the AI type list, keep a broader entry with its own reason and drop a narrower entry beside it.
For example, keep `referent` over `event`. This rule does not merge signed alternatives or discard their abstractors or relation arity.
AI suggestions never create retired tags.

A mapping suggestion lists, for each place, the component places that it corresponds to. Each has a kind and a one-sentence reason.
The `reason` must start with `direct: `, `merged: `, `distributed: `, or `functional: `, followed by its explanation.
The `none` and `unclear` sentinels instead require `none: ` and `unclear: `.

The answer check requires this prefix to match the entry. There is no separate `kind` field.
The From field reads the prefix and shows the kind, such as “klama 2 · direct”.
The line under the row offers Add for a component place that the row does not name yet.

AI suggestions never manufacture historical source attribution, exact quotations, accepted rafsi, or endorsements.
Accepted suggestions remain ordinary author-controlled draft data. The app does not assign them automatic trust weight.

Accepting a suggestion writes these fields only after the author reviews their values:

| Answer value                   | Draft field or panel behavior                                                                                                                    |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Source `word`, `word_ipa`      | The matching signed source fields in the draft. A null answer never clears an existing value. Unknown pronunciation stays omitted.               |
| Source `stem`, `ipa`           | Private source fields in the draft and AI log. Neither enters a signed formation source. A null answer never clears an existing value.           |
| Source `sounds`                | `input: {format: "lojbanized", text: sounds}`. A null answer preserves an existing input and leaves an unknown input null.                       |
| Source `sense` and `note`      | On row acceptance, replace the earlier accepted AI paragraph group with new nonempty `Sense: ` and `Note: ` paragraphs. Preserve authored notes. |
| Hint `type` and `reason`       | One alternative per current type, with null abstractor and relation arity. Hint `note` keeps one `type: reason` paragraph per alternative.       |
| Hint `unclear`                 | Panel only. Accepting it preserves an existing hint and leaves an empty hint unspecified.                                                        |
| Mapping component and `reason` | Add its word, exact supplied definition, and place to `derivation`. Keep the full kind prefix in `explanation`.                                  |
| Mapping `none` or `unclear`    | Panel only. Do not clear existing derivations.                                                                                                   |

The publication preview shows accepted source notes as the author's contribution, not as retrieved source evidence.
For a null `word`, show the note under the row before acceptance. It enters `notes` only when the author accepts that row.

Null source answers also preserve authored notes. Acceptance applies only `word`, `word_ipa`, `stem`, `ipa`, `input`, and the AI group in `notes`.
It never changes the row's language, weight, or provenance. Null answers preserve existing values, including scoring input, without weakening the model's answer checks.

The source preview shows before and after values for every proposed field, including fresh values and the new AI note group.
It also shows each value that acceptance retains.
If an accepted non-null suggested word changes Word or fills an empty Word field, retained nonempty evidence needs review.
The app marks every nonempty old value that remains, even when the proposal repeats it.

These marks name Letters, Said, Stem, and Stem said. Letters review includes a retained scoring input even when its conversion is unavailable.
Each retained Notes paragraph also needs review, including word-specific authored notes.
Each marked field or paragraph shows its earlier word and value beside explicit Keep and Clear actions.

Acceptance retains these values until the author chooses an action. Clear removes only that field or paragraph, and Keep records approval for the new word.
Marked Letters, Said, Stem, and Stem said remain read-only until Keep or Clear. Keep preserves the marked value, and Clear permits new input.
Generation waits until every row has usable, unmarked Letters. Clearing Letters keeps generation waiting until the author fills them.
Unresolved marks block signing only while their formation exists. A type change that removes the formation also removes its marks.
Explicit evidence removal keeps the row marks. Retained Letters still block generation.
Any unresolved mark blocks signing when a new formation exists.

Review marks and choices stay private in the draft. They survive reload and mode changes, and undo restores them with the values.
A partial undo preserves later review choices and restores required marks with the retained values that it restores.
Keep never overwrites a different paragraph or a changed field when its mark no longer matches.
A later accepted suggested word that changes Word starts a new review for every retained nonempty value.
A later proposal that replaces a marked value removes its old mark. Repeating that value preserves its mark.

The draft privately tracks which paragraphs form the last accepted AI note group for each source row.
The app initializes new source rows with a known empty AI note group.
Rows copied from signed records start with a known empty AI group because their signed notes are authored text.
This group information survives reload and mode changes, and undo restores it with the notes.

New AI paragraphs replace that group, rather than append to it. Replacement starts at the earlier group's first position and preserves the order of authored paragraphs.
Without an earlier group, the new group follows the authored notes. An empty new group removes only the earlier AI group.
An author edit to an AI paragraph removes that paragraph from the group, so later suggestions preserve it as authored text.
An unrelated edit preserves ownership of identical AI paragraphs when their copy count stays unchanged.
Adding or removing identical copies makes their ownership ambiguous, so the app treats those paragraphs as authored text.

Group information and review marks stay in the draft. Row comparisons use current values after a weight preset change.

The From field reads a recognized kind prefix from the derivation explanation after reload.
A human explanation without such a prefix shows no kind label. The app never infers a kind from its prose.

### Step 5: review and publication

Show the complete spelling, definition, place table, formation evidence, sources, license, selected identity, and any conflict acknowledgments.
Signing requires valid structured references and schema fields. Linguistic disagreement alone does not make the record structurally invalid.
The author can correct a typed reference or convert it to literal text after a preview.
New native definitions use fixed `license.expression: "CC0-1.0"` and the official CC0 URL.
Their interpreted `license.attribution` is an empty string, so new bodies omit that field. The signed header issuer identifies the contributor.
These license fields remain read-only. Imported author attribution stays in its separate source evidence and parent references.
New submissions of own text (definitions, revisions, rafsi rationales, profiles, and report explanations) use CC0 1.0.
Judgments, trust choices, and account links carry no text of their own and show no CC0 notice.
Before signing any form that publishes own text, the shared notice reads: “By publishing, you release your own text under CC0 1.0.”
Link “CC0 1.0” to https://creativecommons.org/publicdomain/zero/1.0/. Publishing expresses agreement, without a separate checkbox.
Imported text retains its source rights statement and provenance. This notice does not claim that legacy authors selected CC0.

The preview uses the word page layout and names the selected signing identity and delivery recipients.
It says “Signed with your key, with your endorsement.” There is no endorsement checkbox.
An untested backup warning appears above Publish until the local backup test passes.
It links “Test your key backup” to Your key and says that the author can publish now and test the backup later.

Known conflicts describe only the checks that ran. The page says that no competing rafsi claim is known only if a local package with claim data shows no conflict.
Root conflicts count as new since a recorded run only if the draft holds an algorithmic run with candidates for the current spelling.
A manual choice, an unknown method, or evidence for another spelling shows the same conflicts without such a comparison. Every known root conflict still needs an acknowledgment.

Publish signs the definition and a separate author judgment with `value: "bless"`.
Each selected rafsi creates a separate claim and a separate blessing of its word and rafsi pair.
The order is the definition, its endorsement, then each claim and its paired endorsement. Generated IDs keep their `dependsOn` links.
The claims are prepared with the actual word, its prepared spelling, and the converted rationale. A bad headword blocks the whole group.
A second claim with the same prepared pair blocks at its field: “You already used {rafsi} in claim {n}. Change or remove this claim.” Both reasons stay editable. There is no silent deduplication.
The page builds one immutable group per reviewed revision and derives the conflict checks, the record count, the disclosures, and the address list from those items.
A signed formation acknowledgment is applied before the preview shows the resulting group. A change makes a new preview; the press never rebuilds the group after unlock.
The same [approval check](#step-5-review-and-publication) enables the button, accepts the submit, and allows the signature. A package change during review needs a new preview.
After Publish, the signer reads the history of the key. If the author takes back an approval or leaves the page in that time, nothing is signed and nothing is sent. This holds also if the author gives the approval again. The page says “The preview changed. Review it again before publishing.” or “You left the page. Nothing was signed.” From the last check until the records are saved in this browser, the page is off. After that, the delivery continues also if the author leaves.
The preview shows a “Rafsi claims” section with each spelling, its word, the rich reason or “No reason given”, and “You also endorse this pair.”
A claim shows the word as the claim signs it, without stress marks. A revision shows one line with the ID of its parent and its license.
The address list includes the identifier addresses of the formation and compound evidence.
It keeps the definition endorsement, the parent link, the CC0 notice, and the delivery summary. Private fields stay out.
Every detail is available in the preview before Publish, without a server read: “Places in detail” opens for every frame, even one without other details, and shows the frame role, arity, and tail, each place gloss with its language and sense, hint alternatives and notes, defaults with conditions and explanations, constraints, and derivation words, places, exact definitions, and explanations, with rich rendering and the right place references.
“Sources” shows label, address, event ID, and locator even in the preview, sharing the list without the full card's record tools.
“Etymology” includes component definition IDs, compound notes, formation words, pronunciations, inputs, weights, notes, the complete algorithm and weights sources, candidates, conflicts with their snapshots, and “Why this form”. Examples, translations, notes, glosses, operands, and labels stay visible.
The app persists the whole intended group, complete immutable envelopes, bodies, IDs, and recipient choices before any dispatch.
It then sends those records in dependency order. Every record and peer has an independent receipt.
This group does not form an atomic network transaction. Retry reuses the stored records, never replacement signatures.

The signing action holds this group's automatic delivery until its initial turns end. Then it reports on every record of the group from the rows that it read or saved.
Before the report, it reads each unfinished record again, because another tab can have saved a receipt. It does not repeat a read or a save of the last turn.
If a saved receipt confirms the definition envelope and its required body, navigate to the word page.
Report unfinished outcomes separately.
Accepted records with pending dependencies or index lag never appear as fully interpreted, published results.
Index lag alone never triggers redelivery.
On delivery failure, show a clearly labeled local pending preview and the “Not delivered” marker.
The retained group remains available for retry or export. Section 10 defines delivery handling.

Optional Lensisku publication is another explicit action with its own result. It cannot roll back an accepted jvc publication.

### Draft state and invalidation

The draft preserves original meaning, current prose, word type, builder inputs, chosen form, structured fields, source references, and accepted suggestions.
It also preserves field edit history and conflict acknowledgments. Unsigned private draft state never enters ordinary peer synchronization.
Changing a component or weight invalidates dependent candidate scores and cached suggestions, while retaining human prose and place annotations.
For gismu sources, language, algorithm input, and weight determine the scores. Notes, native words, and pronunciation fields do not change those scores.
Source edits update the copy used for publication. An empty alternative row does not change the formation.
A source reopened from signed evidence remains present even when its algorithm input is null.
Validation preserves the draft. Opening a draft synchronizes its descriptive source edits.
Source synchronization preserves the formation's headword binding, including after AI source acceptance or conditional Undo.
If scoring inputs change, publication waits for a new form selection or removal of the old evidence.
Using manual Form with changed scoring inputs replaces the stale scores with manual evidence bound to the current headword.
Unrelated definition and place suggestions remain usable. Acceptance refuses any new blocking frame or reference problem.
The form action stays disabled while the generator recalculates. A chosen score must describe the exact current scoring inputs.
Changing the chosen form invalidates morphology and conflict review. It marks formation-dependent annotations for review rather than deleting them.

A language change marks translations and language-specific glosses for review. It never relabels their text silently.
When a draft opens, a gloss with no language takes the definition language, or English if that language is blank.
Back navigation, mode changes, reloads, and failed provider calls preserve the draft. The author can export it at any step.

“Add a definition”, “Add a translation”, “Add it”, and “Revise” ask the editor for one word, meaning, or parent. The form then shows exactly that request.
Without a current draft, the requested draft opens directly. “Add a word” continues the current draft.
The link also continues a current draft that already is the requested one:

- “Revise” needs the same exact parent ID.
- A word needs a draft without a parent, with the same language and the same spelling. The shared core prepares both spellings before the comparison.
- A meaning needs a draft without a parent or a spelling, with exactly the same meaning and language.

“Add a translation” always asks for a separate definition, because the link does not know the target language.
A draft that a link or “Add a word” created, and that its author never changed, gives way without a question and leaves no saved row.
The first edit ends this for good, also an edit that the author takes back. Moving between steps and automatic detection are not edits.
The app proves this with a private mark that names the exact revision that the app itself wrote. An automatic save renews the mark only if the draft had no other change since that revision.
Any other save makes the mark invalid, also a save that copies every field. A draft without a valid mark, such as a restored draft, always counts as the author's work.
For every other current draft, the page says “A draft is already saved” and offers “Continue my draft for …” or “Keep my draft and start …”.
Each answer names its word, meaning, or language. For a revision, the page also links to the original definition.
Continuing, or leaving with Back, writes nothing.
Starting prepares the complete new draft first, with the parent body for a revision. One transaction then saves the current draft, the index, and the new draft.
Both answers name the revision that the page showed. A newer edit or a removal in another tab stops them, and the page offers “Check the draft”.
After the start, the address no longer contains the request, so a reload cannot repeat it. The new draft shows “Return to the saved draft”.

A saved-draft link opens exactly the draft that it names. If another tab already opened that draft, the page says that it is no longer available at this link.
The page then shows the present list and “Open the current draft”. It never opens another draft instead.
A failed read or write never looks like an absent draft. The page says which draft could not be opened and offers “Try again”.
The address and all stored drafts stay as they were. If a current draft can be read, the page also offers to open it.

If a save finds a newer draft from another tab, the editor keeps its own copy on the page and offers “Keep both copies”.
That choice makes this copy current and moves the other version to the saved drafts in one transaction. Another newer edit stops it and asks again.
If the other tab published or discarded the draft, “keep this copy” saves this copy as the current draft.
The end of a publication or a discard stops only the saves of the page that started it. A page that the author opened in the meantime keeps its text and its saves.
Discard waits for a running save of its page. From the confirmation until Discard ends, the fields of the page take no text. If Discard fails, they take text again and keep their content. If another tab changed the draft, a page without unsaved edits shows the newer draft. A page with unsaved edits stays, and offers “Keep both copies”.
The controls that open a draft follow the rule for double presses in the [shared components](ui-design.md#shared-components).

## 6. Revisions, retirement, and rafsi

“Revise” copies a publication into a new local draft with its exact parent ID. It follows the [rules for an existing draft](#draft-state-and-invalidation).
A reviewed revision uses native origin and omits legacy. An imported parent keeps its original legacy evidence unchanged.
The draft preserves attribution through source references to that imported publication and its source. It does not claim to be the original extraction.

A revision keeps every interpreted field of the parent exactly, after the core applies its defaults. Typed-input cleanup never runs over a signed parent value. For example, an empty sense, source position, or constraint stays distinct from an absent one.
The license is the exception. A new record always carries the standard CC0 notice, and the list of changes names a license expression, address, or attribution that differs.
An inherited row whose main field is empty, such as an example with notes but no text, a source with an address but no label, or an empty gloss, carries a private flag. The flag survives save, reopen, and moves; the editor never matches rows by position.
Such a row shows “From the original” and stays intact until the author edits or removes it. The marker never enters a signed body.
A direct edit of the row clears the exception. An edited incomplete row then blocks signing with “Complete {row} or remove it.” until it is complete or removed. An older draft with content but no main value needs the same check. A new blank row that the author never used stays ignored.
A new row where the author changed only a choice or a number, such as the language of an example or the minimum of an operand, needs the same check.
The message names the row by its number on the page. “Go to …” opens the section of that row in the editor and puts the focus in its field, from Review also.
The list of open problems in the editor follows each edit and each “Remove”.
A one-line value of the original that holds a line break gets a field with several lines, so an edit keeps the break.
Outside editable fields, an empty value reads “(empty)” and whitespace alone reads “(spaces)”.
A failed parent read never switches the draft.

Anyone can propose a revision. The resulting card identifies its signer and whether accepted continuity connects that signer to the original author.
The UI never says that a proposal replaced its parent merely because it has a later timestamp.
It shows branching revisions and lets readers compare text, places, defaults, sources, and other changed fields.
Comparison fields show changes in batches of 50. Each requested batch moves keyboard focus to its first new row, including the final batch.

Publishing a revision creates its own author endorsement. It inherits no judgments from its parent.
If its body is unavailable, the parent still shows that a proposed revision exists.
An unavailable child never makes its parent the silently declared latest revision. The first release offers “Watch for revisions” as a local notification preference only.
For imports, the view's current choice reads “selected source revision.” Other versions read “other imported revisions of this source record.”
Parent links never establish which imported state is current after a source reversion.

It does not offer automatic blessing of future edits. That feature needs a later protocol extension.
An author can separately deprecate an old native definition. The preview explains that this makes its stored judgments inactive while deprecated.
Restoration reactivates those judgments. It does not notify readers that everyone endorsed the content again.

The full card on the word page and on the permanent definition page shows the status of a native definition. Every reader sees the state from the word answer.
A conflict, a key handover in dispute, missing key history and a missing status each have their own sentence. A conflict and an uncertain state list their status records as links.
“Retire” and “Restore” stand beside “Revise”. They need a readable body, native authority, and a selected key that acts for the controller at the snapshot and view of the page. That key has no retirement, compromise, suspension or successor.
The authenticated own history must be complete. It must reach the publication through the accepted handovers of the key. The key that signed the publication stays visible.
A card asks the home server about the selected key only if the card can belong to that key. Reading and ranking never wait for that answer.
If the key could control the definition but a read failed, the card says so and offers “Refresh status”. Another reader sees no actions and no error.

The latest own status records of the definition must match the public ones before the card offers the opposite status.
When they conflict, the card offers both choices. One new record follows every branch that the author saw. Equal values on two branches are one choice.
The confirmation names the definition by its word and language and shows its sentence. A long sentence shows its first 80 and last 40 characters, with the full text one press away under “Full definition”. The exact record and signing key stay under “Details”. It says the signed record is permanent. Retire says that readers still see the definition below the others, marked Retired, that search hides it unless readers include retired results, and that its votes stop counting. Restore says that its votes can count again. For a conflict it also shows each status record and its choice.
When retiring the last active definition of a word with eligible rafsi pairs, the confirmation says that the word's rafsi become inactive. With incomplete evidence it says they may become inactive. Another active definition, no eligible pair, or every pair already inactive omits this sentence.
The signer compares the status, the controller, the handover path, the own records and the rafsi evidence again with the history that supplies the parents. When that history has another snapshot, the signer reads the word and the key again at that snapshot.
If one of them changed, the app signs nothing, says so and asks for a new choice.

Retire and restore controls appear for controlled native definitions and imported definitions authorized through a source-account link.
Imported controls require the selected view to enable account_authority and require numeric source-author evidence. A username match never enables them.
The preview identifies the exact publication, source account, controller period, and witnesses. The app signs import.status with that period's claim ID.

Retirement affects that publication, except that retiring the last active definition also makes the word's eligible rafsi inactive until a definition is restored. Later source revisions start with their own status, while source reversions reuse existing publication status.
Batch retirement lists every affected publication and signs separate actions. Partial delivery remains visible.
The status page distinguishes the publication's state from disputes or missing evidence about its controller.

A controller dispute disables new author commands. Equal complete status results from the candidate periods remain visible with the dispute.
A new status action follows every known own branch for its target. The client never attempts cross-period replacement of stale former-key records.
A successor's claim fixes the adopted history. Later records outside that boundary cannot reopen its status.

Imported bytes, attribution, and importer signatures remain unchanged. Restoration reactivates existing judgments.
Publishing a native revision adds its author endorsement but inherits no other endorsements.

For other authors, offer “Oppose” and “Propose a revision.” Neither action pretends to change another author's status.
A word with only known deprecated definitions reads “No active definitions in this view.”
The pages say “retired” for the record value `deprecated`. The word page never claims that every server considers the word retired.

Rafsi claims appear in a separate section on the word page. Each claim loads on its own. A claim whose text fails stays in the pair with “Retry reading”.
“Assign a rafsi” asks for the spelling, rationale, and optional source references.
It shows current claims for that spelling across words and the shared CC0 1.0 notice before signing.
A conflict is permitted and prominently labeled.
Publishing a rafsi claim also signs a separate author blessing of the pair. Both records persist before dispatch.
An inactive pair shows whether its claims or its word definitions caused inactivity, with links to the relevant status events.
Each pair card groups its claim publications and offers Endorse, Oppose, and Clear my judgment.

The preview states that one judgment applies to the pair across all its publishers. Duplicate claims never multiply that reviewer's influence. The app does not treat a rafsi as reserved by the first server to receive it.
A generation tool uses only a uniquely preferred assignment under the selected view, or asks the user to choose explicitly.

## 7. Endorsements and trust

The visible judgment actions are “Endorse,” “Oppose,” and “Clear my judgment.”
Their help text maps them to bless, curse, and clear. Definition judgments apply to the exact publication or virtual target shown. A virtual judgment includes its base descriptor. Rafsi judgments apply to the exact word and rafsi pair.
A reason is optional. The UI does not demand prose for every curator action.
A changed judgment follows the contributor's known event frontier and replaces their earlier causally ordered judgment.

A card shows one net score between Endorse and Oppose arrows.
The title and accessible name expose support, opposition, and direct reviewer count.
A keyboard- and tap-accessible disclosure exposes the same breakdown without hover.
The word page also provides an “N reviewers” disclosure with identities, their routes, and influence units.
The interface uses “score,” not “votes.” Display rounding changes presentation only, never ranking or the calculation profile.
An exact nonzero score never rounds to zero. Use sufficient precision, scientific notation, or a signed small-value indicator with exact details.
“No judgments yet” requires a known zero direct-reviewer count. A zero net score or unknown evidence does not establish that state.
Exact details retain the underlying values. A bounded score shows an honest range or “Order unresolved.”
An unavailable score reads “Unavailable,” never an invented zero.

Selecting the arrow that shows your current judgment requests a clear. Selecting the other arrow requests the judgment that it names.
Own judgment and public trust history follow an accepted handover. A retired key contributes only the events that precede its transfer.
The home server supplies the continuity decision for the same snapshot. The browser verifies the signed transfer, acceptance and ancestors that it reads.
Offline, the browser can use saved continuity evidence and saved records. An incomplete signing history cannot authorize a judgment.
Only records from the current signing key can be parents in the new record header.
A public trust rule keeps the subject key that the reader signed. The Trust page shows that key, and Undo signs a clear for that key.
If the home server reports one actor for two keys, rules for those keys in the same scope are one rule. The browser asks once for each trusted key, on the Trust page. It saves the answer and uses it without a connection. Without an answer it treats the keys as two people.
An identity page shows the reader's public choices about that person under each of the person's keys.
If the rule changed after the page drew it, Undo signs nothing. The same holds for a scope with a rule for a key that the page did not show.
Missing information about one person never blocks an action about another person, another scope, or a judgment.
The controls expose accessible names and `aria-pressed` for an unambiguous known judgment.
A known clear or absent judgment leaves both arrows unpressed. Unknown evidence is not a known absence.
Conflicted judgments show conflict without arbitrarily pressing either arrow.
A pending local action remains distinct from known accepted state.
With an unlocked key, an arrow takes one action from the result row.
The first action creates or unlocks a key, then resumes the exact revision or pair that the user selected.
The client never substitutes a newer revision while that flow runs.
“One reviewer, 20 influence units” is valid. “20 people agree” is not an acceptable substitution.
Numbers are not percentages, probabilities, or proof that a definition is correct.
Every card also shows the current user's own judgment separately. A personal “My judgments first” toggle applies an explicit local presentation preference.

The details panel shows the view, major sources of influence, and whether the calculation is exact or bounded.
It names the calculation profile from the result metadata and states that profile's route rule.
Under `simple-routes-shun-v1`, an unfinished result says that its upper endpoint can include routes that effective shuns forbid. No upper endpoint is called received support.
The incoming trust in the reviewer list comes from the trust rules that the calculation uses. In the personal view, these include the reader's private rules, and the browser makes the list. The list does not show which routes delivered weight. A list that is cut says how many identities it shows, and the text is the same in both views.
A reviewer with weight 0 counts as a reviewer. A profile the client does not know leaves scores unavailable, with the profile named. Nothing substitutes another calculation or a cached site score.
A bounded result exposes its interval and unresolved comparisons.
If a layer contains more than five candidates, show its size and a shared banner. Do not number them as ranked winners. The ordinary card can use “Order unresolved” without presenting mathematical notation first.

An identity page shows its name claim, fingerprint, known successor state, and its dictionary actions.
After a reload, local current and retired keys can restore pending profile receipts.
Restoration, equivalent-envelope reads, and polling share a 15-second limit and stop on navigation.
The key page shows its short identity, fingerprint, and all local controls before this background work finishes.
The public page waits before it opens the profile editor.
Show Checking only when local profile candidates exist, then distinguish a pending view from an unconfirmable receipt.
HTTP 408 and 429 receipt responses remain transient, like network and server failures.
A definitive mismatch, refusal, other 4xx response, corrupt record, or marker-write failure does not block the normal profile read.
Keep the admission row unchanged and retain separate completion or unconfirmable evidence where storage permits.
Show the unconfirmable notice only when this browser first records that outcome for the binding in the current session.
When completion or unconfirmable evidence is stored, later visits and reloads do not repeat the notice.
If that evidence cannot be stored, a later page load can read the receipt again and show the notice again.
This notice offers no Refresh action.
A local marker failure alone does not raise an unconfirmable notice. Keep completion evidence truthful when a write needs a retry.
Skip an unreadable marker for this session without writing evidence.
Pending and failure notices carry the status role. Refresh after a read failure reads the profile again without another signature.
After Refresh, focus the connected heading on success or the error notice on failure.

“Edit public profile” opens name, biography, and HTTPS link fields for the current identity.
Its preview states that this is a public signed claim with retained history and shows the shared CC0 1.0 notice before signing.
An edit of the name, the biography, or a link clears the profile preview. The editor says “Changed. Preview again.” The same rule applies to a rafsi spelling during claim lookup. A signature uses the preview that is still on the page. After the last history check, and before the first signature, the signer runs one more check. When the preview changed, the page says “Review the changes before signing.” and signs nothing.
The first-signature notice of a profile, a rafsi claim or a report says what is signed. For a claim it names the rafsi, the word, and the endorsement of that pair.
A rafsi claim and a report need a key before their form opens. Without a key the page says “You need a key to sign a rafsi claim.” or “You need a key to sign a report.” and links to “Your key”. A locked key is enough to open the form. The page asks for the passphrase only at the signature.
Another tab can create, import or hand over the key of this browser. The app reads the selected key again before it says that a key is missing, when “Your key” opens, and at a press that signs. If the selected key did not change, an unlocked key stays unlocked. An approval belongs to the key that it was given for, and no other key signs it. If another tab handed the key over, a press of any control that signs signs nothing and says so, with both keys. The typed text and the draft stay. A preview of a profile, a claim or a report goes away, and the person previews it again with the new key. The publish page opens again with the new key, and its conflict boxes are not checked. The same rule applies when the handover happens during the unlock prompt.
If the person cancels the unlock prompt or chooses “Not now”, the page says “Nothing was signed.” The text and its preview stay on the page after that, and also after a wrong passphrase or a failed save. The page gives the reason of a failed save, and the person can press the signing button again. After the save in this browser, a failed delivery repeats only the saved record.
After the save of a profile or a claim, its form does not sign the same text again, also while the delivery is slow or after it fails. A press on the preview says “This is signed and saved here. Change it to sign again.” The page still shows the result of the delivery. An edit makes a new preview and a new signature possible.
The full fingerprint appears on the local and public identity pages.
Elsewhere, each identity name links to its public page, and the link title contains its fingerprint.
Authority previews provide that fingerprint link so that a display name alone never establishes authority.
Wrap names in `<bdi>`. Display-name equality never merges identities.
An imported author without a proven key binding links to source-account evidence rather than an invented signing identity or fingerprint.
The importer signer remains separately inspectable.

Recent contributions can help discovery. They do not become an automatic reputation score.
The app offers no global popularity leaderboard.

“Trust reviews from this identity” opens a short choice between a private preference and a public heed.
The explanation states that this also follows the people that identity trusts, within matching scopes.
The default scope is all dictionary judgments. Advanced controls narrow it by definition language, word, or definition versus rafsi claims.
Before publishing, the user sees the subject identity link with its fingerprint and the selected scope.
A public decision states that its history is public even after a later clear.

“Ignore influence from this identity” creates an `overlay.blocked` entry with the selected identity and scope by default.
It removes that identity and routes through it from the personal view.
It does not use an `overlay.trust` shun. Under `simple-routes-bounds-v1` a shun removes only the issuer's own trust edge. Under `simple-routes-shun-v1` a route is also refused where any earlier actor on it effectively shuns the next person, while independent routes and the person's own starting allocation stay.
A separate choice signs `trust.set` with `value: "shun"` to publish an editorial shun.
Other readers interpret that as this user's refusal to heed, not a universal veto.
The personal view also applies the current user's effective public shuns as local blocks, as the format specifies. The browser keeps its saved private preferences as a version 1 overlay. For each personal calculation it builds a version 2 overlay with the same fields and `public_shun_issuer`, the current session identity or null for an anonymous session. The core resolves that issuer's public shuns with the scope, continuity, clear, and conflict rules of the calculation's snapshot. The browser derives no block from its own registers, and it stores no derived block list or issuer.
A narrower public heed or a public clear can lift such a block in its context. A private Trust rule does not cancel a block from the user's own public shun. A private Ignore is a separate block that stays until the user removes it, also after a public clear. The interface says both where it offers the private choice and on the Trust page.
The reviewer list labels a block with the reasons that the calculation result supplies: `public_shun_block`, `private_block`, both, or a generic block when the result gives no reason. The client infers no reason from a different snapshot.
The public preview tells a signed view that did not load apart from a loaded profile this client does not know. For a failed load it says that the route rule is unavailable and names the error. The preview of a private row on the Trust page sends no request. The preview of a private block or a saved private shun explains the route rule only for the view in use. If the page did not load that view, the preview gives the reason and says to open the Trust page again. The preview of a private trust rule gives no route rule, so it needs no such text. After Make public or Undo the status reports the first delivery outcome, as on the identity page. An accepted record says that others can build on it. An unfinished delivery says that the record is saved locally and points to Not delivered. A receipt never proves that the shown snapshot includes the record.
A newly signed public trust choice changes a personal ranking only in a snapshot that holds it. After the signature, the status says that the personal view includes the choice after delivery, in each snapshot that holds it. An older snapshot's scores do not claim to include it.
The public preview explains the effect of a shun under the calculation profile of the signed view in use. It does not claim that a public shun removes every influence of that person in every reader's view.
The UI never labels an ordinary shun as an allegation of malice.

“Report identity abuse” is a separate action. It requires a category, explanation, and explicit public preview with the shared CC0 1.0 notice before signing.
The editor and the preview are in one dialog. “Edit report” goes back to the same category and explanation. Both name the person that the report is about. The dialog closes only after the report is saved in this browser. If that save fails, the dialog says “Report not saved. Try again.” with the reason.
If the report has an explanation, Cancel and Escape ask “Discard this report?” with “Discard report” and “Keep editing”. A link, Back or Forward asks the same question before the page changes. “Keep editing” keeps the page and the text. After “Discard report”, or if there is no explanation, the dialog goes away with its page. An attempt that ends because the person left is not a failed save, and the next page says nothing about it.
Every dialog belongs to the page that opened it. When another page opens, the dialog closes and signs nothing. This rule also covers the unlock prompt, the first-signature notice and the preview of a public trust choice.
Linguistic disagreement routes to “Oppose” instead. Evidence links never trigger automatic external downloads.
Reports do not automatically ban identities in the first release. A view publisher can adopt a documented exclusion through a new view.

A storage operator can separately refuse content under its published admission policy.

The trust page provides “Mine: site view + my choices” and “Site view only” modes.
The personal view asks the home server for the public ranking inputs of each word that the reader opens. It ranks the word in the browser with the reader's private choices. The server learns that the reader uses the personal view. It never receives a private choice.
It lists “People I trust” and “People I ignore,” with explicit public or private labels and their scopes.
“Make public” opens a deliberate signed preview. Undo of a public choice signs clear and retains its history.
“Make public” on a private row sends no request before the reader confirms the preview.
Clearing a public choice does not clear a separate private block.

A request for a person's name can reveal a private choice. So the browser never asks a server for the name of an identity because a private choice names it, or because the personal trust graph produced it. Such identities appear in four places: the rows of private rules, the rows of private blocks, the “Make public” preview of a private row, and the “trusted by” lists in the personal “Score details”. The listed reviewers there are the public judges of the target, so the browser looks up their names. When the Trust page opens, it reads the public choices and the signed view. “Remove” of a private row and the “Make public” preview do not start these reads again.
When the reader saves a private choice on an identity page, the browser saves the profile name on screen and the time inside the entry, as `saved_name` with `name` and `at`. It keeps the first 80 characters of the name. When the page knows no profile name, the entry has no `saved_name`.
The four places show the saved name in `<bdi>` with the short fingerprint in parentheses. A saved name never appears without the fingerprint. The two are separate boxes with a space between them, and the fingerprint never breaks. So a name with direction marks cannot turn the fingerprint around. An identity without a valid saved name shows the fingerprint alone, and the reader's own key shows “you”. A private row also shows the date of the save. A “trusted by” identity shows the newest saved name among the private choices that name its key.
A saved name does not follow a later public name, also when the page holds the newer name. A person can change their public name at any time, also to the name of another person. The saved name is the reader's own record of whom they chose. To replace it, the reader opens the identity page, which shows the current name, and saves the choice again.
Remove deletes the saved name with its entry. Another private choice about the same person keeps its own saved name. Saved names never change a ranking or its overlay.

Removing a root removes its starting allocation, but independent incoming routes can still supply influence.
Ignore blocks the identity and routes through it in the personal view.
The trust page distinguishes public records, private overrides, and the active public view.
The site view is the server's selected signed view by default. The reader can choose another retained signed view by its event ID, and can return to the server's view. Each signed view names its calculation profile, so this explicit choice is the only way to change the profile. The page names the profile of the view in use and its route rule. No view is rewritten and no view ID changes.
A result from a calculation profile this client does not know gives no scores and no order. The word page then shows definitions in event order and says so, with the profile name. Nothing substitutes another profile or a number.
Remembered search results belong to the view choice that produced them: a signed view ID, or the server's view. After a different choice, browser Back starts a new search under the current choice instead of restoring old hits and cursors. Under the same choice the results are restored without a request, with their fixed snapshot and view for later pages.
Private preferences remain local unless the user explicitly exports them. The export file holds the saved names inside their entries. A public publish button never appears as an automatic save for private changes.
The view detail shows roots, allocations, rafsi_threshold, H, alpha, exclusions, accepted import selections, and the calculation budget.
It also shows account_authority and the selected account witnesses. A policy change explains its effect on imported status before adoption.

A witness update needs certificates from its new witness set. The preview shows affected controls and status.
The inherited policy history supplies an availability guard, not a substitute current controller. A parentless reset previews discarded history and changed status.
Each import entry exposes its source, importer, and exact publication selection. Each publication exposes its original snapshot and extraction version.

It labels H as “Outward allowance,” not reach or a depth limit.
It labels H=3 and alpha=1/2 as initial values for real-use tuning.
Users can pin a retained view version by choosing its exact event ID, or create a personal overlay. Browsing a view's history and following the later changes of another view need a view history endpoint.
Results always name an exact view event. If a known newer view body is unavailable, label the older selection explicitly.

The reference personal overlay adds the current identity with `q=1` only when no allocation already names its continuity group.
It retains the chosen public view's other roots and applies the user's local blocks and trust decisions.
This change affects that personal view only. It never registers the identity as a public participant.
The public view remains available beside it for comparison.
A view update shows changed roots, allocations, and exclusions before adoption when the user pinned a version.

The operator's live default can update automatically, but the app records and exposes each change.
An exclusion is the view publisher's moderation choice. It is not a protocol verdict, even when the view is the site default.
If cited evidence is unavailable, show that fact and offer an explicit copied view without the exclusion.

## 8. Key generation, storage, and backup

An identity is one Ed25519 key pair. The private key signs events. The public key identifies the contributor.
The browser generates the pair with its cryptographic random source and a supported Ed25519 implementation.
Feature detection selects WebCrypto or an established compatible library. Unsupported environments remain read-only and retain exportable drafts.

Do not describe an unaudited fallback as audited merely because it is popular.

Before the first public signature, the app states: “Keep a backup. Losing this key can make this identity unusable.”
It also states: “This website supplies the code that uses your key. A compromised website can misuse it.”
The same explanation states that judgments and public trust choices are signed public records.
It says: “Undo adds a record. It does not erase the earlier public record.”
This one-time explanation covers direct actions without a preview. It adds no per-action modal or checkbox.
A copied name cannot impersonate the key. A stolen private key can sign as that identity.
There is no email reset, server recovery, or custodial signing mode.

Generate an exportable key, create its encrypted backup, then import a non-exportable working copy when the platform supports that distinction.
The encrypted backup remains in local storage. The unlocked working copy stays in memory for the session.
Do not store the passphrase or an unencrypted private-key export in IndexedDB, logs, telemetry, URLs, or service-worker caches.
Non-exportability limits extraction through the API. It does not stop hostile same-origin code from requesting signatures.

Unlock once per active editing session. Lock after 15 minutes without a signing action, when the user selects Lock, or when the page closes.
An explicit “Stay unlocked this session” option suits review work and shows its current state.
Per-action unlocking is optional. The UI does not claim that it defeats a hostile origin.
If locking discards an in-memory key, the user unlocks the encrypted local copy again.

### Backup file contract

The backup is a UTF-8 JSON file with exactly these fields:

```json
{
  "format": "jbovlacku-key-backup",
  "version": 1,
  "identity": "ed25519:<64 hex digits>",
  "jwe": "<compact JWE string>"
}
```

The JWE plaintext is the private key's PKCS8 DER bytes. Use an established JWE library with this restricted profile.
The file identity is not authenticated by the outer JSON. Matching it against the decrypted key is mandatory. Its protected header contains exactly `alg`, `enc`, `p2c`, and `p2s`.
Use `alg: "PBES2-HS256+A128KW"`, `enc: "A256GCM"`, and `p2c: 600000`.

`p2s` encodes 16 random bytes as unpadded base64url.
The PBKDF2 salt concatenates UTF-8 `PBES2-HS256+A128KW`, one zero byte, and those 16 bytes. The derived wrapping key has 16 bytes.
Use a fresh random content-encryption key and 96-bit IV for each export. The authentication tag contains 128 bits.

The JWE uses compact serialization with five canonical base64url segments. Compression, external key URLs, alternate algorithms, and extra headers are forbidden.
Passphrases use their exact UTF-8 bytes without normalization or trimming. The UI offers reveal and repeat controls.

If the backup has a newer version, say so and leave the file as it is. Reject backup files above 16 KiB before cryptographic work. Reject unsupported versions and any iteration count other than 600,000 in version 1.
Limit concurrent decryptions to one. A failed password attempt never starts an unbounded retry loop.
This profile is an initial engineering choice, not a promise of permanent password strength.

A later profile can change its work factor or standard container. Old files remain explicitly identifiable by version.

Import decrypts locally and parses PKCS8 strictly as an Ed25519 private key. Reject other algorithms and malformed DER.
The client derives the public key from that private key.
Decryption and private-key parse failures show one message: “This file did not unlock with that passphrase.”
It must match the file's identity before the client accepts the key. A mismatched file never replaces an existing identity.
A duplicate import selects the existing identity and merges no unsigned claims about current event heads.
Unlocking the key that is already stored in this browser involves no file. A decryption, private-key parse, or identity mismatch failure in that unlock says: “That passphrase did not unlock the key.” Format and concurrency errors keep their own messages.

Public keys and OpenSSH public-key lines can import as contacts, never as signing identities.
The CLI can convert a private key through established tools. The first browser release does not promise arbitrary OpenSSH private-file imports.

Export offers a download and asks the user to reopen that file for a local recovery test.
A successful test records only a local backup indicator. It does not prove that the user kept a durable copy.
The user can skip the test after an explicit loss warning. A persistent backup reminder remains visible until a successful test.
Passwords and key bytes never leave the browser during this flow.

### Passkeys and origin changes

A passkey is an optional convenience for unlocking a separate encrypted Ed25519 key.
It is not the dictionary identity and does not directly replace its signature format.
Version 1 requires the portable backup path even if a client later adds a WebAuthn PRF wrapper.
PRF support and cross-device availability need feature detection. A credential for one origin does not automatically unlock another mirror.
PRF outputs must never enter server-bound credential JSON, logs, or telemetry.

A PWA does not pin trusted application code against a hostile origin update.
A separately distributed signer or browser extension is a possible later component with a different update boundary.
The first release does not claim that boundary. Its signing review shows the exact content, but cannot protect against malicious client code.
Changing servers changes data access. Importing a key into another web origin also changes who supplies its signer code.

The UI states that distinction before key import on a new origin.

## 9. Planned handover and compromise

Planned handover requires the old key and a fresh new key. The app generates and backs up the new key first.
It then loads the old key's accepted signed records from the configured peers and shows any known conflicts.
Handover, acceptance recovery, and an online theft notice save each page before asking for the next. Each request has its own time limit. The pages show progress, Stop, and a reason with Retry if a check stops.
Each server keeps its own saved position. An interrupted check of another server keeps its pages separate from the history used for ordinary signing. The online check asks every configured server. A peer that answered during this check and failed later leaves it incomplete, even if its snapshot expired. The page can ask for approval to proceed without a peer only when that peer gave no answer at all, and only for an ordinary handover.
A key has complete saved history when the browser makes the key, signs its first acceptance, or completes a read from its home server. A read from another server or a read that stops at a transfer supplies evidence without advancing the heads used for ordinary signing. With “Sign from history saved in this browser only”, handover and theft reporting ask no server. The theft report page shows saved records while the history is unfinished and explains that others can be missing. The cutoff preview and signing wait for complete history.
The preview states that transfer retires the old key and that conflicting transfers suspend automatic continuity.
It also states that unseen concurrent old-key actions lose ordinary authority. The client searches local history and configured peers before signing lifecycle events.

A retry uses stored events. If the acceptance is lost, the app searches by transfer ID before offering any new signature.
A second acceptance can freeze continuity. The app never presents reconstruction with a new nonce as a safe retry.
If all configured peers answer and none has an acceptance, an advanced recovery flow can offer signing one acceptance with the successor key.

The user must acknowledge that an undiscovered acceptance can later freeze continuity. Negative peer responses do not prove global absence.
An unanswered peer blocks this recovery flow. The flow never signs another transfer or restores ordinary old-key signing.
The user approves the successor fingerprint before the app signs either event.

After a successful handover, offer explicit migration of public heeds and root allocations. The user approves those actions separately.
Explain that retired-key possession can still disrupt inherited references and contested status authority.
The app signs the old-key transfer and the new-key acceptance locally, then stores both in the outbox before upload.
Upload can be partial. Your key shows delivery for each record. Before the first read the status says “Checking delivery…”. When both records are delivered the headline is “Both events delivered.” Otherwise it is “Transfer {state}. Acceptance {state}.” A finished record uses “delivered”. The other states stay, including “unavailable in this browser” when a row is missing. The page also says “Whether trust and votes carry over depends on the history each server knows.” The headline names delivery.
A missing handover record is unavailable in this browser. A failed read shows a notice beside the last known state until a newer read succeeds.
The banner follows delivery notifications as the state changes. It offers no manual re-check and it does not poll. Its “Not delivered” link leads to the outbox, where Try now and Resume retry delivery.
After the signatures are saved the page says “This browser switched from A to B.” A learned transfer with no saved pair offers “Check existing transfer” for that key. Start names the same key. The search does not offer another transfer. A backup for a different key stays in this profile, with its drafts and unsent records.
A saved notice uses its id and the same delivery summary. The headline is “Notice {state}.” A learned notice with no saved row says “A theft notice exists for K. Ordinary actions with K are disabled.” The address of the notice page names one key. The list, the counts, and the approval use one preview.

It retains the new encrypted key and the acceptance event for retry.
If new evidence withdraws known continuity, show that change and the responsible event IDs. Recompute inherited judgments and trust.
The old key remains available for archive access or a compromise notice, but ordinary actions from it are disabled.
No grace-period undo appears in the interface.

A compromise notice is distinct from an abuse report about someone else's key.
The notice flow asks the holder to choose the last trusted causal frontier. The UI previews the retained and excluded actions.
It says that every record outside the kept history loses its authority, also a record on another branch, and that definitions and rafsi claims lose their rank.
It warns that the notice cannot prove which holder is legitimate and that a stolen key can publish another cutoff.
An empty safe frontier disables all old-key authority. The user must explicitly approve that outcome.

Missing history blocks a confident preview and is shown as missing, not treated as safe automatically.

If the key is lost, the app offers backup import or creation of a new identity.
It never presents a successor as recoverable when no transfer was signed.
Contacts can endorse the new identity socially. That does not rewrite old signatures or hide the loss.

### Records that a cutoff touches

A resolved transfer or compromise notice can leave a record outside the history that it keeps. The record stays readable, but it does not count. Pages say so in these words:

| Case | Text |
| --- | --- |
| Record outside the kept history | This record falls outside the history kept after a key transfer or a compromise notice. |
| Definition | You can still read this definition and its reviews. It has no rank. |
| Rafsi claim | You can still read this claim. It does not count toward the rafsi assignment. |
| Place conversion | The source definition has no rank, so this conversion has no rank. |
| Missing body | The body of this record is unavailable. |
| Cutoff not decided yet | The server needs more records to decide which history to keep. |
| Notice with skipped IDs | This notice took effect. It skipped the listed IDs because they do not belong to the history leading to this notice. |
| Notice that skipped every ID | No record from this key keeps its authority. |
| Transfer to the same key | Choose a different key. A key cannot take over from itself. |

A page shows the first text and then the text for the type of the record. If the body is missing, that text replaces the text for the type. If the page did not get the body for another reason, or if the record has no type text, the page shows only the first text. The texts for an undecided cutoff and for a transfer to the same key stand alone. A notice shows the skipped IDs as links.
Each text appears once for a record. Raw reason codes stay in a disclosure.

The word page lists the records of `outside_retained_history` under “Records that do not count”, and the records of `cutoff_pending` under “Records that wait for a decision”. A waiting record can still count later, so its section shows only the text for an undecided cutoff. Both sections stand after the definitions and claims that count. If no definition counts, they take the place of the definitions. If these lists name no definition either, the page says that the server lists no definition of the word in this view. These definitions are in no language tab and in no count.
The record page and the recent activity of a key show the text beside the record. The rafsi card shows it for such claims of its pair. The History disclosure of a definition shows it beside such a source revision.
The word page says that no rafsi claim counts now only if these lists name a rafsi claim. Without one, it says that none is listed.
The word checks of the editor say that the word has records that do not count or that wait for a decision. An answer without definitions does not show that none exists. The server can hold one that no list names, for example one that follows a missing record of its own key. So a page says only that the server lists no definition of the word in this view.

A page takes these facts only from an answer of the home server. The page of a definition uses only its word answer. If that answer failed, or if it does not list the record, the page shows none of these texts. The page of another record uses its receipt, and only if the receipt is for the view that the reader chose. In every other case the reason codes in the disclosure are the only sign of a cutoff. The page of a key shows its state and its recent activity from one snapshot and one view. If the server no longer has that snapshot, the page says that the activity is unavailable and offers “Update this page” under the same rules as other reading pages. A failed read, an answer for another snapshot, or an ID that is absent from a list never produces one of these texts. If a cut-off record cannot be read, the page shows the first text and says that the record did not load.
A word answer with empty lists causes no additional request.

After the home server accepts a transfer, an acceptance or a compromise notice from this browser, every open tab drops its saved word and profile answers. The tabs drop them again when the server shows the new record in its view. Until then, the tab that sent the record uses no saved answer.

## 10. Offline work, conflicts, and delivery

The local store separates cached public records, encrypted keys, private preferences, unsigned drafts, and signed outbox events.
It also retains known latest event references for each local signing identity.
These references identify accepted history through predecessor links. They do not require a complete local copy of that history.
Language search packages contain searchable dictionary data, not the complete event graph.
The browser retrieves missing signing or handover evidence from configured peers and exposes unresolved dependencies before proceeding.
When that history read fails at the network level, times out, or answers 502, 503 or 504, signing can fall back to the saved history if it is complete. If the failed read reported a head the browser still lacks, signing waits.
A 502, 503 or 504 answer keeps its status when its body is larger than the browser accepts, so the fallback also applies then.
The explicit setting “Sign from history saved in this browser only” also requires complete saved history. If that history is incomplete, the message says to clear the setting and connect.
A key made here can sign its first record offline. A key opened from a backup on a fresh browser waits for a complete home server read before it can sign. A same-key restore keeps the history already saved in this browser.
A status choice signs from saved history only on a card that established control before the connection failed. A successor key also needs its saved handover proof.
After the home server accepts a status record, the open card reads the page once more. A dialog that is open then stays, and the page does not refresh by itself. “Refresh status” reads the page and the own history again and never sends a record.
The browser's online report is only a hint for explicit actions. Publish and “Try now” attempt delivery to eligible unfinished recipients even when the browser reports offline. Resume first saves any pending results for the record. If a save fails, Resume leaves the record stopped. On the Not delivered page, “Try now” of a record is not available while this tab works for that record. One manual action gives each unfinished group member at most one turn per recipient. A signature gives each recipient one first attempt, also for a handover, a recovery and a compromise notice. If that attempt fails, its saved outcome and its wait apply. An earlier failure can hold the recipients that still depend on it. Automatic retries wait until the browser reports a connection.
While the browser reports offline, every attempt asks for the receipt before it sends. If that lookup fails at the network level and the browser still reports offline, the stored outcome stays. Its schedule also stays unless the response carried a later Retry-After. The same holds when the receipt names an envelope that the browser already needed to verify and the envelope read fails at the network level. After “Try now”, a refused record then stays refused.
While the browser reports offline, the lookup for a record that was never sent only checks the connection. An error answer, or an answer without a usable receipt, lets the send go ahead. Only a valid receipt can show that the record was delivered.
For any other record, a lookup that gets an error answer other than 404 (not found) is not an answer about the record. It is retried after the backoff and never counts as a refusal.
Every attempt has a random attempt ID. Before the send starts, the browser stores a send mark with that ID. A first online send stays queued and shows neutral progress while the attempt runs. Before a send for a peer with a saved outcome, the browser records an unknown outcome with a retry due. A send mark without a saved result, for example after the page closed during the send, appears as unconfirmed. If the page closes while the send is open, the next attempt in any tab asks for the receipt before it sends again.
Each delivery attempt has three request phases: the receipt lookup, the read of an envelope that a receipt names, and the send. Only the evidence of a phase decides what its failure means. A failed lookup or envelope read says nothing about whether the server took a send. A completed check that proves a missing body or a different envelope ends the old verification, and the next send is classified by its own answer. A refusal of that send pauses sends, and a lost answer makes the outcome unknown.
If the browser cannot read an envelope named by a receipt, or the bytes it reads do not parse, match the named hash or verify, receipt verification stays pending and the record is not sent. A later 404, a receipt for another event, a receipt that names no envelope or no matching body hash, or a failed read cannot end that check. Only positive evidence about this record ends it: an acceptance, a refusal, a missing body, or an authenticated envelope that differs from the stored one. A confirmed missing body permits an identical retry. A receipt that names an envelope that does not match the stored record leaves delivery unknown and also permits an identical retry.
When IndexedDB rejects the write of a computed result, the tab keeps that exact write in memory: the result, the attempt ID, and the stored state that its attempt read. It retries only that local transaction, with the original merge rules, for that record and recipient. The retry needs no connection and also runs while the record is stopped. Until the write commits, or a newer stored row supersedes it, that recipient gets no new request. Other recipients and other records continue. A validated acceptance is then complete: the browser sends no lookup and no second POST for it. An unknown result is saved as unknown. The next attempt then asks for the receipt first. An unreadable envelope is saved as a pending verification, and a later attempt resumes the check. A missing saved address is saved as unresolved, and the page offers export.
A local retry never moves the network time inside the result. Repeated failed saves add no network attempts. After the write commits, the browser schedules from the saved row.
Each recipient has its own next network time. A failure for one recipient never moves the time of another.
A Retry-After deadline sets the earliest start of the next automatic attempt for its recipient. It does not interrupt the attempt that received it. If a 404 or a usable receipt carries the header, that attempt still makes the envelope read or the send that it needs. The browser sets the deadline when the headers arrive. Seconds count from that moment. An HTTP date gives an absolute time.
The tab keeps the latest deadline it sees for that recipient, including when the body fails or a send mark cannot be saved. An invalid value uses ordinary backoff.
The bundled service exposes Retry-After to allowed browser origins. Other cross-origin peers must expose Retry-After through `Access-Control-Expose-Headers` for the browser to use it.
“Try now” and Resume can override a deadline for their own attempts. Within this tab, later automatic attempts still honor the server deadline.
After a reload, automatic work follows the one saved next network time. A manual action can replace it because the new tab cannot identify an earlier server deadline in that time.
Within this tab, “Try now”, Stop, Resume and Discard take their turns in call order for each record. “Try now”, Resume and Discard wait for an attempt that already runs for the record. Stop waits for earlier commands to start their work and for any automatic send mark to reach dispatch. An earlier explicit attempt can still send after Stop returns. While the record stays stopped, no new automatic send can start: an attempt that saved its send mark before the stop has already started its POST, and every later automatic attempt sees the stop flag. A failed Stop says that it did not take effect. “Try now” first retries each pending write once. If storage still fails, it says that a result still needs saving and continues with the other recipients. A saved refusal stays refused until the explicit attempt decides something. Stop writes only the stop flag, and local saves keep running. Resume first retries pending writes. If one still fails, Resume does not take effect and the stop stays. After they commit, Resume makes a refusal unknown, keeps an open verification and an acceptance, and makes other unfinished work due.
Group order holds per recipient. An action first gives each unfinished predecessor its turn at that recipient. For that, it uses only rows that this tab read or saved during the action. The send-mark transaction reads the predecessors again.
If another attempt services a predecessor, the child counts only its own recipient as served.
Only a predecessor that has this recipient and has unfinished work there can hold the child. An unsaved acceptance releases that recipient.
An unsaved result other than acceptance holds the child until it commits or a newer row supersedes it. A failed read of the predecessor also holds the child. The child keeps its own network time.
One automatic pass runs at a time, and it sends one request at a time. A page change or a new connection during a pass starts no second pass. The end of the pass schedules the next one. Explicit actions and signing actions do not wait for a pass.
The header marker, the outbox, the saved publication, the handover status and the line beside the judgment arrows draw from one delivery summary. They get the outbox rows and each later change from the engine, and they do not read the outbox on their own. A change that exists only in memory, for example a result that still needs saving, also reaches every open page at once. If the full read of the outbox fails, the pages keep the last known records with a notice. The browser retries that read by itself.
A delivery state never changes what the controls of a record act on. So when the outbox, the saved publication or the handover status is drawn again, the buttons and links that it still offers stay on the page. The reader keeps the focus. A press that already started works once, and it acts on the newest state of its record. If the record finished during the press, its controls leave and the press does nothing.
The summary separates a saved fact, a result that still needs saving, an open verification, an unknown outcome, a receipt check or a send in progress, a recipient that a running group action did not reach yet, and a missing row. The saved publication shows one progress status during the first delivery, until a member fails or its result still needs saving. During its own Try now, the status stays until the last turn. After a failure, an automatic attempt changes only the lines of the records. The status, the buttons and the links stay. The handover status announces only its headline and a failed read, and no step of an attempt. An unknown outcome counts as unconfirmed, because the server can hold the record. A stopped record with a result that still needs saving says so, and it promises no automatic request. A missing row or an empty recipient list never counts as delivered. Stop, Resume and Discard report a missing record if the command transaction finds it absent.
The pending write does not survive a reload. After a reload the browser follows the saved row and its send mark. A record whose answer the tab could not save can then be sent once more with the identical bytes, or looked up again.
The transaction that stores the send mark also decides whether the attempt can send. It grants no mark for a saved acceptance, a newer result or mark, or a current predecessor hold. The attempt sends nothing. It can still save evidence from its receipt read if the current row permits that merge.
An attempt's outcome replaces the stored state only while its own send mark is stored, or when no other attempt stored an outcome or a send mark after it read the record. A valid receipt that shows acceptance always applies, and an accepted state always stays.
Two tabs can still race in two narrow windows until one tab sends each record (issue #142). A newer tab's refusal can hide an older tab's acceptance after the older tab closes. A tab that pauses between its send mark and its send can send the record a second time. In both cases no signed work is lost, and every send carries the same signed bytes. If the outbox shows a refusal after the server accepted the record, “Try now” retrieves the receipt. After a duplicate send, the outbox already shows delivery.
A timeout or a dropped connection during the send itself means delivery unknown, whatever the browser reports. A network failure while the browser reports online also means delivery unknown, and a refused record then becomes unknown with a new retry time.
Resume clears the stop and local backoff, then attempts eligible delivery even if the browser reports offline. Resume makes a refused outcome unknown, because it retries the record. Resume itself leaves every other outcome as it is, such as a header stored without its body. The attempt that follows applies the rules above.

It never discards a remembered own branch merely because a peer omits it.
Device synchronization exchanges known history references and uploads pending events. A handover includes every known relevant device branch.
The app requests persistent storage after an intentional write and shows whether the browser grants it.
Persistence reduces some eviction risks. Browser clearing or eviction can still destroy local work.

The browser database is named `jbovlacku`, and its first version is 1. Each later version adds one upgrade step. A public version never changes the step of an earlier one.
An upgrade runs in one transaction. If a step fails, the database keeps its old version and all its data.
The steps run in order, and a step that waits returns a promise and waits only for requests in that transaction.
If the database belongs to a newer version of the app, the app does not read or change it. The app says so and asks the reader to reload the page.
When a newer version of the app opens in another tab, the old tab closes its database. It saves, signs, and sends nothing more. It starts no AI help and no search by meaning.
The old tab says this in a notice. Unsaved text stays on the page until the reader leaves it, and “Export draft” still works.

A key backup does not contain drafts or outbox events. Each has a separate export action.

A signed outbox event is immutable. Retry sends the identical bytes and ID.
Editing a signed publication creates a new draft or revision. It never mutates a queued signed body.
The outbox records independent receipts for each peer.
Internal delivery states distinguish signed and queued, accepted, accepted pending dependencies, refused by this server, and delivery unknown.
Unsigned drafts remain separate local draft state.
The page title is “Not delivered,” and its path remains `/outbox`.
It shows waiting records after offline delivery, failure, refusal, or an unknown outcome, together with stopped records.
An ordinary transient send does not create a header warning. A first send stays off the page only while it runs or waits for its turn. After a failed step, or while an unsaved result of an earlier record holds it, the page lists the record. The header marker and the list always name the same records.
Each waiting row states the last result, and then what happens now or next. A record that waits for an earlier record of its group says so.
“Try now” follows the same receipt lookup and immutable retry rules.
Each waiting row also offers “Stop retrying.” It stops future automatic attempts to every still-unfinished selected peer for that record.
The app retains signed bytes and receipts. The row stays with the status word “Stopped” in place of the next-retry sentence. A stopped row with a result that still needs saving also shows the next local save.
Stopping does not retract a public record or guarantee that an in-flight request stopped.

A stopped record stays on the Not delivered page with Resume and Save as file. Discard follows the dependency restriction below.
The header marker counts waiting and stopped records and stays while either exists.

Discard is available only for an unfinished stopped record when no later local own record reaches it through predecessor links.
When later records depend on it, the row explains this restriction and offers Resume and Save as file.
Compromise notices, handover transfers, and handover acceptances must be delivered. Their stopped rows offer Resume and Save as file, without Discard.
The discard transaction refuses these lifecycle records and records that every recipient already accepted. It keeps their signed bytes, receipts, and lifecycle markers.
This restriction also applies when a server already holds the stopped record.
Discard asks first, then deletes the local signed bytes and receipts. It does not retract a copy that a server already holds.

The app removes the discarded ID from its local frontier and recomputes maximal own references from the remaining local graph.
Its retained predecessors return to that frontier when no remaining own record succeeds them.

Resume uses the same stored bytes, selected recipients, and receipt lookup before retry.
No new signature or silent recipient change occurs.

Accepted dependency waits and index lag remain visible where they affect publication, without being mislabeled delivery failures.
When no waiting or stopped records remain, remove the header marker. A direct visit to `/outbox` shows a short empty state.
Keep delivered records and receipts after the page empties. “Save them as a file” exports every record that this browser did not save as delivered, with its body. That can be more than the list shows, for example a record whose first send still runs. Both exports of the page read the saved records at the click, so they hold a record that another window signed. If that read fails, they use the records that the page knows.

A timeout means delivery unknown. The client queries by ID before retrying and can safely resend identical bytes.
Delivery completes only when the peer receipt confirms the submitted envelope and every required submitted body with matching hash.
Header-only acceptance does not complete delivery of a publication body.
If lookup finds the envelope but its required body is missing, resend the identical complete stored submission.
A peer body refusal remains an unfinished delivery outcome with its reason.
An accepted matching body with pending dependencies or index lag is delivered, with interpretation still pending.
Retain every record and independent per-peer receipt after delivery completes.

The app persists bounded retry state and backoff with each event and peer.
While the app is active, connectivity return or reload resumes eligible retries automatically.
The client respects Retry-After and avoids an automatic refusal loop.
A known permanent refusal stays auto-paused until corrective action or explicit retry.
The page reports the next attempt accurately. A closed browser does not guarantee background delivery.

The home server can refuse a write without losing the record. The outbox keeps the signed record and sends it again later by itself.
A 403 `admission_refused` or a 422 `unknown_kind` pauses that record. The outbox shows it as refused and does not retry it automatically.
A 429 `write_limit` and a 503 `writes_stopped`, `busy` or `storage_quota` are temporary. The client waits until the `Retry-After` deadline before the next automatic send, and local backoff can wait longer.
`Retry-After` is in seconds. The server exposes it to permitted browser origins.
A 503 `feature_disabled` means the development batch route is off. A 403 `selection_refused` means the selection route is off. Neither is a record refusal.
A lost answer never proves delivery. The receipt lookup stays authoritative for what the server retained, and a duplicate resend answers 200 rather than creating a second record.

The client overlays its queued events only in a clearly labeled personal preview.
It never presents that preview as the selected server's current public state.
Sending a signed event to another peer is publication to that peer. Do not describe it as a private backup or promise delayed disclosure.
Settings holds the choice of delivery peers. The publish preview names every selected recipient.
With one configured recipient, publication needs no peer picker.
Changing stored peer settings never silently republishes old records to another peer.
Explicit redelivery shows the affected records and recipient before sending. No unsigned drafts upload automatically.

Two devices can create concurrent branches with the same key. This is not automatically evidence of theft.
After synchronization, a neutral merge event can combine heads without resolving contradictory judgments.
If a register conflicts, show both values and ask the user to state a new value after both branches.
Do not select a winner from timestamps, device names, upload order, or event IDs.

For independent publications, preserve both. For agreeing judgments, show one effective opinion with two historical branches.

A browser crash after signing but before local persistence is a possible loss window.
The signer must persist the complete intended group before any send or successful preparation message.
A failed local write leaves the draft visible and offers file export. It never shows a successful queue state.
After every session with undelivered events, expose a one-click outbox export.
An export is a portable package of signed events and retained bodies, not a promise that another server accepted them.

## 11. Common server API contract

The base path is `/api/v1`. JSON errors contain `code`, `message`, `event`, and `field`, with null for inapplicable fields.
The API never accepts a private key or passphrase. Transport authentication, when an operator requires it, remains separate from signing identity.
Public reads need no account. Public event admission follows published quotas and content policy.

| Method and path                                                   | Contract                                                                                                                                                                                                             |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /capabilities`                                               | Format version, size limits, accepted body types, optional service capabilities, CORS policy, peer identity, policy link, and source-code link.                                                                        |
| `GET /manifest`                                                   | Current snapshot, declared view, inventory manifest, cursors, and package availability. Raw discovery remains available when evaluation fails.                                                                       |
| `GET /inventory?kind=K&snapshot=S&after=ID&limit=N`               | Sorted event, body, or import-selection IDs from one immutable snapshot, with next cursor.                                                                                                                           |
| `GET /events/ID?snapshot=S`                                       | Exact envelope representation from the named snapshot, or explicit missing/withheld result.                                                                                                                          |
| `GET /identity-heads/KEY?snapshot=S&after=ID&limit=N`             | Known maximal own event IDs for that key, from one snapshot.                                                                                                                                                         |
| `GET /identities/KEY/activity?accepted=1&envelopes=1&snapshot=S`  | One page of accepted envelopes signed by that key, from the named snapshot. |
| `GET /account-control?origin=O&account=A&view=V&snapshot=S`       | Controller candidates, claim chains, witness contributions, and certificate evidence.                                                                                                                                |
| `GET /import-selections/HASH`                                     | Canonical accepted-publication inventory, limited to 16 MiB.                                                                                                                                                         |
| `POST /import-selections`                                         | One canonical publication-ID array. Return its hash. Admission grants no trust.                                                                                                                                      |
| `GET /bodies/HASH`                                                | Immutable canonical body, or explicit missing/withheld result.                                                                                                                                                       |
| `GET /changes?after=CURSOR&limit=N`                               | Local receipt positions and event IDs, without causal-order claims.                                                                                                                                                  |
| `POST /events`                                                    | One envelope plus a canonical body object or null, encoded as UTF-8 JSON.                                                                                                                                            |
| `GET /recent?retired=1&after=N`                                   | Newest qualifying submissions for the completed snapshot and the site view. Optional `retired=1`. `after` is a list number.                                                                                            |
| `GET /receipts/ID`                                                | This server's receipt and interpretation outcome for that event.                                                                                                                                                     |
| `GET /package-parts/HASH`                                         | Canonical derived search-part bytes, with a 4 MiB uncompressed limit.                                                                                                                                                |
| `GET /packages/LANGUAGE?snapshot=S&version=N`                     | Version 3 search package manifest and content hashes, including stored and virtual candidate rows.                                                                                                                   |
| `POST /search`                                                    | Remote draft search. The JSON body carries the GET search fields and returns the same `SearchResponse`.                                                                                                              |
| `GET /search?q=Q&language=L&view=V&snapshot=S&retired=1`          | Active publications and active virtual rows are ordinary hits. Retired virtuals follow `retired=1`. Each virtual preview carries the status derived from its base. Signed previews retain publication status. Other `retired` values return HTTP 400. |
| `GET /words/WORD_ID?view=V&snapshot=S&reviewers=1&inputs=1&spelling=FORM` | Stored and virtual candidate IDs with combined layers, rafsi claims, and attributed scores. Optional `spelling` resolves virtual candidates for the word and must match `WORD_ID`. Without `spelling`, the response has no virtuals. `reviewers=1` adds bounded details. Other `reviewers` values return HTTP 400. `inputs=1` adds `ranking_inputs`, the public inputs of a local ranking. Other `inputs` values return HTTP 400. |
| `GET /ranking-base?snapshot=S&view=V` | The word-independent public inputs of a local ranking for one snapshot and view, with their ID. |
| `GET /virtual-definitions/ID?base=E&conversion=C&rule=R&view=V&snapshot=S` | Resolve an exact virtual target, its base status, and independent score. No converted content, stored event, or body is returned for the virtual. |
| `GET /identities/KEY?view=V&snapshot=S`                           | Effective profile claims, continuity state, and activity counts for one signing key.                                                                                                                                 |
| `GET /identities/KEY/activity?view=V&snapshot=S&after=ID&limit=N` | Events signed by that key in event-ID order, with their interpretation and local receipt position.                                                                                                                   |
| `GET /records?snapshot=S&after=ID&limit=N`                        | Snapshot records: envelope, body, and body status, bounded by count and bytes.                                                                                                                                      |

The `POST /search` body requires string fields `q` and `language`.
Optional fields are `snapshot`, `view`, `after`, `retired`, `literal`, `group`, and `limit`.
The string fields use the same values as GET. `limit` accepts a positive integer or its decimal string.
Unknown fields and query parameters on a POST search return HTTP 400.
Both search methods apply the same bounds, cursor rules, and result selection. Draft text stays in the POST body.
Both methods accept the pattern syntax in section 4 by default.
With `literal=1`, they search the query literally instead. Any other `literal` value returns HTTP 400.
The meaning wizard sets `literal` to `"1"` in its consented POST search. Ordinary word searches keep pattern mode.
Optional `group` selects `lojban` or `definitions` before matching and pagination. Other values return HTTP 400.
Without it, the earlier combined lexical order remains available. Signed records do not change.
Version 3 package rows carry the view-bound ordering evidence defined below.
Search responses can include `all_lojban`. It states whether the eligible index knows the complete normalized headword or every space-separated query word.
This test also accepts canonical converted spellings and established aliases whose virtual rows pass the same eligibility and retired-results filters.
For example, `tervecnu` sets `all_lojban: true` without a stored headword when its virtual row passes those filters.
Each query word must match a complete normalized spelling under section 4. Case, acute stress, and apostrophe aliases use its rules.
Remove pause periods and commas and read `h` as an apostrophe in each complete spelling.
Segmented cmavo pieces, other punctuation, and unrecognized text do not establish that spelling.
The response uses the same language, view, snapshot, receipt, eligibility, and retired-results filters as its hits.
Search cursors include the group and literal mode. A cursor from another mode returns HTTP 400 with `bad_cursor`.
Each hit preview carries the row fields a result row shows: rafsi spellings for the word, and the selma'o names, signing identity, notes flag, and imported source attribution of the previewed definition.
The rafsi are those that the word route gives under the served view. A claim that the view does not select is left out. An assignment whose claims are all inactive is left out. Each other assignment shows the spelling of its first claim in ID order, if that claim body is retained. The spellings are sorted, and the first 16 stay.
The server prepares these lists once for each evaluated snapshot and view, in one pass over the retained claims. A request reads one prepared list for each hit of the returned page, for the requested view.
The signing identity, notes flag, and attribution are present together or absent together. The attribution is null for a native definition.
The signed format limits some of these fields and not others. A rafsi spelling is at most 64 UTF-8 bytes, and a signing identity is exactly 72 ASCII characters. The format sets no length for selma'o names, the attribution `source` and `author`, the account `origin`, or date labels and values, beyond the body size limit.
The preview adds its own bounds, by count and by length in UTF-16 code units:

- At most 16 rafsi spellings of at most 64 units each, and at most 8 selma'o names of at most 32 units each. A longer spelling or name is dropped, and the next ones take its place, in their order.
- The attribution `source` and `author` are at most 256 units each. A longer value is cut to at most 255 units, so that a surrogate pair is never split, and ends with "…".
- An attribution `account` whose `origin` is longer than 256 units becomes null.
- At most 8 date entries, each with a label of at most 32 units and a value of at most 64 units. A longer entry is dropped. The labels that a row reads come first, in this order: `time`, `created_at`, `created`, `updated_at`, `updated`. The other labels follow in their key order.

So the row fields of one hit hold at most 2,888 units of string content, including the 72-unit signing identity, and those of a 100-hit page at most 288,800 units. That is at most about 852 KB of UTF-8 before JSON escaping.
The server applies these bounds once, when it builds the search packages of a snapshot, and when it prepares the rafsi lists. The browser applies the same rule to each page it receives, so a longer value is dropped or cut and never makes the browser reject the page.
If a row field has the wrong type, the browser removes that field. A list with an item that is not a string, and a date map with a value that is not a string, count as the wrong type. A valid empty list stays, and the row shows no items for it. The row then reads a removed field as an older response does: rafsi from the word's rafsi claims, and the selma'o names, signing identity, notes flag and attribution from the definition. The signing identity, notes flag and attribution are removed together. They are also removed together if one or two of them are missing.
The browser shows the row fields from the response at once. It does not need a result's word or definition record for these fields.
Each row still reads its word for the score and its definition for the rich preview text.
When the definition read returns the definition body, the row replaces the attribution line with the full line from the signed record. That line adds the author link and the signer's profile name where the record and the profile have them. If the read fails or returns no body, the preview line stays.
An older response without the preview fields keeps the earlier per-definition backfill for every field.
`pattern_invalid` returns HTTP 400, and `pattern_timeout` returns HTTP 422.
An excess pattern request returns HTTP 503 with `search_busy` and `Retry-After: 1`.
These errors return no partial hits. The server enforces the shared compiled-work limits and its documented execution limits.

The POST /events body contains exactly `envelope` and `body`. Canonicalize the enclosed body and compare its hash and byte length before acceptance.
Transport whitespace outside canonical objects does not alter signed bytes. The server preserves canonical signed meaning and never changes a field to make a signature pass.
Transport `body:null` means no supplied body, even when the header contains a content descriptor.

A canonical null body is not a body type in version 1. If header content is null, a non-null transport body is rejected.
A repeated envelope with a matching newly supplied body completes availability without creating a second event.
Missing bodies are permitted for already meaningful control headers and replication. New user publication flows send the body with the envelope.

A stored new envelope returns HTTP 201 with admission `accepted`. Interpretation separately reports effective, pending, suspended, inert, or unavailable.
Its receipt includes the local position and stored-object hashes. A missing or refused body remains a separate availability state.
An existing event, including an equivalent valid signature variant, returns HTTP 200 with admission `duplicate`. A body arriving later can complete that event.

HTTP 400 reports malformed transport. HTTP 422 reports a rejected envelope or body with a field-specific code.
HTTP 413 reports size limits. HTTP 429 reports a quota and retry interval.
HTTP 403 reports local admission refusal. HTTP 503 reports temporary service failure or unavailable computation.
While the server is still loading its dictionary at startup, every `/api/` route except `GET /api/health/live` returns HTTP 503 with code `starting` and `Retry-After: 5`.
After that, a read that needs an evaluation gets the same answer until the first evaluation is complete. Other reads and writes do not wait for it.
The parents of a new record come from the accepted records of the key. The browser reads them without an evaluation.
No read in the browser waits for the start. When a read from the home server returns code `starting`, the open reading page can show one notice at the bottom edge. It says “The server is starting. Some parts may be missing.” The notice offers “Retry reading” and “Close notice”. The answer can come from an earlier page or a background read. The notice only appears before the reader presses a control or types in the page.
These pages are the pages of a word, a search, recent changes, a record, a rafsi, a rafsi pair, a person and trust. A screen reader hears the notice once. If the notice would cover the focused control, the page scrolls to keep the control visible and leaves focus there.
One poll asks for `GET /manifest`. It waits as long as `Retry-After` says, and at least one second. When the manifest arrives, the page says “The server is ready. This page reads again.” and reads itself again, with the same address, history state and scroll position. The focus stays in the header or on the heading. A page that read itself again does not do it a second time.
The page does not read by itself if the reader typed, chose or pressed something in it, if the focus is on a control in it or in the notice, if the reader selected text, if a dialog is open, or if a meaning search shows. When the poll ends and the page stays open, the notice says “The server reported that it was starting. Some parts may be missing.” If the poll ends with another failure, the notice adds the reason. A render of the same address keeps the search text in the header. It ignores the `fresh` parameter when it compares addresses.
The poll and notice end when the reader closes the notice, leaves the page, or redraws the whole page or its whole list. A dismissed notice stays closed for that opening. Previews and button actions handle their own failures after the reader uses the page. Signing and delivery keep their own messages. About, Outbox, Preferences, the key pages, and the editors have no page notice for startup failures.
After an HTTP 503 read failure, a word or search page keeps the reason visible and offers “Retry reading”.
On the word page, a failed word read says “Could not load this word.” The page does not treat that failure as an empty word.
The retry preserves the route, language, and selected view. It replaces the current history entry. The retry asks before it replaces edited form values, including the scope and visibility of an open trust or ignore panel. A signature or delivery already in progress can finish.
A pinned read with code `snapshot_expired` shows an update notice at once. When a pinned read returns `resource_unavailable` or times out, or the word answer lacks a calculation for scores it lists as unavailable, the page asks for the manifest once. It shows the update notice only if the manifest names a different snapshot. If the manifest still names the same snapshot or does not load, the failed part keeps its own message. The page makes this check only for a part that failed.

The notice says “The dictionary has changed since this page was loaded. Some parts of the page did not load.” It replaces a startup notice and offers “Update this page”. The page keeps the content it has. Unavailable scores stay unavailable, and further parts use the page's snapshot.

An update follows the same rules as a manual retry. It keeps the address, the chosen view and language, and the amount of results the reader opened so far when the new snapshot has enough results. An allowed meaning search runs again on that snapshot according to its saved consent. The update retires the saved search answers together. Back can use answers saved from the new snapshot without another meaning query. If an updated meaning query failed or was left early, Back offers a retry. While the page brings back the results, its pagination controls wait for the read to finish. The update returns the reader to the same word or definition if it is still there. Otherwise it shows a nearby entry and says that the entry the reader was reading is gone. If the reader scrolls, types, taps, or moves focus during the update, their new place takes priority. Recent submissions keeps its live cursor by arrival and uses its usual messages for failed definition reads.

If a retry fails, the page shows its retry number and keeps the current error reason visible.
It announces the retry number and reason through the shell status region, even when the new failure differs from HTTP 503.

A semantic no-op or unauthorized action inside a signature-valid causal header is retained as `inert`, not misreported as a bad signature.

Different canonical headers with the same event ID return HTTP 409 and trigger quarantine.
Alternate valid signatures over an identical header are equivalent variants, not collisions. Invalid signature variants never displace a valid event.
A deprecated target does not make a judgment upload fail. The receipt describes its current lack of scoring effect.

Dependencies can arrive later. The server revisits pending events without changing their IDs.

Materialized word and search responses name their snapshot and view. Immutable-object reads carry no ranking context. Scores also name the local-overlay digest, calculation profile, work count, and exact or bounded status.
An API score is the home server's calculation.

Known history gaps suspend affected identities under the format rules. Exact arithmetic over that reduced graph does not mean complete historical knowledge.

A language package contains a hashed index, body references, and the snapshot ID. Compression is transport-level and outside content hashes.
The browser makes sure that downloaded bytes match the package hashes before activating a cache version.
A package manifest from one server does not prove network-wide completeness.
The service can expose CORS to configured client origins without cookies. It exposes Retry-After for those origins. Never combine wildcard origins with credentialed requests.

A generic CORS proxy is not part of the baseline.

Identity-heads queries use the inventory pagination limits and event-ID order. Their response contains exactly snapshot, identity, heads, and next.
Heads contains event IDs. Next is the next cursor or null. Missing predecessors remain disclosed through the ordinary event responses.

This endpoint reports the server's known branches, not proof of complete device history. Clients union its results with their remembered own references.
They retrieve and authenticate headers before using those references for signing or a handover.

Account-control queries require a canonical HTTPS origin and a positive numeric account ID. Invalid inputs return HTTP 400.
AccountControlResponse contains exactly snapshot, view, origin, account, row_present, state, controller_candidates, contributions, certificates, chain, current_observations, and reasons.
Row_present is true when the evaluation has a row for the requested account. It is false for an absent account, which returns unclaimed with empty lists.
An unclaimed row can also exist in the evaluation. Its row_present is true.
State is unclaimed, controlled, disputed, or unavailable. Controlled identifies one selected period, not a promise that its key can still issue commands.

Controller_candidates is the sorted candidate claim list. Contributions contains rows with exactly witness, claims, and observations.
Each row identifies a current witness group and gives its claims and maximal retained observations. The response sorts rows by witness identity.
Current_observations gives one selected observation per current witness group for the unique claim. An unclaimed account has an empty current_observations list.
Certificates is sorted by policy ID and then claim ID. Each entry contains exactly policy, claim, and observations.
Observations contains one usable present observation per witness group of that policy, with event IDs sorted and duplicate-free.

Chain contains the sorted distinct claim IDs needed to interpret the candidate chains. Reasons is an array of stable codes.
The response includes evidence for current eligibility, closure, and any historical availability guard that affects its result.
With only historical evidence, state is unavailable and controller_candidates is empty. Reasons includes policy_history_unavailable.

When the account pass applies to a publication, its PublicationStatus then has unavailable state and null claim, deciding_claim, and controller. Its authority is none.
The account pass applies only when account_authority_applied is true. A publication outside the pass keeps its own status. An example is an imported definition under a view that disables account authority.
A pending certified candidate also gives unavailable selection, with reason claim_pending. Its known candidate IDs remain visible.
State unclaimed requires no current or historical certificate. It preserves the initial active default.

The response has a 16 MiB uncompressed limit. An exceeded response or evaluation limit returns HTTP 503 with code resource_unavailable.
It never returns a silently truncated certificate list. The client can also retrieve the underlying snapshot through ordinary inventory and event routes.
These summaries come from the server's own snapshot. They do not prove network-wide completeness.

### Ranking inputs

A client can rank the publications of one word on the device with a private overlay. It needs two public objects from its home server.
The personal worker reuses credit across words only for the same snapshot, logical inventory, view, base, reader and private choices.
It keeps up to 16 graphs and 8 MiB per ranker. A change of private choices clears the credit for that ranker.
The browser keeps this credit in memory.

The ranking base holds the inputs that do not depend on a word. The word inputs hold those of one word.
Every field comes from signed public records or from the server's public interpretation of them.
Neither request takes an overlay or any other private choice.

```text
RankingBaseResponse = {snapshot: ID, view: event-ID, id: base-ID, base: RankingBase}
RankingBase = {
  version: 2, view: event-ID, available: boolean, reasons: [string],
  policy: {
    calculation: string, H: Ratio, alpha: Ratio, work: integer,
    roots: [{identity: identity-ID, q: Ratio}], excluded: [identity-ID]
  } | null,
  key_actor: {old-identity-ID: identity-ID},
  suspended: {identity-ID: [event-ID]},
  trust: [RankingRule]
}
WordInputs = {
  version: 2, base: base-ID, logical_inventory: ID,
  publications: [RankingPublication],
  groups?: [{
    base_word: word-ID, conversion: "se" | "te" | "ve" | "xe", context_word: word-ID,
    publications: [RankingPublication], context_publications?: [RankingPublication]
  }],
  judgments: {event-ID | rafsi-pair-ID | virtual-ID: {identity-ID: "bless" | "curse" | "clear" | "conflicted"}},
  trust: [RankingRule]
}
RankingPublication = {
  id: event-ID, kind: "definition.publish" | "rafsi.publish",
  language: string | null, assignment: rafsi-pair-ID | null,
  eligible: string, content_available: boolean, status: string, effective: boolean,
  imported?: boolean, conversions?: ["se" | "te" | "ve" | "xe"], frame_reviewed?: boolean,
  missing_body?: boolean
}
RankingRule = {
  actor: identity-ID, subject: identity-ID,
  scope: {kind: string, word: word-ID | "*", language: string}, values: ["clear" | "heed" | "shun"]
}
Ratio = {numerator: integer, denominator: integer}
```

The policy repeats the ranking fields of the selected view body. It is null when the server has no usable view policy.
`key_actor` lists only the keys whose current identity differs from the key. A key that is not in the list is its own identity.
`suspended` gives the causes for each suspended identity.
The trust rules of the base have the word scope `*`. The trust rules of the word inputs name that word or a group `context_word`.
Each rule has all its standing values. Rules are sorted by actor, subject, scope kind, scope word, and scope language.

`publications` lists every known definition and rafsi publication of the word in ID order. It includes those that a ranking skips, because their judges also belong to the ranking context.
`eligible` and `status` use the values of the evaluation. `effective` states whether the receipt interpretation is `effective`.
`imported` states whether the publication has origin `import`. `conversions` lists the permitted conversions of a valid definition body, and `frame_reviewed` states whether its frame is reviewed.
`missing_body` is true and present only when a retained publication lacks its body.
`groups` lists the conversion groups of the request, each with the publications of its base word in ID order.
Every word in `ranking_inputs` is a word ID, never a word object. This includes `base_word` and `context_word` of a group.
When `context_word` differs from the ranked word, `context_publications` lists the publications of `context_word` in ID order.
Version 2 omits `groups`, `context_publications`, `conversions`, `imported`, `frame_reviewed`, and `missing_body` when they are empty or false. A reader restores `[]` or `false` for each omitted field.
`judgments` has an entry for each judged publication or rafsi assignment in `publications` or `context_publications`, and for each judged virtual target of `groups`.

A base ID is `sha256:` plus the SHA-256 of the canonical JSON bytes of `base`. The ID changes only when a field of the base changes. A judgment, or a trust rule that names a word, changes none of these fields by itself.
A publication can change the base because it can clear the reason `selection_publications_pending`, and the reasons belong to the base. A client compares the base IDs and assumes nothing about which records change a base.
The `base` field of the word inputs names the ranking base of the same snapshot and view. A client must not combine word inputs with another base.
`logical_inventory` has the same value as in the calculation of a word response.
For the same snapshot, view, and overlay, a ranking from these two objects equals a ranking from the full evaluation.

`ranking_inputs` is null when the server has no evaluation session for the snapshot and view, when the server cannot build the inputs, or when the object exceeds 4 MiB of JSON.
Every other field of the word response is the same with and without `inputs=1`.
A failed inputs call does not remove the site scores from the word response.
Another `inputs` value returns HTTP 400 with code `inputs`.

`GET /ranking-base` uses the current snapshot and the server's selected view when a parameter is absent.
A malformed ID returns HTTP 400 with code `identifier`. An unusable view returns HTTP 404 or 422 with code `view_unavailable`, as for the word route.
A snapshot that the server does not retain returns HTTP 410 with code `snapshot_expired`.
HTTP 503 with code `resource_unavailable` means that the view cannot be evaluated, that no evaluation session exists, or that the base exceeds 16 MiB of JSON.

A retained snapshot does not always have a live evaluation session. After the server evaluates a newer snapshot, it ends the session of the older one while the older snapshot remains readable. From then on, `GET /ranking-base` for the older snapshot returns HTTP 503 rather than HTTP 410. A word read pinned to the older snapshot returns `ranking_inputs: null` and no site scores.

The browser uses a 20 MiB plus 4 KiB byte limit for `GET /words/WORD_ID` with `inputs=1`, and a 16 MiB plus 4 KiB limit for `GET /ranking-base`. Each personal-view request reveals only the public facts in this table:

| Request | When | What the server learns |
| --- | --- | --- |
| `GET /words/WORD?snapshot=S&view=V&inputs=1` | The reader opens a word page, a definition page, a search row, or a rafsi card in the personal view. | The word, the view, and the snapshot, as in the site view, plus that this reader uses the personal view. |
| `GET /ranking-base?snapshot=S&view=V` | A word response names a base ID that the browser does not hold in memory. | That this reader uses the personal view, and under which view. |
| `GET /identities/KEY` for a reviewer of a definition | The reader opens “Score details.” | That the reader inspected the details of that definition. The reviewers are the public judges of the definition. |
| Any other request | As in the site view. | The same as in the site view. |

Adding, changing, or removing a private choice sends no request. Locking, unlocking, or switching the browser key sends no request.

### Response objects and pagination

The response objects below describe the two exact reference calculation profiles.
The non-certified `simple-routes-shun-f64-v1` profile needs an explicit API capability and distinct tagged result metadata.
Schema admission and row preparation alone do not provide that capability.
Without supported calculation capability, return unavailable scores and never substitute a different profile.
Float results cannot enter the exact algorithm field below.
AssistanceProfile contains exactly id, label, provider, model, operations, and disclosure.

Its ID is an opaque configuration name. Operations lists the supported assist operations from section 16. Other values are display strings.
In `Capabilities`, `features.semantic_search` and `embedding_profiles` state that meaning search is configured on this server with an active published generation for the server view and a compatible query provider. `GET /embedding-profiles` reports exact indexing coverage and `query_available`.
Public capability metadata never contains provider credentials or private endpoint URLs.
The following objects define required response fields. Optional values use null rather than omitted fields, except the fields marked with `?`, which appear only when the request asks for them or when the server supports them.

An `ID` means its prefixed string from the format specification. A cursor is an opaque ASCII string of at most 256 bytes.
Snapshot IDs, logical-inventory digests, and package hashes use the `sha256:` form. Field paths in errors use JSON Pointer syntax.
The query limit ranges from 1 through 1,000, with default 200, except where a route states a lower bound. Search returns at most 100 hits per page, and records at most 200 per page.

Transport requests have a 1 MiB uncompressed limit, except import-selection uploads with their separate 16 MiB limit. Object limits still apply after decoding and decompression.

```text
Capabilities = {
  versions: [1], max_envelope_bytes: integer, max_body_bytes: integer,
  max_request_bytes: integer, server_id: string, policy_url: HTTPS-string,
  source_url: HTTPS-string,
  cors_origins: [origin-string], body_kinds: [action-kind-string],
  features: {semantic_search: boolean, assistance: boolean, account_observation: boolean,
             lensisku_bridge: boolean, derived_exchange: boolean},
  embedding_profiles: [profile-ID], assistance_profiles: [AssistanceProfile],
  git_mirror: HTTPS-string | null, account_witness_service: HTTPS-string | null
}
ManifestResponse = {
  snapshot: ID, logical_inventory: ID, manifest: FormatManifest,
  view: event-ID, packages_available: boolean,
  accepted_cursor: cursor, materialized_cursor: cursor,
  packages: [{language: string, hash: ID, bytes: integer}],
  package_versions: [{language: string, version: integer, hash: ID, bytes: integer}]
}
InventoryResponse = {
  snapshot: ID, kind: "events" | "bodies" | "import_selections", ids: [ID], next: ID | null
}
ChangesResponse = {
  items: [{cursor: cursor, id: event-ID}], next: cursor,
  caught_up: boolean, materialized_cursor: cursor
}
Receipt = {
  id: event-ID, admission: "accepted" | "duplicate" | "refused",
  interpretation: "effective" | "pending" | "suspended" | "inert" | "unavailable",
  body_status: "none" | "present" | "missing" | "withheld" | "invalid",
  cursor: cursor | null, snapshot: ID | null, view: event-ID, reasons: [code-string],
  ignored_safe?: [event-ID], envelope_hash: ID | null, body_hash: ID | null
}
Calculation = {
  incomplete_identities: [identity-string],
  suspensions: [{identity: identity-string, cause: event-ID, reason: code-string}],
  algorithm: "simple-routes-bounds-v1" | "simple-routes-shun-v1", budget: integer, completed: integer,
  exact: boolean, overlay: ID, inventory: ID, logical_inventory: ID
}
Score = {
  target: event-ID | virtual-ID | rafsi-pair-ID, support: [rational, rational],
  opposition: [rational, rational], net: [rational, rational],
  direct_reviewers: integer, status: "active" | "deprecated" | "conflicted" | "unavailable",
  reviewers?: [ReviewerDetail], reviewers_complete?: boolean
}
ReviewerDetail = {
  identity: identity-string, verdict: "bless" | "curse", weight: [rational, rational] | null,
  root: rational | null, blocked: boolean, incoming: [identity-string],
  incoming_count: integer, incoming_complete: boolean, multiple_routes: boolean
}
IdentityResponse = {
  snapshot: ID, view: event-ID, identity: identity-string, actor: identity-string,
  successor: identity-string | null, retired: boolean, compromised: boolean, suspended: boolean,
  profile: {state: "none" | "known" | "conflicted" | "unavailable",
            claims: [{event: event-ID, issuer: identity-string | null, body_hash: ID | null,
                      body: ProfileBody | null, body_status: "present" | "missing" | "withheld" | "invalid" | "unavailable" | "omitted"}],
            claims_count: integer, claims_complete: boolean},
  counts: {definitions: integer, rafsi: integer, judgments: integer, trust: integer, reports: integer, other: integer}
}
ActivityResponse = {
  snapshot: ID, view: event-ID, identity: identity-string,
  items: [{id: event-ID, action: action-object, interpretation: interpretation-string,
           body_status: "none" | "present" | "missing" | "withheld" | "invalid", reasons: [code-string],
           ignored_safe?: [event-ID], seen: cursor | null}],
  next: event-ID | null
}
AcceptedActivityResponse = {
  snapshot: ID, identity: identity-string, history: "accepted",
  items: [{id: event-ID, action: action-object, interpretation: "unavailable",
           body_status: "none" | "present" | "missing" | "withheld" | "invalid", reasons: [], seen: cursor | null}],
  next: event-ID | null
}
RecordsResponse = {
  snapshot: ID, logical_inventory: ID,
  items: [{id: event-ID, envelope: envelope-object, body: canonical-object | null,
           body_status: "present" | "missing" | "withheld" | "unavailable" | "none"}],
  next: event-ID | null
}
PublicationStatus = {
  event: event-ID,
  state: "active" | "deprecated" | "conflicted" | "uncertain" | "unavailable",
  frontier: [event-ID], reasons: [code-string],
  deciding_claim: event-ID | null,
  account_control: {origin: canonical-HTTPS-origin, account: positive-integer} | null,
  account_authority_applied: boolean,
  authority: "native" | "source-account" | "none" | "uncertain",
  controller: identity-string | null, claim: event-ID | null
}
WordResponse = {
  status_version: 3, snapshot: ID, view: event-ID, calculation: Calculation | null,
  word: WordObject | null, definitions: [event-ID], rafsi: [event-ID],
  outside_retained_history: {definitions: [event-ID], rafsi: [event-ID]},
  cutoff_pending: {definitions: [event-ID], rafsi: [event-ID]},
  virtuals?: [VirtualReference], virtual_statuses?: [VirtualStatus],
  assignments: [{id: rafsi-pair-ID, claims: [event-ID], status: pair-status}],
  scores: [Score], statuses: [PublicationStatus], layers: [[candidate-ID]],
  unavailable_scores: [candidate-ID | rafsi-pair-ID],
  ranking_failure?: "resource_unavailable",
  ranking_inputs?: WordInputs | null
}
SearchResponse = {
  snapshot: ID, view: event-ID, query: string, language: string,
  segmentation?: "complete" | "limited", all_lojban?: boolean,
  hits: [{word: WordObject, word_id: word-ID, match: match-kind,
          definitions: [candidate-ID], definition_count: integer, preview?: SearchPreview}],
  virtuals: [VirtualReference],
  virtual_statuses: [VirtualStatus], next: cursor | null
}
SearchPreview = {
  event: candidate-ID, word_kind: string, plain_text: string,
  status: string, rafsi?: [string] (≤ 16, each ≤ 64 units),
  selmaho?: [string] (≤ 8, each ≤ 32 units),
  issuer?: identity-ID, notes?: boolean,
  attribution?: {source: string (≤ 256 units), author: string (≤ 256 units) | null,
                 account: {origin: string (≤ 256 units), account: integer} | null,
                 dates: {string (≤ 32 units): string (≤ 64 units)} (≤ 8 entries)} | null
}
VirtualDescriptor = {base: event-ID, conversion: "se" | "te" | "ve" | "xe", rule: "place-conversion-v1"}
VirtualReference = {id: virtual-ID, descriptor: VirtualDescriptor, base_body: body-ID,
                    word: WordObject | null, base_word: WordObject | null}
VirtualStatus = {id: virtual-ID, base: event-ID, eligibility: "eligible" | "inactive" | "unavailable",
                 base_status: PublicationStatus | null, reasons: [code-string]}
VirtualResponse = {snapshot: ID, view: event-ID, id: virtual-ID, descriptor: VirtualDescriptor,
                   base_body: body-ID, word: WordObject | null,
                   status_version: 3, status: VirtualStatus,
                   ranking_failure?: "resource_unavailable",
                   score: Score | null, calculation: Calculation | null}
Error = {code: string, message: string, event: event-ID | null, field: string | null}
```

`outside_retained_history` in a word answer names the definitions and rafsi claims of the word that a key transfer or a compromise notice cuts off. `cutoff_pending` names those that wait because the server cannot decide a cutoff of their key yet. Each has one list of definitions and one list of rafsi claims. Each list is sorted and has no repeats. It is empty when there is none. No record is in two of the lists.
These records do not appear in the ordinary definition, claim, assignment, status, score or layer lists. Ranking inputs retain them as context with `effective: false`. An import that the view does not select, and a record with an invalid body, are in none of the lists. A record with a missing body can be in one.
A client rejects a word answer without these lists.
`ignored_safe` in a receipt and in an activity item names the entries of `safe` that a compromise notice skipped, in signed order. It is absent when the notice skipped none.

Reviewer details appear only when the request asks for them. Each list is bounded to 64 entries, and `reviewers_complete` says whether the list is complete.
A detail names the resolved actor, its effective verdict, and its influence interval under the same graph that produced the score.
`root` is the actor's starting allowance when it is a root of the view. `incoming` lists the actors whose resolved heeds reach it directly, bounded to 16.
`multiple_routes` is true when the actor has more than one direct source of influence in the effective graph: its direct incoming heeds plus its root allowance, when it has one. It does not count indirect routes. The response never states a per-route share, because the bounded calculation does not derive one.
The shared core materializes the details only for a request that asks for them, bounded to 64 before serialization. A request without the flag does no reviewer-detail work.
An older server omits the field. A client distinguishes that omission from an empty list, which means that no reviewer exists.

Identity responses resolve the profile register under the effective continuity rules. Concurrent profile claims appear together with state `conflicted`.
A response lists at most 16 claims in event-ID order with at most 1 MiB of claim bodies in total. `claims_count` is the number of concurrent heads, and `claims_complete` is false when the list or a body was cut. A cut body has `body_status` `omitted`.

A body absent from the snapshot has `missing`. If the local policy of the server refuses that body, it has `withheld` instead. Returned bytes that fail body validation have `invalid`. These claims keep state `known` unless concurrent heads conflict. A retained body or envelope that storage did not return has `unavailable`. Only that storage failure sets profile state `unavailable`.

If the selected view cannot be evaluated, the identity route returns HTTP 503 with code `resource_unavailable`, like the search and word routes. It never asserts that an identity has no profile, successor, or compromise notice without an evaluation. The activity route still answers, with interpretation `unavailable` per item.
The server keeps the evaluated fields of this answer for its last four published snapshots under the selected view of the server, the current snapshot included. So a page that is open while others write still gets the answer of its own snapshot, without a new evaluation. Another view or an older snapshot needs an evaluation. A snapshot that the server does not retain returns HTTP 410 in each case.
`/identities/KEY` and `/identities/KEY/activity` are the only identity paths. A longer path is HTTP 404.
The counts describe events signed by that exact key in the snapshot. They are raw authorship, not imported source attribution.
Activity items use event-ID order, which is stable but not chronological. `seen` is this server's receipt position, for navigation only.

Lifecycle safety reads must include accepted records that still wait for evaluation.
Without a snapshot parameter, `/identity-heads/KEY` names the latest accepted snapshot.
The client pins later head pages, activity pages, and envelope reads to that snapshot.

`/identities/KEY/activity?accepted=1` lists raw history from its requested snapshot without evaluating state or requiring an available view.
Without a snapshot parameter, this mode uses the latest accepted snapshot.
Its response includes `history: "accepted"`, and every item has interpretation `unavailable`.
It omits `view` because it supplies no evaluated result.
Other values of `accepted` return HTTP 400.
Ordinary activity responses keep their completed-view behavior and omit this marker.

With `accepted=1&envelopes=1`, the activity route returns `identity`, `snapshot`, `history: "accepted"`, `envelopes`, and `next`.
Use the snapshot from `/identity-heads/KEY` as the required `snapshot` parameter. Omit `after` on the first request.
The server returns the stored signed envelopes in increasing event-ID order, strictly after `after` when supplied.
Pages include accepted envelopes with invalid actions. The response omits bodies and evaluation results.

Each page holds up to 128 envelopes. A smaller positive `limit` lowers this count.
The full UTF-8 JSON response body has a limit of 512 KiB before compression. A single envelope can exceed this limit.
If more envelopes remain, `next` contains the last event ID in the page. Otherwise, `next` is null.
An absent key returns an empty list and null `next`.

If the snapshot is outside memory, the server returns HTTP 410 with `snapshot_expired`. Get a fresh snapshot from `/identity-heads/KEY`.
While the server prepares its first snapshot, it returns HTTP 503 with `starting` and `Retry-After: 5`.
Once it has that snapshot, the route can answer during evaluation.

A lifecycle scan must require the accepted-history marker and its pinned snapshot on every activity page.
An ignored mode, incomplete page sequence, unavailable record, or invalid signature cannot establish an empty history.
The client authenticates listed lifecycle claims from their signed envelopes before it uses them.

The records transport returns the committed envelope representation of the snapshot with its body when retained. Pages hold at most 200 records, and the encoded `items` bytes, as the response carries them before any transport compression, stay under 4 MiB. A page always holds at least one item, so one item can exceed that bound alone.
`body_status` `missing` means that the snapshot never retained the body. `unavailable` means that the snapshot retained it and storage did not return it now. A client keeps the two apart: a missing body is a fact of the snapshot, and an unavailable one deserves another request.
A client authenticates each envelope and body through the shared core as it stores the record.

A candidate ID is a signed definition event ID or a `jvv1:` virtual ID. Word layers contain those candidate IDs only.
Every returned virtual target has one `VirtualReference` in the same response. References sort by virtual ID without duplicates.
In `VirtualReference`, `word` and `base_word` are both null only if the snapshot has no body for the base. In a search response they are never null, because a search hit comes from a body.
Virtual statuses refer to their real base status. They never fabricate a publication-status event for the virtual.
`statuses` contains signed publications only. `virtual_statuses` contains one entry for each returned virtual target.
The search response's `virtuals` array describes every virtual ID in its hits. A display alias does not replace its canonical score word.
Its `virtual_statuses` supplies each virtual preview's base-derived state under the format's base-state table, including retired hits.
`eligible` permits active ranking. `inactive` identifies readable content from a known deprecated base. `unavailable` supplies no ranked or ordinary search candidate.
The table's unavailable score status returns no numerical `Score`. Direct lookups use null, and word responses use `unavailable_scores`.
For import-derived virtuals, ordinary word responses include selected bases only, even without an exact base-event pin.
Virtuals of unselected imports appear in none of `definitions`, `virtuals`, `virtual_statuses`, `layers`, `scores`, or `unavailable_scores`.
An explicit descriptor lookup still reports an unselected base as unavailable under the base-state table.
A word response has `virtuals` and `virtual_statuses` exactly when the request has `spelling`. They are empty for a word without conversions.
In a search response, virtual references and candidate fields are required in this prelaunch API revision. Existing prototype data must be rebuilt where those fields are absent.

A virtual lookup requires its complete descriptor in the query. The server makes sure that it hashes to the requested ID.
A malformed or mismatched descriptor returns HTTP 400. A deterministically invalid base or permutation returns HTTP 422 with `invalid_virtual`.
An unavailable virtual returns a null score and calculation, with its unavailable status and at least one reason. A conflicted base gives the reason `conflicted`, and an unselected import gives `not_selected`. Its word is null only if the snapshot has no body for the base.
The server allows one second for a site ranking, including any time in the queue.
This limit also applies to converted words and the dictionary order for type assistance.
When the queue is full, the server omits the ranking immediately.
An unfinished calculation can still supply the answer on a later visit to the same evaluation.
The server can deliver public inputs even when it omits the site ranking.

If the host cannot run the whole ranking, it still returns HTTP 200 and the visible content.
It adds `ranking_failure: "resource_unavailable"` and sets `calculation` to null.
A word keeps its definitions, claims, statuses and source information. Its scores and layers are empty.
The sorted `unavailable_scores` list contains the visible candidates and every assignment except inactive ones.
A direct virtual lookup keeps its status and returns a null score.
The marker does not apply to partial calculations, unavailable virtuals or historical snapshots whose sessions ended.

When there is something to rank, show “Ranking was not calculated.” once and leave scores unavailable.
Keep event order within each group. With “My judgments first”, show definitions the reader judged before the rest.
In either view, show a missing position on a card only when there are layers for the word.
A definition absent from the word's definitions list, a pair without a claim and an inactive pair have no rank. Score details explain that without starting or waiting for a personal calculation. An open disclosure updates the score and reason in place and keeps the judgment buttons.
Discard a marked site answer from the short cache. A personal read with ranking inputs stays complete even when the site ranking is missing.
A reviewer request can fail separately. Explain that omission in the disclosure.
The personal view still uses its own inputs and private choices. Type assistance keeps lexical order and explains the omission.

Without the marker, a null score has two meanings in a virtual lookup. With eligibility `unavailable`, the virtual has no score in this snapshot and view. With another eligibility, the server has no evaluation session for the snapshot and view, or the calculation did not complete within its limits. If an `eligible` or `inactive` virtual has a null score, show “No score available” instead of zero and do not retry automatically, because the response cannot distinguish a temporary failure from a calculation that will always exceed its limits for these inputs. The calculation is null too if no part of the ranking completed.
A view that the server cannot evaluate returns HTTP 503 with code `resource_unavailable`, as for a word read.
The client authenticates the base through the event and body endpoints before calling the local core or signing a judgment.
`/events` and `/bodies` remain immutable-object routes. They never return a fabricated virtual envelope or body.

Assignment status is `eligible`, `inactive`, or `unknown`, with distinct pair scores.
Statuses contains one entry for each returned signed definition, sorted by event ID. It uses the response's exact snapshot and view.
Frontier lists the deciding maximal status actions, or their union during a controller dispute. Event-ID arrays are sorted and duplicate-free.

Deciding_claim names the period that supplies the publication status decision. An inherited decision can name an earlier period than claim.
Deciding_claim is null for a default, dispute, or unavailable account decision.
A conflict between selected revisions of the same source record can make the publication unavailable and leave deciding_claim visible. The revisions can occur in one selection or in several selections.
Reasons uses stable codes, including controller_dispute, binding_unavailable, witness_history_incomplete, policy_history_unavailable, carry_history_pending, current_authority_lost, and claim_pending.
Authority describes permission for a new command independently of the displayed state. A dispute or lost controller authority disables commands.

Controller identifies the unique retained controlling identity group when available. Otherwise it is null.
Claim names the unique selected controller period even when its key authority is unavailable. It is null during a controller dispute or when no eligible controller is selected.
Native status uses a null account_control and a false account_authority_applied. Its claim and deciding_claim are null. Its controller follows native author rules.

An attributed import refers to its account only when that account has a row in this evaluation. The reference carries the origin and account number.
Account_authority_applied is true if the account pass applies the enabled policy to an imported definition. A missing controller does not make this flag false.
With a disabled policy, an attributed import still refers to the account row. Its account_authority_applied is false.

For evidence, request /account-control on demand with the reference and the word response snapshot and view. Reuse the result for that exact account and pin. Concurrent readers share the request. A reader can cancel its own wait.
The browser accepts account rows and statuses from its home server. It checks only the fields that it needs to render them.
If the snapshot expires, show that the evidence is unavailable for that request. Use the publication state alone to show a status badge.
Read contributions from the account row whenever a reference exists. Read controller_candidates and current_observations only when account_authority_applied is true.
Elsewhere those lists are empty. A null reference gives empty lists.
Each candidate claim links to its signed previous and carry fields through the ordinary event API.

The current observation list and each certificate's observation list contain sorted, distinct event IDs. Certificates can refer to older witness policies.
Choose a causally maximal matching present observation for each group. If several agree, use the smallest event ID for representation only.
The choice of equivalent evidence never orders claims or status values.

An uncertain or unavailable definition status receives no numerical Score. Its ID appears in unavailable_scores instead.
Server-derived fields are the home server's answers. They are not signed records, and another server can give different answers.
An API response never authorizes a signature. Only the user's action does.
Only eligible pairs receive a Score, with status active. Inactive pairs expose no numerical score and retain their historical judgments.

Unknown pairs appear in unavailable_scores. A claim publisher never controls the whole pair's status alone.
Rationals use the numerator and denominator object from the format specification. Score endpoints are ordered from lower to upper.
Score numerators can be negative. Calculated rational sizes are not restricted to the configuration's billion-unit input bound.

Serialize calculated numerators and denominators as decimal strings to preserve arbitrary precision.
This output distinction never changes signed configuration encodings.

The budget applies separately to each distinct comparison-context graph.
`completed` sums completed expansion work across those distinct graphs, so it can exceed one budget.
Reusing the same graph counts its completed work once.
`exact` is true only when every required graph completes exactly.
An unavailable graph prevents `exact` from being true.
Individual unavailable scores remain listed as unavailable.

The response never invents zero scores for unavailable targets.

Receipt admission describes storage, interpretation describes action effect, and body status describes availability. These dimensions do not substitute for each other.
Receipt view identifies the server's selected interpretation policy. Admission does not depend on whether that policy enables imported author controls.
The receipt endpoint returns current derived state. A prior receipt position remains stable when interpretation changes after synchronization.

An envelope hash covers the complete canonical stored envelope. It can change when the service selects another equivalent valid signature variant.
Its event ID and signed header remain unchanged. Use the envelope hash as the HTTP ETag for that representation.
A client can retain either valid variant indefinitely without changing logical state.

Replication supplies snapshot=S when fetching envelopes. The server returns that snapshot's committed representation, even after its current preferred variant changes.
Without a snapshot parameter, GET events returns the current retained representation. It does not promise bytes from an earlier manifest.
Expired representations return HTTP 410 for that snapshot. A client then reconciles against another advertised snapshot.

A GET event, body, or import-selection success returns the canonical object directly, with its ETag.
An import-selection POST returns HTTP 201 for new bytes or 200 for existing bytes, with exactly hash, bytes, and count.
The hash is its content ID. The counts are uncompressed bytes and publication IDs. The server accepts no malformed or unsorted selection.

A chosen signed view grants import-selection authority. Upload alone grants none. It does not add a ranking wrapper.
A missing object returns HTTP 404 with code `missing`. An explicit service refusal returns HTTP 451 with code `withheld` only for legal restrictions.

Other explicit refusals return HTTP 403 with code `withheld`. A server can conceal possession by returning `missing` instead.
A client must not infer nonexistence from either response.
An invalid cursor returns HTTP 400 with code `bad_cursor`. An expired cursor or snapshot returns HTTP 410 with code `snapshot_expired`.

Inventory `after` is exclusive and must use the requested identifier family. Its next value equals the last returned ID, or null at the end.
Changes cursors are server-specific and never transferable between peers. Empty changes pages retain the supplied cursor and set caught_up appropriately.

An empty-string cursor is invalid. A request without a changes cursor starts from that server's earliest retained receipt. An empty initial log returns its opaque initial cursor. Retention gaps require snapshot reconciliation through HTTP 410.
Search accepts an optional `after` cursor tied to the same query, language, retired flag, view, and snapshot.
The server keeps the first 1,000 hits of recent searches that have more than one page. All kept hits and the definition IDs in them together count at most 20,000. A search that is larger alone is not kept. A page that the kept hits cover fully needs no evaluation, also when others wrote after the first page.
If the server no longer retains the snapshot, the next page returns HTTP 410. If only the kept search and the evaluation are gone, it can return HTTP 503. A cursor never moves to another snapshot.

Match kinds are `headword`, `gloss`, `sequence-exact`, `sequence-contiguous`, `headword-prefix`, `gloss-prefix`, `sequence-subsequence`, `token`, and `component`, in that relevance order.
Pattern queries return only `headword-pattern` and `rafsi-pattern`, in that order, with normalized spelling order and a final word-ID tie break within each class.
The `component` class uses the first uncovered occurrence of each query word before the stable word-ID tie break.
New servers return `segmentation` on every page. Older servers can omit it.
`complete` means that segmentation completed within its limits. It does not assert that every query run has a Lojban reading.
`limited` states that a query or headword indexing limit prevents complete sequence coverage.
Search cursors bind the matching version as well as their query, language, retired flag, view, and snapshot.
Each lexical and meaning hit carries `definition_count`, the number of definitions under All for that word in the response snapshot and view.
Search responses identify candidates but carry no unqualified quality score. The word response supplies ranking when requested.
A calculation failure leaves calculation null and lists every affected target in unavailable_scores. It does not replace unknown scores with zero.
A no-judgment candidate has an exact zero score when complete graph inputs support that conclusion.

### Search package contract

The server returns HTTP 200 for the manifest when publication receipts cannot be evaluated.
Its snapshot, inventory manifest, cursors, and declared `view` remain available for record synchronization and policy inspection.
The declared view does not claim successful evaluation. Readers can choose another view without changing the server's declaration.
Without a configured view, the declaration uses `jve1:` followed by 64 zeroes. This sentinel does not identify an available signed policy.

Clients treat this sentinel as no selected view and do not fetch a signed policy for it.
Record synchronization requires a real view selection and never saves this sentinel as the inventory's view.
A reader's explicit selection of a real signed view still overrides the server declaration.

When publication receipts cannot be evaluated, the manifest sets `packages_available: false` and returns empty `packages` and `package_versions` arrays.
Package downloads then return HTTP 503 with `resource_unavailable`. Existing downloaded packages remain available in the browser under their saved snapshots.
With `packages_available: true`, empty descriptor arrays mean that the server has no language packages in that snapshot.

The availability field is a required boolean. The declared view is a required event ID in this prelaunch contract.

A package manifest contains exactly `version`, `language`, `snapshot`, `search_view`, `morphology`, and `parts`. The target package version is 3.
The manifest response lists that package in `packages` and identifies version 3 in `package_versions`.
Requests omit `version` or select `version=3`. Other versions are unavailable for this prelaunch target contract.
Each part contains `hash`, `bytes`, and `count`. Its hash identifies a canonical JSON array of candidate rows.
Each part holds at most 2,000 rows and 4 MiB uncompressed. Split larger data into additional parts.
The manifest hash covers its canonical bytes. Compression remains outside the hashes.
`GET /packages/LANGUAGE` sends `Cache-Control: no-store` because a manifest states which parts are available now, so the browser must not reuse a stored manifest.
A part stays available for at least 60 minutes after the server last sent a manifest that names it. After that, the part request can return 404. The client then starts again from the manifest.
These derived parts use their dedicated endpoint, rather than the 256 KiB event-body limit.
There is no per-language total for parts, rows, or bytes: a valid package of any size downloads, and only the per-artifact bounds above reject a download.
An optional client download quota can cap one download. It is off by default.
Malformed input rejects the package as invalid. A valid package is never reported as malformed for its size.
A download that the device cannot fit reports that the package does not fit in this browser's storage or memory.
A download that a configured quota stops names the quota.
Worker validation reports malformed input as an invalid package. A query longer than 4,096 characters is refused as too long instead of being matched, transferred, or parsed. A package the device cannot fit reports does-not-fit instead of a raw allocation error, whether the allocation fails during download, validation, preparation, or indexing. A work-budget or deadline refusal reports the local-search limit failure instead of the malformed-package message, and preparation or indexing stopped by the budget reports that the package index is too costly to build. A live worker crash reports does-not-fit only for an allocation-failure message (`Array buffer allocation failed` or `out of memory`) or a storage quota error; an `invalid array length`, an engine string-capacity failure, or any other crash, including a worker that never starts, keeps the startup message.

`search_view` is the selected signed view ID that binds ordering evidence for every row in that snapshot.
The browser retains that binding once per saved package and passes it to local search.
The package never repeats the view in each row or part.

`morphology` contains exactly `id` and `version`, as strings from the [morphology profiles](morphology.md).
The current package profile uses `https://github.com/int19h/jbovlacku/blob/main/docs/morphology.md#extended-lujvo` with version `4`.
A different supported profile requires its declared identifier and version, plus a rebuilt package manifest.
The manifest hash binds that pair and its parts. The snapshot and part hashes bind the retained rafsi evidence.
Alias recovery uses the pinned profile's segmentation and joins, together with rafsi assignments on stored rows.
Remote search and alias word responses use that same pinned profile for the package's context.
It never substitutes a newer local profile or enumerates all possible alias spellings.

Missing assignment evidence keeps the affected parse unresolved. A false `rafsi_complete` never proves that an absent assignment does not exist.
Retained evidence can expose candidates, but incomplete claims cannot establish uniqueness. Competing bases remain separate groups with their own virtual IDs.
Missing parts or an unsupported profile expose incomplete alias coverage. Canonical spellings remain usable when their own rows pass authentication.

Each version 3 row contains these fields:

```text
{
  target: candidate-ID, event: event-ID | null, virtual: VirtualDescriptor | null,
  body: body-ID | null, base_body: body-ID | null, issuer: identity-string | null,
  word: WordObject, base_word: WordObject | null, language: string,
  text: RichText, frame: Frame | null, glosses: [Gloss], plain_text: string,
  classification: Classification | null, notes: boolean,
  search_status: "active" | "retired" | "ineligible",
  rafsi: [string], rafsi_complete: boolean, attribution: SourceAttribution | null
}
```

For a stored definition, `target` equals `event`. Its `body` and `issuer` name the ordinary signed evidence.
Its `virtual`, `base_body`, and `base_word` fields are null. Other fields derive from that exact publication with defaults applied.
For a virtual, `target` is its recomputed virtual ID. Its descriptor, `base_body`, and `base_word` identify the exact signed base evidence.
Its `event`, `body`, `issuer`, and `classification` fields are null. The virtual has no signed record or independent lexical classification.
Its `word` is the canonical converted word. Its text, frame, and glosses come from the shared core's projection.
`plain_text` renders that text for lexical matching. `notes` reports whether the projected notes are nonempty.

`search_status` binds each row's known-word ordering evidence to `search_view`.
Active means eligible, effective, and active for ordinary remote search.
Retired means eligible and effective, but included only with the retired-results filter. It includes unresolved non-active statuses under that filter.
That unresolved-status rule applies to stored publications. Virtual rows follow the format's base-state table: deprecated is retired, and unresolved is ineligible.
Ineligible means that the candidate cannot establish a known query word in that view.
A virtual derives this status from its exact base eligibility, status, and computability. It needs no synthetic publication receipt.
This evidence changes with status, eligibility, receipt, or selected-view changes. It is a derived assertion, not signed publication status.
Malformed view IDs, invalid statuses, missing fields, and extra fields reject the package. Earlier package forms require rebuilding, without a compatibility fallback.

Rafsi lists retained claims for the row's displayed canonical word, not inherited assignments from the base.
It holds at most 64 sorted spellings. `rafsi_complete` is false for missing, invalid, unreadable, or cut claim evidence.
A virtual by itself creates no rafsi assignment. Alias spelling analysis uses separate snapshot-bound morphology evidence.
The exact word route retains every rafsi claim event and conflict, as before.

`SourceAttribution` contains `source`, nullable `author`, nullable `account` with `origin` and `account`, and a source `dates` map.
It is null for a native publication. An import derives it from its exact legacy evidence.
A virtual uses its base's available source attribution and identifies it as derived attribution. It never treats that source as a virtual signer.
These fields remain derived assertions. They do not change source authorship, signatures, or rights.

Rows sort by full target ID without duplicates. The package retains competing stored and virtual definitions and creates no chosen universal sense.
Its generation pins the snapshot, selected view, conversion rule, and morphology evidence that determine eligibility and placements.
A program that receives the package from another peer reconstructs each row from authenticated records.
There, a descriptor, source hash, or computed-content mismatch rejects the row and reports incomplete coverage. It never activates a guessed virtual.
An unsupported rule or missing base remains unavailable. The client never fills missing places from an earlier prelaunch package.

## 12. Admission, privacy, and rendering

The server applies limits before expensive signature work and separates anonymous network quotas from key-based quotas.
A new key does not bypass every network limit. A trusted key does not bypass parser or signature rules.
The operator publishes local refusal reasons and an appeal or contact path when it offers one.
Rate limits never rewrite valid records or become a claim about linguistic quality.

Render plain text and the format's permitted nodes only. Sanitize any generated markup through a shared renderer.
Each inline string renders in a bidirectional isolate, which prevents its direction controls from affecting neighboring nodes.
The editor and renderer flag invisible directional controls. Source and difference views show C0, C1, and bidirectional control characters as visible escapes.

These presentation rules never rewrite signed bytes. Identity names use isolated elements, and fingerprints use isolated left-to-right elements.
External links show their destination and use safe navigation attributes. No external images or embeds load from dictionary content.
Apply a restrictive Content Security Policy and self-host executable assets and fonts.

The signer page uses no third-party script. Dependency updates remain a code-supply risk despite these controls.

Search history, private heeds, drafts, and backup passphrases remain local by default.
Public heeds, judgments, reports, and publication content can be copied indefinitely after delivery.
The first-signature explanation covers retained public history for direct actions without a preview.
Later previews also state that clearing or deprecating an action does not erase its public history.
Peer addresses and outbox receipt times reveal some network activity. The app does not describe the protocol as anonymous.

## 13. Accessibility and review tools

Every input has a persistent label. Every icon control has an accessible name.
Focus is visible. Dialogs restore focus to their invoking control. Status changes use noninterrupting announcements.

All actions work by keyboard. Standalone touch controls are at least 44 by 44 CSS pixels.
Inline prose links and place markers use the [WCAG inline exception](https://www.w3.org/WAI/WCAG22/Understanding/target-size-enhanced.html).
They remain clickable without overlapping enlarged hit areas.
Equivalent 44px place-navigation controls can appear in the existing place strip or details.
Do not insert another control beside every inline marker occurrence.
Outlined fields and buttons use ink3 or accent boundaries that meet 3:1 contrast in every enabled state.
The line and line2 tokens remain decorative. Quiet text actions remain visibly identifiable without a forced box.
The app meets WCAG 2.2 AA contrast and interaction requirements as a release target.
Test zoom, screen readers, reduced motion, long words, and right-to-left interface text.

The review queue is optional and contains dictionary work only.
It offers competing definitions, new unreviewed submissions, revisions of watched definitions, and rafsi conflicts as separate filters.
No account receives trust automatically because it works through the queue.
The activity model supports testing a review queue. It does not establish a correct priority algorithm or expected review rate.
A bulk curator action shows every exact revision before signing separate judgments.

Batch progress exposes partial delivery without pretending that the actions form a network-wide transaction.

## 14. Acceptance scenarios

The implementer must demonstrate these end-to-end cases before public release:

1. Anonymous lookup works with local search and with a warm offline cache.
2. A first-time contributor writes a short literal definition, exports a key backup, and publishes without advanced fields.
3. A structured definition preserves numbered order when its prose mentions place 3 before place 1.
4. A cmavo has both a grammatical operand and a constructed-predicate frame without confusing their indices.
5. A malformed place reference blocks signing and offers a lossless literal-text escape.
6. Two devices change one judgment offline, then resolve their conflict without a timestamp tie-break.
7. A published revision receives its author blessing, inherits no parent judgments, and displays exact changes to places and defaults.
8. Private Ignore writes an overlay.blocked entry and blocks routes while an unrelated public report remains an allegation.
9. Root changes appear as a view change, with no claim that scores are comparable universal units.
10. Broad score intervals remain visible when most candidates form one unresolved layer, including a long list of alternatives.
11. Wrong-password, altered-backup, unsupported-algorithm, quota, and storage-eviction cases preserve honest UI states.
12. Partial transfer delivery remains recoverable through the saved acceptance event and new key.
13. A missing predecessor, withheld body, late compromise notice, and server omission produce distinct warnings.
14. Keyboard and screen-reader users can search, publish, review places, manage keys, and resolve an opinion conflict.
15. Judgment arrows create or unlock a key, resume the exact target, and clear a selected judgment on repeated activation.
16. Every public publish group persists before dispatch, including definition and rafsi blessings, and survives partial delivery or reload.
17. A timeout queries the receipt by ID before immutable retry. Normal sends and index lag never create false failure markers.
18. “Not delivered” clears delivered rows while retaining records and receipts. With no waiting or stopped records, its marker disappears. Its direct route then shows an empty state.
19. Net scores expose support, opposition, reviewer count, exact values, ranges, and unavailable state through keyboard and touch.
20. Search rows expose rafsi, notes, matching alternatives, more results, retired results, and immediate judgment actions.
21. New native definitions contain the fixed CC0 expression, URL, and empty attribution. Imported records retain source rights and author attribution.
22. The default local lexical nearby search sends no private draft. Explicit remote search and new providers obtain consent for their declared scope.
23. Private blocks survive a public clear. Root removal never claims to block every incoming route.
24. The full editor preserves every structured field and supports manual headword and type entry without bypassing validation.
25. Every page exposes search and footer navigation, including all twelve layouts in [UI design](ui-design.md).
26. Header-only acceptance retains a missing-body row until matching body delivery completes. Body refusal never becomes index lag.
27. A nonzero exact score never displays as zero. “No judgments yet” requires known zero direct reviewers.
28. First-signature copy explains public history before direct judgments or trust actions without adding per-action confirmation.
29. Manual Form preserves spelling, classification, and notes, and private Ignore writes the scoped blocked entry.
30. Stop retrying keeps the record listed as “Stopped”, with Resume and Save as file. Discard appears only when no later local own record depends on it. The marker still counts it.
31. Resume delivery retrieves receipt state and retries identical bytes to the original recipients, including after reload.
32. Permanent refusal stays auto-paused. Stopping neither retracts public records nor promises cancellation of an in-flight request.
33. Outlined control boundaries meet 3:1 contrast in every enabled state in both themes.
34. Discard refuses a stopped record when a later local own record depends on it, directly or transitively. Resume and Save as file remain available. Discarding an independent stopped leaf restores its retained predecessors to the frontier when they become maximal. No later signature names the discarded ID.
35. Compute identical virtual IDs and content in Rust and WebAssembly from the same base descriptor. Preserve base bytes, moved annotations, and foreign source-place indices.
36. Refuse `ve` and `xe` beyond a fixed frame, preserve a variadic tail, and retain sparse context and unspecified-frame limits.
    Refuse `se` with `minimum: 1` and explicit places 1 and 2. Permit it with `minimum: 2` without changing the minimum or which places are required.
37. Find `te vecnu` through `buyer`, `te vecnu`, and `tervecnu` with local and remote conversion coverage. Expose absent package coverage without a query upload.
38. Rank native, imported, and virtual definitions together without a collapsed import group. Give a reviewed-frame virtual the specified starting order without numerical author weight.
39. Route typed forms and `existing.conversion` through the same virtual target. Judge that target independently and edit the base in its original order.
40. Read mappings, compare ordinary and virtual candidates, judge a virtual, and edit base places with keyboard and screen-reader controls at narrow widths.
41. Keep virtual judgments on their exact old base after a revision. Show a newer-base notice without changing the old target or copying its judgments.
42. Deactivate and restore virtual judgments with base eligibility. Distinguish missing content, invalid conversion, source-author blocks, and unrelated reviewer influence.
43. Share one virtual ID across converted spelling aliases. Keep ambiguous short-rafsi bases separate and use canonical converted score contexts.
44. Authenticate version 3 virtual package rows from another peer against their exact base. Reject invented virtual bodies, mismatched descriptors, and mixed-snapshot inputs.
45. Index virtual semantic vectors from their exact converted recipe. Preserve target associations during exact-input deduplication and expose incomplete virtual coverage.
46. Place virtual spelling matches in Lojban words, converted gloss and text matches in Definitions, and vector matches in Similar in meaning.
47. Keep virtual identities across search groups and aliases. Bind known-word ordering to the package's view and snapshot without expanding virtual pattern candidates.
48. Admit both semantic target kinds under one procedure and sort equal distances by full target ID. Reject mismatched base bindings and inputs.
49. Return active virtual lexical hits and base-derived retired previews. Give `tervecnu` the same known-word ordering locally and remotely under identical filters.
50. Match canonical converted prefixes and tokens. Within each class, put stored matches first and retain virtual matches through pagination.
51. Return combined stored and virtual layers for an alias word. Keep its score contexts separate and recover aliases with the package's pinned morphology.
52. Reconcile profile and search coverage through `SemanticCoverage`, including failed targets, shared vectors, and bases with indeterminate conversions.
53. A private choice keeps the name from the time of the choice. The Trust page shows it with the fingerprint and sends no request for it.
54. A private Clear of the reader's narrow public trust exposes the reader's broader public ignore rule in the personal view, without a request.
55. A person whom the reader ignores in public stays blocked in the personal view after a private Clear.
56. Retire an own native definition from the word page and restore it from its permanent page, also with a successor key. Its revision keeps its own status.
57. Settle a conflict between two devices with one status record that follows both branches. A status that arrives during the confirmation stops the signature.
58. Keep one signed status record through a lost answer, a refusal, a reload and a slow evaluation. The card names the saved choice and the known result, and a refresh shows the real status. An unfinished delivery to another server stays named after the home server shows the choice.
59. Double-click “Retire” where the confirmation opens under the pointer. The confirmation stays open and nothing is signed. A new click on the approval works once.

The app must also measure cold package load, local search latency, signature latency, backup unlock time, and ranking cost on representative mobile devices.
No target in this design constitutes a completed browser compatibility or accessibility audit.
Performance targets are under 100ms for warm local search and under 200ms for routine noncryptographic interaction.
Longer cryptographic or ranking work needs cancellable progress and must not block typing or reading.

## 15. Rationale and sources

[Toadua](https://toadua.uakci.space/) informs the compact contribution and definition layout.
[Paclatkerlo](https://paclatkerlo.com/?en) informs immediate lookup and restrained visual hierarchy.
Reference software licenses do not establish rights in all dictionary content.

[WebCrypto Ed25519](https://www.w3.org/TR/webcrypto-2/#ed25519) supplies standard key operations, subject to runtime support.
[JWE](https://www.rfc-editor.org/rfc/rfc7516) and its [password-based algorithm](https://www.rfc-editor.org/rfc/rfc7518#section-4.8) define the selected encrypted container.
[WebAuthn PRF](https://www.w3.org/TR/webauthn-3/#prf-extension) supports the optional unlock direction, with origin and implementation limits.
[WebKit's storage policy](https://webkit.org/blog/14403/updates-to-storage-policy/) and the [Storage Standard](https://storage.spec.whatwg.org/) explain why local storage needs export paths.

## 16. Semantic search and optional AI

Semantic search finds definitions with related meanings. It supplements exact spelling, gloss, and ordinary text search.
A reader can choose a configured embedding profile and see its language coverage and indexing progress.
Semantic similarity is neither an endorsement nor a probability that two definitions mean the same thing.
The interface keeps similarity, editorial support, and direct reviewer counts distinct.

The server retains portable vector artifacts under the repository specification's derived-data contract.
It can compute them with a configured local model, a cloud embedding provider, or a trusted peer's compatible cache.
A cache still needs a compatible query-vector service. Downloaded document vectors alone do not make semantic search work offline.
The browser can offer offline semantic search only when it also has a compatible local model and enough retained vectors.
Ordinary offline search and the manual wizard remain available without either.

A result identifies its profile and exact signed or virtual target. New or changed targets show pending indexing until their vectors are available.
The server never substitutes a vector for another revision without proving that its declared input bytes match under the same profile.
It also retains each exact target association explicitly. Identical text does not merge authors, definitions, or judgments.

Different profile distances never enter a common sorted scale. The first release shows one selected profile at a time.
A later rank-fusion feature must label its algorithm and every contributing profile.

Cloud model aliases can change. The operator exposes revision and compatibility limits for each profile.
A failed compatibility probe or provider change disables the affected semantic index until repaired. Lexical search continues normally.
A signature on shared vectors identifies the producer. It does not prove that the producer computed good embeddings.

The operator's trusted producer list remains inspectable service policy, separate from dictionary trust roots.

### Inference configuration and consent

Every AI action is optional, including type, component, source-word, definition, selma'o, place, and gloss suggestions.
Operators can disable all generation, disable individual tasks, or disable remote providers while retaining local models.
Capabilities report those decisions. Disabled or failed AI never prevents manual authoring, signing, reading, or synchronization.
Operators can turn on a decision report, which is off by default. Each request then asks the model to write one detailed report before its tool call. The report recounts the arguments behind every decision as one connected text. The inference log shows it as text that the assistant wrote. The setting costs more tokens. It exists to collect material for prompt tuning.
The system prompt puts `explain.txt` after the task file. For `sources`, it follows `sound-guide.txt` and precedes the language block.
The language block stays last. Without a language block, `explain.txt` is last.

The Assistance group of Settings has one checkbox, “Use AI assistance”. It is on by default when the server offers assistance.
When it is off, the app hides every AI tagged button, suggestion panel, and AI hint line.
It also hides suggestion notes, consent dialogs, inline meaning consent, and the Similar in meaning group.
The nearby panel also hides its “by meaning” choice. Hidden controls leave no gap, and every manual path stays complete.
The app sends nothing to a provider.
When no assistance capability is available, the app looks the same. The checkbox is replaced by the line “Not available on this server.” The user's own choice is kept for a server that offers assistance later.

The server offers assistance when capabilities expose a generation operation or a query-available embedding profile.
A generation operation requires `features.assistance` and an `assistance_profiles` entry that lists the operation.
`features.semantic_search` states that meaning search is set up on this server. Offering meaning search requires `features.semantic_search` together with a `query_available` embedding profile from `GET /embedding-profiles`. A partial setup keeps the checkbox and exposes only available actions.
If neither capability is available, the checkbox gives way to “Not available on this server.”

While assistance is off or meaning search is unavailable, the search page keeps its Lojban and definition groups.
The meaning group returns when its required capability is available, assistance is on, and the separate meaning-search preference is on.
Turning meaning search off preserves provider and scope consent and all other AI preferences. Its on control remains beside search when assistance and a query profile are available.
This search-page preference does not change the wizard's nearby mode or its stored choice.
Remembered provider and scope consent stays unchanged.
The nearby panel in the wizard's meaning step retains its explicit “by words” and “by meaning” choices.
When AI assistance is off or meaning search is unavailable, that panel hides “by meaning” and uses “by words”.
It keeps the stored choice and restores it when assistance and the required capability return.

The baseline provider interface is a documented subset of OpenAI-compatible Chat Completions and Embeddings over HTTP and JSON.
It uses `/chat/completions` and `/embeddings` under a configured base URL. It does not depend on legacy text completions.
This is an interoperability target, not a claim of one universal standardized protocol.
OpenRouter, Ollama, vLLM, and other compatible providers can use explicit adapters for their supported fields.
Required model parameters, structured-output support, and context limits are discovered or configured and then tested for that adapter.

A provider without enforced JSON Schema output can still supply proposals after strict local parsing and validation.
The server checks each answer and runs the correction loop. The model answers through one `submit_answer` call.
For a failed answer with one usable call, the server appends the assistant turn and returns the exact problems as its tool result.
After three failed answers for one task, the suggestion fails.
A response without a `submit_answer` call counts as one failed answer and gets no tool result.
A response with multiple calls also counts as one failed answer.
Missing or repeated calls add the problem “Call submit_answer exactly once with the complete answer.”
For either case, the server appends the assistant text without tool calls, followed by a user message that lists the problems.
The next request keeps the existing exchange and adds those turns. It uses the feedback text in the [answer checks](../prompts/README.md#checks-on-an-answer).
It does not restart the request or add a tool result.
After three failed answers, including responses without that call, show the same failed state.
Invalid output never enters a signed body automatically.

Every AI action has four states. Idle is the AI tagged button. Working replaces the button with one status line, a spinner, and Cancel. A retry says so with its count, such as “The first answer had errors, so the assistant is trying again (2 of 3).” Done is the suggestion panel. Failed is one line in the button's place, such as “No usable answer after 3 tries. Try again or fill the rows in by hand.” The failed line never blocks the manual path.

Every suggestion panel, note, and failed line links to the inference log with “How the assistant decided”. The log is a modal that shows the whole exchange that produced the suggestion.
Its header names the task, the model and reasoning level, and the provider. It links the prompt version to the public prompt file.
It shows the time and duration, and the number of answers and corrections.
It shows tokens and cost only when the provider sent those figures. Omit each missing figure.
One line says that the provider does not make the assistant's private reasoning available, and that the log holds the shared reasoning summary and everything that the assistant wrote.
The rows start with the collapsed system prompt and the app's request.
Each answer shows its shared reasoning summary or “No reasoning summary was shared for this answer.”
It also shows the assistant text, tool calls, available token counts, and the server's check.
A failed check lists each problem that the server sent back to the assistant.
“Export as Markdown” saves the log as shown. “Export raw JSON” saves the retained request and response bodies with credentials and encrypted reasoning removed.
The browser keeps the log with the draft. The server temporarily holds the private job result and log until expiry or explicit deletion.
A publication does not include the log.

Server configuration supplies provider base URL, authentication secret reference, models, task capabilities, request limits, and permitted provider-specific parameters.
The browser receives capability names and disclosure metadata, never the operator's API key.
Localhost means the machine that makes the request. A container's local provider address is not the browser's localhost.
Public clients cannot turn an inference request into an arbitrary outbound URL fetch. Only configured provider and source adapters make network requests.

The first AI request shows one consent dialog for the selected provider and its declared tasks and data scope.
The search page uses inline consent with the same provider and scope rules instead of that dialog.
The dialog opens with the focus on its heading, and it shows the server and the provider directly below. Tab goes to “Allow these tasks”, then to “Not now”.
The dialog names the server, provider, and fields sent. A broad scope is permitted only when the dialog declares it explicitly.
Remembered consent applies only to that provider and scope. A new provider or expanded scope requires a new disclosure.
Related public dictionary definitions and analysis of an already supplied spelling do not expand that scope.
The dialog mentions those public definitions in a fixed line outside its remembered scope.
A new embedding route that receives the original meaning requires a new disclosure unless the current statement already names it.
Type jobs use lexical retrieval until a query-available semantic route is named in that statement.
Every suggestion request requires an explicit action. Enabling a provider never uploads private drafts passively.
After consent, buttons use a small “AI” tag without repeated provider text.
Suggestions appear in a quiet panel with “Use this” and “Dismiss.” Accepted text becomes ordinary draft text with undo.
The service does not retain draft prompts or outputs in ordinary logs or peer sync.

Queued inference jobs have an exposed expiry policy. After the server's job expiry, private outputs remain local draft data unless the author publishes selected content.
Cancel stops further local processing and requests upstream cancellation where supported. It cannot guarantee reversal of an already billed provider request.

Provider output and retrieved definitions remain untrusted data. They cannot execute tools, install grammar rules, sign events, or make external writes.
Suggestions include model, provider, prompt-recipe version, and optional usage information.
The app validates each proposal against the permitted task fields and the current draft revision before showing an apply action.
If the draft changed meanwhile, show a stale suggestion comparison. Never overwrite newer edits automatically.
An edit after a suggestion comparison, including an edit that returns the old text, asks for a new comparison. The panel says “The draft changed. Compare again.” The checkbox, Use this, and Add stay off until that comparison. Saving the draft without an edit leaves the comparison valid.

An undo record survives draft reload and mode changes.

### Optional service API

The API adds the following endpoints. The server implements each contract when it advertises that capability.

| Endpoint                   | Contract                                                                                |
| -------------------------- | --------------------------------------------------------------------------------------- |
| `GET /embedding-profiles`  | Available profiles, query availability, coverage, and provenance limits.                |
| `POST /search/semantic`    | Meaning search under one profile and one dictionary snapshot.                           |
| `GET /session`             | Establish or renew the caller's private assistance session and return its CSRF token.   |
| `POST /assist`             | Start one private suggestion job and return HTTP 202, with no publication side effects. |
| `GET /jobs/ID`             | State, progress, result, and log of the caller's job.                                   |
| `DELETE /jobs/ID`          | Request cancellation of that caller's job.                                              |
| `GET /assist/prompts/FILE` | Public text of a prompt file named by the inference log.                                |

Embedding-profile responses contain exactly profiles. Each entry contains id, label, query_available, coverage, and limitations.
Id is a profile hash. Coverage is the format's [SemanticCoverage](format.md#semantic-coverage) object, with no separate flattened counts.
Limitations is an array of strings. Query_available is a boolean.
Optional snapshot, view, and language parameters select the profile response's coverage context.
Without them, coverage uses the completed snapshot, configured view, and all languages.
Query availability requires a compatible published index for the requested view and selected profile.

Each result passes the format's single [semantic target admission](format.md#semantic-target-admission) procedure under the requested snapshot, view, language, and profile.
A publication matches its event, envelope representation, authenticated body, word, language, semantic extraction version, and recomputed input.
A virtual matches its descriptor, authenticated base envelope and body, canonical converted word, language, semantic extraction version, and recomputed input.

That integer versions the core's semantic projection, not Lensisku import extraction. Shared index entries carry it as `extraction_version` under the format contract.

A virtual has no event, envelope, or signed body of its own. Both target kinds require an exact compatible vector association.
Pending or failed entries remain outside the results. Other indexed definitions remain searchable.

The semantic request contains query, language, snapshot, view, profile, and limit. Query is nonempty text of at most 16 KiB.
Language is a definition-language tag. Snapshot and profile are hashes. View is an event ID. Limit ranges from 1 through 100.
The selected profile can impose a tighter input limit, including its literal prefix. The server rejects that limit before paid dispatch.

The response contains snapshot, view, profile, query_hash, hits, and coverage.
Each hit contains `target`, nullable `event`, nullable `virtual`, nullable `base_body`, `word`, `distance`, `position`, and `definition_count`.
A publication uses its event as target. A virtual uses its own ID, descriptor, and authenticated base body hash, with null event.
Word is the candidate's canonical word ID. Distance is a finite JSON number under this external API.

Position is the one-based search order. Equal distances use full target-ID order.
Coverage is the same `SemanticCoverage` object used by embedding-profile responses.
Its `signed` and `virtual` objects each contain indexed, eligible, pending, and failed counts. `undetermined_bases` counts bases with indeterminate virtual coverage.
The format defines their scopes, arithmetic, and mapping of unavailable cases. A base revision never stands in for a missing virtual vector.
No semantic response labels its distance as a dictionary score. A word-page request supplies editorial calculations separately.

The assist request contains operation, draft_revision, language, meaning, current, context, and profile.
Operation is type, lujvo, gismu-sources, cmavo-class, definition, or places-glosses.
Draft_revision is a client-generated random revision string. Meaning is nonempty text of at most 16 KiB.
Current contains exactly word_type, classification, spelling, text, frame, glosses, formation, and compound.

Word_type and spelling are nullable draft strings. Classification is null or the definition classification object.
When both word_type and classification are present, their lexical kinds must agree. Other fields use the corresponding definition shapes and permit empty values.
`current.formation` uses signed source fields, so a request never carries private `stem` or `ipa` fields.

Context is at most 32 exact definition event IDs. Profile names an advertised generation configuration, not an arbitrary provider URL.

The total uncompressed request limit is 256 KiB. The server also enforces task-specific token and billing limits.
A request body that does not arrive within ten seconds returns HTTP 408 with code `request_timeout`.

A completed suggestion contains operation, draft_revision, proposals, explanation, provenance, usage, and log.
For type results, `existing` is null or contains `word`, exact `event`, nullable `conversion`, and nullable `revised_definition`.
Conversion is `se`, `te`, `ve`, or `xe`. Short related refs stay in the private exchange log and never replace the resolved result event.
A null type has an empty proposals array. Other operations still require proposals.
Each proposal contains path and value. Path is a JSON Pointer into current, restricted by the operation's allowlist below.
Explanation is literal text. Provenance contains provider, model, revision, recipe, and seed. The reference service returns null for revision and seed.
`revision` is a string or null. `seed` is a safe integer or null.

Usage contains input_tokens and output_tokens. Each count is a nonnegative integer or null when unavailable.
Reasons for proposed field edits travel inside proposal values. Panel-only reasons travel in the accepted tool arguments described below.
Place type alternatives use `type_hints.note` paragraphs with `type: reason`. Derivations keep the full kind prefix in `explanation`.
Word type alternatives appear as an additional line in `explanation`, with the display type and its own reason.

Proposed source `notes` contain only the new selected sense and note with `Sense: ` and `Note: ` prefixes.
Proposals never target identity, signatures, publication status, trust records, source ownership, or delivery state.

The result's `log` contains the complete private provider exchange:

```text
InferenceLog = {
  operation: string, model: string, reasoning_effort: string, provider: string,
  prompt_version: string, prompt_files: [string], started_at: UTC-string,
  duration_ms: integer, answers: integer, corrections: integer,
  input_tokens: integer | null, output_tokens: integer | null,
  cost_usd: number | null, unknown_cost_attempts: integer,
  exchanges: [{task: string, system_prompt: string, request: string,
    attempts: [InferenceAttempt]}]
}
InferenceAttempt = {
  attempt: integer, reasoning_summary: string | null, text: string,
  usage: object | null, cost_usd: number | null,
  request: object, response: unknown
} & (
  {tool_calls: [SubmitAnswerCall], check: {accepted: true, problems: []}} |
  {tool_calls: [unknown], check: {accepted: false, problems: [string]}}
)
```

Each exchange corresponds to one task. Its attempts keep request and response bodies with credentials and encrypted reasoning removed.
The exchange's `request` is the initial user-message text for that task, including the requested-key list and any permitted-component-place list.
The [prompt guide](../prompts/README.md#request) defines both lists.
Each attempt's `request` is the full provider request body, including messages and tools. Neither field includes authentication headers.

The log also keeps the assistant text, shared reasoning summary, calls, checks, timing, configured reasoning level, and available usage and cost.

An accepted attempt has exactly one tool call of this shape. Its `function.arguments` is JSON text, decoded by the task's answer shape:

```text
SubmitAnswerCall = {
  id: string, type: "function",
  function: {name: "submit_answer", arguments: JSON-string}
}
HintsAnswer = {requested-place-key: [{type: current-tag | "unclear", reason: string}]}
MappingsAnswer = {requested-place-key: [{component: supplied-component-place | "none" | "unclear", reason: string}]}
```

For a task exchange, the browser reads these arguments from the attempt whose `check.accepted` is true.
The decoded answers use the [task shapes](../prompts/answer-shapes.json).
`requested-place-key` is an `xN` key in the retained requested-key list.
`supplied-component-place` is a label such as `klama[2]`: a supplied component spelling and a one-based place index listed in the request.
The model sees and writes these spellings. Any internal component labels remain an application detail.

The browser uses the requested place key, task, sentinel, and reason to show panel-only hints and mappings.
An `unclear` hint or a `none` or `unclear` mapping produces no field edit for that item.

An aggregate `/frame` proposal can carry other edits. For a panel-only item, it must retain the authored hint or derivations.
Acceptance never applies an empty hint or derivation list in place of that retained metadata.

Missing cost stays null. `unknown_cost_attempts` counts attempts without a known cost. `answers` and `corrections` count across all tasks in the job.
The browser uses these fields for the inference log and its exports. No provider credential enters the log.

| Operation      | Permitted proposal roots |
| -------------- | ------------------------ |
| type           | word_type                |
| lujvo          | spelling and compound    |
| gismu-sources  | formation.sources        |
| cmavo-class    | classification.selmaho   |
| definition     | text                     |
| places-glosses | frame and glosses        |

A cmavo-class proposal requires the draft classification to be cmavo. The author reviews its proposed selmaho array before acceptance.
A type proposal uses the ordinary type-change flow. Acceptance clears an incompatible classification to null and preserves its prior value in draft undo history.
The author must complete the new classification before publication. The app never treats the old classification as valid for the new type.

A gismu-sources request requires a non-null formation object with exactly one source row.
The browser copies `current` and reduces `formation.sources` to the selected row for that request.
Its source language is `current.formation.sources[0].language`. The request's `language` still names the definition language.
The server uses that row's language to choose the source-language prompt. An unsupported source language is rejected before provider work.

The manual builder initializes the formation object before requesting suggestions. The response proposes edits for that one source row.

The browser keeps a stable private ID for every row. It records that ID, the original index, language, row values, and draft revision when requesting.

The proposal path stays `/formation/sources`, with a one-element array. Its first element is a partial object containing only proposed fields.
It permits only `word`, `word_ipa`, `stem`, `ipa`, `input`, and `notes`. This object is a partial draft edit, separate from the signed formation schema.
The proposal can carry private `stem` and `ipa` values even though `current.formation` and signed sources exclude them.

Non-null `word`, `word_ipa`, `stem`, and `ipa` map to their matching fields. Non-null `sounds` maps to `input: {format: "lojbanized", text: sounds}`.
A null `word`, `word_ipa`, `stem`, `ipa`, or `sounds` omits its matching proposal field.
Every proposal includes `notes`, even when empty. It contains only new nonempty `Sense: ` and `Note: ` paragraphs, or an empty rich-text value.
The proposal never echoes existing notes or carries language, weight, or provenance fields.

Acceptance maps those edits to the recorded row ID through the source acceptance rules in [step 4](#step-4-places-glosses-and-supporting-fields).
It applies only the permitted fields and replaces the tracked AI note group. It preserves every omitted field and all authored notes pending explicit review.
It leaves every other row unchanged, including alternative rows of the same language. It never replaces the stored row with the partial object.

Reordering marks the suggestion stale. After a comparison, the author can apply it to the same private ID if that row remains unchanged.
If the row changed, changed language, or disappeared, the browser offers a new request and never applies to its former index.
A lujvo proposal never bypasses deterministic construction and segmentation analysis.
A places proposal must pass the frame and reference rules before acceptance. The author can edit rejected proposals as ordinary draft text.

Assistance success always starts with HTTP 202 and exactly job, expires_at, and poll_after_ms.
The reference service returns `poll_after_ms: 100`.
`poll_after_ms` is an integer from 100 through 60,000.
Job state is queued, running, completed, failed, cancel_requested, or canceled.
GET and DELETE return state, result, error, expires_at, and progress.

Progress contains exactly task, attempt, and max_attempts. Before execution, task is null and attempt is zero.
During execution, task names the current task, attempt ranges from 1 through 3, and max_attempts is 3.
The attempt limit applies separately to each task in a job. The server runs the answer checks and correction loop.

Completed, failed, and canceled jobs keep the last reported progress. If no task started, task stays null and attempt stays zero.
`max_attempts` remains 3 in every state. DELETE does not reset progress.

Result and error are nullable. Errors use the common API error shape and can add log for a failed private job.
A job ID is opaque, unpredictable, and scoped to its requesting session. Expires_at uses the format specification's UTC timestamp syntax.

The reference service keeps jobs, results, and logs in memory for at most ten minutes from admission.
Each admitted job has a fixed expiry. Reads and session renewal never extend it.
Expiry aborts execution and deletes all sensitive job content. A service restart loses these private jobs and their expiry markers too.

The server publishes this retention limit in its assistance disclosure. It never copies these records into ordinary logs or peer synchronization.

After result disposal, GET returns HTTP 410 with `result_discarded`. The browser explains the disposal and offers another request.
An oversized spending request returns `billing_request_too_large` without a retry time.
Temporary spending limits return HTTP 429 with `Retry-After` in whole seconds.
Settled hourly and daily server limits use `billing_limit`, the used amount of one network uses `billing_network_limit`, the 30-day server limit uses `billing_monthly_limit`, active reservations use `billing_pending`, and two running requests from one network use `billing_network_busy`.
If another AI task from this network is running, a second task that passes the other checks must also leave room in the hour for ordinary help with places. If only this check fails, the server returns 429 `billing_network_busy`. A meaning search counts toward the two running requests but does not trigger this extra check.
The browser chooses its text by the code, never by the server wording. It formats `Retry-After` as a local time or date and keeps the manual editor usable. The time is a suggestion, and another limit can still refuse the next attempt.
For `billing_pending` the editor says that AI help is busy and to try again by that time or sooner.
Meaning search keeps its retry button at each refusal. For `embedding_busy`, `billing_network_busy`, and `billing_pending` it says that the search is busy and to try again by that time or sooner.

Successful DELETE returns HTTP 200 with the current job response. A queued job becomes canceled. A running job becomes cancel_requested until execution stops.
Completed, failed, and canceled jobs retain their state. Cancellation cannot retract an already transmitted provider request or its charges.
DELETE of a finished job clears result and any error.log while retaining its state until expiry.

The reference deployment serves private jobs from the app's origin. GET /session returns a CSRF token and establishes a random session cookie.
The response contains exactly csrf, an opaque token. The cookie is `__Host-jvc-assist`, with Path=/, Secure, HttpOnly, and SameSite=Strict.
Private assistance uses the configured app origin even when public dictionary routes permit cross-origin access.
Each renewal extends the session by at most one hour. An admitted job keeps the session valid until that job expires.

The browser sends that token in X-CSRF-Token when creating or canceling jobs. Anonymous sessions still receive network and billing quotas.
Job reads require the same session cookie. A job ID alone never authorizes access. An expired session cannot retrieve its private jobs.

Disabled capability returns HTTP 503 with code feature_disabled. Quotas use HTTP 429 with a retry interval.

Each session can retain at most 128 unexpired job records, including completed, failed, and canceled jobs.
At that limit, admission returns HTTP 429 with code `session_job_limit` and an integer `Retry-After` header in seconds.
Its value is `max(1, ceil((earliest_live_expiry_ms - now_ms) / 1000))`. Both times use milliseconds, and `earliest_live_expiry_ms` is the earliest retained job expiry.
Job expiry frees a slot. Expiry markers never count toward this limit and never cause refusal of new work.

Unknown job IDs and jobs owned by another session return HTTP 404 with code missing.
For its owner's current session, an expired job with a retained expiry marker returns HTTP 410 with code job_expired.

The service keeps a tombstone, a small expiry marker, after deleting the content.
It contains only the job ID, owner session ID, and job expiry.
A marker expires one hour after its job expiry, or when its session ends, whichever comes first. Session renewal never extends marker retention.

Each session can retain at most 128 markers, separately from its unexpired job records.
When a new marker exceeds that cap, the service evicts the oldest marker by job expiry, with lexicographic job ID as the tie-breaker.

Evicted, aged-out, and restart-lost IDs return HTTP 404 with code missing, including for the former owner.
The browser treats both 404 and 410 as a gone job. It stops polling and retains any outputs already saved with the local draft.

Retrying a private draft operation does not publish anything or create a dictionary event.

## 17. Lensisku linking and cross-posting

The identity page offers “Link a Lensisku account” without using that account as jvc login or recovery.
The flow resolves the source numeric user ID, signs the account claim locally, and shows the exact Personal info marker to paste.
It then reads the configured source profile and explains whether the expected marker and numeric ID match.
The user can retain a local observation or open a configured witness service to request an observation.
The account_observation capability identifies an available service link. It does not promise an automatic signing endpoint in the dictionary API.

When that capability is true, account_witness_service contains its HTTPS URL. Otherwise that field is null.
Opening the service requires an explicit action. The app supplies the public claim ID for manual entry, without private credentials or drafts.
The badge states the witness and observation date. An old observation is not a guarantee of current exclusive account control.

An accepted link grants retirement and restoration over matching imported definitions in views that enable account_authority.
The account page lists definitions with sufficient numeric evidence separately from username-only matches. Unsupported matches keep their revision and attribution controls.
Before linking, show the affected definition count and the selected witnesses. Explain that source-account takeover can grant the same imported controls to another key.

Account observations report the actual profile marker, even when another claim prompted the lookup. A stranger's failed claim never clears the genuine marker.
Source access cannot recover the jvc key, change native publications signed by that key, or transfer its endorsements.
The transfer flow retrieves the accepted claim and known device heads. It proposes previous and carry fields that preserve existing status.
The preview lists preserved states, conflicts, missing dependencies, and every known action omitted by the proposed boundary.

The app normally refuses to label a handover ready while its preserved history is incomplete. It offers evidence retrieval and an exportable draft.
The user can deliberately select an earlier boundary or initialize new status history. The preview treats either choice as a status change.
A return to a former key creates a fresh claim. Reusing an old profile marker never reopens a superseded period.

The browser stores and uploads the complete new claim before it shows the marker for publication.
Each witness retrieves and retains that claim and its previous chain before signing present. The client shows missing claim delivery separately from source-profile failure.
That distinction uses local delivery state or witness-service diagnostics. The signed unreachable observation does not identify which retrieval failed.
The account page distinguishes a prepared claim, partial witness coverage, a certified controller, and a controller dispute.

A claim becomes eligible only after every selected witness group supplies present evidence. A partial first claim cannot change imported status.
The browser signs under the selected controller only while its key and account claim retain authority.
Removing the external marker does not revoke an accepted link. A signed clear stops new commands and preserves prior decisions.
A fresh certified claim establishes a new controller period.

Failed fetches leave signed positive evidence intact and show its age. They do not silently restore definitions or roll back a handover.
A fresh claim with carry independently adopts imported status. Ordinary key succession alone retains the older key's inherited-authority risks.
The interface never describes source-account replacement as recovery of the previous jvc key or its endorsements.
A managed link shows pending source-divergence notices on the author's dashboard, with the batch that observed each difference.

The management preview includes changes by other Lensisku editors and the risk of source-account takeover.

The published-definition page offers manual Lensisku instructions and an optional authenticated bridge.
The manual flow provides a text rendering, source links, and the exact revision marker, with instructions to establish the management link.
The authenticated flow requires an explicit Lensisku connection and a preview of every field sent.
It never requests or sends the jvc private key. Lensisku credentials remain a separate integration credential.

Browser operation depends on the deployed source API and CORS behavior. The source audit establishes feasibility, not successful live interoperability.
If browser access fails, retain manual copy and an explicitly configured CLI bridge.

The preferred browser bridge sends credentials directly to Lensisku and keeps short-lived tokens in memory.
Persistent token storage is a separate opt-in choice with a clear removal control. No token enters a dictionary event, backup of public records, or peer metadata.
The server does not silently receive Lensisku passwords through an inference or account-linking request.
The implementation must test login, token refresh, profile-marker preservation, definition writes, and CORS against an authorized test account before enabling automation.

The bridge writes only a selected immutable jvc revision. Publication in jvc happens first.
It renders text, places, notes, etymology, keywords, classification, and selected rafsi through a versioned export recipe.
Rich-text place integers become explicit x-index notation. Formation metadata also receives a readable textual rendering where Lensisku lacks fields.

The preview identifies information that the source cannot represent. It preserves other source fields through a complete read-modify-write.
It adds one exact revision marker to notes without discarding unrelated notes or source attribution.

For updates, fetch the full external definition and retain its numeric definition ID, current content, and expected_time.
Show a comparison if it differs from the last successful bridge result. External edits require a new explicit overwrite or merge decision.
Serialize this client's writes. Use expected_time where supported, then fetch again and compare the full submitted projection.

The source timestamp has second-level resolution. It is not a guarantee against every concurrent edit.
A failed comparison becomes a conflict, not an automatic overwrite loop.

For a create timeout, search for the exact revision marker and compare source ownership and content before retrying.
If exactly one matching creation exists, establish that link. If several match, ask the author to select and inspect them.
If the service cannot establish whether creation occurred, keep delivery unknown. Do not blindly create another entry.
A source failure leaves the jvc definition published and the bridge operation pending or failed independently.

A management declaration is signed only after the source definition ID is known and the author reviews the link.
The UI explains that managed rows skip future automatic imports, including edits made only in Lensisku.

The source write and jvc publication are never atomic. The app reports each outcome separately and never rolls back a valid dictionary event.
Read-only batch import continues even when authenticated writing is disabled. Source-only new definitions remain eligible for later import batches.

## 18. Additional release requirements

The generator uses [CLL scoring](https://lojban.github.io/cll/4/12/) for its classic lujvo profile.
Its gismu profile follows the [CLL generation rules](https://lojban.github.io/cll/4/14/), with explicit normalization and aggregation parameters.
[Nonalgorithmic gismu](https://lojban.github.io/cll/4/15/) explain why source tuples and generation scores cannot be mandatory.
The provider interface follows the documented capabilities of [OpenRouter](https://openrouter.ai/docs/api/api-reference/embeddings/submit-an-embedding-request), [Ollama](https://docs.ollama.com/api/openai-compatibility), and [vLLM](https://docs.vllm.ai/en/stable/serving/openai_compatible_server/).

Release scenarios must cover these additional cases:

1. Complete every wizard branch with inference disabled and the network unavailable.
2. Preserve drafts, undo history, rafsi locks, explicit join choices, and human prose after mode switches and delayed AI responses.
3. Generate cmavo-based compounds and permitted long fu'ivla forms with short alternatives also present.
4. Select a non-top gismu candidate and acknowledge every known root and rafsi conflict.
5. Reuse shared vectors only with matching content, input recipe, vector profile, and accepted producer.
6. Reconcile repeated Lensisku batches without fabricating edits from missing fields or changed aggregate scores.
7. Report partial cross-post outcomes without duplicate creates or rollback of signed jvc records.
8. Run independent Node services, including the Docker package, and exchange records with the same logical results.
9. Render Latin, zbalermorna, circled places, and mathematical symbols with the selected font stacks at narrow widths.
10. Show account evidence and its age without claiming historical signatures or recoverable jvc keys.
11. Retire and restore a linked author's import, then carry its status through a certified replacement claim.
12. Ignore new former-period actions outside the carry while preserving source attribution and the original importer signature.
13. Change witnesses without an active fallback, then preview a parentless reset and obtain new certificate evidence.
14. Inspect a stranger's account claim without replacing the genuine profile marker's accepted observation.
15. Select valid optional `y`, `r`, and `n` hyphens under profiles that permit them, including forms with worse construction scores.
16. Refuse missing required joins and invalid optional joins. Recover the intended components and joins from every accepted spelling.
17. Preserve optional joins through publication and revision. Require review when a component change invalidates an explicit join choice.
18. Read and revise definitions with omitted optional fields, including nested place and formation fields, without changing retained signed bodies.
19. Keep explicit old records readable and preserve their IDs. Refuse invalid present values and missing required evidence.

The [prototype plan](prototype-plan.md) defines implementation stages. The [handover cases](handover-cases.md) define required account-control outcomes.
